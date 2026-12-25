/**
 * Centralized CampZen Print, Upload & Cleanup Configuration
 */
module.exports = {
    // Smart Double-Sided Recommendation threshold (pages)
    DUPLEX_RECOMMENDATION_THRESHOLD: Math.max(2, Number(process.env.DUPLEX_RECOMMENDATION_THRESHOLD) || 10),

    // Print upload restrictions (strictly PDFs & supported raster images)
    ALLOWED_PRINT_EXTENSIONS: ['.pdf', '.jpg', '.jpeg', '.png', '.webp'],
    ALLOWED_PRINT_MIMES: ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'],
    MAX_PRINT_FILE_BYTES: 10 * 1024 * 1024,

    // Marketplace listing photo restrictions
    ALLOWED_MARKETPLACE_IMAGE_EXTENSIONS: ['.jpg', '.jpeg', '.png', '.webp'],
    ALLOWED_MARKETPLACE_IMAGE_MIMES: ['image/jpeg', 'image/png', 'image/webp'],
    MAX_MARKETPLACE_PHOTO_BYTES: 8 * 1024 * 1024,

    // Live Shop Queue definition: confirmed orders awaiting or currently in print production
    QUEUE_ELIGIBLE_ORDER_STATUSES: ['PAID', 'SENT_TO_SHOP', 'ACCEPTED', 'PRINTING', 'FINISHING'],

    // Storage retention configuration
    ABANDONED_UNATTACHED_DOC_HOURS: Math.max(1, Number(process.env.ABANDONED_UNATTACHED_DOC_HOURS) || 6),
    ABANDONED_FAILED_ORDER_HOURS: Math.max(1, Number(process.env.ABANDONED_FAILED_ORDER_HOURS) || 48)
};
