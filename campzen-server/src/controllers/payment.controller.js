const crypto = require('crypto');
const mongoose = require('mongoose');
const Payment = require('../models/payment.model');
const Order = require('../models/order.model');
const OrderEvent = require('../models/orderEvent.model');
const Vendor = require('../models/vendor.model');
const VendorPaymentConfig = require('../models/vendorPaymentConfig.model');
const AuditLog = require('../models/auditLog.model');
const { isValidUpiId, buildUpiPaymentUri } = require('../utils/upiQr.util');
const { configureVendorPaymentUpi } = require('../utils/defaultVendorUpi.util');

const EDIT_WINDOW_MS = 30 * 1000;
const PAYMENT_ATTEMPT_TTL_MS = 30 * 60 * 1000;

async function findAuthorizedVendorForUser(user, requestedVendorId) {
    if (!user) return null;
    if (user.role === 'admin' && requestedVendorId && mongoose.Types.ObjectId.isValid(requestedVendorId)) {
        return Vendor.findById(requestedVendorId);
    }
    if (requestedVendorId && mongoose.Types.ObjectId.isValid(requestedVendorId)) {
        return Vendor.findOne({
            _id: requestedVendorId,
            $or: [{ ownerId: user.id }, { staffIds: user.id }]
        });
    }
    return Vendor.findOne({
        $or: [{ ownerId: user.id }, { staffIds: user.id }]
    });
}

function generateTransactionReference() {
    const ts = Date.now().toString(36).toUpperCase();
    const rnd = crypto.randomBytes(4).toString('hex').toUpperCase();
    return `CZP${ts}${rnd}`.slice(0, 32);
}

/**
 * Shared atomic order settlement when a payment is verified/confirmed.
 * Transitions CREATED/PAYMENT_PENDING -> PAID, assigns 4-digit pickupCode,
 * starts the authoritative 30-second edit window, and marks linked PrintJob READY_FOR_AGENT.
 */
async function finalizePaidOrder({ payment, actorId, confirmationMethod, note }) {
    const now = new Date();
    const editWindowEndsAt = new Date(now.getTime() + EDIT_WINDOW_MS);

    const order = await Order.findOneAndUpdate(
        { _id: payment.orderId, status: { $in: ['CREATED', 'PAYMENT_PENDING'] } },
        {
            $set: {
                status: 'PAID',
                editWindowEndsAt,
                printEligibleAt: editWindowEndsAt,
                editable: true
            }
        },
        { returnDocument: 'after' }
    );

    if (!order) {
        return await Order.findById(payment.orderId);
    }

    if (!order.pickupCode) {
        order.pickupCode = Math.floor(1000 + Math.random() * 9000).toString();
        await order.save();
    }

    let hasReadyPrintJob = false;
    try {
        const PrintJob = require('../models/printJob.model');
        const pj = await PrintJob.findOne({ orderId: order._id });
        if (pj && ['CREATED', 'VALIDATED'].includes(pj.executionState)) {
            await PrintJob.findByIdAndUpdate(pj._id, {
                $set: {
                    executionState: 'READY_FOR_AGENT',
                    submissionIdempotencyKey: pj.submissionIdempotencyKey || `pj_${pj._id}`
                }
            });
        }
        hasReadyPrintJob = Boolean(pj);
    } catch (pErr) {
        console.warn('[AutoPrint] Payment PrintJob readiness error:', pErr.message);
    }

    await OrderEvent.create({
        orderId: order._id,
        fromStatus: 'PAYMENT_PENDING',
        toStatus: 'PAID',
        actorId: actorId || payment.userId,
        note: note || `Payment confirmed via ${confirmationMethod || payment.gateway}`
    });

    const allowAutoPrintOnPayment =
        (process.env.NODE_ENV !== 'test' || process.env.KAMI_ALLOW_TEST_AUTOPRINT === 'true') &&
        process.env.AUTO_PRINT_ON_PAYMENT === 'true';

    const isEditWindowOpen =
        process.env.KAMI_ALLOW_TEST_AUTOPRINT !== 'true' &&
        order.editWindowEndsAt &&
        Date.now() < new Date(order.editWindowEndsAt).getTime();

    if (hasReadyPrintJob && allowAutoPrintOnPayment && !isEditWindowOpen) {
        const printerService = require('../services/printer.service');
        printerService.printOrder(order._id, { actorId: actorId || payment.userId }).catch(err => {
            console.warn('[AutoPrint] Auto-dispatch on payment notice:', err.message);
        });
    }

    return order;
}

