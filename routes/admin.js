const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const auth = require('../middleware/auth');
const adminAuth = require('../middleware/adminAuth');
const Project = require('../models/Project');
const User = require('../models/User');
const Rate = require('../models/Rate');

// Multer storage config
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    const dir = path.join(__dirname, '..', 'uploads');
    if (!fs.existsSync(dir)){
        fs.mkdirSync(dir, { recursive: true });
    }
    cb(null, dir);
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, uniqueSuffix + '-' + file.originalname);
  }
});

const upload = multer({ 
  storage: storage,
  limits: { fileSize: 5 * 1024 * 1024 * 1024 }
});

// Apply auth and adminAuth middleware to all routes in this file
router.use(auth, adminAuth);

// GET /api/admin/projects/stats
// Get project statistics across all users
router.get('/projects/stats', async (req, res) => {
  try {
    const totalQuotations = await Project.countDocuments();
    
    const requested = await Project.countDocuments({ status: { $in: ['Requested', 'Pending Quote'] } });
    const quoted = await Project.countDocuments({ status: { $in: ['Quoted', 'Quote Ready'] } });
    const approved = await Project.countDocuments({ status: 'Approved' });
    const rejected = await Project.countDocuments({ status: 'Rejected' });
    const ongoing = await Project.countDocuments({ status: { $in: ['Ongoing', 'In Progress'] } });
    const reported = await Project.countDocuments({ status: 'Reported' });
    const completed = await Project.countDocuments({ status: { $in: ['Completed', 'Delivered'] } });
    
    res.json({
      totalQuotations,
      requested,
      quoted,
      approved,
      rejected,
      ongoing,
      reported,
      completed
    });
  } catch (error) {
    console.error('Error fetching admin project stats:', error);
    res.status(500).json({ message: 'Server error while fetching admin stats' });
  }
});

// GET /api/admin/projects
// Get all projects with user info
router.get('/projects', async (req, res) => {
  try {
    const projects = await Project.find()
      .populate('userId', 'firstName lastName email mobilePrefix mobile country freeHoursRemaining')
      .sort({ createdAt: -1 });
      
    res.json(projects);
  } catch (error) {
    console.error('Error fetching all projects:', error);
    res.status(500).json({ message: 'Server error while fetching all projects' });
  }
});

// GET /api/admin/users
// Get all users
router.get('/users', async (req, res) => {
  try {
    const users = await User.find({ role: { $ne: 'admin' } }).sort({ createdAt: -1 });
    res.json(users);
  } catch (error) {
    console.error('Error fetching all users:', error);
    res.status(500).json({ message: 'Server error while fetching users' });
  }
});

// GET /api/admin/users/:id
// Get a single user and their projects
router.get('/users/:id', async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }
    
    const projects = await Project.find({ userId: user._id }).sort({ createdAt: -1 });
    
    res.json({
      user,
      projects
    });
  } catch (error) {
    console.error('Error fetching user details:', error);
    if (error.kind === 'ObjectId') {
      return res.status(404).json({ message: 'User not found' });
    }
    res.status(500).json({ message: 'Server error while fetching user details' });
  }
});

// GET /api/admin/projects/:id
// Get a single project with user info
router.get('/projects/:id', async (req, res) => {
  try {
    const project = await Project.findById(req.params.id)
      .populate('userId', 'firstName lastName email mobilePrefix mobile country freeHoursRemaining');
      
    if (!project) {
      return res.status(404).json({ message: 'Project not found' });
    }
    
    res.json(project);
  } catch (error) {
    console.error('Error fetching project:', error);
    if (error.kind === 'ObjectId') {
      return res.status(404).json({ message: 'Project not found' });
    }
    res.status(500).json({ message: 'Server error while fetching project' });
  }
});

