const express = require('express');
const {
    submitFeedback,
    getFeedbackForOrder,
    getFeedbackAnalytics
} = require('../controllers/feedback.controller');
const { protect, authorize } = require('../middleware/auth.middleware');

const router = express.Router();

router.use(protect);

router.post('/', authorize('student', 'admin'), submitFeedback);
router.get('/order/:orderId', getFeedbackForOrder);
router.get('/analytics', authorize('vendor_owner', 'vendor_staff', 'admin'), getFeedbackAnalytics);
router.get('/vendor', authorize('vendor_owner', 'vendor_staff', 'admin'), getFeedbackAnalytics);

module.exports = router;
