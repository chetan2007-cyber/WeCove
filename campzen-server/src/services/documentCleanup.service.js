const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const Document = require('../models/document.model');
const Order = require('../models/order.model');
const PrintJob = require('../models/printJob.model');
const printConfig = require('../config/printConfig');

const UPLOADS_ROOT = path.resolve(__dirname, '../../uploads');
const PREVIEWS_ROOT = path.join(UPLOADS_ROOT, 'previews');

const NON_TERMINAL_ORDER_STATUSES = [
    'PAYMENT_PENDING',
    'PAID',
    'SENT_TO_SHOP',
    'ACCEPTED',
    'PRINTING',
    'FINISHING',
    'READY',
    'OUT_FOR_DELIVERY'
];

const INCOMPLETE_JOB_STATES = [
    'CREATED',
    'VALIDATED',
    'READY_FOR_AGENT',
    'SUBMITTING',
    'ACCEPTED_BY_SPOOLER',
    'PRINT_STATUS_PENDING',
    'PRINTED_PENDING_QC',
    'SUBMISSION_FAILED',
    'PRINTER_OFFLINE',
    'RECONCILIATION_REQUIRED'
];

function safeUnlink(absPath) {
    if (!absPath) return { removed: false, bytes: 0 };
    try {
        if (fs.existsSync(absPath)) {
            const st = fs.statSync(absPath);
            fs.unlinkSync(absPath);
            return { removed: true, bytes: st.size || 0 };
        }
    } catch (err) {
        console.warn(`[Cleanup] Failed unlinking ${absPath}:`, err.message);
    }
    return { removed: false, bytes: 0 };
}

function safeRmDir(absDir) {
    if (!absDir) return { removedCount: 0, bytes: 0 };
    let removedCount = 0;
    let bytes = 0;
    try {
        if (fs.existsSync(absDir)) {
            const entries = fs.readdirSync(absDir);
            for (const entry of entries) {
                const full = path.join(absDir, entry);
                const st = fs.statSync(full);
                if (st.isFile()) {
                    bytes += st.size || 0;
                    removedCount++;
                }
            }
            fs.rmSync(absDir, { recursive: true, force: true });
        }
    } catch (err) {
        console.warn(`[Cleanup] Failed removing dir ${absDir}:`, err.message);
    }
    return { removedCount, bytes };
}

/**
 * Verify that all PrintJobs associated with an order have authoritatively reached COMPLETED.
 * NEVER considers ACCEPTED_BY_SPOOLER alone as completed.
 */
async function areAllOrderPrintJobsCompleted(orderId) {
    const jobs = await PrintJob.find({ orderId }).select('executionState');
    if (!jobs || jobs.length === 0) return false;
    return jobs.every(j => j.executionState === 'COMPLETED');
}

/**
 * Gather all Document IDs associated with a Document tree (original, cleaned copy, merged sources).
 */
async function expandRelatedDocumentIds(rootDocIds) {
    const seen = new Set(rootDocIds.filter(Boolean).map(id => id.toString()));
    const queue = Array.from(seen);

    while (queue.length > 0) {
        const currentId = queue.shift();
        const doc = await Document.findById(currentId).select('parentOriginalDocumentId sourceDocumentIds');
        if (!doc) continue;

        if (doc.parentOriginalDocumentId) {
            const pId = doc.parentOriginalDocumentId.toString();
            if (!seen.has(pId)) {
                seen.add(pId);
                queue.push(pId);
            }
        }
        if (Array.isArray(doc.sourceDocumentIds)) {
            for (const sId of doc.sourceDocumentIds) {
                if (sId) {
                    const str = sId.toString();
                    if (!seen.has(str)) {
                        seen.add(str);
                        queue.push(str);
                    }
                }
            }
        }
    }
    return Array.from(seen);
}

/**
 * Check if any active order or incomplete print job still depends on this Document ID.
 */
async function isDocumentSafeToDelete(documentId) {
    const relatedDocs = await Document.find({
        $or: [
            { _id: documentId },
            { parentOriginalDocumentId: documentId },
            { sourceDocumentIds: documentId }
        ]
    }).select('_id');

    const checkDocIds = relatedDocs.map(d => d._id);

    const activeJobs = await PrintJob.find({
        documentId: { $in: checkDocIds },
        executionState: { $in: INCOMPLETE_JOB_STATES }
    }).select('orderId executionState');

    if (activeJobs.length > 0) {
        return {
            safe: false,
            reason: `Document has ${activeJobs.length} incomplete PrintJob(s) (state: ${activeJobs[0].executionState}).`
        };
    }

    const activeOrders = await Order.find({
        status: { $in: NON_TERMINAL_ORDER_STATUSES },
        $or: [
            { 'items.documentId': { $in: checkDocIds } },
            { printJobId: { $in: await PrintJob.find({ documentId: { $in: checkDocIds } }).distinct('_id') } }
        ]
    }).select('_id status');

    if (activeOrders.length > 0) {
        return {
            safe: false,
            reason: `Document is referenced by active Order ${activeOrders[0]._id} (status: ${activeOrders[0].status}).`
        };
    }

    return { safe: true };
}

