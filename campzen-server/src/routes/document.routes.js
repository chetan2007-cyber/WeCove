const express = require('express');
const {
    uploadDocument,
    mergeDocuments,
    decideBlankPages,
    getDocumentById,
    getMyDocuments,
    deleteDocument,
    getPagePreview,
    downloadDocumentFile
} = require('../controllers/document.controller');
const { protect } = require('../middleware/auth.middleware');
const upload = require('../middleware/upload.middleware');

const router = express.Router();

router.use(protect);

// Document Vault: List current student documents
router.get('/', getMyDocuments);

// Upload new document
router.post('/upload', (req, res, next) => {
    const uploadSingle = upload.single('file');

    uploadSingle(req, res, function (err) {
        if (err) {
            return res.status(400).json({ success: false, message: err.message });
        }
        next();
    });
}, uploadDocument);

// Merge multiple uploaded PDF/image documents into a single ordered PDF
router.post('/merge', mergeDocuments);

// Student explicit AI consent decision for blank / near-blank pages
router.post('/:id/blank-pages-decision', decideBlankPages);

// Get single document metadata
router.get('/:id', getDocumentById);

// Stream / download document file
router.get('/:id/file', downloadDocumentFile);

// Rendered page preview image
router.get('/:id/pages/:pageNumber/preview', getPagePreview);

// Delete document from vault
router.delete('/:id', deleteDocument);

module.exports = router;