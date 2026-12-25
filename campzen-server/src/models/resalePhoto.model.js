const mongoose = require('mongoose');

const resalePhotoSchema = new mongoose.Schema({
    uploadedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true,
        index: true
    },
    mimeType: {
        type: String,
        required: true,
        default: 'image/jpeg'
    },
    originalFilename: {
        type: String,
        default: 'listing-photo.jpg'
    },
    imageData: {
        type: Buffer,
        required: true,
        select: false
    },
    thumbnailData: {
        type: Buffer,
        required: true,
        select: false
    },
    fileSize: {
        type: Number,
        required: true
    },
    width: { type: Number },
    height: { type: Number }
}, {
    timestamps: true
});

module.exports = mongoose.model('ResalePhoto', resalePhotoSchema);
