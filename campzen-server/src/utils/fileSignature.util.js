const fs = require('fs');
const path = require('path');
const { PDFDocument } = require('pdf-lib');
const printConfig = require('../config/printConfig');

let sharp = null;
try {
    sharp = require('sharp');
} catch (_) {
    sharp = null;
}

/**
 * Inspect actual binary magic bytes of an uploaded buffer.
 */
function detectSignatureMime(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 4) return null;

    // PDF: %PDF-
    if (buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46) {
        return 'application/pdf';
    }
    // JPEG: FF D8 FF
    if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) {
        return 'image/jpeg';
    }
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
        buf.length >= 8 &&
        buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47 &&
        buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A
    ) {
        return 'image/png';
    }
    // WEBP: RIFF....WEBP
    if (
        buf.length >= 12 &&
        buf.slice(0, 4).toString('ascii') === 'RIFF' &&
        buf.slice(8, 12).toString('ascii') === 'WEBP'
    ) {
        return 'image/webp';
    }
    return null;
}

function expectedMimeFromExtension(ext) {
    switch (ext) {
        case '.pdf': return 'application/pdf';
        case '.jpg':
        case '.jpeg': return 'image/jpeg';
        case '.png': return 'image/png';
        case '.webp': return 'image/webp';
        default: return null;
    }
}

/**
 * Strict validation for Student Print Document Uploads:
 * 1) Extension allowlist
 * 2) Actual file magic-byte signature matching extension
 * 3) Client MIME sanity check (reject mismatched image vs PDF MIME)
 * 4) Full structural integrity check (PDFDocument.load / sharp metadata decode)
 */
async function validatePrintDocumentFile(filePath, originalFilename, clientMime) {
    const ext = path.extname(originalFilename || '').toLowerCase();
    if (!printConfig.ALLOWED_PRINT_EXTENSIONS.includes(ext)) {
        const err = new Error(
            "This file format isn't supported yet. CampZen currently supports PDF files and images (.pdf, .jpg, .jpeg, .png, .webp) for printing. Please convert your document to PDF and upload it again."
        );
        err.statusCode = 400;
        err.code = 'UNSUPPORTED_PRINT_FORMAT';
        throw err;
    }

    const expectedMime = expectedMimeFromExtension(ext);
    const normalizedClientMime = (clientMime || '').toLowerCase().trim();
    if (
        normalizedClientMime &&
        normalizedClientMime !== 'application/octet-stream' &&
        normalizedClientMime !== expectedMime &&
        !(ext === '.jpg' && normalizedClientMime === 'image/jpg') &&
        !(ext === '.jpeg' && normalizedClientMime === 'image/jpg')
    ) {
        const err = new Error(`File MIME type (${clientMime}) does not match extension (${ext}).`);
        err.statusCode = 400;
        err.code = 'MIME_EXTENSION_MISMATCH';
        throw err;
    }

    const buf = fs.readFileSync(filePath);
    if (!buf || buf.length < 4) {
        const err = new Error('Uploaded file is empty or corrupted.');
        err.statusCode = 400;
        err.code = 'EMPTY_OR_CORRUPTED_FILE';
        throw err;
    }

    const detectedMime = detectSignatureMime(buf);
    if (!detectedMime || detectedMime !== expectedMime) {
        const err = new Error(`File content signature does not match ${ext}. Misleading or corrupted files are rejected.`);
        err.statusCode = 400;
        err.code = 'INVALID_FILE_SIGNATURE';
        throw err;
    }

    if (expectedMime === 'application/pdf') {
        try {
            const pdfDoc = await PDFDocument.load(buf, { ignoreEncryption: false });
            if (pdfDoc.getPageCount() < 1) {
                throw new Error('PDF contains zero pages');
            }
            return { verifiedMime: 'application/pdf', pageCount: pdfDoc.getPageCount() };
        } catch (pdfErr) {
            const err = new Error('Uploaded PDF appears corrupted, encrypted, or unreadable.');
            err.statusCode = 400;
            err.code = 'CORRUPTED_PDF';
            throw err;
        }
    }

    // Image validation via sharp (or magic bytes + dimensions)
    if (sharp) {
        try {
            const meta = await sharp(buf).metadata();
            const expectedSharpFormat = expectedMime === 'image/jpeg' ? 'jpeg' : expectedMime.split('/')[1];
            if (!meta || meta.format !== expectedSharpFormat || !meta.width || !meta.height) {
                throw new Error('Invalid image metadata');
            }
            return { verifiedMime: expectedMime, pageCount: 1, width: meta.width, height: meta.height };
        } catch (_) {
            const err = new Error('Uploaded image file is corrupted or invalid.');
            err.statusCode = 400;
            err.code = 'CORRUPTED_IMAGE';
            throw err;
        }
    }

    return { verifiedMime: expectedMime, pageCount: 1 };
}

