const mongoose = require('mongoose');

const vendorPaymentConfigSchema = new mongoose.Schema({
    vendorId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Vendor',
        required: true,
        unique: true,
        index: true
    },
    shopName: {
        type: String,
        required: true,
        trim: true
    },
    payeeName: {
        type: String,
        required: true,
        trim: true
    },
    vendorUpiId: {
        type: String,
        required: true,
        trim: true,
        lowercase: true
    },
    qrImageData: {
        type: Buffer,
        required: true
    },
    qrMimeType: {
        type: String,
        enum: ['image/jpeg', 'image/png', 'image/webp'],
        default: 'image/jpeg'
    },
    qrSha256: {
        type: String,
        required: true
    },
    decodedQrPayload: {
        type: String,
        default: ''
    },
    decodedQrUpiId: {
        type: String,
        default: ''
    },
    qrVerificationStatus: {
        type: String,
        enum: ['PENDING', 'VERIFIED', 'MISMATCH', 'UNREADABLE'],
        default: 'PENDING'
    },
    qrMismatchReason: {
        type: String,
        default: null
    },
    paymentActivationStatus: {
        type: String,
        enum: ['INACTIVE', 'ACTIVE', 'BLOCKED'],
        default: 'INACTIVE',
        index: true
    },
    updatedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User'
    }
}, {
    timestamps: true
});

vendorPaymentConfigSchema.methods.toSafeClientDTO = function () {
    return {
        vendorId: String(this.vendorId),
        shopName: this.shopName,
        payeeName: this.payeeName,
        vendorUpiId: this.vendorUpiId,
        qrMimeType: this.qrMimeType,
        qrSha256: this.qrSha256,
        qrVerificationStatus: this.qrVerificationStatus,
        qrMismatchReason: this.qrMismatchReason,
        paymentActivationStatus: this.paymentActivationStatus,
        isPaymentEnabled:
            this.paymentActivationStatus === 'ACTIVE' &&
            this.qrVerificationStatus === 'VERIFIED' &&
            Boolean(this.qrImageData && this.qrImageData.length > 0),
        hasQrImage: Boolean(this.qrImageData && this.qrImageData.length > 0),
        qrImageUrl: `/api/payments/vendor/${this.vendorId}/qr?v=${this.updatedAt ? new Date(this.updatedAt).getTime() : Date.now()}`,
        updatedAt: this.updatedAt
    };
};

module.exports = mongoose.model('VendorPaymentConfig', vendorPaymentConfigSchema);
