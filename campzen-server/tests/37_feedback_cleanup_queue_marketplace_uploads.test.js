const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const sharp = require('sharp');
const { PDFDocument } = require('pdf-lib');

const { connectTestDB, clearTestDB, closeTestDB } = require('./helpers/test-db');
const app = require('../src/app');
const User = require('../src/models/user.model');
const Vendor = require('../src/models/vendor.model');
const College = require('../src/models/college.model');
const Document = require('../src/models/document.model');
const Order = require('../src/models/order.model');
const PrintJob = require('../src/models/printJob.model');
const Feedback = require('../src/models/feedback.model');
const RateCard = require('../src/models/rateCard.model');
const printConfig = require('../src/config/printConfig');
const { getStorageMetrics, reconcilePendingCleanups } = require('../src/services/documentCleanup.service');

let mongoServer;

async function buildSamplePdfBytes(pagesCount = 2) {
    const doc = await PDFDocument.create();
    for (let i = 0; i < pagesCount; i++) {
        const p = doc.addPage([595, 842]);
        p.drawText(`CampZen Test Page ${i + 1}`, { x: 50, y: 780, size: 16 });
    }
    return Buffer.from(await doc.save());
}

async function seedTestWorld() {
    const college = await College.create({
        name: 'CampZen Institute of Technology',
        location: 'Main University Road, Mysuru',
        city: 'Mysuru',
        state: 'Karnataka'
    });

    const studentA = await User.create({
        name: 'Student Alpha',
        email: 'student.a@test.edu',
        phone: '9000000001',
        password: 'Password123!',
        role: 'student',
        collegeId: college._id,
        isVerified: true
    });
    const studentB = await User.create({
        name: 'Student Beta',
        email: 'student.b@test.edu',
        phone: '9000000002',
        password: 'Password123!',
        role: 'student',
        collegeId: college._id,
        isVerified: true
    });
    const ownerA = await User.create({
        name: 'Vendor Owner A',
        email: 'owner.a@test.edu',
        phone: '9000000003',
        password: 'Password123!',
        role: 'vendor_owner',
        collegeId: college._id,
        isVerified: true
    });
    const ownerB = await User.create({
        name: 'Vendor Owner B',
        email: 'owner.b@test.edu',
        phone: '9000000004',
        password: 'Password123!',
        role: 'vendor_owner',
        collegeId: college._id,
        isVerified: true
    });

    const fullDay = { open: '00:00', close: '23:59', isOpen: true };
    const businessHours24 = {
        monday: fullDay, tuesday: fullDay, wednesday: fullDay, thursday: fullDay,
        friday: fullDay, saturday: fullDay, sunday: fullDay
    };

    const vendorA = await Vendor.create({
        name: "Sharma's N Sons Xerox",
        ownerId: ownerA._id,
        collegeId: college._id,
        contactPhone: '9000000003',
        source: 'CAMPZEN',
        status: 'active',
        isApproved: true,
        printAgentOnline: true,
        lastAgentHeartbeat: new Date(),
        operatingHours: { open: '00:00', close: '23:59', daysOpen: [0, 1, 2, 3, 4, 5, 6] },
        businessHours: businessHours24,
        address: { line1: 'Main Block', city: 'Mysuru' },
        location: { type: 'Point', coordinates: [76.6394, 12.2958] },
        capabilities: { colorPrinting: true, duplexPrinting: true, bindingTypes: ['spiral'] }
    });
    const vendorB = await Vendor.create({
        name: 'ABC Xerox Centre',
        ownerId: ownerB._id,
        collegeId: college._id,
        contactPhone: '9000000004',
        source: 'CAMPZEN',
        status: 'active',
        isApproved: true,
        printAgentOnline: true,
        lastAgentHeartbeat: new Date(),
        operatingHours: { open: '00:00', close: '23:59', daysOpen: [0, 1, 2, 3, 4, 5, 6] },
        businessHours: businessHours24,
        address: { line1: 'East Wing', city: 'Mysuru' },
        location: { type: 'Point', coordinates: [76.6395, 12.2959] },
        capabilities: { colorPrinting: false, duplexPrinting: true }
    });

    await RateCard.create([
        { vendorId: vendorA._id, paperSize: 'A4', paperType: '70gsm', colorMode: 'B&W', sides: 'single', minPages: 1, maxPages: 9999, pricePerPage: 2 },
        { vendorId: vendorA._id, paperSize: 'A4', paperType: '70gsm', colorMode: 'B&W', sides: 'double', minPages: 1, maxPages: 9999, pricePerPage: 1.5 }
    ]);

    const loginUser = async (email) => {
        const res = await request(app).post('/api/auth/login').send({ email, password: 'Password123!' });
        return res.body.token;
    };

    return {
        college,
        studentA,
        studentB,
        vendorA,
        vendorB,
        tokenStudentA: await loginUser('student.a@test.edu'),
        tokenStudentB: await loginUser('student.b@test.edu'),
        tokenOwnerA: await loginUser('owner.a@test.edu'),
        tokenOwnerB: await loginUser('owner.b@test.edu')
    };
}

