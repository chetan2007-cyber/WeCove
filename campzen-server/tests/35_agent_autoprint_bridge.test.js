const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const app = require('../src/app');
const { connectTestDB, clearTestDB, closeTestDB, createTestUser } = require('./helpers/test-db');
const College = require('../src/models/college.model');
const Vendor = require('../src/models/vendor.model');
const Document = require('../src/models/document.model');
const Order = require('../src/models/order.model');
const PrintJob = require('../src/models/printJob.model');

const UPLOADS_DIR = path.join(__dirname, '../uploads');

async function buildSamplePdfBuffer(pageCount = 4) {
    const pdfDoc = await PDFDocument.create();
    const font = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    for (let i = 1; i <= pageCount; i++) {
        const page = pdfDoc.addPage([595.28, 841.89]);
        page.drawText(`AGENT PRINT PAGE ${i}/${pageCount}`, { x: 60, y: 740, size: 18, font, color: rgb(0, 0, 0) });
    }
    return Buffer.from(await pdfDoc.save());
}

async function seedVendorAndOrder({ editWindowEndsAt, orderStatus = 'PAID', pagesPerSheet = 2, copies = 2 } = {}) {
    const college = await College.create({
        name: `MIT College ${Date.now()}`,
        location: 'Mysuru',
        city: 'Mysuru',
        state: 'Karnataka'
    });

    const { user: vendorOwner, token: vendorToken } = await createTestUser({ role: 'vendor_owner' });
    const vendor = await Vendor.create({
        name: 'MIT Xerox Center',
        ownerId: vendorOwner._id,
        collegeId: college._id,
        address: { line1: 'Main Block' },
        capabilities: { colorPrinting: true, paperSizes: ['A4', 'A3', 'Legal'] }
    });

    const { user: otherVendorOwner, token: otherVendorToken } = await createTestUser({ role: 'vendor_owner' });
    await Vendor.create({
        name: 'Other Vendor Shop',
        ownerId: otherVendorOwner._id,
        collegeId: college._id,
        address: { line1: 'Gate 3' },
        capabilities: { colorPrinting: false, paperSizes: ['A4'] }
    });

    const { user: student } = await createTestUser({ role: 'student', collegeId: college._id });

    const pdfBuf = await buildSamplePdfBuffer(4);
    const filename = `agent-test-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`;
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    const absFile = path.join(UPLOADS_DIR, filename);
    fs.writeFileSync(absFile, pdfBuf);

    const doc = await Document.create({
        userId: student._id,
        originalFilename: 'Operating_Systems_Notes.pdf',
        mimeType: 'application/pdf',
        storageKeyOriginal: filename,
        fileData: pdfBuf,
        fileSize: pdfBuf.length,
        pageCount: 4,
        processingStatus: 'completed'
    });

    const order = await Order.create({
        orderNumber: `CZ-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 900 + 100)}`,
        userId: student._id,
        vendorId: vendor._id,
        type: 'print',
        status: orderStatus,
        subtotal: 20,
        platformFee: 2,
        total: 22,
        fulfillmentType: 'pickup',
        pickupCode: '4242',
        editWindowEndsAt: editWindowEndsAt ?? new Date(Date.now() - 15000)
    });

    const printJob = await PrintJob.create({
        documentId: doc._id,
        orderId: order._id,
        copies,
        colorMode: 'B&W',
        sides: 'single',
        paperSize: 'A4',
        pagesPerSheet,
        nUpOrientation: pagesPerSheet > 1 ? 'horizontal' : 'none',
        sheetOrientation: pagesPerSheet > 1 ? 'landscape' : 'portrait',
        price: 20,
        executionState: 'READY_FOR_AGENT',
        originalPageCount: 4
    });

    return { vendorOwner, vendorToken, otherVendorToken, vendor, student, doc, order, printJob, absFile };
}

before(async () => {
    await connectTestDB();
});

beforeEach(async () => {
    await clearTestDB();
});

after(async () => {
    await closeTestDB();
});

