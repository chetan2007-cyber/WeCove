const express = require('express');
const multer = require('multer');
const {
    createMockIntent,
    paymentWebhook,
    getVendorPaymentConfig,
    upsertVendorPaymentConfig,
    getPublicVendorPaymentConfig,
    getVendorPaymentQrImage,
    initiateUpiPayment,
    recordUpiReturn,
    getOrderPaymentStatus,
    getVendorPaymentNotifications,
    confirmUpiPayment
} = require('../controllers/payment.controller');
const { protect, authorize } = require('../middleware/auth.middleware');
const { createRateLimiter } = require('../middleware/rateLimit.middleware');

const qrUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
            cb(null, true);
        } else {
            cb(new Error('Only JPEG, PNG, or WebP QR images are allowed'));
        }
    }
});

const upiLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: 40,
    keyPrefix: 'upi_payment',
    message: 'Too many payment requests. Please wait a moment and try again.'
});

const router = express.Router();

// Vendor / Admin UPI & QR Configuration
router.get('/vendor-config', protect, authorize('vendor_owner', 'vendor_staff', 'admin'), getVendorPaymentConfig);
router.put(
    '/vendor-config',
    protect,
    authorize('vendor_owner', 'admin'),
    qrUpload.single('qrImage'),
    upsertVendorPaymentConfig
);

// Public-safe vendor payment info & unmodified QR binary image
router.get('/vendor/:vendorId/qr', getVendorPaymentQrImage);
router.get('/vendor/:vendorId/config', protect, getPublicVendorPaymentConfig);

// Vendor desktop real-time payment notifications & manual receipt confirmation
router.get(
    '/vendor/notifications',
    protect,
    authorize('vendor_owner', 'vendor_staff', 'admin'),
    getVendorPaymentNotifications
);
router.post(
    '/:paymentId/confirm',
    protect,
    authorize('vendor_owner', 'vendor_staff', 'admin'),
    confirmUpiPayment
);

// Student UPI Intent & Status lifecycle
router.post('/upi/initiate', protect, upiLimiter, initiateUpiPayment);
router.post('/:paymentId/return', protect, upiLimiter, recordUpiReturn);
router.get('/order/:orderId', protect, getOrderPaymentStatus);

// Legacy test intent & PSP webhook verification
router.post('/mock-intent', protect, createMockIntent);
router.post('/webhook', paymentWebhook);

module.exports = router;
