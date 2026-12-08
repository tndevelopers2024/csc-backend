const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const Razorpay = require('razorpay');
const auth = require('../middleware/auth');
const User = require('../models/User');
const Project = require('../models/Project');
const Payment = require('../models/Payment');

const receiptStorage = multer.diskStorage({
  destination: function (req, file, cb) {
    const dir = path.join(__dirname, '..', 'uploads');
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    cb(null, dir);
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, uniqueSuffix + '-' + file.originalname);
  }
});

const uploadReceipt = multer({
  storage: receiptStorage,
  limits: { fileSize: 10 * 1024 * 1024 }
});

const getRazorpayInstance = () => {
  return new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID || 'rzp_test_9prjSZS0QLvGyK',
    key_secret: process.env.RAZORPAY_SECRET || 'lY6pVLe1IEOJ49gHHbzHvLGr',
  });
};

// GET /api/payments/config
// Return public keys for Razorpay & PayPal
router.get('/config', (req, res) => {
  res.json({
    razorpayKeyId: process.env.RAZORPAY_KEY_ID || 'rzp_test_9prjSZS0QLvGyK',
    paypalClientId: process.env.PAYPAL_CLIENT_ID || 'ASJQyCyGK6uKYaMMyOXb1wXXW1Q4OEcSJfxV_xYzXlccJZ-efkhFTtgim2mECDU4qZRtajbrkJBtqifY'
  });
});

// POST /api/payments/razorpay/create-order
// Create Razorpay order for Buy Hours or Invoice Payment
router.post('/razorpay/create-order', auth, async (req, res) => {
  try {
    const { amount, currency = 'USD', receipt } = req.body;
    
    if (!amount || Number(amount) <= 0) {
      return res.status(400).json({ message: 'A valid payment amount is required' });
    }

    const keyId = process.env.RAZORPAY_KEY_ID || 'rzp_test_9prjSZS0QLvGyK';
    const keySecret = process.env.RAZORPAY_SECRET || 'lY6pVLe1IEOJ49gHHbzHvLGr';

    if (!keyId || !keySecret) {
      return res.status(500).json({ 
        message: 'Razorpay API keys are missing on the server. Please check backend/.env.' 
      });
    }

    const razorpay = getRazorpayInstance();
    // Razorpay amount is in currency sub-units (e.g. cents/paise)
    const options = {
      amount: Math.round(Number(amount) * 100),
      currency: currency.toUpperCase(),
      receipt: receipt || `rec_${Date.now()}`
    };

    const order = await razorpay.orders.create(options);
    res.json(order);
  } catch (err) {
    console.error('Razorpay create-order error:', err);
    const statusCode = err?.statusCode || 500;
    const desc = err?.error?.description || err?.description || err?.message || 'Failed to create Razorpay order';
    
    let userFriendlyMessage = desc;
    if (statusCode === 401 || desc.includes('Authentication failed')) {
      userFriendlyMessage = 'Razorpay Authentication Failed: The RAZORPAY_KEY_ID or RAZORPAY_SECRET in backend/.env is invalid or expired. Please verify or regenerate your API keys in the Razorpay Dashboard (Settings > API Keys).';
    }

    res.status(statusCode >= 400 && statusCode < 600 ? statusCode : 500).json({ 
      message: userFriendlyMessage, 
      details: desc,
      statusCode
    });
  }
});

