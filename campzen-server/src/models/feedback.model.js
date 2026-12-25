const mongoose = require('mongoose');

const feedbackSchema = new mongoose.Schema({
    orderId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Order',
        required: [true, 'Order ID is required'],
        unique: true
    },
    studentId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: [true, 'Student ID is required'],
        index: true
    },
    vendorId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Vendor',
        required: [true, 'Vendor ID is required'],
        index: true
    },
    rating: {
        type: Number,
        required: [true, 'Rating (1 to 5) is required'],
        min: [1, 'Rating must be at least 1 star'],
        max: [5, 'Rating cannot exceed 5 stars'],
        validate: {
            validator: Number.isInteger,
            message: 'Rating must be a whole star between 1 and 5'
        }
    },
    comment: {
        type: String,
        trim: true,
        maxlength: [1000, 'Feedback comment cannot exceed 1000 characters'],
        default: ''
    }
}, {
    timestamps: true
});

feedbackSchema.index({ vendorId: 1, createdAt: -1 });
feedbackSchema.index({ studentId: 1, createdAt: -1 });

module.exports = mongoose.model('Feedback', feedbackSchema);
