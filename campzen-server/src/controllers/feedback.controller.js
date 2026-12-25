const mongoose = require('mongoose');
const Feedback = require('../models/feedback.model');
const Order = require('../models/order.model');
const Vendor = require('../models/vendor.model');

/**
 * Recompute authentic vendor aggregate rating strictly from Feedback records.
 */
async function syncVendorRatingFromFeedback(vendorId) {
    const stats = await Feedback.aggregate([
        { $match: { vendorId: new mongoose.Types.ObjectId(vendorId) } },
        {
            $group: {
                _id: '$vendorId',
                avgRating: { $avg: '$rating' },
                totalCount: { $sum: 1 }
            }
        }
    ]);

    if (stats.length > 0) {
        await Vendor.findByIdAndUpdate(vendorId, {
            rating: {
                average: Number(stats[0].avgRating.toFixed(2)),
                count: stats[0].totalCount
            }
        });
    }
}

// @desc    Submit customer feedback for a COMPLETED order
// @route   POST /api/feedback
// @access  Private (Student owner of order)
const submitFeedback = async (req, res, next) => {
    try {
        const { orderId, rating, comment } = req.body || {};

        if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
            return res.status(400).json({ success: false, code: 'INVALID_ORDER_ID', message: 'Valid orderId is required.' });
        }

        const parsedRating = Number(rating);
        if (!Number.isInteger(parsedRating) || parsedRating < 1 || parsedRating > 5) {
            return res.status(400).json({ success: false, code: 'INVALID_RATING', message: 'Rating must be an integer between 1 and 5.' });
        }

        if (comment !== undefined && comment !== null && typeof comment !== 'string') {
            return res.status(400).json({ success: false, code: 'INVALID_COMMENT', message: 'Comment must be text.' });
        }

        const trimmedComment = typeof comment === 'string' ? comment.trim() : '';
        if (trimmedComment.length > 1000) {
            return res.status(400).json({
                success: false,
                code: 'COMMENT_TOO_LONG',
                message: 'Feedback comment cannot exceed 1000 characters.'
            });
        }

        const order = await Order.findById(orderId);
        if (!order) {
            return res.status(404).json({ success: false, code: 'ORDER_NOT_FOUND', message: 'Order not found.' });
        }

        // Strict ownership: never trust client-supplied studentId
        if (order.userId.toString() !== req.user._id.toString()) {
            return res.status(403).json({
                success: false,
                code: 'FEEDBACK_FORBIDDEN',
                message: 'You can only submit feedback for your own orders.'
            });
        }

        // Lifecycle guard: strictly allowed ONLY in final COMPLETED state
        if (order.status !== 'COMPLETED') {
            return res.status(400).json({
                success: false,
                code: 'FEEDBACK_ORDER_NOT_COMPLETED',
                message: `Feedback is available only after order completion (current status: ${order.status}).`
            });
        }

        // Duplicate / retry check
        const existing = await Feedback.findOne({ orderId: order._id });
        if (existing) {
            if (existing.rating === parsedRating && (existing.comment || '') === trimmedComment) {
                return res.status(200).json({
                    success: true,
                    alreadyRecorded: true,
                    message: 'Feedback recorded.',
                    data: existing
                });
            }
            return res.status(409).json({
                success: false,
                code: 'FEEDBACK_ALREADY_SUBMITTED',
                message: 'Feedback has already been submitted for this order.',
                data: existing
            });
        }

        let feedback;
        try {
            feedback = await Feedback.create({
                orderId: order._id,
                studentId: req.user._id,
                vendorId: order.vendorId,
                rating: parsedRating,
                comment: trimmedComment
            });
        } catch (createErr) {
            if (createErr && createErr.code === 11000) {
                const raceExisting = await Feedback.findOne({ orderId: order._id });
                return res.status(409).json({
                    success: false,
                    code: 'FEEDBACK_ALREADY_SUBMITTED',
                    message: 'Feedback has already been submitted for this order.',
                    data: raceExisting
                });
            }
            throw createErr;
        }

        await syncVendorRatingFromFeedback(order.vendorId);

        res.status(201).json({
            success: true,
            message: 'Thank you for your CampZen feedback!',
            data: feedback
        });
    } catch (error) {
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Get feedback submitted for a specific order
// @route   GET /api/feedback/order/:orderId
// @access  Private (Student owner, owning Vendor, or Admin)
const getFeedbackForOrder = async (req, res, next) => {
    try {
        const { orderId } = req.params;
        if (!mongoose.Types.ObjectId.isValid(orderId)) {
            return res.status(400).json({ success: false, message: 'Invalid order ID.' });
        }

        const order = await Order.findById(orderId);
        if (!order) {
            return res.status(404).json({ success: false, message: 'Order not found.' });
        }

        let authorized = req.user.role === 'admin' || order.userId.toString() === req.user._id.toString();
        if (!authorized && ['vendor_owner', 'vendor_staff'].includes(req.user.role)) {
            const vendor = await Vendor.findOne({
                _id: order.vendorId,
                $or: [{ ownerId: req.user._id }, { staffIds: req.user._id }]
            });
            if (vendor) authorized = true;
        }

        if (!authorized) {
            return res.status(403).json({ success: false, message: 'Not authorized to access feedback for this order.' });
        }

        const feedback = await Feedback.findOne({ orderId: order._id });
        res.status(200).json({ success: true, data: feedback || null });
    } catch (error) {
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Vendor / Admin Feedback Analytics & Recent Comments (strictly scoped)
// @route   GET /api/feedback/analytics
// @access  Private (Vendor Owner, Vendor Staff, Admin)
const getFeedbackAnalytics = async (req, res, next) => {
    try {
        let matchStage = {};

        if (req.user.role === 'admin') {
            if (req.query.vendorId && mongoose.Types.ObjectId.isValid(req.query.vendorId)) {
                matchStage.vendorId = new mongoose.Types.ObjectId(req.query.vendorId);
            }
        } else if (['vendor_owner', 'vendor_staff'].includes(req.user.role)) {
            const vendor = await Vendor.findOne({
                $or: [{ ownerId: req.user._id }, { staffIds: req.user._id }]
            });
            if (!vendor) {
                return res.status(404).json({ success: false, message: 'Vendor shop not found.' });
            }
            if (req.query.vendorId && req.query.vendorId.toString() !== vendor._id.toString()) {
                return res.status(403).json({
                    success: false,
                    message: 'Vendors can only inspect feedback belonging to their own shop.'
                });
            }
            matchStage.vendorId = vendor._id;
        } else {
            return res.status(403).json({ success: false, message: 'Not authorized for feedback analytics.' });
        }

        const thirtyDaysAgo = new Date(Date.now() - 30 * 86400000);

        const [summaryAgg] = await Feedback.aggregate([
            { $match: matchStage },
            {
                $facet: {
                    totals: [
                        {
                            $group: {
                                _id: null,
                                averageRating: { $avg: '$rating' },
                                totalSubmissions: { $sum: 1 }
                            }
                        }
                    ],
                    distribution: [
                        { $group: { _id: '$rating', count: { $sum: 1 } } }
                    ],
                    trends: [
                        { $match: { createdAt: { $gte: thirtyDaysAgo } } },
                        {
                            $group: {
                                _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Kolkata' } },
                                avgRating: { $avg: '$rating' },
                                count: { $sum: 1 }
                            }
                        },
                        { $sort: { _id: 1 } }
                    ]
                }
            }
        ]);

        const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
        for (const item of summaryAgg?.distribution || []) {
            if (distribution[item._id] !== undefined) {
                distribution[item._id] = item.count;
            }
        }

        const totalsRow = summaryAgg?.totals?.[0];
        const recentDocs = await Feedback.find(matchStage)
            .sort({ createdAt: -1 })
            .limit(30)
            .populate('orderId', 'orderNumber completedAt total')
            .populate('studentId', 'name usn');

        res.status(200).json({
            success: true,
            data: {
                averageRating: totalsRow ? Number(totalsRow.averageRating.toFixed(2)) : 0,
                totalSubmissions: totalsRow ? totalsRow.totalSubmissions : 0,
                distribution,
                trends: (summaryAgg?.trends || []).map(t => ({
                    date: t._id,
                    averageRating: Number(t.avgRating.toFixed(2)),
                    count: t.count
                })),
                recentFeedback: recentDocs.map(f => ({
                    _id: f._id,
                    orderId: f.orderId?._id || f.orderId,
                    orderNumber: f.orderId?.orderNumber || '',
                    studentName: f.studentId?.name || 'Student',
                    rating: f.rating,
                    comment: f.comment || '',
                    createdAt: f.createdAt
                }))
            }
        });
    } catch (error) {
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

module.exports = {
    submitFeedback,
    getFeedbackForOrder,
    getFeedbackAnalytics
};