// POST /api/payments/razorpay/verify
// Verify signature and fulfill payment
router.post('/razorpay/verify', auth, async (req, res) => {
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      purpose, // 'buy_hours' | 'project_invoice'
      projectId,
      projectIds,
      hours,
      amount,
      currency = 'USD'
    } = req.body;

    const secret = process.env.RAZORPAY_SECRET || 'lY6pVLe1IEOJ49gHHbzHvLGr';
    const text = `${razorpay_order_id}|${razorpay_payment_id}`;
    const generatedSignature = crypto
      .createHmac('sha256', secret)
      .update(text)
      .digest('hex');

    if (generatedSignature !== razorpay_signature) {
      return res.status(400).json({ message: 'Invalid payment signature. Verification failed.' });
    }

    // Save payment log
    await Payment.create({
      userId: req.user.userId,
      gateway: 'razorpay',
      purpose: purpose || 'buy_hours',
      amount: Number(amount) || 0,
      currency,
      hours: Number(hours) || 0,
      projectId: projectId || null,
      projectIds: projectIds || (projectId ? [projectId] : []),
      orderId: razorpay_order_id,
      paymentId: razorpay_payment_id,
      status: 'completed'
    });

    // Fulfill based on purpose
    if (purpose === 'buy_hours') {
      const user = await User.findById(req.user.userId);
      if (!user) return res.status(404).json({ message: 'User not found' });

      const addedHours = Number(hours) || 1;
      user.freeHoursRemaining = Math.round(((user.freeHoursRemaining || 0) + addedHours) * 100) / 100;
      await user.save();

      if (req.io) {
        req.io.to(user._id.toString()).emit('userUpdated', user);
      }

      return res.json({
        success: true,
        message: `${addedHours} CAD Hours successfully added to your account!`,
        user
      });
    }

    if (purpose === 'project_invoice') {
      const ids = projectIds || (projectId ? [projectId] : []);
      const updatedProjects = [];

      for (const id of ids) {
        const project = await Project.findOne({ _id: id, userId: req.user.userId });
        if (project) {
          project.poFile = undefined;
          project.billableHours = 0;
          const saved = await project.save();
          updatedProjects.push(saved);

          if (req.io) {
            req.io.to('admin').emit('projectUpdated', saved);
            req.io.to(saved.userId.toString()).emit('projectUpdated', saved);
          }
        }
      }

      return res.json({
        success: true,
        message: 'Invoice payment recorded successfully',
        projects: updatedProjects
      });
    }

    res.json({ success: true, message: 'Payment verified successfully' });
  } catch (err) {
    console.error('Razorpay verify error:', err);
    res.status(500).json({ message: 'Error verifying payment', error: err.message });
  }
});

// POST /api/payments/paypal/record
// Record and fulfill PayPal payment
router.post('/paypal/record', auth, async (req, res) => {
  try {
    const {
      orderId,
      purpose, // 'buy_hours' | 'project_invoice'
      projectId,
      projectIds,
      hours,
      amount,
      currency = 'USD',
      details
    } = req.body;

    // Save payment log
    await Payment.create({
      userId: req.user.userId,
      gateway: 'paypal',
      purpose: purpose || 'buy_hours',
      amount: Number(amount) || 0,
      currency,
      hours: Number(hours) || 0,
      projectId: projectId || null,
      projectIds: projectIds || (projectId ? [projectId] : []),
      orderId: orderId || details?.id,
      paymentId: details?.purchase_units?.[0]?.payments?.captures?.[0]?.id || orderId,
      status: 'completed',
      meta: details
    });

    if (purpose === 'buy_hours') {
      const user = await User.findById(req.user.userId);
      if (!user) return res.status(404).json({ message: 'User not found' });

      const addedHours = Number(hours) || 1;
      user.freeHoursRemaining = Math.round(((user.freeHoursRemaining || 0) + addedHours) * 100) / 100;
      await user.save();

      if (req.io) {
        req.io.to(user._id.toString()).emit('userUpdated', user);
      }

      return res.json({
        success: true,
        message: `${addedHours} CAD Hours successfully added to your account!`,
        user
      });
    }

    if (purpose === 'project_invoice') {
      const ids = projectIds || (projectId ? [projectId] : []);
      const updatedProjects = [];

      for (const id of ids) {
        const project = await Project.findOne({ _id: id, userId: req.user.userId });
        if (project) {
          project.poFile = undefined;
          project.billableHours = 0;
          const saved = await project.save();
          updatedProjects.push(saved);

          if (req.io) {
            req.io.to('admin').emit('projectUpdated', saved);
            req.io.to(saved.userId.toString()).emit('projectUpdated', saved);
          }
        }
      }

      return res.json({
        success: true,
        message: 'Invoice payment recorded successfully',
        projects: updatedProjects
      });
    }

    res.json({ success: true, message: 'PayPal payment processed successfully' });
  } catch (err) {
    console.error('PayPal record error:', err);
    res.status(500).json({ message: 'Error recording PayPal payment', error: err.message });
  }
});

