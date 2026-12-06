const TRUTHY_VALUES = new Set(['true', '1', 'yes', 'on']);

const PUBLIC_AUTH_ENTRY_PATHS = [
    '/api/auth/login',
    '/api/auth/register',
    '/api/auth/signup',
    '/api/auth/verify-email',
    '/api/auth/resend-otp',
    '/api/auth/forgot-password',
    '/api/auth/reset-password',
    '/api/auth/google',
];

function isAppDisabled() {
    const raw = String(process.env.APP_DISABLED || '').trim().toLowerCase();
    return TRUTHY_VALUES.has(raw);
}

/**
 * Remote App Kill-Switch Middleware.
 * When APP_DISABLED=true in environment variables:
 * - Keeps /api/health (for Render health checks) and /api/admin (Company Admin) active.
 * - Rejects /api/auth/refresh and app API routes with 401 so installed apps wipe
 *   cached sessions and force logout to the login screen.
 * - Rejects login/register/OTP endpoints with 503 so no new sessions can be created.
 */
const appKillSwitch = (req, res, next) => {
    if (!isAppDisabled()) {
        return next();
    }

    const path = req.path || '/';

    if (
        path === '/' ||
        path === '/api' ||
        path === '/api/' ||
        path === '/api/health' ||
        path.startsWith('/api/health/') ||
        path.startsWith('/api/admin')
    ) {
        return next();
    }

    const message =
        process.env.APP_DISABLED_MESSAGE ||
        'CampZen services are temporarily unavailable. Please try again later.';

    const isAuthEntry = PUBLIC_AUTH_ENTRY_PATHS.some(
        (prefix) => path === prefix || path.startsWith(`${prefix}/`)
    );

    const statusCode = isAuthEntry ? 503 : 401;

    return res.status(statusCode).json({
        success: false,
        code: 'APP_DISABLED',
        message,
    });
};

module.exports = appKillSwitch;
module.exports.isAppDisabled = isAppDisabled;