// PUT /api/admin/projects/:id
// Update project details (like estimated hours or status)
router.put('/projects/:id', upload.fields([{ name: 'quotationFile', maxCount: 1 }]), async (req, res) => {
  try {
    const { status, estimatedHours, fileEstimatedHours, freeHoursApplied, billableHours, paymentDeadline } = req.body;
    const Notification = require('../models/Notification');
    
    const project = await Project.findById(req.params.id);
    if (!project) {
      return res.status(404).json({ message: 'Project not found' });
    }
    
    let statusChanged = false;
    let oldStatus = project.status;
    if (status && status !== project.status) {
      if (status === 'Delivered') {
        const hasScanFiles = project.scanFiles && project.scanFiles.length > 0;
        const allFilesCompleted = hasScanFiles 
          ? project.scanFiles.every((_, idx) => Boolean(project.completedFiles?.[idx]))
          : Boolean(project.completedFiles && project.completedFiles.length > 0);
        
        if (!allFilesCompleted) {
          return res.status(400).json({ message: 'Cannot deliver project: all completed CAD files must be uploaded first.' });
        }
      }

      project.status = status;
      project.statusHistory.push({ status });
      project.rejectedBy = status === 'Rejected' ? 'admin' : null;
      statusChanged = true;
    }
    if (estimatedHours !== undefined) project.estimatedHours = Number(estimatedHours);
    if (fileEstimatedHours !== undefined) {
      try {
        project.fileEstimatedHours = JSON.parse(fileEstimatedHours).map(Number);
      } catch (e) {
        project.fileEstimatedHours = [];
      }
    }
    if (freeHoursApplied !== undefined) project.freeHoursApplied = Number(freeHoursApplied);
    if (billableHours !== undefined) project.billableHours = Number(billableHours);
    if (paymentDeadline !== undefined) project.paymentDeadline = new Date(paymentDeadline);

    let quoteUploaded = false;
    if (req.files && req.files['quotationFile']) {
      const qFile = req.files['quotationFile'][0];
      project.quotationFiles.push({
        filename: qFile.filename,
        originalname: qFile.originalname,
        path: qFile.path,
        mimetype: qFile.mimetype,
        size: qFile.size
      });
      quoteUploaded = true;
    }
    
    // Fetch user once to update hours (when restoring after PO rejection) and check preferences
    const projUser = await User.findById(project.userId);
    let userBalanceUpdated = false;

    // If admin rejects an already-approved PO, restore previously deducted CAD hours
    if (statusChanged && status === 'Rejected' && oldStatus === 'Approved' && project.freeHoursDeducted && project.freeHoursApplied > 0) {
      if (projUser) {
        projUser.freeHoursRemaining = Math.round(((projUser.freeHoursRemaining || 0) + project.freeHoursApplied) * 100) / 100;
        await projUser.save();
        project.freeHoursDeducted = false;
        userBalanceUpdated = true;
      }
    }

    const updatedProject = await project.save();

    // Create Notification
    if (quoteUploaded) {
      if (projUser && projUser.notificationPreferences?.newQuotes !== false) {
        await Notification.create({
          userId: project.userId,
          projectId: project._id,
          title: 'Quote Ready',
          message: `A quotation has been provided for your project: ${project.title}.`,
          type: 'QUOTE_READY'
        });
      }
    } else if (statusChanged) {
      if (projUser && projUser.notificationPreferences?.projectStatus !== false) {
        await Notification.create({
          userId: project.userId,
          projectId: project._id,
          title: 'Project Update',
          message: `Your project '${project.title}' status changed to ${status}.`,
          type: 'PROJECT_UPDATE'
        });
      }
    }

    if (req.io) {
      req.io.to('admin').emit('projectUpdated', updatedProject);
      req.io.to(updatedProject.userId.toString()).emit('projectUpdated', updatedProject);

      if (userBalanceUpdated && projUser) {
        req.io.to(projUser._id.toString()).emit('userUpdated', projUser);
      }

      if (quoteUploaded || statusChanged) {
        req.io.to(updatedProject.userId.toString()).emit('newNotification');
      }
    }

    res.json(updatedProject);
  } catch (error) {
    console.error('Error updating project:', error);
    res.status(500).json({ message: 'Server error while updating project' });
  }
});

