const multer = require('multer');
const path = require('path');
const fs = require('fs');

// Ensure uploads and previews directories exist
const uploadsDir = path.resolve('uploads');
const previewsDir = path.resolve('uploads/previews');
try {
    if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
    if (!fs.existsSync(previewsDir)) fs.mkdirSync(previewsDir, { recursive: true });
} catch (e) {
    console.warn('[Upload] Notice: Could not ensure uploads directory:', e.message);
}

// Local storage configuration (Easily swappable to multer-s3 later)
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        try {
            if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
        } catch (_) {}
        cb(null, 'uploads/');
    },
    filename: (req, file, cb) => {
        // Generate a unique filename: timestamp + random number + original extension
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        cb(null, uniqueSuffix + path.extname(file.originalname));
    }
});

// Validate file type (strictly PDF and supported images for printing)
const fileFilter = (req, file, cb) => {
    const allowedMimeTypes = [
        'application/pdf',
        'image/jpeg',
        'image/png',
        'image/webp'
    ];

    const ext = path.extname(file.originalname || '').toLowerCase();
    const allowedExtensions = ['.pdf', '.jpg', '.jpeg', '.png', '.webp'];
    const forbiddenExtensions = ['.exe', '.sh', '.bat', '.cmd', '.js', '.vbs', '.ps1', '.html', '.php', '.py', '.phtml', '.jar'];

    // Reject dangerous extensions or null-byte poisoning attempts immediately
    if (forbiddenExtensions.includes(ext) || (file.originalname || '').includes('\0')) {
        return cb(new Error('Dangerous file format or executable extension is strictly forbidden.'), false);
    }

    if (allowedExtensions.includes(ext) && (allowedMimeTypes.includes(file.mimetype) || file.mimetype === 'application/octet-stream' || file.mimetype === 'image/jpg')) {
        if (!allowedMimeTypes.includes(file.mimetype)) {
            if (ext === '.pdf') file.mimetype = 'application/pdf';
            else if (ext === '.jpg' || ext === '.jpeg') file.mimetype = 'image/jpeg';
            else if (ext === '.png') file.mimetype = 'image/png';
            else if (ext === '.webp') file.mimetype = 'image/webp';
        }
        cb(null, true);
    } else {
        cb(
            new Error(
                "This file format isn't supported yet. CampZen currently supports PDF files and images (.pdf, .jpg, .jpeg, .png, .webp) for printing. Please convert your document to PDF and upload it again."
            ),
            false
        );
    }
};

const upload = multer({
    storage: storage,
    limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB limit
    fileFilter: fileFilter
});

module.exports = upload;