// POST /api/payments/bank-transfer/buy-hours
// Submit a bank transfer proof to purchase CAD hours (requires admin verification before crediting)
router.post('/bank-transfer/buy-hours', auth, uploadReceipt.single('receiptFile'), async (req, res) => {
  try {
    const hours = Number(req.body.hours);
    const bankCurrency = req.body.bankCurrency === 'GBP' ? 'GBP' : 'USD';

    if (!hours || hours < 1 || !Number.isFinite(hours)) {
      return res.status(400).json({ message: 'Please specify a valid number of CAD hours (minimum 1).' });
    }

    if (!req.file) {
      return res.status(400).json({ message: 'Transfer proof / receipt document is required.' });
    }

    const amount = hours * 50;

    const payment = await Payment.create({
      userId: req.user.userId,
      gateway: 'bank_transfer',
      purpose: 'buy_hours',
      amount,
      currency: 'USD',
      bankCurrency,
      hours,
      receiptFile: {
        filename: req.file.filename,
        originalname: req.file.originalname,
        path: req.file.path,
        mimetype: req.file.mimetype,
        size: req.file.size
      },
      status: 'pending'
    });

    if (req.io) {
      req.io.to('admin').emit('hoursPurchaseUpdated', payment);
    }

    res.status(201).json({
      success: true,
      message: `Bank transfer proof submitted for ${hours} CAD Hour(s). Hours will be credited once verified by an admin.`,
      payment
    });
  } catch (err) {
    console.error('Bank transfer buy-hours error:', err);
    res.status(500).json({ message: 'Error submitting bank transfer proof', error: err.message });
  }
});

// GET /api/payments/my-hour-requests
// Fetch current user's bank transfer requests for buying CAD hours
router.get('/my-hour-requests', auth, async (req, res) => {
  try {
    const requests = await Payment.find({
      userId: req.user.userId,
      purpose: 'buy_hours',
      gateway: 'bank_transfer'
    }).sort({ createdAt: -1 });

    res.json(requests);
  } catch (err) {
    console.error('Error fetching my hour requests:', err);
    res.status(500).json({ message: 'Error fetching CAD hour purchase requests' });
  }
});

// POST /api/payments/bank-transfer/project-invoice
// Submit a bank transfer proof for one or more project invoices (verified by admin before marking paid)
router.post('/bank-transfer/project-invoice', auth, uploadReceipt.single('receiptFile'), async (req, res) => {
  try {
    let projectIds = req.body.projectIds;
    if (typeof projectIds === 'string') {
      try {
        projectIds = JSON.parse(projectIds);
      } catch {
        projectIds = projectIds.split(',').map(s => s.trim()).filter(Boolean);
      }
    }
    if (!Array.isArray(projectIds) || projectIds.length === 0) {
      return res.status(400).json({ message: 'At least one project ID is required.' });
    }

    if (!req.file) {
      return res.status(400).json({ message: 'Transfer proof / receipt document is required.' });
    }

    const bankCurrency = req.body.bankCurrency === 'GBP' ? 'GBP' : 'USD';

    const projects = await Project.find({
      _id: { $in: projectIds },
      userId: req.user.userId
    });

    if (!projects.length) {
      return res.status(404).json({ message: 'No matching projects found.' });
    }

    const totalAmount = projects.reduce((sum, p) => {
      const orig = (p.billableHours || 0) * 50;
      const disc = p.couponApplied?.discountAmount || 0;
      return sum + Math.max(0, orig - disc);
    }, 0);

    const payment = await Payment.create({
      userId: req.user.userId,
      gateway: 'bank_transfer',
      purpose: 'project_invoice',
      amount: Math.round(totalAmount * 100) / 100,
      currency: 'USD',
      bankCurrency,
      projectId: projects.length === 1 ? projects[0]._id : null,
      projectIds: projects.map(p => p._id),
      receiptFile: {
        filename: req.file.filename,
        originalname: req.file.originalname,
        path: req.file.path,
        mimetype: req.file.mimetype,
        size: req.file.size
      },
      status: 'pending'
    });

    if (req.io) {
      req.io.to('admin').emit('invoicePaymentUpdated', payment);
      req.io.to(req.user.userId.toString()).emit('invoicePaymentUpdated', payment);
    }

    res.status(201).json({
      success: true,
      message: 'Bank transfer proof submitted! Your invoice will be marked paid once verified by an admin.',
      payment
    });
  } catch (err) {
    console.error('Bank transfer project-invoice error:', err);
    res.status(500).json({ message: 'Error submitting invoice bank transfer', error: err.message });
  }
});

// GET /api/payments/my-invoice-requests
// Fetch current user's bank transfer requests for project invoices
router.get('/my-invoice-requests', auth, async (req, res) => {
  try {
    const requests = await Payment.find({
      userId: req.user.userId,
      purpose: 'project_invoice',
      gateway: 'bank_transfer'
    }).sort({ createdAt: -1 });

    res.json(requests);
  } catch (err) {
    console.error('Error fetching my invoice requests:', err);
    res.status(500).json({ message: 'Error fetching invoice payment requests' });
  }
});

module.exports = router;