// POST /api/admin/projects/:id/upload-completed
// Upload completed CAD files and Invoice files
router.post('/projects/:id/upload-completed', upload.fields([
  { name: 'completedFiles' },
  { name: 'invoiceFiles' }
]), async (req, res) => {
  try {
    const Notification = require('../models/Notification');
    const project = await Project.findById(req.params.id);
    if (!project) {
      return res.status(404).json({ message: 'Project not found' });
    }

    let filesUploaded = false;
    if (req.files) {
      if (req.files['completedFiles']) {
        const fileIndices = req.body.fileIndices ? (Array.isArray(req.body.fileIndices) ? req.body.fileIndices : [req.body.fileIndices]) : null;
        req.files['completedFiles'].forEach((f, i) => {
          const fileData = {
            filename: f.filename,
            originalname: f.originalname,
            path: f.path,
            mimetype: f.mimetype,
            size: f.size
          };
          if (fileIndices && fileIndices[i] !== undefined) {
            const targetIdx = Number(fileIndices[i]);
            project.completedFiles[targetIdx] = fileData;
          } else {
            project.completedFiles.push(fileData);
          }
        });
        project.markModified('completedFiles');
        filesUploaded = true;
      }
      
      if (req.files['invoiceFiles']) {
        const iFiles = req.files['invoiceFiles'].map(f => ({
          filename: f.filename,
          originalname: f.originalname,
          path: f.path,
          mimetype: f.mimetype,
          size: f.size
        }));
        project.invoiceFiles.push(...iFiles);
      }
    }

    const updatedProject = await project.save();

    const projUser = await User.findById(project.userId);

    if (filesUploaded && projUser?.notificationPreferences?.fileDelivery !== false) {
      await Notification.create({
        userId: project.userId,
        projectId: project._id,
        title: 'Files Delivered',
        message: `Completed CAD files are ready for your project: ${project.title}.`,
        type: 'FILES_DELIVERED'
      });
    }

    if (req.io) {
      req.io.to('admin').emit('projectUpdated', updatedProject);
      req.io.to(updatedProject.userId.toString()).emit('projectUpdated', updatedProject);
      
      if (filesUploaded) {
        req.io.to(updatedProject.userId.toString()).emit('newNotification');
      }
    }

    res.json(updatedProject);
  } catch (error) {
    console.error('Error uploading completed files:', error);
    res.status(500).json({ message: 'Server error while uploading files' });
  }
});

// --- Rates Management ---

// Get all rates
router.get('/rates', async (req, res) => {
  try {
    const rates = await Rate.find().sort({ createdAt: -1 });
    res.json(rates);
  } catch (err) {
    res.status(500).json({ message: 'Server error fetching rates' });
  }
});

// Create new rate
router.post('/rates', async (req, res) => {
  try {
    const { country, hourlyRate, isActive } = req.body;
    
    if (isActive) {
      await Rate.updateMany({ country }, { isActive: false });
    }

    const rate = new Rate({ country, hourlyRate, isActive });
    await rate.save();
    res.status(201).json(rate);
  } catch (err) {
    res.status(500).json({ message: 'Server error creating rate' });
  }
});

// Update rate
router.put('/rates/:id', async (req, res) => {
  try {
    const { isActive, hourlyRate } = req.body;
    const rate = await Rate.findById(req.params.id);
    if (!rate) return res.status(404).json({ message: 'Rate not found' });

    if (isActive) {
      await Rate.updateMany({ country: rate.country }, { isActive: false });
    }

    if (isActive !== undefined) rate.isActive = isActive;
    if (hourlyRate !== undefined) rate.hourlyRate = hourlyRate;

    await rate.save();
    res.json(rate);
  } catch (err) {
    res.status(500).json({ message: 'Server error updating rate' });
  }
});