/**
 * Remove GridFS metadata + binary chunks if any document references a GridFS file ID.
 */
async function cleanupGridFsIfPresent(doc) {
    try {
        const db = mongoose.connection?.db;
        if (!db) return 0;
        const gridId = doc.gridFsFileId || null;
        if (!gridId) return 0;

        const chunksColl = db.collection('fs.chunks');
        const filesColl = db.collection('fs.files');
        const delChunks = await chunksColl.deleteMany({ files_id: gridId });
        const delFiles = await filesColl.deleteMany({ _id: gridId });
        return (delChunks?.deletedCount || 0) + (delFiles?.deletedCount || 0);
    } catch (_) {
        return 0;
    }
}

/**
 * Idempotent binary purge for a single Document + generated print packages & previews.
 * Retains essential document metadata (originalFilename, pageCount, fileSize) for order history.
 */
async function purgeDocumentStorage(documentId, { reason = 'completed_order' } = {}) {
    const safety = await isDocumentSafeToDelete(documentId);
    if (!safety.safe) {
        return { status: 'SKIPPED_ACTIVE_DEPENDENCY', reason: safety.reason };
    }

    const doc = await Document.findOneAndUpdate(
        {
            _id: documentId,
            cleanupStatus: { $in: ['PENDING', 'ELIGIBLE', 'CLEANUP_FAILED'] },
            isDeleted: false
        },
        {
            $set: { cleanupStatus: 'PROCESSING' },
            $inc: { cleanupAttempts: 1 }
        },
        { returnDocument: 'after' }
    ).select('+fileData');

    if (!doc) {
        return { status: 'NOOP_ALREADY_HANDLED' };
    }

    let freedBytes = 0;
    try {
        if (doc.fileData && Buffer.isBuffer(doc.fileData)) {
            freedBytes += doc.fileData.length;
        }

        if (doc.storageKeyOriginal) {
            const origPath = path.join(UPLOADS_ROOT, path.basename(doc.storageKeyOriginal));
            freedBytes += safeUnlink(origPath).bytes;

            // Clean any converted PDF sibling created from raster images
            if (/\.(jpe?g|png|webp)$/i.test(origPath)) {
                const sibPdf = origPath.replace(/\.(jpe?g|png|webp)$/i, '.pdf');
                freedBytes += safeUnlink(sibPdf).bytes;
            }
        }

        if (doc.storageKeyPdf) {
            const pdfKeyPath = path.join(UPLOADS_ROOT, path.basename(doc.storageKeyPdf));
            freedBytes += safeUnlink(pdfKeyPath).bytes;
        }

        const previewDir = path.join(PREVIEWS_ROOT, doc._id.toString());
        freedBytes += safeRmDir(previewDir).bytes;

        await cleanupGridFsIfPresent(doc);

        await Document.updateOne(
            { _id: doc._id },
            {
                $unset: { fileData: 1 },
                $set: {
                    isDeleted: true,
                    cleanupStatus: 'DELETED',
                    cleanupProcessedAt: new Date(),
                    cleanedFileBytes: freedBytes || doc.fileSize || 0,
                    cleanupError: null
                }
            }
        );

        console.log(`[Cleanup] Purged Document ${doc._id} (${doc.originalFilename}) reason=${reason}, freedBytes=${freedBytes}`);
        return { status: 'DELETED', freedBytes };
    } catch (err) {
        await Document.updateOne(
            { _id: doc._id },
            {
                $set: {
                    cleanupStatus: 'CLEANUP_FAILED',
                    cleanupError: err.message
                }
            }
        ).catch(() => {});
        console.error(`[Cleanup] Failed purging Document ${doc._id}:`, err.message);
        return { status: 'CLEANUP_FAILED', error: err.message };
    }
}

/**
 * Purge PrintJob derived artifacts (print-ready PDF & info-sheet PDF) after order completion.
 */
