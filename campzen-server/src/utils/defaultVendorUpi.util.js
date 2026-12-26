const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Vendor = require('../models/vendor.model');
const VendorPaymentConfig = require('../models/vendorPaymentConfig.model');
const { verifyVendorQrMatch } = require('./upiQr.util');

const DEFAULT_QR_PATH = path.resolve(__dirname, '../../assets/verified_vendor_qr.jpg');

/**
 * Configure a specific vendor's UPI ID and verified QR image idempotently.
 */
async function configureVendorPaymentUpi({
    vendor,
    vendorUpiId,
    payeeName,
    qrBuffer,
    qrMimeType = 'image/jpeg',
    updatedBy = null
}) {
    if (!vendor || !vendor._id) {
        throw new Error('Valid Vendor document is required');
    }

    const cleanUpi = String(vendorUpiId || '').trim().toLowerCase();
    const cleanPayee = String(payeeName || vendor.name || 'CampZen Merchant').trim();
    const verification = await verifyVendorQrMatch(cleanUpi, qrBuffer);
    const qrSha256 = crypto.createHash('sha256').update(qrBuffer).digest('hex');

    const updatePayload = {
        vendorId: vendor._id,
        shopName: vendor.name,
        payeeName: verification.decodedPayeeName || cleanPayee,
        vendorUpiId: cleanUpi,
        qrImageData: qrBuffer,
        qrMimeType,
        qrSha256,
        decodedQrPayload: verification.decodedQrPayload || '',
        decodedQrUpiId: verification.decodedQrUpiId || '',
        qrVerificationStatus: verification.qrVerificationStatus,
        qrMismatchReason: verification.reason || null,
        paymentActivationStatus: verification.matched ? 'ACTIVE' : 'BLOCKED',
        ...(updatedBy ? { updatedBy } : {})
    };

    const config = await VendorPaymentConfig.findOneAndUpdate(
        { vendorId: vendor._id },
        { $set: updatePayload },
        { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    return { config, verification };
}

/**
 * On non-test startup, ensure the primary active CampZen vendor has verified UPI config seeded
 * using the approved vendor asset if no VendorPaymentConfig exists yet.
 */
async function ensurePrimaryVendorUpiConfigured() {
    if (!fs.existsSync(DEFAULT_QR_PATH)) {
        return { skipped: true, reason: 'Default QR asset missing' };
    }

    const existingCount = await VendorPaymentConfig.countDocuments({});
    if (existingCount > 0) {
        return { skipped: true, reason: 'VendorPaymentConfig already populated', existingCount };
    }

    const primaryVendor = await Vendor.findOne({ status: 'active' }).sort({ createdAt: 1 });
    if (!primaryVendor) {
        return { skipped: true, reason: 'No active vendor found to configure' };
    }

    const qrBuffer = fs.readFileSync(DEFAULT_QR_PATH);
    const { config, verification } = await configureVendorPaymentUpi({
        vendor: primaryVendor,
        vendorUpiId: 'sharmachetan7816@okhdfcbank',
        payeeName: 'Chetan Sharma',
        qrBuffer,
        qrMimeType: 'image/jpeg',
        updatedBy: primaryVendor.ownerId
    });

    console.log(
        `[UPI Config] Seeded primary vendor "${primaryVendor.name}" (${config.vendorUpiId}) -> ${verification.qrVerificationStatus} (${config.paymentActivationStatus})`
    );
    return { skipped: false, config, verification };
}

module.exports = {
    DEFAULT_QR_PATH,
    configureVendorPaymentUpi,
    ensurePrimaryVendorUpiConfigured
};
