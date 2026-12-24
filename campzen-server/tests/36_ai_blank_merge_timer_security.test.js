const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const app = require('../src/app');
const { connectTestDB, clearTestDB, closeTestDB, createTestUser } = require('./helpers/test-db');
const { analyzePdfWithNode } = require('../src/services/document.service');
const College = require('../src/models/college.model');
const Vendor = require('../src/models/vendor.model');
const RateCard = require('../src/models/rateCard.model');
const Document = require('../src/models/document.model');

const UPLOADS_DIR = path.join(__dirname, '../uploads');

async function buildMixedPdfWithBlanks() {
    const pdfDoc = await PDFDocument.create();
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);

    // Page 1: Real text content
    const p1 = pdfDoc.addPage([595.28, 841.89]);
    p1.drawText('Chapter 1: Operating Systems Process Scheduling Notes and Diagrams.', { x: 50, y: 760, size: 14, font, color: rgb(0, 0, 0) });

    // Page 2: Completely blank page (no content)
    pdfDoc.addPage([595.28, 841.89]);

    // Page 3: Vector diagram / drawing (>=4 path ops, should NEVER be flagged blank!)
    const p3 = pdfDoc.addPage([595.28, 841.89]);
    p3.drawRectangle({ x: 80, y: 500, width: 140, height: 80, borderColor: rgb(0, 0, 0), borderWidth: 1.5 });
    p3.drawRectangle({ x: 260, y: 500, width: 140, height: 80, borderColor: rgb(0, 0, 0), borderWidth: 1.5 });
    p3.drawLine({ start: { x: 220, y: 540 }, end: { x: 260, y: 540 }, thickness: 1.5 });
    p3.drawLine({ start: { x: 150, y: 500 }, end: { x: 150, y: 420 }, thickness: 1.5 });
    p3.drawLine({ start: { x: 150, y: 420 }, end: { x: 330, y: 420 }, thickness: 1.5 });

    // Page 4: Near-blank placeholder text
    const p4 = pdfDoc.addPage([595.28, 841.89]);
    p4.drawText('This page is intentionally left blank', { x: 150, y: 420, size: 11, font, color: rgb(0.4, 0.4, 0.4) });

    return Buffer.from(await pdfDoc.save());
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

test('AI Blank Page Detection distinguishes blank/near-blank, protects diagrams/text, and enforces explicit consent decisions', async () => {
    const { user: student, token } = await createTestUser({ role: 'student' });
    const { token: otherToken } = await createTestUser({ role: 'student' });

    const pdfBuf = await buildMixedPdfWithBlanks();
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    const fname = `ai-blank-${Date.now()}.pdf`;
    const fpath = path.join(UPLOADS_DIR, fname);
    fs.writeFileSync(fpath, pdfBuf);

    // Verify pure-Node analyzer directly
    const analysis = await analyzePdfWithNode(fpath);
    assert.equal(analysis.totalPages, 4);
    const detectedPages = analysis.blankPages.map(b => b.page);
    assert.deepEqual(detectedPages, [2, 4]);
    assert.equal(analysis.blankPages[0].kind, 'completely_blank');
    assert.equal(analysis.blankPages[1].kind, 'near_blank');

    const doc = await Document.create({
        userId: student._id,
        originalFilename: 'OS_Notes_With_Blanks.pdf',
        mimeType: 'application/pdf',
        storageKeyOriginal: fname,
        fileData: pdfBuf,
        fileSize: pdfBuf.length,
        pageCount: 4,
        processingStatus: 'completed',
        analysis
    });

    // Unauthorized student cannot get page preview
    const unauthPreview = await request(app)
        .get(`/api/documents/${doc._id}/pages/2/preview`)
        .set('Authorization', `Bearer ${otherToken}`);
    assert.equal(unauthPreview.status, 403);

    // Owner gets valid PNG preview thumbnail even without Python on server
    const previewRes = await request(app)
        .get(`/api/documents/${doc._id}/pages/2/preview`)
        .set('Authorization', `Bearer ${token}`)
        .buffer(true)
        .parse((res, cb) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => cb(null, Buffer.concat(chunks)));
        });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.headers['content-type'], 'image/png');
    assert.deepEqual(previewRes.body.slice(0, 4), Buffer.from([137, 80, 78, 71]));

    // 1. Explicit KEEP decision preserves original document untouched
    const keepRes = await request(app)
        .post(`/api/documents/${doc._id}/blank-pages-decision`)
        .set('Authorization', `Bearer ${token}`)
        .send({ decision: 'keep' });
    assert.equal(keepRes.status, 200);
    assert.equal(keepRes.body.decision, 'keep');
    assert.equal(keepRes.body.data.processedDocument.pageCount, 4);

    // 2. Explicit REMOVE decision generates a clean 2-page PDF while preserving original 4-page PDF
    const removeRes = await request(app)
        .post(`/api/documents/${doc._id}/blank-pages-decision`)
        .set('Authorization', `Bearer ${token}`)
        .send({ decision: 'remove', pagesToRemove: [2, 4] });
    assert.equal(removeRes.status, 200);
    assert.equal(removeRes.body.decision, 'remove');
    assert.deepEqual(removeRes.body.data.removedPages, [2, 4]);
    assert.equal(removeRes.body.data.originalDocument.pageCount, 4);
    assert.equal(removeRes.body.data.processedDocument.pageCount, 2);
    assert.notEqual(
        removeRes.body.data.processedDocument._id,
        removeRes.body.data.originalDocument._id
    );

    try { fs.rmSync(fpath, { force: true }); } catch {}
});

