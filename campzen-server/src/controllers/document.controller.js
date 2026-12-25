const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { PDFDocument } = require('pdf-lib');
const Document = require('../models/document.model');
const { processDocument } = require('../services/document.service');
const { ensureSourcePdf, hydrateDocumentFileIfMissing } = require('../services/printDocumentBuilder.service');
const { validatePrintDocumentFile } = require('../utils/fileSignature.util');

// Helper: Pure-Node minimal PNG encoder for fallback page thumbnails when PyMuPDF is not installed
function encodePngRgb(width, height, rgbBuffer) {
    const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        crcTable[n] = c >>> 0;
    }
    const crc32 = (buf) => {
        let c = 0xffffffff;
        for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
        return (c ^ 0xffffffff) >>> 0;
    };
    const chunk = (type, data) => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length, 0);
        const typeBuf = Buffer.from(type, 'ascii');
        const crcBuf = Buffer.alloc(4);
        crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
        return Buffer.concat([len, typeBuf, data, crcBuf]);
    };

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    const rawRows = Buffer.alloc((width * 3 + 1) * height);
    for (let y = 0; y < height; y++) {
        const rowStart = y * (width * 3 + 1);
        rawRows[rowStart] = 0; // filter 0
        rgbBuffer.copy(rawRows, rowStart + 1, y * width * 3, (y + 1) * width * 3);
    }

    const compressed = zlib.deflateSync(rawRows);
    return Buffer.concat([signature, chunk('IHDR', ihdr), chunk('IDAT', compressed), chunk('IEND', Buffer.alloc(0))]);
}

function generateFallbackThumbnailPng({ isBlank, isNearBlank }) {
    const w = 120;
    const h = 160;
    const buf = Buffer.alloc(w * h * 3);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const idx = (y * w + x) * 3;
            const onBorder = x < 3 || x >= w - 3 || y < 3 || y >= h - 3;
            if (onBorder) {
                // Soft border (#C97960 for blank/near-blank, #CBD5E1 otherwise)
                buf[idx] = isBlank || isNearBlank ? 201 : 203;
                buf[idx + 1] = isBlank || isNearBlank ? 121 : 213;
                buf[idx + 2] = isBlank || isNearBlank ? 96 : 225;
            } else if (isBlank) {
                // Warm ivory empty sheet + subtle diagonal mark
                const diag = Math.abs((x / w) - (y / h)) < 0.018 && x > 24 && x < w - 24;
                buf[idx] = diag ? 235 : 255;
                buf[idx + 1] = diag ? 203 : 249;
                buf[idx + 2] = diag ? 211 : 241;
            } else if (isNearBlank) {
                // Light tint with tiny header stub line at top
                const tinyHeader = y >= 16 && y <= 19 && x >= 18 && x <= 52;
                buf[idx] = tinyHeader ? 160 : 255;
                buf[idx + 1] = tinyHeader ? 150 : 251;
                buf[idx + 2] = tinyHeader ? 145 : 240;
            } else {
                // Normal content lines representation
                const isLine = y >= 22 && y <= 136 && (y % 12) < 4 && x >= 16 && x <= w - 20;
                buf[idx] = isLine ? 120 : 255;
                buf[idx + 1] = isLine ? 110 : 253;
                buf[idx + 2] = isLine ? 125 : 250;
            }
        }
    }
    return encodePngRgb(w, h, buf);
}