/**
 * Strict validation & compression for Marketplace Listing Photographs.
 * Returns normalized JPEG buffer + thumbnail buffer.
 */
async function validateAndProcessMarketplaceImage(buf, originalFilename, clientMime) {
    const ext = path.extname(originalFilename || '').toLowerCase();
    if (!printConfig.ALLOWED_MARKETPLACE_IMAGE_EXTENSIONS.includes(ext)) {
        const err = new Error('Only JPG, JPEG, PNG, and WEBP photos are allowed for marketplace listings.');
        err.statusCode = 400;
        err.code = 'UNSUPPORTED_IMAGE_FORMAT';
        throw err;
    }

    const expectedMime = expectedMimeFromExtension(ext);
    const detectedMime = detectSignatureMime(buf);
    if (!detectedMime || detectedMime !== expectedMime) {
        const err = new Error(`Invalid image signature for ${originalFilename || 'photo'}.`);
        err.statusCode = 400;
        err.code = 'INVALID_IMAGE_SIGNATURE';
        throw err;
    }

    const normalizedClientMime = (clientMime || '').toLowerCase().trim();
    if (
        normalizedClientMime &&
        normalizedClientMime !== 'application/octet-stream' &&
        normalizedClientMime !== expectedMime &&
        !(expectedMime === 'image/jpeg' && normalizedClientMime === 'image/jpg')
    ) {
        const err = new Error(`Image MIME (${clientMime}) does not match extension (${ext}).`);
        err.statusCode = 400;
        err.code = 'MIME_EXTENSION_MISMATCH';
        throw err;
    }

    if (!sharp) {
        return {
            mimeType: detectedMime,
            imageBuffer: buf,
            thumbnailBuffer: buf,
            width: null,
            height: null
        };
    }

    try {
        const meta = await sharp(buf).metadata();
        const expectedSharpFormat = expectedMime === 'image/jpeg' ? 'jpeg' : expectedMime.split('/')[1];
        if (!meta || meta.format !== expectedSharpFormat || !meta.width || !meta.height) {
            throw new Error('Decoded image metadata mismatch');
        }

        const processed = await sharp(buf)
            .rotate()
            .resize({ width: 1400, height: 1400, fit: 'inside', withoutEnlargement: true })
            .jpeg({ quality: 82, mozjpeg: true })
            .toBuffer();

        const thumb = await sharp(buf)
            .rotate()
            .resize({ width: 420, height: 420, fit: 'inside', withoutEnlargement: true })
            .jpeg({ quality: 75 })
            .toBuffer();

        return {
            mimeType: 'image/jpeg',
            imageBuffer: processed,
            thumbnailBuffer: thumb,
            width: meta.width,
            height: meta.height
        };
    } catch (_) {
        const err = new Error('Could not decode listing photograph. Please try another image.');
        err.statusCode = 400;
        err.code = 'CORRUPTED_IMAGE';
        throw err;
    }
}

module.exports = {
    detectSignatureMime,
    validatePrintDocumentFile,
    validateAndProcessMarketplaceImage
};