// @desc    Get authenticated vendor's UPI payment configuration
// @route   GET /api/payments/vendor-config
// @access  Private (vendor_owner, vendor_staff, admin)
const getVendorPaymentConfig = async (req, res, next) => {
    try {
        const vendor = await findAuthorizedVendorForUser(req.user, req.query.vendorId);
        if (!vendor) {
            return res.status(404).json({ success: false, message: 'Authorized vendor shop not found' });
        }

        const config = await VendorPaymentConfig.findOne({ vendorId: vendor._id });
        if (!config) {
            return res.status(200).json({
                success: true,
                data: {
                    vendorId: String(vendor._id),
                    shopName: vendor.name,
                    payeeName: vendor.name,
                    vendorUpiId: '',
                    qrVerificationStatus: 'PENDING',
                    qrMismatchReason: 'No UPI payment QR configured yet',
                    paymentActivationStatus: 'INACTIVE',
                    isPaymentEnabled: false,
                    hasQrImage: false,
                    qrImageUrl: null
                }
            });
        }

        return res.status(200).json({ success: true, data: config.toSafeClientDTO() });
    } catch (error) {
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Configure or update vendor UPI ID + QR image with strict server-side QR decode match
// @route   PUT /api/payments/vendor-config
// @access  Private (vendor_owner, admin)
const upsertVendorPaymentConfig = async (req, res, next) => {
    try {
        const requestedVendorId = req.body.vendorId || req.query.vendorId;
        const vendor = await findAuthorizedVendorForUser(req.user, requestedVendorId);
        if (!vendor) {
            return res.status(403).json({ success: false, message: 'Not authorized to configure UPI payment for this shop' });
        }

        const vendorUpiId = String(req.body.vendorUpiId || '').trim().toLowerCase();
        const payeeName = String(req.body.payeeName || vendor.name).trim();

        if (!isValidUpiId(vendorUpiId)) {
            return res.status(400).json({
                success: false,
                message: 'Valid vendor UPI ID (e.g. name@bank) is required'
            });
        }

        let qrBuffer = null;
        let qrMimeType = 'image/jpeg';

        if (req.file && Buffer.isBuffer(req.file.buffer) && req.file.buffer.length > 0) {
            qrBuffer = req.file.buffer;
            qrMimeType = ['image/jpeg', 'image/png', 'image/webp'].includes(req.file.mimetype)
                ? req.file.mimetype
                : 'image/jpeg';
        } else if (typeof req.body.qrImageBase64 === 'string' && req.body.qrImageBase64.trim().length > 0) {
            const rawB64 = req.body.qrImageBase64.replace(/^data:image\/\w+;base64,/i, '');
            qrBuffer = Buffer.from(rawB64, 'base64');
            qrMimeType = ['image/jpeg', 'image/png', 'image/webp'].includes(req.body.qrMimeType)
                ? req.body.qrMimeType
                : 'image/jpeg';
        } else {
            const existing = await VendorPaymentConfig.findOne({ vendorId: vendor._id });
            if (existing && Buffer.isBuffer(existing.qrImageData) && existing.qrImageData.length > 0) {
                qrBuffer = existing.qrImageData;
                qrMimeType = existing.qrMimeType || 'image/jpeg';
            }
        }

        if (!qrBuffer || qrBuffer.length === 0) {
            return res.status(400).json({
                success: false,
                message: 'Vendor QR code image is required for verification and checkout display'
            });
        }

        const { config, verification } = await configureVendorPaymentUpi({
            vendor,
            vendorUpiId,
            payeeName,
            qrBuffer,
            qrMimeType,
            updatedBy: req.user.id
        });

        await AuditLog.create({
            actorId: req.user.id,
            actorEmail: req.user.email || '',
            role: req.user.role,
            action: verification.matched ? 'VENDOR_UPI_CONFIG_VERIFIED' : 'VENDOR_UPI_CONFIG_MISMATCH_BLOCKED',
            targetType: 'VENDOR_PAYMENT_CONFIG',
            targetId: config._id,
            reason: verification.reason || `Configured UPI ${config.vendorUpiId}`,
            ipAddress: req.ip || '',
            userAgent: req.headers['user-agent'] || '',
            status: verification.matched ? 'SUCCESS' : 'FAILURE'
        }).catch(() => {});

        if (!verification.matched) {
            return res.status(400).json({
                success: false,
                message: `Payment activation blocked: ${verification.reason}`,
                data: config.toSafeClientDTO()
            });
        }

        return res.status(200).json({
            success: true,
            message: 'Vendor UPI payment configuration verified and activated',
            data: config.toSafeClientDTO()
        });
    } catch (error) {
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Get public-safe vendor UPI checkout details for student payment screen
// @route   GET /api/payments/vendor/:vendorId/config
// @access  Private
const getPublicVendorPaymentConfig = async (req, res, next) => {
    try {
        const { vendorId } = req.params;
        if (!mongoose.Types.ObjectId.isValid(vendorId)) {
            return res.status(400).json({ success: false, message: 'Invalid vendor ID' });
        }

        const vendor = await Vendor.findById(vendorId).select('name status isApproved');
        if (!vendor) {
            return res.status(404).json({ success: false, message: 'Vendor shop not found' });
        }

        const config = await VendorPaymentConfig.findOne({ vendorId });
        if (!config) {
            return res.status(200).json({
                success: true,
                data: {
                    vendorId: String(vendor._id),
                    shopName: vendor.name,
                    payeeName: vendor.name,
                    vendorUpiId: '',
                    qrVerificationStatus: 'PENDING',
                    paymentActivationStatus: 'INACTIVE',
                    isPaymentEnabled: false,
                    hasQrImage: false,
                    qrImageUrl: null
                }
            });
        }

        const safeDto = config.toSafeClientDTO();
        // Never leak internal mismatch diagnostics or hashes if blocked
        return res.status(200).json({
            success: true,
            data: {
                vendorId: safeDto.vendorId,
                shopName: safeDto.shopName,
                payeeName: safeDto.payeeName,
                vendorUpiId: safeDto.isPaymentEnabled ? safeDto.vendorUpiId : '',
                qrVerificationStatus: safeDto.qrVerificationStatus,
                paymentActivationStatus: safeDto.paymentActivationStatus,
                isPaymentEnabled: safeDto.isPaymentEnabled,
                hasQrImage: safeDto.isPaymentEnabled && safeDto.hasQrImage,
                qrImageUrl: safeDto.isPaymentEnabled ? safeDto.qrImageUrl : null,
                updatedAt: safeDto.updatedAt
            }
        });
    } catch (error) {
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Serve the exact verified uploaded vendor QR image bytes (unmodified)
// @route   GET /api/payments/vendor/:vendorId/qr
// @access  Public (Image resource for student app & desktop UI)
const getVendorPaymentQrImage = async (req, res, next) => {
    try {
        const { vendorId } = req.params;
        if (!mongoose.Types.ObjectId.isValid(vendorId)) {
            return res.status(400).json({ success: false, message: 'Invalid vendor ID' });
        }

        const config = await VendorPaymentConfig.findOne({ vendorId });
        if (!config || !config.qrImageData || config.paymentActivationStatus !== 'ACTIVE' || config.qrVerificationStatus !== 'VERIFIED') {
            return res.status(404).json({ success: false, message: 'Verified vendor QR image is not available' });
        }

        res.setHeader('Content-Type', config.qrMimeType || 'image/jpeg');
        res.setHeader('Content-Length', config.qrImageData.length);
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        return res.status(200).send(config.qrImageData);
    } catch (error) {
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Initiate genuine vendor-specific UPI payment attempt for an order
// @route   POST /api/payments/upi/initiate
// @access  Private (Student owner of the order)
const initiateUpiPayment = async (req, res, next) => {
    try {
        const { orderId, preferredMethod } = req.body;
        if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
            return res.status(400).json({ success: false, message: 'Valid orderId is required' });
        }

        const order = await Order.findById(orderId);
        if (!order) {
            return res.status(404).json({ success: false, message: 'Order not found' });
        }

        if (order.userId.toString() !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ success: false, message: 'Not authorized to pay for this order' });
        }

        if (!['CREATED', 'PAYMENT_PENDING'].includes(order.status)) {
            return res.status(400).json({
                success: false,
                message: `Order cannot accept payment in current state (${order.status})`
            });
        }

        const alreadyPaid = await Payment.findOne({ orderId: order._id, paymentStatus: 'PAID' });
        if (alreadyPaid) {
            return res.status(400).json({ success: false, message: 'Order has already been paid' });
        }

        const config = await VendorPaymentConfig.findOne({ vendorId: order.vendorId });
        if (!config || config.paymentActivationStatus !== 'ACTIVE' || config.qrVerificationStatus !== 'VERIFIED') {
            return res.status(400).json({
                success: false,
                message: 'This shop has not activated verified UPI payments yet'
            });
        }

        const authoritativeAmount = Number(Number(order.total).toFixed(2));
        if (!Number.isFinite(authoritativeAmount) || authoritativeAmount <= 0) {
            return res.status(400).json({ success: false, message: 'Order amount is invalid for UPI payment' });
        }

        const vendor = await Vendor.findById(order.vendorId).select('name');
        const transactionReference = generateTransactionReference();
        const methodType = preferredMethod === 'UPI_QR' ? 'UPI_QR' : 'UPI_INTENT';
        const now = new Date();
        const expiresAt = new Date(now.getTime() + PAYMENT_ATTEMPT_TTL_MS);

        const upiUri = buildUpiPaymentUri({
            upiId: config.vendorUpiId,
            payeeName: config.payeeName || config.shopName || vendor?.name || 'CampZen Merchant',
            transactionReference,
            note: `CampZen Order ${order.orderNumber}`,
            amount: authoritativeAmount
        });

        // Retire any stale INITIATED attempts on the same order so only latest attempt is active
        await Payment.updateMany(
            { orderId: order._id, paymentStatus: { $in: ['CREATED', 'INITIATED'] } },
            { $set: { paymentStatus: 'EXPIRED' } }
        );

        const payment = await Payment.create({
            orderId: order._id,
            userId: order.userId,
            vendorId: order.vendorId,
            vendorUpiId: config.vendorUpiId,
            gateway: methodType === 'UPI_QR' ? 'upi_qr' : 'upi_intent',
            gatewayPaymentId: transactionReference,
            transactionReference,
            upiUri,
            method: 'UPI',
            paymentMethod: methodType,
            amount: authoritativeAmount,
            currency: 'INR',
            status: 'pending',
            paymentStatus: 'INITIATED',
            initiatedAt: now,
            expiresAt
        });

        return res.status(201).json({
            success: true,
            data: {
                paymentId: payment._id,
                orderId: order._id,
                orderNumber: order.orderNumber,
                vendorId: order.vendorId,
                shopName: config.shopName || vendor?.name || 'CampZen Print Shop',
                payeeName: config.payeeName || config.shopName,
                vendorUpiId: config.vendorUpiId,
                qrImageUrl: `/api/payments/vendor/${order.vendorId}/qr?v=${config.updatedAt ? new Date(config.updatedAt).getTime() : Date.now()}`,
                transactionReference,
                upiUri,
                amount: authoritativeAmount,
                currency: 'INR',
                paymentMethod: payment.paymentMethod,
                paymentStatus: payment.paymentStatus,
                initiatedAt: payment.initiatedAt,
                expiresAt: payment.expiresAt
            }
        });
    } catch (error) {
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Record student return from Google Pay / Android UPI app without ever self-marking PAID
// @route   POST /api/payments/:paymentId/return
// @access  Private (Student owner of payment)
const recordUpiReturn = async (req, res, next) => {
    try {
        const { paymentId } = req.params;
        if (!mongoose.Types.ObjectId.isValid(paymentId)) {
            return res.status(400).json({ success: false, message: 'Invalid payment ID' });
        }

        const payment = await Payment.findById(paymentId);
        if (!payment) {
            return res.status(404).json({ success: false, message: 'Payment record not found' });
        }

        if (payment.userId.toString() !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ success: false, message: 'Not authorized to update this payment' });
        }

        if (payment.paymentStatus === 'PAID') {
            return res.status(200).json({
                success: true,
                message: 'Payment already confirmed',
                data: payment
            });
        }

        const order = await Order.findById(payment.orderId);
        if (!order || ['CANCELLED', 'REJECTED', 'EXPIRED', 'REFUNDED'].includes(order.status)) {
            return res.status(400).json({
                success: false,
                message: `Cannot record payment return for order in state ${order?.status || 'UNKNOWN'}`
            });
        }

        if (payment.expiresAt && Date.now() > new Date(payment.expiresAt).getTime()) {
            payment.paymentStatus = 'EXPIRED';
            payment.returnedAt = new Date();
            await payment.save();
            return res.status(400).json({
                success: false,
                message: 'Payment session expired. Please initiate a fresh UPI payment attempt.'
            });
        }

        const rawOutcome = String(req.body.outcome || 'SUBMITTED').trim().toUpperCase();
        const cleanUtr = typeof req.body.utrReference === 'string'
            ? req.body.utrReference.replace(/[^a-zA-Z0-9\-_]/g, '').slice(0, 48)
            : null;
        const appUsed = typeof req.body.appUsed === 'string' ? req.body.appUsed.slice(0, 40) : 'UPI_APP';
        const now = new Date();

        if (rawOutcome === 'CANCELLED') {
            payment.paymentStatus = 'CANCELLED';
            payment.status = 'failed';
            payment.returnedAt = now;
            payment.failureReason = 'Student cancelled UPI checkout';
        } else if (rawOutcome === 'FAILED') {
            payment.paymentStatus = 'FAILED';
            payment.status = 'failed';
            payment.returnedAt = now;
            payment.failureReason = String(req.body.reason || 'UPI application reported failure').slice(0, 200);
        } else {
            // Even if client claims SUCCESS, without verified bank/PSP API we NEVER mark PAID
            payment.paymentStatus = 'MANUAL_CONFIRMATION_REQUIRED';
            payment.status = 'pending';
            payment.returnedAt = now;
            payment.vendorNotifiedAt = payment.vendorNotifiedAt || now;
            if (cleanUtr) payment.utrReference = cleanUtr;
            payment.failureReason = undefined;
        }

        payment.providerResponse = {
            clientOutcome: rawOutcome,
            appUsed,
            recordedAt: now.toISOString(),
            note: 'Client return captured; awaiting authoritative vendor or PSP verification'
        };

        await payment.save();

        await OrderEvent.create({
            orderId: order._id,
            fromStatus: order.status,
            toStatus: order.status,
            actorId: req.user.id,
            note: payment.paymentStatus === 'MANUAL_CONFIRMATION_REQUIRED'
                ? `UPI payment submitted (${payment.transactionReference})${cleanUtr ? ` • UTR: ${cleanUtr}` : ''} — awaiting vendor confirmation`
                : `UPI attempt updated to ${payment.paymentStatus}`
        }).catch(() => {});

        return res.status(200).json({
            success: true,
            message: payment.paymentStatus === 'MANUAL_CONFIRMATION_REQUIRED'
                ? 'Payment submitted – awaiting shop confirmation'
                : `Payment marked ${payment.paymentStatus}`,
            data: payment
        });
    } catch (error) {
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Retrieve latest payment status for an order
// @route   GET /api/payments/order/:orderId
// @access  Private (Student owner, Shop Vendor/Staff, or Admin)
const getOrderPaymentStatus = async (req, res, next) => {
    try {
        const { orderId } = req.params;
        if (!mongoose.Types.ObjectId.isValid(orderId)) {
            return res.status(400).json({ success: false, message: 'Invalid order ID' });
        }

        const order = await Order.findById(orderId);
        if (!order) {
            return res.status(404).json({ success: false, message: 'Order not found' });
        }

        const isStudentOwner = order.userId.toString() === req.user.id;
        let isAuthorizedVendor = false;
        if (!isStudentOwner && ['vendor_owner', 'vendor_staff', 'admin'].includes(req.user.role)) {
            if (req.user.role === 'admin') {
                isAuthorizedVendor = true;
            } else {
                const vendor = await Vendor.findOne({
                    _id: order.vendorId,
                    $or: [{ ownerId: req.user.id }, { staffIds: req.user.id }]
                });
                isAuthorizedVendor = Boolean(vendor);
            }
        }

        if (!isStudentOwner && !isAuthorizedVendor) {
            return res.status(403).json({ success: false, message: 'Not authorized to view this order payment' });
        }

        const latestPayment = await Payment.findOne({ orderId: order._id }).sort({ createdAt: -1 });
        if (
            latestPayment &&
            ['CREATED', 'INITIATED'].includes(latestPayment.paymentStatus) &&
            latestPayment.expiresAt &&
            Date.now() > new Date(latestPayment.expiresAt).getTime()
        ) {
            latestPayment.paymentStatus = 'EXPIRED';
            await latestPayment.save();
        }

        return res.status(200).json({
            success: true,
            data: {
                orderId: order._id,
                orderNumber: order.orderNumber,
                orderStatus: order.status,
                pickupCode: order.status === 'PAID' || ['SENT_TO_SHOP', 'ACCEPTED', 'PRINTING', 'FINISHING', 'READY', 'OUT_FOR_DELIVERY', 'COMPLETED'].includes(order.status)
                    ? order.pickupCode || null
                    : null,
                amount: order.total,
                payment: latestPayment || null,
                editWindowEndsAt: order.editWindowEndsAt || null
            }
        });
    } catch (error) {
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Get payment attempts & recent confirmed payments for vendor desktop notifications
// @route   GET /api/payments/vendor/notifications
// @access  Private (vendor_owner, vendor_staff, admin)
const getVendorPaymentNotifications = async (req, res, next) => {
    try {
        const vendor = await findAuthorizedVendorForUser(req.user, req.query.vendorId);
        if (!vendor) {
            return res.status(404).json({ success: false, message: 'Authorized vendor shop not found' });
        }

        const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const records = await Payment.find({
            vendorId: vendor._id,
            paymentStatus: {
                $in: ['INITIATED', 'PENDING_VERIFICATION', 'MANUAL_CONFIRMATION_REQUIRED', 'PAID']
            },
            updatedAt: { $gte: since }
        })
            .sort({ updatedAt: -1 })
            .limit(40)
            .populate({ path: 'orderId', select: 'orderNumber status total fulfillmentType createdAt' })
            .populate({ path: 'userId', select: 'name email phone studentId' })
            .lean();

        const formatted = records
            .filter(r => r.orderId)
            .map(r => ({
                paymentId: String(r._id),
                orderId: String(r.orderId._id),
                orderNumber: r.orderId.orderNumber,
                orderStatus: r.orderId.status,
                studentName: r.userId?.name || 'Student',
                studentUsn: r.userId?.studentId || '',
                amount: r.amount,
                currency: r.currency || 'INR',
                vendorUpiId: r.vendorUpiId || '',
                transactionReference: r.transactionReference || '',
                utrReference: r.utrReference || '',
                paymentMethod: r.paymentMethod || 'UPI_INTENT',
                paymentStatus: r.paymentStatus,
                confirmationMethod: r.confirmationMethod || 'NONE',
                initiatedAt: r.initiatedAt || r.createdAt,
                returnedAt: r.returnedAt || null,
                verifiedAt: r.verifiedAt || r.paidAt || null,
                updatedAt: r.updatedAt
            }));

        const pendingConfirmations = formatted.filter(item =>
            ['INITIATED', 'PENDING_VERIFICATION', 'MANUAL_CONFIRMATION_REQUIRED'].includes(item.paymentStatus) &&
            ['CREATED', 'PAYMENT_PENDING'].includes(item.orderStatus)
        );
        const recentConfirmed = formatted.filter(item => item.paymentStatus === 'PAID');

        return res.status(200).json({
            success: true,
            serverNow: new Date(),
            data: {
                vendorId: String(vendor._id),
                pendingConfirmations,
                recentConfirmed
            }
        });
    } catch (error) {
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Authorised vendor manual payment confirmation after checking bank/UPI app
// @route   POST /api/payments/:paymentId/confirm
// @access  Private (vendor_owner, vendor_staff of same vendor, or admin)
const confirmUpiPayment = async (req, res, next) => {
    try {
        const { paymentId } = req.params;
        if (!mongoose.Types.ObjectId.isValid(paymentId)) {
            return res.status(400).json({ success: false, message: 'Invalid payment ID' });
        }

        const existingPayment = await Payment.findById(paymentId);
        if (!existingPayment) {
            return res.status(404).json({ success: false, message: 'Payment record not found' });
        }

        // Strict cross-vendor isolation enforcement
        if (req.user.role !== 'admin') {
            const ownerShop = await Vendor.findOne({
                _id: existingPayment.vendorId,
                $or: [{ ownerId: req.user.id }, { staffIds: req.user.id }]
            });
            if (!ownerShop) {
                return res.status(403).json({
                    success: false,
                    message: 'Not authorized to confirm payment belonging to another vendor shop'
                });
            }
        }

        const order = await Order.findById(existingPayment.orderId);
        if (!order) {
            return res.status(404).json({ success: false, message: 'Associated order not found' });
        }

        if (['CANCELLED', 'REJECTED', 'EXPIRED', 'REFUNDED'].includes(order.status)) {
            return res.status(400).json({
                success: false,
                message: `Cannot confirm payment for an order that is ${order.status}`
            });
        }

        if (existingPayment.paymentStatus === 'PAID') {
            return res.status(200).json({
                success: true,
                alreadyConfirmed: true,
                message: 'Payment already confirmed',
                data: {
                    payment: existingPayment,
                    order
                }
            });
        }

        const otherPaid = await Payment.findOne({
            orderId: existingPayment.orderId,
            paymentStatus: 'PAID',
            _id: { $ne: existingPayment._id }
        });
        if (otherPaid) {
            return res.status(409).json({
                success: false,
                message: 'Another payment has already settled this order'
            });
        }

        const now = new Date();
        const confirmationMethod = req.user.role === 'admin' ? 'MANUAL_ADMIN' : 'MANUAL_VENDOR';
        const optionalUtr = typeof req.body?.utrReference === 'string' && req.body.utrReference.trim()
            ? req.body.utrReference.replace(/[^a-zA-Z0-9\-_]/g, '').slice(0, 48)
            : existingPayment.utrReference;

        const payment = await Payment.findOneAndUpdate(
            { _id: existingPayment._id, paymentStatus: { $ne: 'PAID' } },
            {
                $set: {
                    paymentStatus: 'PAID',
                    status: 'successful',
                    paidAt: now,
                    verifiedAt: now,
                    confirmedBy: req.user.id,
                    confirmationMethod,
                    ...(optionalUtr ? { utrReference: optionalUtr } : {}),
                    failureReason: undefined
                }
            },
            { returnDocument: 'after' }
        );

        if (!payment) {
            const settled = await Payment.findById(existingPayment._id);
            return res.status(200).json({
                success: true,
                alreadyConfirmed: true,
                message: 'Payment already confirmed',
                data: { payment: settled, order }
            });
        }

        const settledOrder = await finalizePaidOrder({
            payment,
            actorId: req.user.id,
            confirmationMethod,
            note: `Payment confirmed (${confirmationMethod}) by ${req.user.name || req.user.email} • Ref: ${payment.transactionReference}`
        });

        await AuditLog.create({
            actorId: req.user.id,
            actorEmail: req.user.email || '',
            role: req.user.role,
            action: 'PAYMENT_MANUAL_CONFIRMED',
            targetType: 'PAYMENT',
            targetId: payment._id,
            reason: `Confirmed ₹${payment.amount} for order ${order.orderNumber} (${payment.transactionReference})`,
            ipAddress: req.ip || '',
            userAgent: req.headers['user-agent'] || '',
            status: 'SUCCESS'
        }).catch(() => {});

        return res.status(200).json({
            success: true,
            alreadyConfirmed: false,
            message: 'Payment confirmed',
            data: {
                payment,
                order: settledOrder
            }
        });
    } catch (error) {
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Create a payment intent (Legacy simulated test intent - preserved for existing automated tests)
// @route   POST /api/payments/mock-intent
// @access  Private
const createMockIntent = async (req, res, next) => {
    try {
        const { orderId } = req.body;

        const order = await Order.findById(orderId);
        if (!order || order.status !== 'PAYMENT_PENDING') {
            return res.status(400).json({ success: false, message: 'Invalid order or order not pending payment' });
        }

        const tr = `mock_pay_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
        const payment = await Payment.create({
            orderId: order._id,
            userId: req.user.id,
            vendorId: order.vendorId,
            gateway: 'mock',
            gatewayPaymentId: tr,
            transactionReference: tr,
            paymentMethod: 'MOCK',
            amount: order.total,
            status: 'pending',
            paymentStatus: 'CREATED'
        });

        res.status(201).json({ success: true, data: payment });
    } catch (error) {
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Handle payment gateway / PSP verification webhook
// @route   POST /api/payments/webhook
// @access  Public (Requires cryptographic signature or webhook secret when configured)
const paymentWebhook = async (req, res, next) => {
    try {
        const { gatewayPaymentId, status, method, utrReference } = req.body;

        const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET || process.env.WEBHOOK_SECRET;
        if (webhookSecret) {
            const signature = req.headers['x-razorpay-signature'] || req.headers['x-campzen-webhook-secret'] || req.headers['x-kami-webhook-secret'];
            if (!signature) {
                return res.status(401).json({ success: false, message: 'Unauthorized: Webhook signature is required' });
            }
            if (req.headers['x-razorpay-signature']) {
                const rawPayload = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
                const expectedSignature = crypto.createHmac('sha256', webhookSecret).update(rawPayload).digest('hex');
                if (signature !== expectedSignature) {
                    return res.status(401).json({ success: false, message: 'Unauthorized: Invalid signature' });
                }
            } else if (signature !== webhookSecret) {
                return res.status(401).json({ success: false, message: 'Unauthorized: Invalid webhook secret' });
            }
        }

        if (status === 'successful') {
            const now = new Date();
            const payment = await Payment.findOneAndUpdate(
                { gatewayPaymentId, status: { $ne: 'successful' } },
                {
                    $set: {
                        status: 'successful',
                        paymentStatus: 'PAID',
                        method: method || 'UPI',
                        paidAt: now,
                        verifiedAt: now,
                        confirmationMethod: 'PSP_WEBHOOK',
                        ...(utrReference ? { utrReference: String(utrReference).slice(0, 48) } : {})
                    }
                },
                { returnDocument: 'after' }
            );

            if (!payment) {
                const existing = await Payment.findOne({ gatewayPaymentId });
                if (!existing) return res.status(404).json({ success: false, message: 'Payment not found' });
                return res.status(200).json({ success: true, message: 'Webhook already processed' });
            }

            await finalizePaidOrder({
                payment,
                actorId: payment.userId,
                confirmationMethod: payment.gateway,
                note: `Payment confirmed via ${payment.gateway}`
            });

            return res.status(200).json({ success: true, message: 'Webhook processed' });
        } else {
            const payment = await Payment.findOneAndUpdate(
                { gatewayPaymentId },
                {
                    $set: {
                        status: 'failed',
                        paymentStatus: 'FAILED',
                        failureReason: 'Gateway reported failure'
                    }
                },
                { returnDocument: 'after' }
            );

            if (!payment) {
                return res.status(404).json({ success: false, message: 'Payment not found' });
            }

            return res.status(200).json({ success: true, message: 'Webhook processed' });
        }
    } catch (error) {
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

module.exports = {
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
};
