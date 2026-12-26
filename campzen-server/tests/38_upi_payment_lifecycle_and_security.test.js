const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const request = require('supertest');
const { PDFDocument } = require('pdf-lib');

const app = require('../src/app');
const { connectTestDB, clearTestDB, closeTestDB, createTestUser } = require('./helpers/test-db');
const College = require('../src/models/college.model');
const Vendor = require('../src/models/vendor.model');
const VendorPaymentConfig = require('../src/models/vendorPaymentConfig.model');
const Document = require('../src/models/document.model');
const Order = require('../src/models/order.model');
const PrintJob = require('../src/models/printJob.model');
const Payment = require('../src/models/payment.model');
const RateCard = require('../src/models/rateCard.model');
const { verifyVendorQrMatch, parseUpiUri } = require('../src/utils/upiQr.util');
const { DEFAULT_QR_PATH } = require('../src/utils/defaultVendorUpi.util');

const UPLOADS_DIR = path.join(__dirname, '../uploads');

async function seedCollegeVendorStudentOrder() {
    const college = await College.create({
        name: 'MIT Mysuru',
        location: 'Belawadi',
        city: 'Mysuru',
        state: 'Karnataka'
    });

    const { user: vendorOwner, token: vendorToken } = await createTestUser({
        role: 'vendor_owner',
        name: 'Chetan Sharma',
        email: `vendor_${Date.now()}_${Math.random()}@wecove.in`
    });
    const vendor = await Vendor.create({
        name: 'MIT Campus Print Hub',
        ownerId: vendorOwner._id,
        collegeId: college._id,
        address: { line1: 'Block A Ground Floor' },
        operatingHours: { open: '00:00', close: '23:59', daysOpen: [0, 1, 2, 3, 4, 5, 6] },
        businessHours: {
            monday: { open: '00:00', close: '23:59', isOpen: true },
            tuesday: { open: '00:00', close: '23:59', isOpen: true },
            wednesday: { open: '00:00', close: '23:59', isOpen: true },
            thursday: { open: '00:00', close: '23:59', isOpen: true },
            friday: { open: '00:00', close: '23:59', isOpen: true },
            saturday: { open: '00:00', close: '23:59', isOpen: true },
            sunday: { open: '00:00', close: '23:59', isOpen: true }
        },
        status: 'active',
        isApproved: true
    });

    await RateCard.create({
        vendorId: vendor._id,
        paperSize: 'A4',
        paperType: '70gsm',
        colorMode: 'B&W',
        sides: 'single',
        pricePerPage: 2
    });

    const { user: otherVendorOwner, token: otherVendorToken } = await createTestUser({
        role: 'vendor_owner',
        name: 'Other Vendor',
        email: `other_vendor_${Date.now()}_${Math.random()}@wecove.in`
    });
    const otherVendor = await Vendor.create({
        name: 'Other Shop',
        ownerId: otherVendorOwner._id,
        collegeId: college._id,
        address: { line1: 'Block B' },
        status: 'active',
        isApproved: true
    });

    const { user: student, token: studentToken } = await createTestUser({
        role: 'student',
        name: 'Aarav Rao',
        email: `student_${Date.now()}_${Math.random()}@test.edu`,
        collegeId: college._id
    });
    const { user: otherStudent, token: otherStudentToken } = await createTestUser({
        role: 'student',
        name: 'Other Student',
        email: `other_student_${Date.now()}_${Math.random()}@test.edu`,
        collegeId: college._id
    });

    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    const pdfDoc = await PDFDocument.create();
    const p = pdfDoc.addPage([595, 842]);
    p.drawText('CampZen UPI Print Test Document', { x: 50, y: 780, size: 16 });
    const pdfBytes = await pdfDoc.save();
    const fileName = `upi_test_${Date.now()}_${Math.random().toString(36).slice(2)}.pdf`;
    const filePath = path.join(UPLOADS_DIR, fileName);
    fs.writeFileSync(filePath, pdfBytes);

    const doc = await Document.create({
        userId: student._id,
        originalFilename: 'LabManual.pdf',
        mimeType: 'application/pdf',
        fileSize: pdfBytes.length,
        pageCount: 2,
        fileData: Buffer.from(pdfBytes),
        storageKeyOriginal: fileName,
        processingStatus: 'completed'
    });

    const orderRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${studentToken}`)
        .send({
            documentId: doc._id,
            vendorId: vendor._id,
            fulfillmentType: 'pickup',
            printSettings: {
                copies: 1,
                sides: 'single',
                colorMode: 'B&W',
                paperSize: 'A4',
                paperType: '70gsm',
                pageRange: 'all'
            }
        });

    assert.equal(orderRes.status, 201, `Order create failed: ${JSON.stringify(orderRes.body)}`);
    const order = orderRes.body.data.order;

    return {
        college,
        vendor,
        vendorToken,
        otherVendor,
        otherVendorToken,
        student,
        studentToken,
        otherStudent,
        otherStudentToken,
        order,
        filePath
    };
}

test.before(async () => {
    await connectTestDB();
});

test.beforeEach(async () => {
    await clearTestDB();
});

test.after(async () => {
    await clearTestDB();
    await closeTestDB();
});

test('UPI-01: Supplied official QR image decodes cleanly and matches sharmachetan7816@okhdfcbank', async () => {
    assert.ok(fs.existsSync(DEFAULT_QR_PATH), 'Official verified_vendor_qr.jpg must exist');
    const qrBuffer = fs.readFileSync(DEFAULT_QR_PATH);
    const verification = await verifyVendorQrMatch('sharmachetan7816@okhdfcbank', qrBuffer);

    assert.equal(verification.matched, true);
    assert.equal(verification.qrVerificationStatus, 'VERIFIED');
    assert.equal(verification.decodedQrUpiId, 'sharmachetan7816@okhdfcbank');
    assert.equal(verification.decodedPayeeName, 'Chetan Sharma');
});

test('UPI-02: Mismatched UPI ID vs QR image is flagged, blocked from activation, and refused during initiate', async () => {
    const env = await seedCollegeVendorStudentOrder();
    try {
        const resMismatch = await request(app)
            .put('/api/payments/vendor-config')
            .set('Authorization', `Bearer ${env.vendorToken}`)
            .field('vendorUpiId', 'wrongshop@okicici')
            .field('payeeName', 'Wrong Shop')
            .attach('qrImage', DEFAULT_QR_PATH);

        assert.equal(resMismatch.status, 400);
        assert.equal(resMismatch.body.success, false);
        assert.equal(resMismatch.body.data.qrVerificationStatus, 'MISMATCH');
        assert.equal(resMismatch.body.data.paymentActivationStatus, 'BLOCKED');
        assert.equal(resMismatch.body.data.isPaymentEnabled, false);

        // QR image endpoint must stay locked when verification failed
        const qrFetch = await request(app).get(`/api/payments/vendor/${env.vendor._id}/qr`);
        assert.equal(qrFetch.status, 404);

        // Initiating student payment against blocked vendor must fail
        const initRes = await request(app)
            .post('/api/payments/upi/initiate')
            .set('Authorization', `Bearer ${env.studentToken}`)
            .send({ orderId: env.order._id });
        assert.equal(initRes.status, 400);
    } finally {
        fs.rmSync(env.filePath, { force: true });
    }
});

test('UPI-03: Full vendor QR setup serves verbatim unmodified image, generates safe UPI URI, and blocks amount tampering & cross-user attacks', async () => {
    const env = await seedCollegeVendorStudentOrder();
    try {
        const originalBytes = fs.readFileSync(DEFAULT_QR_PATH);
        const expectedSha = crypto.createHash('sha256').update(originalBytes).digest('hex');

        const cfgRes = await request(app)
            .put('/api/payments/vendor-config')
            .set('Authorization', `Bearer ${env.vendorToken}`)
            .field('vendorUpiId', 'sharmachetan7816@okhdfcbank')
            .field('payeeName', 'Chetan Sharma')
            .attach('qrImage', DEFAULT_QR_PATH);

        assert.equal(cfgRes.status, 200);
        assert.equal(cfgRes.body.data.isPaymentEnabled, true);
        assert.equal(cfgRes.body.data.qrVerificationStatus, 'VERIFIED');
        assert.equal(cfgRes.body.data.vendorUpiId, 'sharmachetan7816@okhdfcbank');

        // Public-safe config check
        const pubRes = await request(app)
            .get(`/api/payments/vendor/${env.vendor._id}/config`)
            .set('Authorization', `Bearer ${env.studentToken}`);
        assert.equal(pubRes.status, 200);
        assert.equal(pubRes.body.data.vendorUpiId, 'sharmachetan7816@okhdfcbank');
        assert.equal(pubRes.body.data.isPaymentEnabled, true);

        // Served QR binary must be verbatim identical to uploaded asset
        const qrBinaryRes = await request(app).get(`/api/payments/vendor/${env.vendor._id}/qr`);
        assert.equal(qrBinaryRes.status, 200);
        const servedSha = crypto.createHash('sha256').update(qrBinaryRes.body).digest('hex');
        assert.equal(servedSha, expectedSha, 'Served QR image must not be altered or recompressed');

        // Other student cannot pay this student's order
        const hijackRes = await request(app)
            .post('/api/payments/upi/initiate')
            .set('Authorization', `Bearer ${env.otherStudentToken}`)
            .send({ orderId: env.order._id });
        assert.equal(hijackRes.status, 403);

        // Student attempts to tamper payable amount & UPI ID in request body -> ignored by server
        const init1 = await request(app)
            .post('/api/payments/upi/initiate')
            .set('Authorization', `Bearer ${env.studentToken}`)
            .send({
                orderId: env.order._id,
                amount: 1,
                vendorUpiId: 'attacker@ybl'
            });
        assert.equal(init1.status, 201);
        assert.equal(init1.body.data.amount, env.order.total);
        assert.equal(init1.body.data.vendorUpiId, 'sharmachetan7816@okhdfcbank');
        assert.equal(init1.body.data.paymentStatus, 'INITIATED');

        const parsedUri = parseUpiUri(init1.body.data.upiUri);
        assert.ok(parsedUri);
        assert.equal(parsedUri.pa, 'sharmachetan7816@okhdfcbank');
        assert.equal(parsedUri.pn, 'Chetan Sharma');
        assert.equal(parsedUri.cu, 'INR');
        assert.equal(Number(parsedUri.am), env.order.total);
        assert.equal(parsedUri.tr, init1.body.data.transactionReference);

        // Retrying initiate creates a distinct unique tr reference
        const init2 = await request(app)
            .post('/api/payments/upi/initiate')
            .set('Authorization', `Bearer ${env.studentToken}`)
            .send({ orderId: env.order._id });
        assert.equal(init2.status, 201);
        assert.notEqual(init2.body.data.transactionReference, init1.body.data.transactionReference);

        const paymentId = init2.body.data.paymentId;

        // Even if client claims SUCCESS on return from Google Pay, backend NEVER auto-marks PAID
        const retRes = await request(app)
            .post(`/api/payments/${paymentId}/return`)
            .set('Authorization', `Bearer ${env.studentToken}`)
            .send({
                outcome: 'SUCCESS_UNVERIFIED',
                utrReference: '435899112233',
                appUsed: 'com.google.android.apps.nbu.paisa.user'
            });
        assert.equal(retRes.status, 200);
        assert.equal(retRes.body.data.paymentStatus, 'MANUAL_CONFIRMATION_REQUIRED');

        const orderStillUnpaid = await Order.findById(env.order._id);
        assert.equal(orderStillUnpaid.status, 'PAYMENT_PENDING');

        // Print Agent MUST NOT receive unpaid / awaiting-confirmation order
        const agentBeforeConfirm = await request(app)
            .get('/api/vendors/agent/pending-jobs')
            .set('Authorization', `Bearer ${env.vendorToken}`);
        assert.equal(agentBeforeConfirm.status, 200);
        assert.equal(agentBeforeConfirm.body.jobs.length, 0, 'Unconfirmed payment must NEVER enter print spooler queue');

        // Student cannot confirm their own payment
        const studentConfirmAttempt = await request(app)
            .post(`/api/payments/${paymentId}/confirm`)
            .set('Authorization', `Bearer ${env.studentToken}`)
            .send({});
        assert.equal(studentConfirmAttempt.status, 403);

        // Another vendor cannot confirm another shop's payment
        const crossVendorConfirm = await request(app)
            .post(`/api/payments/${paymentId}/confirm`)
            .set('Authorization', `Bearer ${env.otherVendorToken}`)
            .send({});
        assert.equal(crossVendorConfirm.status, 403);

        // Real vendor sees pending confirmation notification
        const notifRes = await request(app)
            .get('/api/payments/vendor/notifications')
            .set('Authorization', `Bearer ${env.vendorToken}`);
        assert.equal(notifRes.status, 200);
        assert.equal(notifRes.body.data.pendingConfirmations.length, 1);
        assert.equal(notifRes.body.data.pendingConfirmations[0].utrReference, '435899112233');

        // Authorized vendor confirms payment received
        const confirmRes = await request(app)
            .post(`/api/payments/${paymentId}/confirm`)
            .set('Authorization', `Bearer ${env.vendorToken}`)
            .send({});
        assert.equal(confirmRes.status, 200);
        assert.equal(confirmRes.body.alreadyConfirmed, false);
        assert.equal(confirmRes.body.data.payment.paymentStatus, 'PAID');
        assert.equal(confirmRes.body.data.payment.confirmationMethod, 'MANUAL_VENDOR');
        assert.equal(confirmRes.body.data.order.status, 'PAID');
        assert.ok(confirmRes.body.data.order.pickupCode);

        // Duplicate confirm request is safely idempotent
        const confirmDup = await request(app)
            .post(`/api/payments/${paymentId}/confirm`)
            .set('Authorization', `Bearer ${env.vendorToken}`)
            .send({});
        assert.equal(confirmDup.status, 200);
        assert.equal(confirmDup.body.alreadyConfirmed, true);

        // Print Agent respects active 30s edit window immediately after confirmation
        const agentDuringEdit = await request(app)
            .get('/api/vendors/agent/pending-jobs')
            .set('Authorization', `Bearer ${env.vendorToken}`);
        assert.equal(agentDuringEdit.body.jobs.length, 0, 'Job must wait for 30s editing window after PAID');

        // Once 30s edit window elapses, Print Agent immediately picks up the job
        await Order.findByIdAndUpdate(env.order._id, {
            $set: { editWindowEndsAt: new Date(Date.now() - 1000) }
        });
        const agentReady = await request(app)
            .get('/api/vendors/agent/pending-jobs')
            .set('Authorization', `Bearer ${env.vendorToken}`);
        assert.equal(agentReady.body.jobs.length, 1);
        assert.equal(String(agentReady.body.jobs[0].orderId), String(env.order._id));
    } finally {
        fs.rmSync(env.filePath, { force: true });
    }
});

test('UPI-04: Cancelled orders cannot have UPI payments confirmed', async () => {
    const env = await seedCollegeVendorStudentOrder();
    try {
        await request(app)
            .put('/api/payments/vendor-config')
            .set('Authorization', `Bearer ${env.vendorToken}`)
            .field('vendorUpiId', 'sharmachetan7816@okhdfcbank')
            .field('payeeName', 'Chetan Sharma')
            .attach('qrImage', DEFAULT_QR_PATH);

        const initRes = await request(app)
            .post('/api/payments/upi/initiate')
            .set('Authorization', `Bearer ${env.studentToken}`)
            .send({ orderId: env.order._id });
        const paymentId = initRes.body.data.paymentId;

        await Order.findByIdAndUpdate(env.order._id, { $set: { status: 'CANCELLED' } });

        const confirmRes = await request(app)
            .post(`/api/payments/${paymentId}/confirm`)
            .set('Authorization', `Bearer ${env.vendorToken}`)
            .send({});
        assert.equal(confirmRes.status, 400);
        assert.match(confirmRes.body.message, /CANCELLED/i);
    } finally {
        fs.rmSync(env.filePath, { force: true });
    }
});