// @desc    Upload a new document
// @route   POST /api/documents/upload
// @access  Private
const uploadDocument = async (req, res, next) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: 'No file provided' });
        }

        let validation;
        try {
            validation = await validatePrintDocumentFile(req.file.path, req.file.originalname, req.file.mimetype);
        } catch (valErr) {
            // Strictly delete rejected/malformed/spoofed file immediately so zero invalid files stay in storage
            try {
                if (req.file.path && fs.existsSync(req.file.path)) {
                    fs.unlinkSync(req.file.path);
                }
            } catch (_) {}
            return res.status(valErr.statusCode || 400).json({
                success: false,
                code: valErr.code || 'INVALID_PRINT_FILE',
                message: valErr.message
            });
        }

        const expiryDate = new Date();
        expiryDate.setDate(expiryDate.getDate() + 7);

        let fileBuffer = null;
        try {
            if (req.file.path && fs.existsSync(req.file.path)) {
                fileBuffer = fs.readFileSync(req.file.path);
            }
        } catch (readErr) {
            console.warn('[Upload] Could not buffer uploaded file for Mongo persistence:', readErr.message);
        }

        const document = await Document.create({
            userId: req.user.id,
            originalFilename: req.file.originalname,
            mimeType: validation.verifiedMime || req.file.mimetype,
            storageKeyOriginal: req.file.filename,
            fileData: fileBuffer,
            fileSize: req.file.size,
            pageCount: validation.pageCount || undefined,
            expiresAt: expiryDate
        });

        // TRIGGER BACKGROUND PROCESSING
        processDocument(document._id);

        res.status(201).json({ success: true, data: document });
    } catch (error) {
        try {
            if (req.file && req.file.path && fs.existsSync(req.file.path)) {
                fs.unlinkSync(req.file.path);
            }
        } catch (_) {}
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Merge multiple uploaded PDF/image documents into one ordered PDF
// @route   POST /api/documents/merge
// @access  Private
const mergeDocuments = async (req, res, next) => {
    try {
        const { documentIds, mergedFilename } = req.body;
        if (!Array.isArray(documentIds) || documentIds.length < 2) {
            return res.status(400).json({
                success: false,
                message: 'Please provide at least 2 uploaded documents to merge.'
            });
        }
        if (documentIds.length > 15) {
            return res.status(400).json({ success: false, message: 'Maximum 15 documents can be merged at once.' });
        }

        const uploadsDir = path.join(__dirname, '../../uploads');
        fs.mkdirSync(uploadsDir, { recursive: true });

        const mergedPdf = await PDFDocument.create();
        const verifiedIds = [];

        for (const docId of documentIds) {
            const doc = await Document.findById(docId);
            if (!doc || doc.isDeleted) {
                return res.status(404).json({ success: false, message: `Document ${docId} not found.` });
            }
            if (doc.userId.toString() !== req.user.id.toString() && req.user.role !== 'admin') {
                return res.status(403).json({ success: false, message: 'Not authorized to merge one or more selected documents.' });
            }
            const srcPath = await hydrateDocumentFileIfMissing(doc, uploadsDir);
            const pdfPath = await ensureSourcePdf(srcPath, 'A4');
            const srcBytes = fs.readFileSync(pdfPath);
            const srcPdf = await PDFDocument.load(srcBytes, { ignoreEncryption: false });
            const copiedPages = await mergedPdf.copyPages(srcPdf, srcPdf.getPageIndices());
            for (const p of copiedPages) {
                mergedPdf.addPage(p);
            }
            verifiedIds.push(doc._id);
        }

        const mergedBytes = Buffer.from(await mergedPdf.save());
        const outFilename = `merged-${Date.now()}-${Math.round(Math.random() * 1e6)}.pdf`;
        const outAbsPath = path.join(uploadsDir, outFilename);
        fs.writeFileSync(outAbsPath, mergedBytes);

        const expiryDate = new Date();
        expiryDate.setDate(expiryDate.getDate() + 7);

        const mergedDoc = await Document.create({
            userId: req.user.id,
            originalFilename: (mergedFilename && String(mergedFilename).trim()) || `Merged_Documents_${mergedPdf.getPageCount()}p.pdf`,
            mimeType: 'application/pdf',
            storageKeyOriginal: outFilename,
            fileData: mergedBytes,
            fileSize: mergedBytes.length,
            pageCount: mergedPdf.getPageCount(),
            sourceDocumentIds: verifiedIds,
            expiresAt: expiryDate
        });

        await processDocument(mergedDoc._id);
        const freshDoc = await Document.findById(mergedDoc._id);

        return res.status(201).json({
            success: true,
            message: `Merged ${verifiedIds.length} documents (${freshDoc.pageCount} total pages).`,
            data: freshDoc
        });
    } catch (error) {
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Handle student's explicit consent decision on detected blank/near-blank pages
// @route   POST /api/documents/:id/blank-pages-decision
// @access  Private
const decideBlankPages = async (req, res, next) => {
    try {
        const { decision, pagesToRemove = [] } = req.body;
        if (!['remove', 'keep'].includes(decision)) {
            return res.status(400).json({
                success: false,
                message: "Decision must be either 'remove' or 'keep'."
            });
        }

        const originalDoc = await Document.findById(req.params.id);
        if (!originalDoc || originalDoc.isDeleted) {
            return res.status(404).json({ success: false, message: 'Document not found' });
        }
        if (originalDoc.userId.toString() !== req.user.id.toString() && req.user.role !== 'admin') {
            return res.status(403).json({ success: false, message: 'Not authorized to modify this document' });
        }

        if (decision === 'keep') {
            originalDoc.analysis = originalDoc.analysis || {};
            originalDoc.analysis.blankPageDecision = {
                decision: 'keep',
                decidedAt: new Date(),
                removedPages: []
            };
            await originalDoc.save();
            console.log(`[AI BlankPage Consent] Student KEPT original PDF for doc ${originalDoc._id} (${originalDoc.originalFilename})`);
            return res.status(200).json({
                success: true,
                decision: 'keep',
                message: 'Keeping original PDF unchanged.',
                data: {
                    decision: 'keep',
                    originalDocument: originalDoc,
                    processedDocument: originalDoc,
                    removedPages: []
                }
            });
        }

        // Decision === 'remove': generate processed PDF while preserving original PDF untouched
        const uploadsDir = path.join(__dirname, '../../uploads');
        const srcPath = await hydrateDocumentFileIfMissing(originalDoc, uploadsDir);
        const srcBytes = fs.readFileSync(srcPath);
        const srcPdf = await PDFDocument.load(srcBytes, { ignoreEncryption: false });
        const totalPages = srcPdf.getPageCount();

        const requestedNums = Array.isArray(pagesToRemove) && pagesToRemove.length > 0
            ? pagesToRemove.map(Number)
            : (originalDoc.analysis?.blankPages || []).map(b => Number(b.page));

        const removeSet = new Set(
            requestedNums.filter(n => Number.isInteger(n) && n >= 1 && n <= totalPages)
        );

        if (removeSet.size === 0) {
            return res.status(400).json({
                success: false,
                message: 'No valid blank page numbers were specified for removal.'
            });
        }
        if (removeSet.size >= totalPages) {
            return res.status(400).json({
                success: false,
                message: 'Cannot remove every page of the document; at least one page must remain.'
            });
        }

        const keptIndices = [];
        const pageRemap = new Map();
        for (let i = 1; i <= totalPages; i++) {
            if (!removeSet.has(i)) {
                pageRemap.set(i, keptIndices.length + 1);
                keptIndices.push(i - 1);
            }
        }

        const outPdf = await PDFDocument.create();
        const copied = await outPdf.copyPages(srcPdf, keptIndices);
        for (const p of copied) outPdf.addPage(p);
        const outBytes = Buffer.from(await outPdf.save());

        const cleanFilename = originalDoc.originalFilename.replace(/\.pdf$/i, '') + '_cleaned.pdf';
        const outStorageKey = `cleaned-${Date.now()}-${Math.round(Math.random() * 1e6)}.pdf`;
        fs.mkdirSync(uploadsDir, { recursive: true });
        fs.writeFileSync(path.join(uploadsDir, outStorageKey), outBytes);

        // Remap existing color analysis so color pricing remains consistent after removal
        const remappedColorPages = (originalDoc.analysis?.colorPages || [])
            .filter(cp => pageRemap.has(cp.page))
            .map(cp => ({
                page: pageRemap.get(cp.page),
                hasColor: Boolean(cp.hasColor),
                colorPixelPercent: cp.colorPixelPercent || 0
            }));
        const colorCount = remappedColorPages.filter(p => p.hasColor).length;
        const removedPagesSorted = Array.from(removeSet).sort((a, b) => a - b);

        const expiryDate = new Date();
        expiryDate.setDate(expiryDate.getDate() + 7);

        const processedDoc = await Document.create({
            userId: originalDoc.userId,
            originalFilename: cleanFilename,
            mimeType: 'application/pdf',
            storageKeyOriginal: outStorageKey,
            fileData: outBytes,
            fileSize: outBytes.length,
            pageCount: outPdf.getPageCount(),
            parentOriginalDocumentId: originalDoc._id,
            processingStatus: 'completed',
            qualityFlags: (originalDoc.qualityFlags || []).filter(f => f !== 'blank_pages_detected'),
            analysis: {
                status: 'completed',
                analyzedAt: new Date(),
                totalPages: outPdf.getPageCount(),
                colorPageCount: colorCount,
                bwPageCount: Math.max(0, outPdf.getPageCount() - colorCount),
                blankPages: [],
                colorPages: remappedColorPages,
                recommendations: (() => {
                    const printConfig = require('../config/printConfig');
                    const newPages = outPdf.getPageCount();
                    if (newPages > printConfig.DUPLEX_RECOMMENDATION_THRESHOLD) {
                        return [{
                            type: 'DOUBLE_SIDED',
                            title: 'Save on your printing!',
                            description: `Your document contains ${newPages} pages. Choosing double-sided printing can reduce paper usage and may lower your printing cost.`,
                            affectedPages: [],
                            estimatedSavings: 0,
                            action: 'SWITCH_TO_DOUBLE_SIDED'
                        }];
                    }
                    return [];
                })(),
                blankPageDecision: {
                    decision: 'remove',
                    decidedAt: new Date(),
                    removedPages: removedPagesSorted
                }
            },
            expiresAt: expiryDate
        });

        originalDoc.analysis = originalDoc.analysis || {};
        originalDoc.analysis.blankPageDecision = {
            decision: 'remove',
            decidedAt: new Date(),
            removedPages: removedPagesSorted,
            processedDocumentId: processedDoc._id
        };
        await originalDoc.save();

        console.log(`[AI BlankPage Consent] Student REMOVED pages [${removedPagesSorted.join(', ')}] from doc ${originalDoc._id} -> processed doc ${processedDoc._id} (${processedDoc.pageCount}p)`);

        return res.status(200).json({
            success: true,
            decision: 'remove',
            message: `Removed ${removedPagesSorted.length} empty ${removedPagesSorted.length === 1 ? 'page' : 'pages'}. Updated page count: ${processedDoc.pageCount}.`,
            data: {
                decision: 'remove',
                originalDocument: originalDoc,
                processedDocument: processedDoc,
                removedPages: removedPagesSorted
            }
        });
    } catch (error) {
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

const Order = require('../models/order.model');
const PrintJob = require('../models/printJob.model');
const Vendor = require('../models/vendor.model');

// Helper to check if requester is document owner, admin, or assigned vendor
const checkDocumentAccess = async (document, user) => {
    if (document.userId.toString() === user.id.toString() || user.role === 'admin') {
        return true;
    }
    if (user.role === 'vendor_owner' || user.role === 'vendor_staff') {
        const vendor = await Vendor.findOne({
            $or: [{ ownerId: user.id }, { staffIds: user.id }]
        });
        if (vendor) {
            const printJobs = await PrintJob.find({ documentId: document._id });
            if (printJobs && printJobs.length > 0) {
                const orderIds = printJobs.map(pj => pj.orderId);
                const order = await Order.findOne({ _id: { $in: orderIds }, vendorId: vendor._id });
                if (order) return true;
            }
        }
    }
    return false;
};

// @desc    Get document details by ID
// @route   GET /api/documents/:id
// @access  Private
const getDocumentById = async (req, res, next) => {
    try {
        const document = await Document.findById(req.params.id);
        if (!document || document.isDeleted) {
            return res.status(404).json({ success: false, message: 'Document not found' });
        }

        // Ownership / vendor assignment check
        const isAllowed = await checkDocumentAccess(document, req.user);
        if (!isAllowed) {
            return res.status(403).json({ success: false, message: 'Not authorized to access this document' });
        }

        res.status(200).json({ success: true, data: document });
    } catch (error) {
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Get all documents uploaded by logged in student (Document Vault)
// @route   GET /api/documents
// @access  Private
const getMyDocuments = async (req, res, next) => {
    try {
        const documents = await Document.find({
            userId: req.user.id,
            isDeleted: { $ne: true }
        }).sort({ createdAt: -1 });

        res.status(200).json({ success: true, count: documents.length, data: documents });
    } catch (error) {
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Delete document from vault (Soft delete)
// @route   DELETE /api/documents/:id
// @access  Private
const deleteDocument = async (req, res, next) => {
    try {
        const document = await Document.findById(req.params.id);
        if (!document || document.isDeleted) {
            return res.status(404).json({ success: false, message: 'Document not found' });
        }

        if (document.userId.toString() !== req.user.id.toString() && req.user.role !== 'admin') {
            return res.status(403).json({ success: false, message: 'Not authorized to delete this document' });
        }

        document.isDeleted = true;
        await document.save();

        res.status(200).json({ success: true, message: 'Document removed from vault' });
    } catch (error) {
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Get rendered page preview image (with deterministic PNG fallback if Python previews absent)
// @route   GET /api/documents/:id/pages/:pageNumber/preview
// @access  Private
const getPagePreview = async (req, res, next) => {
    try {
        const { id, pageNumber } = req.params;
        const pageNum = parseInt(pageNumber, 10);
        if (isNaN(pageNum) || pageNum < 1) {
            return res.status(400).json({ success: false, message: 'Invalid page number' });
        }

        const document = await Document.findById(id);
        if (!document || document.isDeleted) {
            return res.status(404).json({ success: false, message: 'Document not found' });
        }

        let isAllowed = await checkDocumentAccess(document, req.user);

        if (!isAllowed) {
            const PrintableResource = require('../models/printableResource.model');
            const resource = await PrintableResource.findOne({
                documentId: document._id,
                moderationStatus: 'PUBLISHED'
            });
            if (resource && Array.isArray(resource.previewPages) && resource.previewPages.includes(pageNum)) {
                isAllowed = true;
            }
        }

        if (!isAllowed) {
            return res.status(403).json({ success: false, message: 'Not authorized to access preview for this page' });
        }

        const previewPath = path.join(__dirname, '../../uploads/previews', id, `page_${pageNum}.jpg`);
        if (fs.existsSync(previewPath)) {
            res.setHeader('Content-Type', 'image/jpeg');
            return res.sendFile(path.resolve(previewPath));
        }

        // Pure Node fallback thumbnail PNG so consent previews never 404 on Node-only hosting
        const blankEntry = (document.analysis?.blankPages || []).find(b => b.page === pageNum);
        const isBlank = Boolean(blankEntry && blankEntry.kind !== 'near_blank');
        const isNearBlank = Boolean(blankEntry && blankEntry.kind === 'near_blank');
        const pngBuf = generateFallbackThumbnailPng({ isBlank, isNearBlank });
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('Cache-Control', 'private, max-age=300');
        return res.send(pngBuf);
    } catch (error) {
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Download / view original document PDF file
// @route   GET /api/documents/:id/file
// @access  Private
const downloadDocumentFile = async (req, res, next) => {
    try {
        const document = await Document.findById(req.params.id);
        if (!document) {
            return res.status(404).json({ success: false, message: 'Document not found' });
        }

        const isAllowed = await checkDocumentAccess(document, req.user);
        if (!isAllowed) {
            return res.status(403).json({ success: false, message: 'Not authorized to access this document' });
        }

        if (document.isDeleted || document.cleanupStatus === 'DELETED') {
            return res.status(410).json({
                success: false,
                code: 'DOCUMENT_CLEANED_AFTER_PRINT',
                message: 'Uploaded document file was automatically deleted after printing completed.'
            });
        }

        const filePath = path.join(__dirname, '../../uploads', document.storageKeyOriginal);
        if (!fs.existsSync(filePath)) {
            const docWithData = await Document.findById(document._id).select('+fileData');
            if (docWithData && docWithData.fileData && docWithData.fileData.length > 0) {
                fs.mkdirSync(path.dirname(filePath), { recursive: true });
                fs.writeFileSync(filePath, docWithData.fileData);
            } else {
                return res.status(404).json({ success: false, message: 'File not found on server' });
            }
        }

        res.setHeader('Content-Type', document.mimeType || 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="${document.originalFilename}"`);
        return res.sendFile(path.resolve(filePath));
    } catch (error) {
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

module.exports = {
    uploadDocument,
    mergeDocuments,
    decideBlankPages,
    getDocumentById,
    getMyDocuments,
    deleteDocument,
    getPagePreview,
    downloadDocumentFile
};