test('Agent pending-jobs honors 60s edit window, shop isolation, and downloads Info Sheet + Print-Ready PDF (with ephemeral file recovery)', async () => {
    // 1. Inside 60s window -> excluded
    const futureOrder = await seedVendorAndOrder({ editWindowEndsAt: new Date(Date.now() + 45000) });
    let pendingRes = await request(app)
        .get('/api/vendors/agent/pending-jobs')
        .set('Authorization', `Bearer ${futureOrder.vendorToken}`);
    assert.equal(pendingRes.status, 200);
    assert.equal(pendingRes.body.count, 0);

    // Direct info-sheet download during edit window is blocked with 409
    const lockedRes = await request(app)
        .get(`/api/vendors/agent/jobs/${futureOrder.printJob._id}/info-sheet`)
        .set('Authorization', `Bearer ${futureOrder.vendorToken}`);
    assert.equal(lockedRes.status, 409);
    assert.equal(lockedRes.body.errorCode, 'ORDER_IN_EDIT_WINDOW');

    // Clean up sample file
    try { fs.rmSync(futureOrder.absFile, { force: true }); } catch {}

    // 2. Past 60s window -> returned to assigned shop ONLY
    const ready = await seedVendorAndOrder({ editWindowEndsAt: new Date(Date.now() - 10000), orderStatus: 'PAID', pagesPerSheet: 2, copies: 3 });

    const otherPending = await request(app)
        .get('/api/vendors/agent/pending-jobs')
        .set('Authorization', `Bearer ${ready.otherVendorToken}`);
    assert.equal(otherPending.status, 200);
    assert.equal(otherPending.body.count, 0);

    pendingRes = await request(app)
        .get('/api/vendors/agent/pending-jobs')
        .set('Authorization', `Bearer ${ready.vendorToken}`);
    assert.equal(pendingRes.status, 200);
    assert.equal(pendingRes.body.count, 1);
    const job = pendingRes.body.jobs[0];
    assert.equal(job.printJobId, ready.printJob._id.toString());
    assert.equal(job.printSettings.copies, 3);
    assert.equal(job.printSettings.pagesPerSheet, 2);

    // Simulate Render container restart wiping local uploads directory!
    fs.rmSync(ready.absFile, { force: true });
    assert.equal(fs.existsSync(ready.absFile), false);

    // Other vendor blocked from accessing PDFs
    const forbiddenPdf = await request(app)
        .get(job.documentPath)
        .set('Authorization', `Bearer ${ready.otherVendorToken}`);
    assert.equal(forbiddenPdf.status, 403);

    // Assigned vendor downloads Information Sheet PDF cleanly
    const infoRes = await request(app)
        .get(job.infoSheetPath)
        .set('Authorization', `Bearer ${ready.vendorToken}`)
        .buffer(true)
        .parse((res, cb) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => cb(null, Buffer.concat(chunks)));
        });
    assert.equal(infoRes.status, 200);
    assert.equal(infoRes.headers['content-type'], 'application/pdf');
    assert.equal(infoRes.body.slice(0, 4).toString('ascii'), '%PDF');

    // Assigned vendor downloads transformed Print-Ready PDF (restored from MongoDB fileData + 4 original pages baked into 2 sheets via 2-Up!)
    const docRes = await request(app)
        .get(job.documentPath)
        .set('Authorization', `Bearer ${ready.vendorToken}`)
        .buffer(true)
        .parse((res, cb) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => cb(null, Buffer.concat(chunks)));
        });
    assert.equal(docRes.status, 200);
    assert.equal(docRes.headers['content-type'], 'application/pdf');
    assert.equal(docRes.body.slice(0, 4).toString('ascii'), '%PDF');
    const parsedOutPdf = await PDFDocument.load(docRes.body);
    assert.equal(parsedOutPdf.getPageCount(), 2); // 4 pages @ 2-Up = 2 sheets

    // Atomic SUBMITTING lease prevents duplicate physical spooling
    const claim1 = await request(app)
        .post(`/api/vendors/agent/jobs/${job.printJobId}/status`)
        .set('Authorization', `Bearer ${ready.vendorToken}`)
        .send({ status: 'SUBMITTING', printerName: 'Xerox WorkCentre' });
    assert.equal(claim1.status, 200);
    assert.equal(claim1.body.job.executionState, 'SUBMITTING');

    const claim2 = await request(app)
        .post(`/api/vendors/agent/jobs/${job.printJobId}/status`)
        .set('Authorization', `Bearer ${ready.vendorToken}`)
        .send({ status: 'SUBMITTING', printerName: 'Xerox WorkCentre' });
    assert.equal(claim2.status, 409);
    assert.equal(claim2.body.alreadyClaimed, true);

    // Reporting ACCEPTED_BY_SPOOLER transitions Order to PRINTING cleanly
    const spooled = await request(app)
        .post(`/api/vendors/agent/jobs/${job.printJobId}/status`)
        .set('Authorization', `Bearer ${ready.vendorToken}`)
        .send({ status: 'ACCEPTED_BY_SPOOLER', spoolerJobId: 88, printerName: 'Xerox WorkCentre' });
    assert.equal(spooled.status, 200);
    assert.equal(spooled.body.job.executionState, 'ACCEPTED_BY_SPOOLER');
    assert.equal(spooled.body.orderStatus, 'PRINTING');

    // No longer returned by pending-jobs once spooled
    const afterPending = await request(app)
        .get('/api/vendors/agent/pending-jobs')
        .set('Authorization', `Bearer ${ready.vendorToken}`);
    assert.equal(afterPending.body.count, 0);

    try { fs.rmSync(ready.absFile, { force: true }); } catch {}
});
