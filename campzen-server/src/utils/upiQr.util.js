const sharp = require('sharp');
const jsQR = require('jsqr');

const UPI_ID_REGEX = /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/;

function isValidUpiId(upiId) {
    if (typeof upiId !== 'string') return false;
    return UPI_ID_REGEX.test(upiId.trim());
}

/**
 * Parse a standard NPCI upi://pay?... URI string safely.
 */
function parseUpiUri(rawPayload) {
    if (typeof rawPayload !== 'string') return null;
    const trimmed = rawPayload.trim();
    if (!trimmed.toLowerCase().startsWith('upi://pay')) {
        return null;
    }

    try {
        const queryIdx = trimmed.indexOf('?');
        const queryString = queryIdx >= 0 ? trimmed.slice(queryIdx + 1) : '';
        const params = new URLSearchParams(queryString);
        const pa = (params.get('pa') || '').trim().toLowerCase();
        const pn = (params.get('pn') || '').trim();
        const tr = (params.get('tr') || '').trim();
        const tn = (params.get('tn') || '').trim();
        const am = (params.get('am') || '').trim();
        const cu = (params.get('cu') || '').trim();
        const aid = (params.get('aid') || '').trim();
        return { raw: trimmed, pa, pn, tr, tn, am, cu, aid };
    } catch {
        return null;
    }
}

/**
 * Attempt to decode a QR code from an unmodified image buffer using sharp + jsQR.
 * Image manipulation happens strictly in memory for decoding only; caller keeps raw buffer intact.
 */
async function decodeUpiQrBuffer(qrBuffer) {
    if (!Buffer.isBuffer(qrBuffer) || qrBuffer.length === 0) {
        return { ok: false, reason: 'QR image buffer is empty or invalid' };
    }

    const attempts = [
        async () => {
            const { data, info } = await sharp(qrBuffer)
                .ensureAlpha()
                .raw()
                .toBuffer({ resolveWithObject: true });
            return { data, info };
        },
        async () => {
            const { data, info } = await sharp(qrBuffer)
                .resize({ width: 900, withoutEnlargement: false })
                .grayscale()
                .normalise()
                .ensureAlpha()
                .raw()
                .toBuffer({ resolveWithObject: true });
            return { data, info };
        }
    ];

    for (const runAttempt of attempts) {
        try {
            const { data, info } = await runAttempt();
            const decoded = jsQR(new Uint8ClampedArray(data), info.width, info.height, {
                inversionAttempts: 'attemptBoth'
            });
            if (decoded && decoded.data) {
                const parsed = parseUpiUri(decoded.data);
                if (!parsed || !parsed.pa) {
                    return {
                        ok: false,
                        rawPayload: decoded.data,
                        reason: 'Decoded QR payload is not a valid UPI payment URI (missing pa parameter)'
                    };
                }
                return {
                    ok: true,
                    rawPayload: decoded.data,
                    parsed
                };
            }
        } catch (err) {
            return { ok: false, reason: `QR decode error: ${err.message}` };
        }
    }

    return { ok: false, reason: 'Unable to detect a readable UPI QR code in the supplied image' };
}

/**
 * Verify that the supplied QR image decodes cleanly and its pa= UPI ID matches vendorUpiId.
 */
async function verifyVendorQrMatch(vendorUpiId, qrBuffer) {
    const normalizedUpiId = typeof vendorUpiId === 'string' ? vendorUpiId.trim().toLowerCase() : '';
    if (!isValidUpiId(normalizedUpiId)) {
        return {
            matched: false,
            qrVerificationStatus: 'UNREADABLE',
            decodedQrUpiId: '',
            decodedQrPayload: '',
            decodedPayeeName: '',
            reason: 'Vendor UPI ID format is invalid'
        };
    }

    const decodeResult = await decodeUpiQrBuffer(qrBuffer);
    if (!decodeResult.ok) {
        return {
            matched: false,
            qrVerificationStatus: 'UNREADABLE',
            decodedQrUpiId: '',
            decodedQrPayload: decodeResult.rawPayload || '',
            decodedPayeeName: '',
            reason: decodeResult.reason
        };
    }

    const decodedPa = decodeResult.parsed.pa;
    if (decodedPa !== normalizedUpiId) {
        return {
            matched: false,
            qrVerificationStatus: 'MISMATCH',
            decodedQrUpiId: decodedPa,
            decodedQrPayload: decodeResult.rawPayload,
            decodedPayeeName: decodeResult.parsed.pn || '',
            reason: `QR UPI ID (${decodedPa}) does not match configured vendor UPI ID (${normalizedUpiId})`
        };
    }

    return {
        matched: true,
        qrVerificationStatus: 'VERIFIED',
        decodedQrUpiId: decodedPa,
        decodedQrPayload: decodeResult.rawPayload,
        decodedPayeeName: decodeResult.parsed.pn || '',
        reason: null
    };
}

/**
 * Construct an NPCI-compliant upi://pay deep-link intent URI using %20 encoding.
 */
function buildUpiPaymentUri({ upiId, payeeName, transactionReference, note, amount }) {
    const cleanUpi = String(upiId || '').trim().toLowerCase();
    const cleanName = String(payeeName || 'CampZen Merchant').trim().slice(0, 60);
    const cleanTr = String(transactionReference || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 35);
    const cleanNote = String(note || 'CampZen Print Order').trim().slice(0, 80);
    const formattedAmount = Number(amount).toFixed(2);

    const pairs = [
        ['pa', cleanUpi],
        ['pn', cleanName],
        ['tr', cleanTr],
        ['tn', cleanNote],
        ['am', formattedAmount],
        ['cu', 'INR']
    ];

    const query = pairs
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&');

    return `upi://pay?${query}`;
}

module.exports = {
    isValidUpiId,
    parseUpiUri,
    decodeUpiQrBuffer,
    verifyVendorQrMatch,
    buildUpiPaymentUri
};
