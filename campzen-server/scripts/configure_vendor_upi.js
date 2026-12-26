require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const connectDB = require('../src/config/db');
const Vendor = require('../src/models/vendor.model');
const { DEFAULT_QR_PATH, configureVendorPaymentUpi } = require('../src/utils/defaultVendorUpi.util');

async function main() {
    const upiId = (process.env.VENDOR_UPI_ID || 'sharmachetan7816@okhdfcbank').trim().toLowerCase();
    const payeeName = (process.env.VENDOR_PAYEE_NAME || 'Chetan Sharma').trim();
    const qrPath = process.env.VENDOR_QR_PATH ? path.resolve(process.env.VENDOR_QR_PATH) : DEFAULT_QR_PATH;

    if (!fs.existsSync(qrPath)) {
        throw new Error(`QR image not found at ${qrPath}`);
    }

    const qrBuffer = fs.readFileSync(qrPath);
    await connectDB();

    const vendors = await Vendor.find({ status: 'active' }).sort({ createdAt: 1 });
    if (vendors.length === 0) {
        console.log('No active vendors found.');
        await mongoose.connection.close();
        return;
    }

    const targetVendorId = process.env.VENDOR_ID;
    const targetVendors = targetVendorId
        ? vendors.filter(v => String(v._id) === targetVendorId)
        : [vendors[0]];

    for (const v of targetVendors) {
        const { config, verification } = await configureVendorPaymentUpi({
            vendor: v,
            vendorUpiId: upiId,
            payeeName,
            qrBuffer,
            qrMimeType: qrPath.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg',
            updatedBy: v.ownerId
        });
        console.log(`Configured vendor ${v.name} (${v._id}): status=${verification.qrVerificationStatus}, activation=${config.paymentActivationStatus}, upi=${config.vendorUpiId}`);
    }

    await mongoose.connection.close();
}

main().catch(async (err) => {
    console.error('Error configuring vendor UPI:', err);
    await mongoose.connection.close().catch(() => {});
    process.exit(1);
});