// Delete rate
router.delete('/rates/:id', async (req, res) => {
  try {
    await Rate.findByIdAndDelete(req.params.id);
    res.json({ message: 'Rate deleted' });
  } catch (err) {
    res.status(500).json({ message: 'Server error deleting rate' });
  }
});

// --- CAD Hour Bank Transfer Purchases ---

// GET /api/admin/hour-purchases
// List all customer bank transfer requests for buying CAD hours
router.get('/hour-purchases', async (req, res) => {
  try {
    const Payment = require('../models/Payment');
    const purchases = await Payment.find({
      purpose: 'buy_hours',
      gateway: 'bank_transfer'
    })
      .populate('userId', 'firstName lastName email mobilePrefix mobile freeHoursRemaining')
      .sort({ createdAt: -1 });

    res.json(purchases);
  } catch (err) {
    console.error('Error fetching hour purchases:', err);
    res.status(500).json({ message: 'Server error while fetching hour purchases' });
  }
});

// PUT /api/admin/hour-purchases/:id
// Approve (verify & credit hours) or Reject a customer bank transfer for CAD hours
router.put('/hour-purchases/:id', async (req, res) => {
  try {
    const { action, adminNotes } = req.body;
    if (!['approve', 'reject'].includes(action)) {
      return res.status(400).json({ message: "Invalid action. Must be 'approve' or 'reject'." });
    }

    const Payment = require('../models/Payment');
    const Notification = require('../models/Notification');

    const payment = await Payment.findById(req.params.id);
    if (!payment) {
      return res.status(404).json({ message: 'Hour purchase request not found' });
    }

    if (payment.status !== 'pending') {
      return res.status(400).json({ message: `Request has already been processed (${payment.status}).` });
    }

    const user = await User.findById(payment.userId);
    if (!user) {
      return res.status(404).json({ message: 'Associated customer not found' });
    }

    payment.reviewedAt = new Date();
    if (adminNotes !== undefined) {
      payment.adminNotes = adminNotes;
    }

    if (action === 'approve') {
      payment.status = 'completed';
      const addedHours = Number(payment.hours) || 0;
      user.freeHoursRemaining = Math.round(((user.freeHoursRemaining || 0) + addedHours) * 100) / 100;
      await user.save();
      await payment.save();

      await Notification.create({
        userId: user._id,
        title: 'CAD Hours Credited',
        message: `Your bank transfer for ${addedHours} CAD hour(s) ($${payment.amount}.00) has been verified and credited to your account.`,
        type: 'SYSTEM'
      });

      if (req.io) {
        req.io.to(user._id.toString()).emit('userUpdated', user);
        req.io.to(user._id.toString()).emit('newNotification');
        req.io.to(user._id.toString()).emit('hoursPurchaseUpdated', payment);
        req.io.to('admin').emit('hoursPurchaseUpdated', payment);
      }

      return res.json({
        success: true,
        message: `Verified & credited ${addedHours} CAD hour(s) to ${user.firstName} ${user.lastName}.`,
        payment,
        user
      });
    } else {
      payment.status = 'rejected';
      await payment.save();

      await Notification.create({
        userId: user._id,
        title: 'CAD Hours Transfer Rejected',
        message: `Your bank transfer request for ${payment.hours} CAD hour(s) ($${payment.amount}.00) was rejected.${adminNotes ? ` Reason: ${adminNotes}` : ' Please contact support or resubmit valid transfer proof.'}`,
        type: 'SYSTEM'
      });

      if (req.io) {
        req.io.to(user._id.toString()).emit('newNotification');
        req.io.to(user._id.toString()).emit('hoursPurchaseUpdated', payment);
        req.io.to('admin').emit('hoursPurchaseUpdated', payment);
      }

      return res.json({
        success: true,
        message: 'Bank transfer request rejected.',
        payment
      });
    }
  } catch (err) {
    console.error('Error processing hour purchase:', err);
    res.status(500).json({ message: 'Server error while processing hour purchase' });
  }
});

// --- Project Invoice Bank Transfer Payments ---

