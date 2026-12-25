const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
const Document = require('../models/document.model');
const Order = require('../models/order.model');
const OrderEvent = require('../models/orderEvent.model');
const { reconcilePendingCleanups } = require('../services/documentCleanup.service');

const cleanupExpiredDocuments = async () => {
    console.log('[Cron] Starting document cleanup & orphaned reconciliation...');
    try {
        const result = await reconcilePendingCleanups();
        console.log(`[Cron] Cleanup complete. Purged=${result.cleaned}, Failed=${result.failed}.`);
    } catch (error) {
        console.error('[Cron] Document cleanup failed:', error.message);
    }
};

const cancelStaleOrders = async () => {
    console.log('[Cron] Checking for stale unpaid orders...');
    try {
        // Find orders older than 24 hours that are still pending payment
        const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const staleOrders = await Order.find({
            status: 'PAYMENT_PENDING',
            createdAt: { $lt: yesterday }
        });

        let cancelledCount = 0;
        for (const order of staleOrders) {
            order.status = 'CANCELLED';
            order.cancelledReason = 'Payment timeout (24h)';
            await order.save();

            await OrderEvent.create({
                orderId: order._id,
                fromStatus: 'PAYMENT_PENDING',
                toStatus: 'CANCELLED',
                actorId: order.userId, // System automated action, mapped to the user
                note: 'System auto-cancelled due to 24h payment timeout'
            });
            cancelledCount++;
        }
        console.log(`[Cron] Stale order check complete. Cancelled ${cancelledCount} order(s).`);
    } catch (error) {
        console.error('[Cron] Stale order check failed:', error.message);
    }
};

const startCronJobs = () => {
    // Reconcile pending/failed/expired document cleanups every 15 minutes
    cron.schedule('*/15 * * * *', async () => {
        await cleanupExpiredDocuments();
    });

    // Run every night at Midnight (0 0 * * *)
    cron.schedule('0 0 * * *', async () => {
        console.log('[Cron] Running nightly maintenance tasks...');
        await cleanupExpiredDocuments();
        await cancelStaleOrders();
    });
    console.log('✅ Background Cron Jobs initialized.');
};

module.exports = { startCronJobs, cleanupExpiredDocuments, cancelStaleOrders };