function purgePrintJobArtifacts(printJob) {
    let freed = 0;
    if (printJob.printReadyStorageKey) {
        const key = path.basename(printJob.printReadyStorageKey);
        freed += safeUnlink(path.join(UPLOADS_ROOT, 'print-ready', key)).bytes;
        freed += safeUnlink(path.join(UPLOADS_ROOT, key)).bytes;
    }
    if (printJob.informationSheetKey) {
        const key = path.basename(printJob.informationSheetKey);
        freed += safeUnlink(path.join(UPLOADS_ROOT, 'info-sheets', key)).bytes;
        freed += safeUnlink(path.join(UPLOADS_ROOT, key)).bytes;
    }
    return freed;
}

/**
 * Authoritative completion cleanup trigger:
 * Only runs once Order is COMPLETED AND all dependent PrintJobs are COMPLETED.
 */
async function cleanupCompletedOrderDocuments(orderId) {
    const order = await Order.findById(orderId);
    if (!order || order.status !== 'COMPLETED') {
        return { triggered: false, reason: 'Order is not in COMPLETED state.' };
    }

    const jobs = await PrintJob.find({ orderId: order._id });
    if (jobs.length === 0) {
        return { triggered: false, reason: 'No print jobs attached to order.' };
    }

    const allDone = await areAllOrderPrintJobsCompleted(order._id);
    if (!allDone) {
        return { triggered: false, reason: 'One or more print jobs have not yet completed printing.' };
    }

    const rootDocIds = [];
    for (const j of jobs) {
        if (j.documentId) rootDocIds.push(j.documentId);
        purgePrintJobArtifacts(j);
    }
    if (Array.isArray(order.items)) {
        for (const item of order.items) {
            if (item.documentId) rootDocIds.push(item.documentId);
        }
    }

    const allDocIds = await expandRelatedDocumentIds(rootDocIds);
    await Document.updateMany(
        { _id: { $in: allDocIds }, cleanupStatus: 'PENDING', isDeleted: false },
        { $set: { cleanupStatus: 'ELIGIBLE', cleanupEligibleAt: new Date() } }
    );

    const results = [];
    for (const dId of allDocIds) {
        const res = await purgeDocumentStorage(dId, { reason: 'order_completed', sourceOrderId: order._id });
        results.push({ documentId: dId, ...res });
    }

    return { triggered: true, results };
}

/**
 * Scheduled & on-demand reconciliation:
 * 1) Retry ELIGIBLE or CLEANUP_FAILED documents
 * 2) Clean documents belonging to COMPLETED orders that missed immediate purge
 * 3) Enforce retention policy for expired/cancelled/abandoned documents
 */
async function reconcilePendingCleanups() {
    let cleaned = 0;
    let failed = 0;

    // 1. Retry ELIGIBLE / CLEANUP_FAILED documents
    const retryDocs = await Document.find({
        cleanupStatus: { $in: ['ELIGIBLE', 'CLEANUP_FAILED'] },
        isDeleted: false
    }).select('_id').limit(100);

    for (const d of retryDocs) {
        const r = await purgeDocumentStorage(d._id, { reason: 'reconciliation_retry' });
        if (r.status === 'DELETED') cleaned++;
        else if (r.status === 'CLEANUP_FAILED') failed++;
    }

    // 2. Clean completed orders that still have PENDING docs
    const completedOrders = await Order.find({ status: 'COMPLETED' }).sort({ updatedAt: -1 }).limit(100).select('_id');
    for (const o of completedOrders) {
        const r = await cleanupCompletedOrderDocuments(o._id);
        if (r.triggered && Array.isArray(r.results)) {
            cleaned += r.results.filter(x => x.status === 'DELETED').length;
        }
    }

    // 3. Abandoned unattached uploads + expired docs + old cancelled orders
    const now = new Date();
    const unattachedCutoff = new Date(Date.now() - printConfig.ABANDONED_UNATTACHED_DOC_HOURS * 3600 * 1000);
    const failedOrderCutoff = new Date(Date.now() - printConfig.ABANDONED_FAILED_ORDER_HOURS * 3600 * 1000);

    const candidateExpired = await Document.find({
        isDeleted: false,
        cleanupStatus: { $in: ['PENDING', 'CLEANUP_FAILED'] },
        $or: [
            { expiresAt: { $lt: now } },
            { createdAt: { $lt: unattachedCutoff } }
        ]
    }).select('_id createdAt expiresAt').limit(100);

    for (const d of candidateExpired) {
        const linkedJobCount = await PrintJob.countDocuments({ documentId: d._id });
        if (linkedJobCount === 0 && (d.createdAt < unattachedCutoff || (d.expiresAt && d.expiresAt < now))) {
            const r = await purgeDocumentStorage(d._id, { reason: 'abandoned_or_expired' });
            if (r.status === 'DELETED') cleaned++;
            continue;
        }

        if (linkedJobCount > 0) {
            const jobs = await PrintJob.find({ documentId: d._id }).select('orderId executionState updatedAt');
            const allCancelledOrOldFailed = jobs.every(j =>
                j.executionState === 'CANCELLED' ||
                (['SUBMISSION_FAILED', 'PRINTER_OFFLINE', 'RECONCILIATION_REQUIRED'].includes(j.executionState) &&
                    j.updatedAt < failedOrderCutoff)
            );
            if (allCancelledOrOldFailed) {
                const r = await purgeDocumentStorage(d._id, { reason: 'cancelled_or_expired_failed' });
                if (r.status === 'DELETED') cleaned++;
            }
        }
    }

    return { cleaned, failed };
}