// GET /api/admin/invoice-payments
// List all customer bank transfer requests for project invoices
router.get('/invoice-payments', async (req, res) => {
  try {
    const Payment = require('../models/Payment');
    const payments = await Payment.find({
      purpose: 'project_invoice',
      gateway: 'bank_transfer'
    })
      .populate('userId', 'firstName lastName email mobilePrefix mobile')
      .populate('projectIds', 'title billableHours estimatedHours status couponApplied')
      .sort({ createdAt: -1 });

    res.json(payments);
  } catch (err) {
    console.error('Error fetching invoice payments:', err);
    res.status(500).json({ message: 'Server error while fetching invoice payments' });
  }
});

// PUT /api/admin/invoice-payments/:id
// Approve (verify & mark project invoices paid) or Reject a customer bank transfer for project invoices
router.put('/invoice-payments/:id', async (req, res) => {
  try {
    const { action, adminNotes } = req.body;
    if (!['approve', 'reject'].includes(action)) {
      return res.status(400).json({ message: "Invalid action. Must be 'approve' or 'reject'." });
    }

    const Payment = require('../models/Payment');
    const Notification = require('../models/Notification');

    const payment = await Payment.findById(req.params.id);
    if (!payment) {
      return res.status(404).json({ message: 'Invoice payment request not found' });
    }

    if (payment.status !== 'pending') {
      return res.status(400).json({ message: `Request has already been processed (${payment.status}).` });
    }

    const user = await User.findById(payment.userId);
    if (!user) {
      return res.status(404).json({ message: 'Associated customer not found' });
    }

    payment.reviewedAt = new Date();
    if (adminNotes !== undefined) {
      payment.adminNotes = adminNotes;
    }

    if (action === 'approve') {
      payment.status = 'completed';
      await payment.save();

      const ids = payment.projectIds && payment.projectIds.length > 0
        ? payment.projectIds
        : (payment.projectId ? [payment.projectId] : []);

      for (const pid of ids) {
        const project = await Project.findOne({ _id: pid, userId: user._id });
        if (project) {
          project.poFile = undefined;
          project.billableHours = 0;
          const savedProject = await project.save();

          if (req.io) {
            req.io.to('admin').emit('projectUpdated', savedProject);
            req.io.to(user._id.toString()).emit('projectUpdated', savedProject);
          }
        }
      }

      await Notification.create({
        userId: user._id,
        title: 'Invoice Payment Verified',
        message: `Your bank transfer of $${Number(payment.amount || 0).toFixed(2)} USD has been verified and your invoice is marked as paid.`,
        type: 'SYSTEM'
      });

      if (req.io) {
        req.io.to(user._id.toString()).emit('newNotification');
        req.io.to(user._id.toString()).emit('invoicePaymentUpdated', payment);
        req.io.to('admin').emit('invoicePaymentUpdated', payment);
      }

      return res.json({
        success: true,
        message: `Verified & marked invoice payment ($${Number(payment.amount || 0).toFixed(2)}) as paid.`,
        payment
      });
    } else {
      payment.status = 'rejected';
      await payment.save();

      await Notification.create({
        userId: user._id,
        title: 'Invoice Transfer Rejected',
        message: `Your bank transfer proof for $${Number(payment.amount || 0).toFixed(2)} USD was rejected.${adminNotes ? ` Reason: ${adminNotes}` : ' Please resubmit a valid transfer receipt.'}`,
        type: 'SYSTEM'
      });

      if (req.io) {
        req.io.to(user._id.toString()).emit('newNotification');
        req.io.to(user._id.toString()).emit('invoicePaymentUpdated', payment);
        req.io.to('admin').emit('invoicePaymentUpdated', payment);
      }

      return res.json({
        success: true,
        message: 'Invoice bank transfer request rejected.',
        payment
      });
    }
  } catch (err) {
    console.error('Error processing invoice payment:', err);
    res.status(500).json({ message: 'Server error while processing invoice payment' });
  }
});

module.exports = router;