test.before(async () => {
    mongoServer = await connectTestDB();
});

test.beforeEach(async () => {
    await clearTestDB();
});

test.after(async () => {
    await closeTestDB();
});

async function waitForDocReady(docId) {
    for (let i = 0; i < 30; i++) {
        const doc = await Document.findById(docId);
        if (doc && doc.processingStatus === 'completed') return doc;
        await new Promise(r => setTimeout(r, 150));
    }
    return Document.findById(docId);
}

test('1. Feedback System: strict COMPLETED guard, validation, duplicate protection, ownership & vendor analytics', async () => {
    const env = await seedTestWorld();
    const pdfBuf = await buildSamplePdfBytes(3);
    const up = await request(app)
        .post('/api/documents/upload')
        .set('Authorization', `Bearer ${env.tokenStudentA}`)
        .attach('file', pdfBuf, { filename: 'Feedback_Doc.pdf', contentType: 'application/pdf' });
    assert.equal(up.status, 201);
    const docId = up.body.data._id;
    await waitForDocReady(docId);

    // Create order
    const ordRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${env.tokenStudentA}`)
        .send({
            documentId: docId,
            vendorId: env.vendorA._id.toString(),
            fulfillmentType: 'pickup',
            printSettings: { pageRange: 'all', copies: 1, colorMode: 'B&W', sides: 'single', paperSize: 'A4', paperType: '70gsm' }
        });
    assert.equal(ordRes.status, 201, JSON.stringify(ordRes.body));
    const order = ordRes.body.data.order;

    // Pay & simulate READY with valid 4-digit pickupCode
    await Order.findByIdAndUpdate(order._id, { status: 'READY', paymentStatus: 'PAID', pickupCode: '4821' });
    order.pickupCode = '4821';

    // Reject feedback before COMPLETED (in READY state)
    const earlyFb = await request(app)
        .post('/api/feedback')
        .set('Authorization', `Bearer ${env.tokenStudentA}`)
        .send({ orderId: order._id, rating: 5, comment: 'Too early' });
    assert.equal(earlyFb.status, 400);
    assert.equal(earlyFb.body.code, 'FEEDBACK_ORDER_NOT_COMPLETED');

    // Complete order via vendor pickup OTP
    const pickup = await request(app)
        .post(`/api/orders/${order._id}/pickup`)
        .set('Authorization', `Bearer ${env.tokenOwnerA}`)
        .send({ pickupCode: order.pickupCode });
    assert.equal(pickup.status, 200);

    // Invalid ratings & comment too long
    const badRating = await request(app)
        .post('/api/feedback')
        .set('Authorization', `Bearer ${env.tokenStudentA}`)
        .send({ orderId: order._id, rating: 6 });
    assert.equal(badRating.status, 400);

    const longComment = await request(app)
        .post('/api/feedback')
        .set('Authorization', `Bearer ${env.tokenStudentA}`)
        .send({ orderId: order._id, rating: 4, comment: 'x'.repeat(1005) });
    assert.equal(longComment.status, 400);

    // Student B cannot submit feedback for Student A's order
    const crossStudent = await request(app)
        .post('/api/feedback')
        .set('Authorization', `Bearer ${env.tokenStudentB}`)
        .send({ orderId: order._id, rating: 1, comment: 'Sabotage' });
    assert.equal(crossStudent.status, 403);

    // Student A submits 5-star feedback without comment
    const okNoComment = await request(app)
        .post('/api/feedback')
        .set('Authorization', `Bearer ${env.tokenStudentA}`)
        .send({ orderId: order._id, rating: 5 });
    assert.equal(okNoComment.status, 201);
    assert.equal(okNoComment.body.data.rating, 5);
    assert.equal(okNoComment.body.data.comment, '');

    // Identical network retry succeeds idempotently
    const retrySame = await request(app)
        .post('/api/feedback')
        .set('Authorization', `Bearer ${env.tokenStudentA}`)
        .send({ orderId: order._id, rating: 5, comment: '' });
    assert.equal(retrySame.status, 200);
    assert.equal(retrySame.body.alreadyRecorded, true);

    // Conflicting duplicate rejected with 409
    const dupDiff = await request(app)
        .post('/api/feedback')
        .set('Authorization', `Bearer ${env.tokenStudentA}`)
        .send({ orderId: order._id, rating: 2, comment: 'Changed mind' });
    assert.equal(dupDiff.status, 409);

    // Student B cannot view Student A's feedback
    const stealFb = await request(app)
        .get(`/api/feedback/order/${order._id}`)
        .set('Authorization', `Bearer ${env.tokenStudentB}`);
    assert.equal(stealFb.status, 403);

    // Vendor A analytics sees 5.0 average (1 submission); Vendor B cannot view Vendor A
    const vAStats = await request(app)
        .get('/api/feedback/analytics')
        .set('Authorization', `Bearer ${env.tokenOwnerA}`);
    assert.equal(vAStats.status, 200);
    assert.equal(vAStats.body.data.averageRating, 5);
    assert.equal(vAStats.body.data.totalSubmissions, 1);

    const vBPeek = await request(app)
        .get(`/api/feedback/analytics?vendorId=${env.vendorA._id}`)
        .set('Authorization', `Bearer ${env.tokenOwnerB}`);
    assert.equal(vBPeek.status, 403);
});

test('2. Authoritative Document Cleanup: retains on spooler accept / active dependency / failure, purges only on verified COMPLETED while keeping order history', async () => {
    const env = await seedTestWorld();
    const pdfBuf = await buildSamplePdfBytes(4);
    const up = await request(app)
        .post('/api/documents/upload')
        .set('Authorization', `Bearer ${env.tokenStudentA}`)
        .attach('file', pdfBuf, { filename: 'AutoCleanup.pdf', contentType: 'application/pdf' });
    assert.equal(up.status, 201);
    const docId = up.body.data._id;
    await waitForDocReady(docId);

    // Order 1 and Order 2 both share docId
    const o1Res = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${env.tokenStudentA}`)
        .send({
            documentId: docId,
            vendorId: env.vendorA._id.toString(),
            fulfillmentType: 'pickup',
            printSettings: { pageRange: 'all', copies: 2, colorMode: 'B&W', sides: 'single', paperSize: 'A4', paperType: '70gsm' }
        });
    assert.equal(o1Res.status, 201, JSON.stringify(o1Res.body));
    const o1 = o1Res.body.data.order;

    const o2Res = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${env.tokenStudentA}`)
        .send({
            documentId: docId,
            vendorId: env.vendorA._id.toString(),
            fulfillmentType: 'pickup',
            printSettings: { pageRange: 'all', copies: 1, colorMode: 'B&W', sides: 'single', paperSize: 'A4', paperType: '70gsm' }
        });
    assert.equal(o2Res.status, 201, JSON.stringify(o2Res.body));
    const o2 = o2Res.body.data.order;

    await Order.findByIdAndUpdate(o1._id, { status: 'PAID', paymentStatus: 'PAID', pickupCode: '1111' });
    await Order.findByIdAndUpdate(o2._id, { status: 'PAID', paymentStatus: 'PAID', pickupCode: '2222' });
    o1.pickupCode = '1111';
    o2.pickupCode = '2222';

    const job1 = await PrintJob.findOne({ orderId: o1._id });
    const job2 = await PrintJob.findOne({ orderId: o2._id });

    // Spooler acceptance MUST NOT delete files
    await request(app)
        .post(`/api/vendors/agent/jobs/${job1._id}/status`)
        .set('Authorization', `Bearer ${env.tokenOwnerA}`)
        .send({ status: 'ACCEPTED_BY_SPOOLER', spoolerJobId: 101, printerName: 'Xerox WorkCentre' });

    let docCheck = await Document.findById(docId).select('+fileData');
    assert.equal(docCheck.isDeleted, false);
    assert.ok(docCheck.fileData && docCheck.fileData.length > 0);
    const diskPath = path.resolve(__dirname, '../uploads', docCheck.storageKeyOriginal);
    assert.equal(fs.existsSync(diskPath), true);

    // Job 2 failure retains file
    await request(app)
        .post(`/api/vendors/agent/jobs/${job2._id}/status`)
        .set('Authorization', `Bearer ${env.tokenOwnerA}`)
        .send({ status: 'SUBMISSION_FAILED', errorCode: 'PAPER_JAM' });
    docCheck = await Document.findById(docId).select('+fileData');
    assert.equal(docCheck.isDeleted, false);

    // Completing Order 1 while Order 2 is STILL unfinished must NOT delete shared PDF
    await Order.findByIdAndUpdate(o1._id, { status: 'READY' });
    const p1 = await request(app)
        .post(`/api/orders/${o1._id}/pickup`)
        .set('Authorization', `Bearer ${env.tokenOwnerA}`)
        .send({ pickupCode: o1.pickupCode });
    assert.equal(p1.status, 200, JSON.stringify(p1.body));

    docCheck = await Document.findById(docId).select('+fileData');
    assert.equal(docCheck.isDeleted, false, 'Shared file must survive while Order 2 is incomplete');

    // Recover & physically complete Job 2, then finish & pickup Order 2 -> both orders COMPLETED -> PDF must be purged!
    await request(app)
        .post(`/api/vendors/agent/jobs/${job2._id}/status`)
        .set('Authorization', `Bearer ${env.tokenOwnerA}`)
        .send({ status: 'PHYSICALLY_PRINTED', printerName: 'Xerox WorkCentre' });
    await Order.findByIdAndUpdate(o2._id, { status: 'READY' });
    const p2 = await request(app)
        .post(`/api/orders/${o2._id}/pickup`)
        .set('Authorization', `Bearer ${env.tokenOwnerA}`)
        .send({ pickupCode: o2.pickupCode });
    assert.equal(p2.status, 200, JSON.stringify(p2.body));

    const docAfter = await Document.findById(docId).select('+fileData');
    assert.equal(docAfter.isDeleted, true);
    assert.equal(docAfter.cleanupStatus, 'DELETED');
    assert.equal(docAfter.fileData, undefined, 'Mongo fileData binary Buffer must be unset');
    assert.equal(fs.existsSync(diskPath), false, 'Disk PDF must be deleted');
    assert.equal(docAfter.originalFilename, 'AutoCleanup.pdf', 'Metadata retained for Order History');

    // File download returns 410 Gone after post-print purge, while order detail stays readable
    const dlAfter = await request(app)
        .get(`/api/documents/${docId}/file`)
        .set('Authorization', `Bearer ${env.tokenStudentA}`);
    assert.equal(dlAfter.status, 410);

    const ordHistory = await request(app)
        .get(`/api/orders/${o1._id}`)
        .set('Authorization', `Bearer ${env.tokenStudentA}`);
    assert.equal(ordHistory.status, 200);
    assert.equal((ordHistory.body.order || ordHistory.body.data?.order || ordHistory.body.data).status, 'COMPLETED');

    const storageMetrics = await getStorageMetrics();
    assert.equal(storageMetrics.deletedDocumentsCount, 1);
    assert.equal(storageMetrics.activeDocumentsCount, 0);
});

test('3. Live Shop Queue Counts: accurate unique order counts across statuses regardless of copies/pages', async () => {
    const env = await seedTestWorld();
    const pdfBuf = await buildSamplePdfBytes(12); // >10 pages -> triggers duplex recommendation too
    const up = await request(app)
        .post('/api/documents/upload')
        .set('Authorization', `Bearer ${env.tokenStudentA}`)
        .attach('file', pdfBuf, { filename: 'QueueDoc.pdf', contentType: 'application/pdf' });
    assert.equal(up.status, 201);

    // Poll briefly until background analysis completes & verify smart duplex threshold
    let analyzed = null;
    for (let attempt = 0; attempt < 20; attempt++) {
        analyzed = await Document.findById(up.body.data._id);
        if (analyzed && analyzed.processingStatus === 'completed' && analyzed.analysis?.status === 'completed') break;
        await new Promise(r => setTimeout(r, 150));
    }
    assert.equal(analyzed.pageCount, 12);
    assert.ok(analyzed.analysis.recommendations.some(r => r.type === 'DOUBLE_SIDED'));

    // Initially 0 queue
    let listRes = await request(app)
        .get('/api/vendors?lat=12.2958&lng=76.6394')
        .set('Authorization', `Bearer ${env.tokenStudentA}`);
    let shopA = listRes.body.data.find(v => v._id === env.vendorA._id.toString());
    assert.equal(shopA.activeQueueCount, 0);
    assert.equal(shopA.queueStatus, 'AVAILABLE');
    assert.ok(shopA.queueCalculatedAt);

    // Wait for Student A doc ready & upload a doc for Student B
    await waitForDocReady(up.body.data._id);
    const upB = await request(app)
        .post('/api/documents/upload')
        .set('Authorization', `Bearer ${env.tokenStudentB}`)
        .attach('file', await buildSamplePdfBytes(2), { filename: 'StudentB_Queue.pdf', contentType: 'application/pdf' });
    assert.equal(upB.status, 201);
    await waitForDocReady(upB.body.data._id);

    // Create order 1 (multi-copy) -> mark PAID -> queue should be 1 (NOT 5!)
    const o1Res = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${env.tokenStudentA}`)
        .send({
            documentId: up.body.data._id,
            vendorId: env.vendorA._id.toString(),
            fulfillmentType: 'pickup',
            printSettings: { pageRange: 'all', copies: 5, colorMode: 'B&W', sides: 'single', paperSize: 'A4', paperType: '70gsm' }
        });
    assert.equal(o1Res.status, 201, JSON.stringify(o1Res.body));
    const o1 = o1Res.body.data.order;
    await Order.findByIdAndUpdate(o1._id, { status: 'PAID', paymentStatus: 'PAID' });

    // Order 2 unpaid draft must NOT count; Cancelled must NOT count
    const oDraftRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${env.tokenStudentB}`)
        .send({
            documentId: upB.body.data._id,
            vendorId: env.vendorA._id.toString(),
            fulfillmentType: 'pickup',
            printSettings: { pageRange: 'all', copies: 1, colorMode: 'B&W', sides: 'single', paperSize: 'A4', paperType: '70gsm' }
        });
    assert.equal(oDraftRes.status, 201, JSON.stringify(oDraftRes.body));
    const oDraft = oDraftRes.body.data.order;

    // Order 3 actively PRINTING -> counts +1 => total = 2
    const o3Res = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${env.tokenStudentB}`)
        .send({
            documentId: upB.body.data._id,
            vendorId: env.vendorA._id.toString(),
            fulfillmentType: 'pickup',
            printSettings: { pageRange: 'all', copies: 1, colorMode: 'B&W', sides: 'single', paperSize: 'A4', paperType: '70gsm' }
        });
    assert.equal(o3Res.status, 201, JSON.stringify(o3Res.body));
    const o3 = o3Res.body.data.order;
    await Order.findByIdAndUpdate(o3._id, { status: 'PRINTING', paymentStatus: 'PAID' });

    listRes = await request(app)
        .get('/api/vendors?lat=12.2958&lng=76.6394')
        .set('Authorization', `Bearer ${env.tokenStudentA}`);
    shopA = listRes.body.data.find(v => v._id === env.vendorA._id.toString());
    assert.equal(shopA.activeQueueCount, 2, 'Should count PAID + PRINTING once each, excluding PAYMENT_PENDING');

    // Complete o3 & cancel o1 -> queue returns to 0
    await Order.findByIdAndUpdate(o3._id, { status: 'COMPLETED' });
    await Order.findByIdAndUpdate(o1._id, { status: 'CANCELLED' });
    const detRes = await request(app)
        .get(`/api/vendors/${env.vendorA._id}`)
        .set('Authorization', `Bearer ${env.tokenStudentA}`);
    assert.equal(detRes.body.data.activeQueueCount, 0);
    assert.equal(oDraft.status, 'PAYMENT_PENDING');
});

