const mongoose = require('mongoose');

const paymentSchema = new mongoose.Schema({
    orderId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Order',
        required: true,
        index: true
    },
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true,
        index: true
    },
    vendorId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Vendor',
        index: true
    },
    vendorUpiId: {
        type: String,
        trim: true,
        lowercase: true
    },
    gateway: {
        type: String,
        enum: ['razorpay', 'stripe', 'wallet', 'cash', 'mock', 'upi_intent', 'upi_qr'],
        default: 'upi_intent'
    },
    gatewayPaymentId: {
        type: String
    },
    transactionReference: {
        type: String,
        trim: true
    },
    upiUri: {
        type: String
    },
    method: {
        type: String
    },
    paymentMethod: {
        type: String,
        enum: ['UPI_INTENT', 'UPI_QR', 'UPI', 'CARD', 'RAZORPAY', 'MOCK', 'OTHER'],
        default: 'UPI_INTENT'
    },
    amount: {
        type: Number,
        required: true
    },
    currency: {
        type: String,
        default: 'INR'
    },
    status: {
        type: String,
        enum: ['pending', 'successful', 'failed', 'refunded'],
        default: 'pending'
    },
    paymentStatus: {
        type: String,
        enum: [
            'CREATED',
            'INITIATED',
            'PENDING_VERIFICATION',
            'PAID',
            'FAILED',
            'CANCELLED',
            'EXPIRED',
            'MANUAL_CONFIRMATION_REQUIRED'
        ],
        default: 'CREATED',
        index: true
    },
    providerResponse: {
        type: mongoose.Schema.Types.Mixed,
        default: null
    },
    utrReference: {
        type: String,
        trim: true,
        maxlength: 64,
        default: null
    },
    initiatedAt: {
        type: Date
    },
    returnedAt: {
        type: Date
    },
    verifiedAt: {
        type: Date
    },
    confirmedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null
    },
    confirmationMethod: {
        type: String,
        enum: ['NONE', 'MANUAL_VENDOR', 'MANUAL_ADMIN', 'PSP_WEBHOOK'],
        default: 'NONE'
    },
    expiresAt: {
        type: Date
    },
    vendorNotifiedAt: {
        type: Date,
        default: null
    },
    failureReason: {
        type: String
    },
    paidAt: {
        type: Date
    }
}, {
    timestamps: true
});

paymentSchema.index({ gatewayPaymentId: 1 }, { unique: true, sparse: true });
paymentSchema.index({ transactionReference: 1 }, { unique: true, sparse: true });
paymentSchema.index(
    { orderId: 1, paymentStatus: 1 },
    { unique: true, partialFilterExpression: { paymentStatus: 'PAID' } }
);

module.exports = mongoose.model('Payment', paymentSchema);