test('Multi-PDF merge + single-sided preservation + authoritative 30-second editing window', async () => {
    const college = await College.create({ name: 'Test Tech', location: 'Main', city: 'Mysuru', state: 'KA' });
    const { user: vendorOwner } = await createTestUser({ role: 'vendor_owner' });
    const vendor = await Vendor.create({
        name: 'Quick Xerox',
        ownerId: vendorOwner._id,
        collegeId: college._id,
        status: 'active',
        isApproved: true,
        operatingHours: { open: '00:00', close: '24:00', daysOpen: [0, 1, 2, 3, 4, 5, 6] },
        businessHours: {
            monday: { open: '00:00', close: '24:00', isOpen: true },
            tuesday: { open: '00:00', close: '24:00', isOpen: true },
            wednesday: { open: '00:00', close: '24:00', isOpen: true },
            thursday: { open: '00:00', close: '24:00', isOpen: true },
            friday: { open: '00:00', close: '24:00', isOpen: true },
            saturday: { open: '00:00', close: '24:00', isOpen: true },
            sunday: { open: '00:00', close: '24:00', isOpen: true }
        },
        address: { line1: 'Gate 1' }
    });
    await RateCard.create([
        { vendorId: vendor._id, paperSize: 'A4', paperType: '70gsm', colorMode: 'B&W', sides: 'single', pricePerPage: 2, minPages: 1, maxPages: 9999 },
        { vendorId: vendor._id, paperSize: 'A4', paperType: '70gsm', colorMode: 'B&W', sides: 'double', pricePerPage: 1.5, minPages: 1, maxPages: 9999 }
    ]);

    const { user: student, token: studentToken } = await createTestUser({ role: 'student', collegeId: college._id });

    const createDoc = async (title, pages) => {
        const d = await PDFDocument.create();
        const f = await d.embedFont(StandardFonts.Helvetica);
        for (let i = 1; i <= pages; i++) {
            d.addPage([595.28, 841.89]).drawText(`${title} - Page ${i} body text`, { x: 40, y: 700, size: 12, font: f });
        }
        const buf = Buffer.from(await d.save());
        const key = `m-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`;
        fs.mkdirSync(UPLOADS_DIR, { recursive: true });
        fs.writeFileSync(path.join(UPLOADS_DIR, key), buf);
        return Document.create({
            userId: student._id,
            originalFilename: `${title}.pdf`,
            mimeType: 'application/pdf',
            storageKeyOriginal: key,
            fileData: buf,
            fileSize: buf.length,
            pageCount: pages,
            processingStatus: 'completed'
        });
    };

    const docA = await createDoc('Part1', 2);
    const docB = await createDoc('Part2', 3);

    const mergeRes = await request(app)
        .post('/api/documents/merge')
        .set('Authorization', `Bearer ${studentToken}`)
        .send({ documentIds: [docA._id.toString(), docB._id.toString()], mergedFilename: 'Combined_Study.pdf' });

    assert.equal(mergeRes.status, 201);
    assert.equal(mergeRes.body.data.pageCount, 5);

    const mergedId = mergeRes.body.data._id;
    const orderRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${studentToken}`)
        .send({
            type: 'print',
            vendorId: vendor._id.toString(),
            documentId: mergedId,
            fulfillmentType: 'pickup',
            printSettings: {
                pageRange: 'all',
                copies: 1,
                colorMode: 'B&W',
                sides: 'single',
                pagesPerSheet: 1,
                paperSize: 'A4'
            }
        });

    assert.equal(orderRes.status, 201);
    const { order, printJob, editWindowSeconds, editWindowRemainingSeconds, serverNow } = orderRes.body.data;
    assert.equal(editWindowSeconds, 30);
    assert.ok(serverNow);
    assert.ok(editWindowRemainingSeconds >= 28 && editWindowRemainingSeconds <= 30);
    assert.equal(printJob.sides, 'single');
    assert.match(order.orderNumber, /^CZ-/);

    // Edit within 30s keeps single-sided unless changed
    const editRes = await request(app)
        .put(`/api/orders/${order._id}/edit`)
        .set('Authorization', `Bearer ${studentToken}`)
        .send({ printSettings: { copies: 2, sides: 'single' } });
    assert.equal(editRes.status, 200);
    assert.equal(editRes.body.data.printJob.copies, 2);
    assert.equal(editRes.body.data.printJob.sides, 'single');
    assert.ok(editRes.body.data.editWindowRemainingSeconds <= 30);
});
