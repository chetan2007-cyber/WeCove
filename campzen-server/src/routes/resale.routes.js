const express = require('express');
const multer = require('multer');
const path = require('path');
const {
    getResaleListings,
    getResaleListingById,
    createResaleListing,
    updateResaleListing,
    delistResaleListing,
    reserveResaleListing,
    verifyResaleHandover,
    cancelResaleReservation,
    getMyResaleListings,
    getMyResalePurchases,
    uploadResalePhotos,
    getResalePhoto
} = require('../controllers/resale.controller');
const { protect, optionalProtect } = require('../middleware/auth.middleware');
const printConfig = require('../config/printConfig');

const router = express.Router();

const resalePhotoUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: printConfig.MAX_MARKETPLACE_PHOTO_BYTES, files: 5 },
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname || '').toLowerCase();
        if (printConfig.ALLOWED_MARKETPLACE_IMAGE_EXTENSIONS.includes(ext)) {
            cb(null, true);
        } else {
            cb(new Error('Only JPG, JPEG, PNG, and WEBP images are permitted for marketplace listings.'), false);
        }
    }
});

// Marketplace photo upload & retrieval
router.post('/photos', protect, resalePhotoUpload.array('photos', 5), uploadResalePhotos);
router.get('/photos/:id', getResalePhoto);

// Marketplace browsing (with campus visibility filtering)
router.get('/listings', optionalProtect, getResaleListings);
router.get('/listings/:id', optionalProtect, getResaleListingById);

// Protected student seller & buyer operations
router.post('/listings', protect, createResaleListing);
router.put('/listings/:id', protect, updateResaleListing);
router.delete('/listings/:id', protect, delistResaleListing);

// Campus handover & reservation lifecycle
router.post('/listings/:id/reserve', protect, reserveResaleListing);
router.post('/transactions/:id/verify-handover', protect, verifyResaleHandover);
router.post('/transactions/:id/cancel', protect, cancelResaleReservation);

// Student dashboard
router.get('/my/listings', protect, getMyResaleListings);
router.get('/my/purchases', protect, getMyResalePurchases);

module.exports = router;