/**
 * Storage & Cleanup Telemetry
 */
async function getStorageMetrics() {
    const [agg] = await Document.aggregate([
        {
            $group: {
                _id: null,
                totalDocumentRecords: { $sum: 1 },
                activeDocumentsCount: { $sum: { $cond: [{ $eq: ['$isDeleted', false] }, 1, 0] } },
                deletedDocumentsCount: { $sum: { $cond: [{ $eq: ['$isDeleted', true] }, 1, 0] } },
                logicalStoredBytes: {
                    $sum: { $cond: [{ $eq: ['$isDeleted', false] }, { $ifNull: ['$fileSize', 0] }, 0] }
                },
                freedBytes: {
                    $sum: { $cond: [{ $eq: ['$isDeleted', true] }, { $ifNull: ['$cleanedFileBytes', '$fileSize'] }, 0] }
                },
                pendingCleanupCount: {
                    $sum: { $cond: [{ $in: ['$cleanupStatus', ['PENDING', 'ELIGIBLE', 'PROCESSING']] }, 1, 0] }
                },
                failedCleanupCount: {
                    $sum: { $cond: [{ $eq: ['$cleanupStatus', 'CLEANUP_FAILED'] }, 1, 0] }
                }
            }
        }
    ]);

    // Check orphaned disk files inside uploads root
    let orphanedFilesCount = 0;
    let orphanedDiskBytes = 0;
    try {
        if (fs.existsSync(UPLOADS_ROOT)) {
            const activeKeys = new Set(
                (await Document.find({ isDeleted: false }).select('storageKeyOriginal storageKeyPdf'))
                    .flatMap(d => [d.storageKeyOriginal, d.storageKeyPdf].filter(Boolean))
                    .map(k => path.basename(k))
            );
            const entries = fs.readdirSync(UPLOADS_ROOT);
            for (const entry of entries) {
                const abs = path.join(UPLOADS_ROOT, entry);
                const st = fs.statSync(abs);
                if (st.isFile() && !activeKeys.has(entry) && /\.(pdf|jpe?g|png|webp)$/i.test(entry)) {
                    orphanedFilesCount++;
                    orphanedDiskBytes += st.size || 0;
                }
            }
        }
    } catch (_) { }

    let mongoStats = null;
    try {
        const stats = await mongoose.connection.db.collection('documents').stats();
        mongoStats = {
            logicalDataSizeBytes: stats.size || 0,
            allocatedStorageSizeBytes: stats.storageSize || 0,
            totalIndexSizeBytes: stats.totalIndexSize || 0
        };
    } catch (_) {
        mongoStats = null;
    }

    return {
        totalDocumentRecords: agg?.totalDocumentRecords || 0,
        activeDocumentsCount: agg?.activeDocumentsCount || 0,
        deletedDocumentsCount: agg?.deletedDocumentsCount || 0,
        logicalStoredBytes: agg?.logicalStoredBytes || 0,
        freedBytes: agg?.freedBytes || 0,
        pendingCleanupCount: agg?.pendingCleanupCount || 0,
        failedCleanupCount: agg?.failedCleanupCount || 0,
        orphanedFilesCount,
        orphanedDiskBytes,
        mongoCollectionStats: mongoStats,
        measuredAt: new Date().toISOString()
    };
}

module.exports = {
    areAllOrderPrintJobsCompleted,
    isDocumentSafeToDelete,
    purgeDocumentStorage,
    cleanupCompletedOrderDocuments,
    reconcilePendingCleanups,
    getStorageMetrics
};
