/**
 * Sliding-window in-memory rate limiter for CampZen API endpoints.
 * Automatically disabled only when NODE_ENV === 'test' unless ENABLE_RATE_LIMIT_TEST === 'true'.
 */
const buckets = new Map();

function createRateLimiter({ windowMs = 60000, max = 120, keyPrefix = 'global', message = 'Too many requests. Please slow down.' } = {}) {
    return (req, res, next) => {
        if (process.env.NODE_ENV === 'test' && process.env.ENABLE_RATE_LIMIT_TEST !== 'true') {
            return next();
        }

        const now = Date.now();
        const ip = (req.headers['x-forwarded-for'] || req.ip || 'unknown').toString().split(',')[0].trim();
        const userId = req.user?._id ? String(req.user._id) : 'anon';
        const key = `${keyPrefix}:${ip}:${userId}`;

        let entry = buckets.get(key);
        if (!entry || entry.resetAt <= now) {
            entry = { count: 1, resetAt: now + windowMs };
            buckets.set(key, entry);
        } else {
            entry.count += 1;
        }

        if (buckets.size > 10000) {
            for (const [k, v] of buckets.entries()) {
                if (v.resetAt <= now) buckets.delete(k);
            }
        }

        if (entry.count > max) {
            const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
            res.setHeader('Retry-After', String(retryAfterSec));
            return res.status(429).json({
                success: false,
                errorCode: 'RATE_LIMITED',
                retryAfterSeconds: retryAfterSec,
                message
            });
        }

        next();
    };
}

module.exports = { createRateLimiter };