test('4. Strict File Signature Validation (.pdf/.jpg/.png/.webp allowed, .docx/.txt/spoofed/corrupted rejected cleanly) & Marketplace Photo Upload', async () => {
    const env = await seedTestWorld();
    const beforeDocCount = await Document.countDocuments();

    // Reject .docx cleanly without saving
    const rejectDocx = await request(app)
        .post('/api/documents/upload')
        .set('Authorization', `Bearer ${env.tokenStudentA}`)
        .attach('file', Buffer.from('PK\x03\x04fake-docx'), {
            filename: 'Assignment.docx',
            contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        });
    assert.ok(rejectDocx.status >= 400);

    // Reject fake/text bytes disguised as .pdf (extension spoofing)
    const rejectSpoof = await request(app)
        .post('/api/documents/upload')
        .set('Authorization', `Bearer ${env.tokenStudentA}`)
        .attach('file', Buffer.from('Hello plain text pretending to be PDF'), {
            filename: 'FakeNotes.pdf',
            contentType: 'application/pdf'
        });
    assert.equal(rejectSpoof.status, 400);
    assert.equal(rejectSpoof.body.code, 'INVALID_FILE_SIGNATURE');

    // Reject corrupted PDF
    const rejectCorrupt = await request(app)
        .post('/api/documents/upload')
        .set('Authorization', `Bearer ${env.tokenStudentA}`)
        .attach('file', Buffer.from('%PDF-1.7\ncorrupted-junk-stream-only'), {
            filename: 'Broken.pdf',
            contentType: 'application/pdf'
        });
    assert.equal(rejectCorrupt.status, 400);
    assert.equal(rejectCorrupt.body.code, 'CORRUPTED_PDF');

    assert.equal(await Document.countDocuments(), beforeDocCount, 'Rejected uploads must leave zero DB records');

    // Accept real WEBP image for printing & verify merge into PDF
    const webpBuf = await sharp({
        create: { width: 400, height: 300, channels: 3, background: { r: 240, g: 240, b: 240 } }
    }).webp().toBuffer();

    const okWebp = await request(app)
        .post('/api/documents/upload')
        .set('Authorization', `Bearer ${env.tokenStudentA}`)
        .attach('file', webpBuf, { filename: 'SlidePhoto.webp', contentType: 'image/webp' });
    assert.equal(okWebp.status, 201);

    const okPdf = await request(app)
        .post('/api/documents/upload')
        .set('Authorization', `Bearer ${env.tokenStudentA}`)
        .attach('file', await buildSamplePdfBytes(2), { filename: 'CoverNotes.pdf', contentType: 'application/pdf' });
    assert.equal(okPdf.status, 201);

    const merged = await request(app)
        .post('/api/documents/merge')
        .set('Authorization', `Bearer ${env.tokenStudentA}`)
        .send({ documentIds: [okPdf.body.data._id, okWebp.body.data._id], mergedFilename: 'Mixed_Order.pdf' });
    assert.equal(merged.status, 201);
    assert.equal(merged.body.data.pageCount, 3, '2-page PDF + 1 WEBP image = 3 printable pages');

    // Marketplace Photo Upload: accepts PNG/JPG/WEBP, compresses & serves; rejects PDF
    const pngBuf = await sharp({
        create: { width: 600, height: 600, channels: 3, background: { r: 200, g: 120, b: 95 } }
    }).png().toBuffer();

    const badMkt = await request(app)
        .post('/api/resale/photos')
        .set('Authorization', `Bearer ${env.tokenStudentA}`)
        .attach('photos', await buildSamplePdfBytes(1), { filename: 'NotAPhoto.pdf', contentType: 'application/pdf' });
    assert.ok(badMkt.status >= 400);

    const okMkt = await request(app)
        .post('/api/resale/photos')
        .set('Authorization', `Bearer ${env.tokenStudentA}`)
        .attach('photos', pngBuf, { filename: 'Calculator.png', contentType: 'image/png' });
    assert.equal(okMkt.status, 201);
    assert.equal(okMkt.body.urls.length, 1);

    const imgGet = await request(app).get(okMkt.body.urls[0]);
    assert.equal(imgGet.status, 200);
    assert.equal(imgGet.headers['content-type'], 'image/jpeg');
});
