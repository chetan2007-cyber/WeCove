const os = require('os');
const Vendor = require('../models/vendor.model');
const RateCard = require('../models/rateCard.model');
const FinishingRate = require('../models/finishingRate.model');
const RateAuditLog = require('../models/rateAuditLog.model');
const paginate = require('../utils/pagination.util');
const { seedDefaultRatesForVendor } = require('../utils/defaultRateCards.util');

const ALLOWED_PAPER_SIZES = ['A4', 'A3', 'Legal'];
const ALLOWED_PAPER_TYPES = ['70gsm', '80gsm', '100gsm', 'glossy'];
const ALLOWED_COLOR_MODES = ['B&W', 'Color'];
const ALLOWED_SIDES = ['single', 'double'];
const ALLOWED_FINISHING_TYPES = ['spiral_binding', 'comb_binding', 'hardbound', 'stapling', 'lamination'];

// @desc    Register a new vendor shop
// @route   POST /api/vendors
// @access  Private/Vendor Owner
const createVendor = async (req, res, next) => {
    try {
        // Prevent a single user from creating multiple shops in the MVP
        const existingVendor = await Vendor.findOne({ ownerId: req.user.id });
        if (existingVendor) {
            return res.status(400).json({ success: false, message: 'You already have a registered shop.' });
        }

        // Attach the authenticated user's ID as the owner
        const vendorData = { ...req.body, ownerId: req.user.id };
        if (!vendorData.operatingHours) {
            vendorData.operatingHours = { open: '09:00', close: '16:00', daysOpen: [0, 1, 2, 3, 4, 5, 6] };
        } else if (!vendorData.operatingHours.daysOpen || vendorData.operatingHours.daysOpen.length === 0) {
            vendorData.operatingHours.daysOpen = [0, 1, 2, 3, 4, 5, 6];
        }

        const vendor = await Vendor.create(vendorData);
        await seedDefaultRatesForVendor(vendor._id);
        res.status(201).json({ success: true, data: vendor });
    } catch (error) {
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Get vendor's own shop details
// @route   GET /api/vendors/me
// @access  Private/Vendor Owner or Staff
const getMyVendor = async (req, res, next) => {
    try {
        // Find shop where user is owner or staff
        let vendor = await Vendor.findOne({
            $or: [{ ownerId: req.user.id }, { staffIds: req.user.id }]
        }).populate('collegeId', 'name');

        if (!vendor) {
            // Auto-provision shop for vendor owner or admin if not found
            if (['vendor_owner', 'vendor_staff', 'admin'].includes(req.user.role)) {
                const College = require('../models/college.model');
                const defaultCollege = (await College.findOne({ isActive: true })) || (await College.findOne({}));
                vendor = await Vendor.create({
                    name: `${req.user.name || 'Campus'}'s Print Shop`,
                    ownerId: req.user.id,
                    collegeId: defaultCollege ? defaultCollege._id : undefined,
                    address: {
                        line1: 'Campus Print Station',
                        landmark: 'Home Desk'
                    },
                    location: {
                        type: 'Point',
                        coordinates: [76.6669, 12.3615]
                    },
                    operatingHours: {
                        open: '09:00',
                        close: '16:00',
                        daysOpen: [0, 1, 2, 3, 4, 5, 6]
                    },
                    source: 'CAMPZEN',
                    status: 'active',
                    queueInfo: {
                        isAcceptingOrders: true,
                        maxOrdersPerHour: 50
                    }
                });

                try {
                    await seedDefaultRatesForVendor(vendor._id);
                } catch (seedErr) {
                    console.warn('[getMyVendor] Rate card seed warning:', seedErr.message);
                }

                if (defaultCollege) {
                    vendor.collegeId = defaultCollege;
                }
            } else {
                return res.status(404).json({ success: false, message: 'Shop not found' });
            }
        }

        res.status(200).json({ success: true, data: vendor });
    } catch (error) {
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Update vendor's own shop details (hours, capacity, capabilities, queue status)
// @route   PUT /api/vendors/me
// @access  Private/Vendor Owner or Admin
const updateMyVendor = async (req, res, next) => {
    try {
        const vendor = await Vendor.findOne({ ownerId: req.user.id });
        if (!vendor && req.user.role !== 'admin') {
            return res.status(404).json({ success: false, message: 'Shop not found' });
        }

        const allowedUpdates = [
            'name', 'address', 'operatingHours', 'capacity',
            'capabilities', 'delivery', 'schedulingFee', 'queueInfo'
        ];

        const targetVendor = vendor || await Vendor.findById(req.body.vendorId);
        if (!targetVendor) return res.status(404).json({ success: false, message: 'Shop not found' });

        allowedUpdates.forEach(field => {
            if (req.body[field] !== undefined) {
                targetVendor[field] = req.body[field];
            }
        });

        await targetVendor.save();
        res.status(200).json({ success: true, data: targetVendor });
    } catch (error) {
        next ? next(error) : res.status(500).json({ success: false, message: error.message });
    }
};

// Utility: Calculate Haversine distance in meters
const calculateDistanceMeters = (lat1, lon1, lat2, lon2) => {
    const R = 6371000; // Earth radius in meters
    const toRad = deg => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return Math.round(R * c);
};

// Utility: Check if shop is currently open based on store timezone (default Asia/Kolkata) and operating hours
const isShopOpenNow = (operatingHours, storeTimezone = 'Asia/Kolkata') => {
    if (!operatingHours) return true;
    const now = new Date();
    const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: storeTimezone || 'Asia/Kolkata',
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
    });
    const parts = formatter.formatToParts(now);
    const weekdayShort = parts.find(p => p.type === 'weekday')?.value?.toLowerCase();
    const dayMap = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
    const currentDay = dayMap[weekdayShort] !== undefined ? dayMap[weekdayShort] : now.getDay();

    if (operatingHours.daysOpen && operatingHours.daysOpen.length > 0) {
        if (!operatingHours.daysOpen.includes(currentDay)) {
            return false;
        }
    }
    const rawHour = Number(parts.find(p => p.type === 'hour')?.value || 0);
    const curHour = rawHour === 24 ? 0 : rawHour;
    const curMin = Number(parts.find(p => p.type === 'minute')?.value || 0);
    const currentMinutes = curHour * 60 + curMin;
    const [openH, openM] = (operatingHours.open || '09:00').split(':').map(Number);
    const [closeH, closeM] = (operatingHours.close || '16:00').split(':').map(Number);
    const openTotal = openH * 60 + openM;
    const closeTotal = closeH * 60 + closeM;
    return currentMinutes >= openTotal && currentMinutes < closeTotal;
};

// @desc    List / search vendors with filters, 1km geospatial radius, and live queue
// @route   GET /api/vendors
// @access  Private
const getVendors = async (req, res, next) => {
    try {
        const { collegeId, search, colorPrinting, binding, lat, lng } = req.query;
        const Order = require('../models/order.model');

        // Authoritative partner rule: Genuine CampZen/Kami vendor, active, and approved
        let query = {
            status: 'active',
            isApproved: true,
            source: { $in: ['KAMI', 'CAMPZEN'] }
        };

        if (collegeId) query.collegeId = collegeId;
        if (search) query.name = { $regex: search, $options: 'i' };
        if (colorPrinting === 'true') query['capabilities.colorPrinting'] = true;
        if (binding) query['capabilities.bindingTypes'] = binding;

        let userLat = null;
        let userLng = null;

        // Authoritative 1 km rule enforcement via MongoDB geospatial index
        if (lat !== undefined && lng !== undefined) {
            const parsedLat = parseFloat(lat);
            const parsedLng = parseFloat(lng);
            if (!isNaN(parsedLat) && !isNaN(parsedLng)) {
                userLat = parsedLat;
                userLng = parsedLng;
                const radiusInRadians = 1000 / 6378137; // 1000 meters in radians
                query.location = {
                    $geoWithin: {
                        $centerSphere: [[parsedLng, parsedLat], radiusInRadians] // GeoJSON [longitude, latitude]
                    }
                };
            }
        }

        const paginatedData = await paginate(Vendor, query, req.query);
        const vendors = paginatedData.results;

        // Populate owner to ensure owner account verification is genuine
        const populatedVendors = await Vendor.populate(vendors, {
            path: 'ownerId',
            select: 'name email role isVerified'
        });

        // Strict authoritative eligibility rule:
        // Must be active, approved, genuine CampZen/Kami source, and owned by a verified vendor_owner or admin
        const eligibleVendors = populatedVendors.filter(v => {
            const owner = v.ownerId;
            return (
                v.status === 'active' &&
                v.isApproved === true &&
                (v.source === 'KAMI' || v.source === 'CAMPZEN') &&
                owner &&
                owner.isVerified === true &&
                (owner.role === 'vendor_owner' || owner.role === 'admin')
            );
        });

        // Fetch live shop queue counts across all confirmed orders awaiting/in production
        const { QUEUE_ELIGIBLE_ORDER_STATUSES } = require('../config/printConfig');
        const vendorIds = eligibleVendors.map(v => v._id);
        const queueCalculatedAt = new Date().toISOString();
        let queueMap = {};
        let queueStatus = 'AVAILABLE';
        try {
            const activeQueueAgg = await Order.aggregate([
                {
                    $match: {
                        vendorId: { $in: vendorIds },
                        status: { $in: QUEUE_ELIGIBLE_ORDER_STATUSES }
                    }
                },
                {
                    $group: {
                        _id: '$vendorId',
                        count: { $sum: 1 }
                    }
                }
            ]);
            activeQueueAgg.forEach(item => {
                queueMap[item._id.toString()] = item.count;
            });
        } catch (qErr) {
            console.warn('[Vendor Queue Aggregation Error]', qErr.message);
            queueStatus = 'UNAVAILABLE';
        }

        const now = Date.now();
        const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

        // Enrich vendors with distance, open status, live queue count, and 7-day "New on CampZen" badge
        const enrichedVendors = eligibleVendors.map(v => {
            const vObj = v.toObject ? v.toObject() : v;
            let distance = null;
            if (userLat !== null && userLng !== null) {
                let vLat = null;
                let vLng = null;
                if (vObj.location && Array.isArray(vObj.location.coordinates) && vObj.location.coordinates.length === 2) {
                    [vLng, vLat] = vObj.location.coordinates;
                } else if (vObj.address?.lat !== undefined && vObj.address?.lng !== undefined) {
                    vLat = vObj.address.lat;
                    vLng = vObj.address.lng;
                }

                if (vLat !== null && vLng !== null && !isNaN(vLat) && !isNaN(vLng) && (vLat !== 0 || vLng !== 0)) {
                    distance = calculateDistanceMeters(userLat, userLng, vLat, vLng);
                }
            }

            const activeQueueCount = queueStatus === 'AVAILABLE'
                ? (queueMap[vObj._id.toString()] || 0)
                : null;
            const effectiveAvailability = typeof v.getEffectiveAvailability === 'function'
                ? v.getEffectiveAvailability()
                : { isAvailable: isShopOpenNow(vObj.operatingHours, vObj.storeTimezone), status: 'OPEN', reason: '' };
            const isOpen = effectiveAvailability.isAvailable;

            const activationDate = vObj.partnerActivatedAt || vObj.createdAt;
            const activationTime = new Date(activationDate).getTime();
            const ageMs = now - activationTime;
            const isNewPartner = !isNaN(activationTime) && ageMs >= 0 && ageMs < SEVEN_DAYS_MS;

            return {
                ...vObj,
                isCampZenPartner: true,
                isKamiPartner: true,
                orderable: true,
                isNewPartner,
                partnerActivatedAt: activationDate,
                distance,
                isOpen,
                activeQueueCount,
                queueStatus,
                queueCalculatedAt
            };
        });

        if (userLat !== null && userLng !== null) {
            enrichedVendors.sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity));
        }

        // Discover and deduplicate Google Places within 1 km
        let discoveredGooglePlaces = [];
        if (userLat !== null && userLng !== null) {
            try {
                const { discoverGooglePlaces, deduplicatePlaces } = require('../services/googlePlaces.service');
                const rawGooglePlaces = await discoverGooglePlaces({
                    lat: userLat,
                    lng: userLng,
                    radius: 1000,
                    query: search || ''
                });
                discoveredGooglePlaces = deduplicatePlaces(rawGooglePlaces, enrichedVendors);
            } catch (placesErr) {
                console.warn('[VendorController] Google places discovery failed gracefully:', placesErr.message);
                discoveredGooglePlaces = [];
            }
        }

        res.status(200).json({
            success: true,
            count: enrichedVendors.length,
            pagination: paginatedData.pagination,
            data: enrichedVendors,
            campzenVendors: enrichedVendors,
            kamiVendors: enrichedVendors,
            googlePlaces: discoveredGooglePlaces
        });
    } catch (error) {
        next(error);
    }
};

// @desc    Get single vendor details with rate cards and live queue
// @route   GET /api/vendors/:id
// @access  Private
const getVendorById = async (req, res, next) => {
    try {
        const Order = require('../models/order.model');
        const vendor = await Vendor.findById(req.params.id)
            .populate('collegeId', 'name')
            .populate('ownerId', 'name email role isVerified');

        if (!vendor || vendor.status !== 'active' || vendor.isApproved !== true || (vendor.source !== 'KAMI' && vendor.source !== 'CAMPZEN') || !vendor.ownerId?.isVerified) {
            return res.status(404).json({ success: false, message: 'Print shop not found or is not an active CampZen partner.' });
        }

        const { QUEUE_ELIGIBLE_ORDER_STATUSES } = require('../config/printConfig');
        const queueCalculatedAt = new Date().toISOString();
        let activeQueueCount = null;
        let queueStatus = 'AVAILABLE';
        try {
            activeQueueCount = await Order.countDocuments({
                vendorId: vendor._id,
                status: { $in: QUEUE_ELIGIBLE_ORDER_STATUSES }
            });
        } catch (_) {
            queueStatus = 'UNAVAILABLE';
        }
        const isOpen = typeof vendor.getEffectiveAvailability === 'function'
            ? vendor.getEffectiveAvailability().isAvailable
            : isShopOpenNow(vendor.operatingHours, vendor.storeTimezone);
        let rateCards = await RateCard.find({ vendorId: vendor._id });
        let finishingRates = await FinishingRate.find({ vendorId: vendor._id });
        if (rateCards.length === 0) {
            await seedDefaultRatesForVendor(vendor._id);
            rateCards = await RateCard.find({ vendorId: vendor._id });
            finishingRates = await FinishingRate.find({ vendorId: vendor._id });
        }

        const now = Date.now();
        const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
        const activationDate = vendor.partnerActivatedAt || vendor.createdAt;
        const activationTime = new Date(activationDate).getTime();
        const ageMs = now - activationTime;
        const isNewPartner = !isNaN(activationTime) && ageMs >= 0 && ageMs < SEVEN_DAYS_MS;

        res.status(200).json({
            success: true,
            data: {
                ...vendor.toObject(),
                isCampZenPartner: true,
                isKamiPartner: true,
                orderable: true,
                isNewPartner,
                partnerActivatedAt: activationDate,
                isOpen,
                activeQueueCount,
                queueStatus,
                queueCalculatedAt,
                rateCards,
                finishingRates
            }
        });
    } catch (error) {
        next(error);
    }
};

// @desc    Get real-time scheduling slots, shop hours, queue workload & surcharges
// @route   GET /api/vendors/:id/availability
// @access  Private
const getVendorScheduleAndAvailability = async (req, res, next) => {
    try {
        const Order = require('../models/order.model');
        const vendor = await Vendor.findById(req.params.id).populate('ownerId', 'isVerified');
        if (!vendor || vendor.status !== 'active' || vendor.isApproved !== true || (vendor.source !== 'KAMI' && vendor.source !== 'CAMPZEN') || !vendor.ownerId?.isVerified) {
            return res.status(404).json({ success: false, message: 'Print shop is not currently accepting orders' });
        }

        const { date, pageCount = 10, copies = 1 } = req.query;
        const tz = vendor.storeTimezone || 'Asia/Kolkata';
        const now = new Date();
        const targetDate = date ? new Date(date) : new Date();

        const todayStr = now.toLocaleDateString('en-CA', { timeZone: tz });
        const targetDateStr = targetDate.toLocaleDateString('en-CA', { timeZone: tz });
        const isToday = targetDateStr === todayStr;
        const isTomorrow = !isToday && targetDateStr > todayStr;

        const targetNoon = new Date(`${targetDateStr}T12:00:00+05:30`);
        const weekdayShort = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' }).format(targetNoon).toLowerCase();
        const weekdayLong = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long' }).format(targetNoon).toLowerCase();
        const dayMap = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
        const dayOfWeek = dayMap[weekdayShort] !== undefined ? dayMap[weekdayShort] : targetNoon.getDay();

        const daySchedule = vendor.businessHours && vendor.businessHours[weekdayLong];
        const rawDays = vendor.operatingHours?.daysOpen;
        const daysOpen = (Array.isArray(rawDays) && rawDays.length > 0)
            ? rawDays
            : [0, 1, 2, 3, 4, 5, 6];
        const isOpenDay = daySchedule ? daySchedule.isOpen !== false : daysOpen.includes(dayOfWeek);

        const schedulingFee = isTomorrow ? (vendor.schedulingFee?.nextDayFee || 15) : 0;
        const schedulingFeeReason = isTomorrow
            ? 'Next-day pickup includes a small holding and priority scheduling fee.'
            : null;

        if (!isOpenDay) {
            return res.status(200).json({
                success: true,
                data: {
                    vendorId: vendor._id,
                    vendorName: vendor.name,
                    date: targetDateStr,
                    isToday,
                    isTomorrow,
                    isOpenDay: false,
                    operatingHours: vendor.operatingHours,
                    message: 'Shop is closed on this day.',
                    slots: [],
                    schedulingFee
                }
            });
        }

        const { QUEUE_ELIGIBLE_ORDER_STATUSES } = require('../config/printConfig');
        const activeOrders = await Order.find({
            vendorId: vendor._id,
            status: { $in: QUEUE_ELIGIBLE_ORDER_STATUSES }
        });
        const activeQueueCount = activeOrders.length;
        const ppm = vendor.capacity?.pagesPerMinute || 30;
        const machines = vendor.capacity?.machineCount || 1;
        const effectiveThroughput = ppm * machines;

        const queueWaitMinutes = activeQueueCount * 4;
        const jobPrintMinutes = Math.max(2, Math.ceil((Number(pageCount) * Number(copies)) / effectiveThroughput));
        const totalWaitMinutes = queueWaitMinutes + jobPrintMinutes;

        // Operating hours parsing in store timezone (Asia/Kolkata +05:30)
        const openStr = daySchedule?.open || vendor.operatingHours?.open || '09:00';
        const closeStr = daySchedule?.close || vendor.operatingHours?.close || '16:00';
        const [openH, openM] = openStr.split(':').map(Number);
        const [closeH, closeM] = closeStr.split(':').map(Number);
        const pad2 = n => String(n).padStart(2, '0');

        const slotCursor = new Date(`${targetDateStr}T${pad2(openH)}:${pad2(openM)}:00+05:30`);
        const slotCloseLimit = new Date(`${targetDateStr}T${pad2(closeH)}:${pad2(closeM)}:00+05:30`);

        let earliestReadyTime;
        if (isToday) {
            earliestReadyTime = new Date(now.getTime() + totalWaitMinutes * 60000);
        } else {
            earliestReadyTime = new Date(slotCursor.getTime() + jobPrintMinutes * 60000);
        }

        const slots = [];
        while (slotCursor < slotCloseLimit) {
            const nextCursor = new Date(slotCursor.getTime() + 15 * 60000);
            const timeLabel = slotCursor.toLocaleTimeString('en-US', {
                timeZone: tz,
                hour: 'numeric',
                minute: '2-digit',
                hour12: true
            });

            let isAvailable = true;
            let unavailableReason = null;

            if (isToday) {
                if (slotCursor <= now) {
                    isAvailable = false;
                    unavailableReason = 'Time slot has passed';
                } else if (slotCursor < earliestReadyTime) {
                    isAvailable = false;
                    unavailableReason = `Shop queue processing; earliest ready at ${earliestReadyTime.toLocaleTimeString('en-US', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: true })}`;
                }
            }

            slots.push({
                slotId: slotCursor.toISOString(),
                timeLabel,
                startTime: slotCursor.toISOString(),
                endTime: nextCursor.toISOString(),
                isAvailable,
                unavailableReason
            });

            slotCursor.setTime(nextCursor.getTime());
        }

        res.status(200).json({
            success: true,
            data: {
                vendorId: vendor._id,
                vendorName: vendor.name,
                date: targetDateStr,
                isToday,
                isTomorrow,
                isOpenDay: true,
                operatingHours: vendor.operatingHours,
                activeQueueCount,
                queueWaitMinutes: totalWaitMinutes,
                earliestReadyTime: earliestReadyTime.toISOString(),
                earliestReadyTimeFormatted: earliestReadyTime.toLocaleTimeString('en-US', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: true }),
                schedulingFee,
                schedulingFeeReason,
                slots
            }
        });
    } catch (error) {
        next(error);
    }
};

// @desc    Add a new print rate card for shop
// @route   POST /api/vendors/rate-cards
// @access  Private/Vendor Owner or Admin
const addRateCard = async (req, res, next) => {
    try {
        const vendor = await Vendor.findOne(req.user.role === 'admin' ? {} : { ownerId: req.user.id });
        if (!vendor) return res.status(404).json({ success: false, message: 'Vendor shop not found' });

        const { paperSize, paperType: rawPaperType, colorMode, sides, minPages = 1, maxPages = 99999, pricePerPage, isActive } = req.body;
        const paperType = rawPaperType || '70gsm';

        // Validation
        if (!ALLOWED_PAPER_SIZES.includes(paperSize)) {
            return res.status(400).json({ success: false, message: `Invalid paper size. Supported: ${ALLOWED_PAPER_SIZES.join(', ')}` });
        }
        if (!ALLOWED_PAPER_TYPES.includes(paperType)) {
            return res.status(400).json({ success: false, message: `Invalid paper type. Supported: ${ALLOWED_PAPER_TYPES.join(', ')}` });
        }
        if (!ALLOWED_COLOR_MODES.includes(colorMode)) {
            return res.status(400).json({ success: false, message: `Invalid color mode. Supported: ${ALLOWED_COLOR_MODES.join(', ')}` });
        }
        if (!ALLOWED_SIDES.includes(sides)) {
            return res.status(400).json({ success: false, message: `Invalid print sides. Supported: ${ALLOWED_SIDES.join(', ')}` });
        }

        const priceNum = Number(pricePerPage);
        if (pricePerPage === undefined || pricePerPage === null || isNaN(priceNum) || priceNum < 0) {
            return res.status(400).json({ success: false, message: 'Price per page must be a non-negative number' });
        }

        const minPagesNum = Number(minPages) || 1;
        const maxPagesNum = Number(maxPages) || 99999;
        if (minPagesNum < 1 || maxPagesNum < minPagesNum) {
            return res.status(400).json({ success: false, message: 'Invalid page range (minPages must be >= 1 and <= maxPages)' });
        }

        const existingRateCard = await RateCard.findOne({
            vendorId: vendor._id,
            paperSize,
            paperType,
            colorMode,
            sides,
            minPages: minPagesNum
        });

        const previousValue = existingRateCard ? existingRateCard.toObject() : null;
        const action = existingRateCard ? 'UPDATE' : 'CREATE';

        const rateCard = await RateCard.findOneAndUpdate(
            {
                vendorId: vendor._id,
                paperSize,
                paperType,
                colorMode,
                sides,
                minPages: minPagesNum
            },
            {
                vendorId: vendor._id,
                paperSize,
                paperType,
                colorMode,
                sides,
                minPages: minPagesNum,
                maxPages: maxPagesNum,
                pricePerPage: Number(priceNum.toFixed(2)),
                isActive: isActive !== undefined ? Boolean(isActive) : true
            },
            { upsert: true, new: true, runValidators: true }
        );

        // Record Rate Audit Log
        await RateAuditLog.create({
            vendorId: vendor._id,
            rateType: 'print',
            rateId: rateCard._id,
            action,
            previousValue,
            newValue: rateCard.toObject(),
            changedBy: req.user.id
        });

        res.status(201).json({
            success: true,
            message: existingRateCard ? 'Print rate updated successfully' : 'Print rate added successfully',
            data: rateCard
        });
    } catch (error) {
        next(error);
    }
};

// @desc    Edit an existing print rate card by ID
// @route   PUT /api/vendors/rate-cards/:id
// @access  Private/Vendor Owner or Admin
const updateRateCard = async (req, res, next) => {
    try {
        const vendor = await Vendor.findOne(req.user.role === 'admin' ? {} : { ownerId: req.user.id });
        if (!vendor) return res.status(404).json({ success: false, message: 'Vendor shop not found' });

        const rateCard = await RateCard.findOne({
            _id: req.params.id,
            vendorId: vendor._id
        });

        if (!rateCard) {
            return res.status(404).json({ success: false, message: 'Rate card not found' });
        }

        const previousValue = rateCard.toObject();
        const { paperSize, paperType, colorMode, sides, minPages, maxPages, pricePerPage, isActive } = req.body;

        if (pricePerPage !== undefined) {
            const priceNum = Number(pricePerPage);
            if (isNaN(priceNum) || priceNum < 0) {
                return res.status(400).json({ success: false, message: 'Price per page must be a non-negative number' });
            }
            rateCard.pricePerPage = Number(priceNum.toFixed(2));
        }

        if (paperSize !== undefined) {
            if (!ALLOWED_PAPER_SIZES.includes(paperSize)) {
                return res.status(400).json({ success: false, message: `Invalid paper size. Supported: ${ALLOWED_PAPER_SIZES.join(', ')}` });
            }
            rateCard.paperSize = paperSize;
        }

        if (paperType !== undefined) {
            if (!ALLOWED_PAPER_TYPES.includes(paperType)) {
                return res.status(400).json({ success: false, message: `Invalid paper type. Supported: ${ALLOWED_PAPER_TYPES.join(', ')}` });
            }
            rateCard.paperType = paperType;
        }

        if (colorMode !== undefined) {
            if (!ALLOWED_COLOR_MODES.includes(colorMode)) {
                return res.status(400).json({ success: false, message: `Invalid color mode. Supported: ${ALLOWED_COLOR_MODES.join(', ')}` });
            }
            rateCard.colorMode = colorMode;
        }

        if (sides !== undefined) {
            if (!ALLOWED_SIDES.includes(sides)) {
                return res.status(400).json({ success: false, message: `Invalid print sides. Supported: ${ALLOWED_SIDES.join(', ')}` });
            }
            rateCard.sides = sides;
        }

        if (minPages !== undefined) {
            const minNum = Number(minPages);
            if (isNaN(minNum) || minNum < 1) {
                return res.status(400).json({ success: false, message: 'minPages must be at least 1' });
            }
            rateCard.minPages = minNum;
        }

        if (maxPages !== undefined) {
            const maxNum = Number(maxPages);
            if (isNaN(maxNum) || maxNum < rateCard.minPages) {
                return res.status(400).json({ success: false, message: 'maxPages cannot be less than minPages' });
            }
            rateCard.maxPages = maxNum;
        }

        let isAction = 'UPDATE';
        if (isActive !== undefined) {
            const nextActive = Boolean(isActive);
            if (rateCard.isActive !== nextActive) {
                isAction = nextActive ? 'ACTIVATE' : 'DEACTIVATE';
            }
            rateCard.isActive = nextActive;
        }

        // Validate compound uniqueness if configuration changed
        const conflict = await RateCard.findOne({
            _id: { $ne: rateCard._id },
            vendorId: vendor._id,
            paperSize: rateCard.paperSize,
            paperType: rateCard.paperType,
            colorMode: rateCard.colorMode,
            sides: rateCard.sides,
            minPages: rateCard.minPages
        });

        if (conflict) {
            return res.status(400).json({
                success: false,
                message: 'A rate card with this exact print configuration already exists.'
            });
        }

        await rateCard.save();

        // Record Rate Audit Log
        await RateAuditLog.create({
            vendorId: vendor._id,
            rateType: 'print',
            rateId: rateCard._id,
            action: isAction,
            previousValue,
            newValue: rateCard.toObject(),
            changedBy: req.user.id
        });

        res.status(200).json({
            success: true,
            message: 'Print rate updated successfully',
            data: rateCard
        });
    } catch (error) {
        next(error);
    }
};

// @desc    Delete rate card for shop
// @route   DELETE /api/vendors/rate-cards/:id
// @access  Private/Vendor Owner or Admin
const deleteRateCard = async (req, res, next) => {
    try {
        const vendor = await Vendor.findOne(req.user.role === 'admin' ? {} : { ownerId: req.user.id });
        if (!vendor) return res.status(404).json({ success: false, message: 'Vendor shop not found' });

        const rateCard = await RateCard.findOneAndDelete({
            _id: req.params.id,
            vendorId: vendor._id
        });

        if (!rateCard) {
            return res.status(404).json({ success: false, message: 'Rate card not found' });
        }

        // Record Rate Audit Log
        await RateAuditLog.create({
            vendorId: vendor._id,
            rateType: 'print',
            rateId: rateCard._id,
            action: 'DELETE',
            previousValue: rateCard.toObject(),
            newValue: null,
            changedBy: req.user.id
        });

        res.status(200).json({ success: true, message: 'Rate card removed successfully' });
    } catch (error) {
        next(error);
    }
};

// @desc    Get rate cards for shop
// @route   GET /api/vendors/rate-cards
// @access  Private/Vendor Owner or Staff or Admin
const getRateCards = async (req, res, next) => {
    try {
        const vendor = await Vendor.findOne({
            $or: [{ ownerId: req.user.id }, { staffIds: req.user.id }]
        });
        if (!vendor && req.user.role !== 'admin') return res.status(404).json({ success: false, message: 'Vendor shop not found' });

        const vendorId = vendor ? vendor._id : req.query.vendorId;
        const filter = { vendorId };
        if (req.query.activeOnly === 'true') {
            filter.isActive = { $ne: false };
        }

        let rateCards = await RateCard.find(filter).sort({ paperSize: 1, colorMode: 1, sides: 1, paperType: 1 });
        if (rateCards.length === 0 && !req.query.activeOnly) {
            await seedDefaultRatesForVendor(vendorId);
            rateCards = await RateCard.find(filter).sort({ paperSize: 1, colorMode: 1, sides: 1, paperType: 1 });
        }
        res.status(200).json({ success: true, count: rateCards.length, data: rateCards });
    } catch (error) {
        next(error);
    }
};

// @desc    Add or upsert finishing rate for shop
// @route   POST /api/vendors/finishing-rates
// @access  Private/Vendor Owner or Admin
const addFinishingRate = async (req, res, next) => {
    try {
        const vendor = await Vendor.findOne(req.user.role === 'admin' ? {} : { ownerId: req.user.id });
        if (!vendor) return res.status(404).json({ success: false, message: 'Vendor shop not found' });

        const { finishingType, price, isActive } = req.body;

        if (!ALLOWED_FINISHING_TYPES.includes(finishingType)) {
            return res.status(400).json({
                success: false,
                message: `Invalid finishing service. Supported: ${ALLOWED_FINISHING_TYPES.join(', ')}`
            });
        }

        const priceNum = Number(price);
        if (price === undefined || price === null || isNaN(priceNum) || priceNum < 0) {
            return res.status(400).json({ success: false, message: 'Finishing price must be a non-negative number' });
        }

        const existingFinishingRate = await FinishingRate.findOne({
            vendorId: vendor._id,
            finishingType
        });

        const previousValue = existingFinishingRate ? existingFinishingRate.toObject() : null;
        const action = existingFinishingRate ? 'UPDATE' : 'CREATE';

        const finishingRate = await FinishingRate.findOneAndUpdate(
            {
                vendorId: vendor._id,
                finishingType
            },
            {
                vendorId: vendor._id,
                finishingType,
                price: Number(priceNum.toFixed(2)),
                isActive: isActive !== undefined ? Boolean(isActive) : true
            },
            { upsert: true, new: true, runValidators: true }
        );

        // Record Rate Audit Log
        await RateAuditLog.create({
            vendorId: vendor._id,
            rateType: 'finishing',
            rateId: finishingRate._id,
            action,
            previousValue,
            newValue: finishingRate.toObject(),
            changedBy: req.user.id
        });

        res.status(201).json({
            success: true,
            message: existingFinishingRate ? 'Finishing rate updated successfully' : 'Finishing rate added successfully',
            data: finishingRate
        });
    } catch (error) {
        next(error);
    }
};

// @desc    Edit an existing finishing rate by ID
// @route   PUT /api/vendors/finishing-rates/:id
// @access  Private/Vendor Owner or Admin
const updateFinishingRate = async (req, res, next) => {
    try {
        const vendor = await Vendor.findOne(req.user.role === 'admin' ? {} : { ownerId: req.user.id });
        if (!vendor) return res.status(404).json({ success: false, message: 'Vendor shop not found' });

        const finishingRate = await FinishingRate.findOne({
            _id: req.params.id,
            vendorId: vendor._id
        });

        if (!finishingRate) {
            return res.status(404).json({ success: false, message: 'Finishing rate not found' });
        }

        const previousValue = finishingRate.toObject();
        const { price, isActive } = req.body;

        if (price !== undefined) {
            const priceNum = Number(price);
            if (isNaN(priceNum) || priceNum < 0) {
                return res.status(400).json({ success: false, message: 'Price must be a non-negative number' });
            }
            finishingRate.price = Number(priceNum.toFixed(2));
        }

        let isAction = 'UPDATE';
        if (isActive !== undefined) {
            const nextActive = Boolean(isActive);
            if (finishingRate.isActive !== nextActive) {
                isAction = nextActive ? 'ACTIVATE' : 'DEACTIVATE';
            }
            finishingRate.isActive = nextActive;
        }

        await finishingRate.save();

        // Record Rate Audit Log
        await RateAuditLog.create({
            vendorId: vendor._id,
            rateType: 'finishing',
            rateId: finishingRate._id,
            action: isAction,
            previousValue,
            newValue: finishingRate.toObject(),
            changedBy: req.user.id
        });

        res.status(200).json({
            success: true,
            message: 'Finishing rate updated successfully',
            data: finishingRate
        });
    } catch (error) {
        next(error);
    }
};

// @desc    Delete finishing rate for shop
// @route   DELETE /api/vendors/finishing-rates/:id
// @access  Private/Vendor Owner or Admin
const deleteFinishingRate = async (req, res, next) => {
    try {
        const vendor = await Vendor.findOne(req.user.role === 'admin' ? {} : { ownerId: req.user.id });
        if (!vendor) return res.status(404).json({ success: false, message: 'Vendor shop not found' });

        const finishingRate = await FinishingRate.findOneAndDelete({
            _id: req.params.id,
            vendorId: vendor._id
        });

        if (!finishingRate) {
            return res.status(404).json({ success: false, message: 'Finishing rate not found' });
        }

        // Record Rate Audit Log
        await RateAuditLog.create({
            vendorId: vendor._id,
            rateType: 'finishing',
            rateId: finishingRate._id,
            action: 'DELETE',
            previousValue: finishingRate.toObject(),
            newValue: null,
            changedBy: req.user.id
        });

        res.status(200).json({ success: true, message: 'Finishing rate removed successfully' });
    } catch (error) {
        next(error);
    }
};

// @desc    Get finishing rates for shop
// @route   GET /api/vendors/finishing-rates
// @access  Private/Vendor Owner or Staff or Admin
const getFinishingRates = async (req, res, next) => {
    try {
        const vendor = await Vendor.findOne({
            $or: [{ ownerId: req.user.id }, { staffIds: req.user.id }]
        });
        if (!vendor && req.user.role !== 'admin') return res.status(404).json({ success: false, message: 'Vendor shop not found' });

        const vendorId = vendor ? vendor._id : req.query.vendorId;
        const filter = { vendorId };
        if (req.query.activeOnly === 'true') {
            filter.isActive = { $ne: false };
        }

        let finishingRates = await FinishingRate.find(filter).sort({ finishingType: 1 });
        if (finishingRates.length === 0 && !req.query.activeOnly) {
            await seedDefaultRatesForVendor(vendorId);
            finishingRates = await FinishingRate.find(filter).sort({ finishingType: 1 });
        }
        res.status(200).json({ success: true, count: finishingRates.length, data: finishingRates });
    } catch (error) {
        next(error);
    }
};

/**
 * @desc    Register Windows Shop PC as an authorized Print Agent device
 * @route   POST /api/vendor/devices/register
 * @access  Vendor Owner, Staff, Admin
 */
const registerShopDevice = async (req, res, next) => {
    try {
        const crypto = require('crypto');
        const vendor = await Vendor.findOne({
            $or: [{ ownerId: req.user._id }, { staffIds: req.user._id }]
        });
        if (!vendor) {
            return res.status(404).json({ success: false, message: 'Vendor shop not found for this account' });
        }

        const deviceName = req.body.deviceName || `Shop-PC-${os.hostname()}`;
        const deviceId = `DEV-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
        const agentToken = `agt_${crypto.randomBytes(32).toString('hex')}`;
        const tokenHash = crypto.createHash('sha256').update(agentToken).digest('hex');

        if (!vendor.registeredDevices) vendor.registeredDevices = [];
        vendor.registeredDevices.push({
            deviceId,
            deviceName,
            agentTokenHash: tokenHash,
            registeredAt: new Date(),
            lastSeenAt: new Date(),
            isRevoked: false
        });

        await vendor.save();

        res.status(201).json({
            success: true,
            message: 'Windows device registered successfully for CampZen Print Agent',
            deviceId,
            agentToken,
            shopId: vendor._id,
            shopName: vendor.name
        });
    } catch (error) {
        next(error);
    }
};

/**
 * @desc    CampZen Print Agent Heartbeat
 * @route   POST /api/vendor/agent/heartbeat
 * @access  Vendor / Agent Authenticated
 */
const agentHeartbeat = async (req, res, next) => {
    try {
        const { deviceId, printers, agentVersion, queueStatus } = req.body;
        const vendor = await Vendor.findOne({
            $or: [
                { ownerId: req.user?._id },
                { staffIds: req.user?._id },
                { 'registeredDevices.deviceId': deviceId }
            ]
        });

        if (!vendor) {
            return res.status(404).json({ success: false, message: 'Shop not found for heartbeat' });
        }

        vendor.printAgentOnline = true;
        vendor.lastAgentHeartbeat = new Date();

        if (Array.isArray(printers) && printers.length > 0) {
            vendor.configuredPrinters = printers.map(p => ({
                name: p.name,
                isDefault: Boolean(p.isDefault),
                port: p.port || '',
                driver: p.driver || '',
                status: p.status || 'Ready',
                capabilities: p.capabilities || {},
                lastChecked: new Date()
            }));
            vendor.printerAvailable = true;
        }

        // Update device last seen
        if (deviceId && Array.isArray(vendor.registeredDevices)) {
            const dev = vendor.registeredDevices.find(d => d.deviceId === deviceId);
            if (dev) {
                dev.lastSeenAt = new Date();
            }
        }

        await vendor.save();

        res.status(200).json({
            success: true,
            acknowledged: true,
            serverTime: new Date(),
            shopName: vendor.name,
            printAgentOnline: true
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Helper: Resolve a PrintJob by PrintJob ID OR Order ID and verify vendor authorization.
 */
async function resolveAuthorizedPrintJob(idOrOrderId, reqUser) {
    const PrintJob = require('../models/printJob.model');
    const Order = require('../models/order.model');

    let job = await PrintJob.findById(idOrOrderId).catch(() => null);
    if (!job) {
        job = await PrintJob.findOne({ orderId: idOrOrderId }).catch(() => null);
    }
    if (!job) return { errorStatus: 404, errorMessage: 'Print job not found' };

    const order = await Order.findById(job.orderId)
        .populate('userId', 'name phone usn studentId rollNumber collegeName displayName');
    if (!order) return { errorStatus: 404, errorMessage: 'Associated order not found' };

    const vendor = await Vendor.findOne({
        _id: order.vendorId,
        ...(reqUser.role === 'admin' ? {} : { $or: [{ ownerId: reqUser._id }, { staffIds: reqUser._id }] })
    });
    if (!vendor && reqUser.role !== 'admin') {
        return { errorStatus: 403, errorMessage: 'Not authorized for this shop print job' };
    }

    return { job, order, vendor };
}

/**
 * @desc    Get pending print jobs ready for physical release
 * @route   GET /api/vendors/agent/pending-jobs
 * @access  Vendor / Agent
 */
const getAgentPendingJobs = async (req, res, next) => {
    try {
        const PrintJob = require('../models/printJob.model');
        const Order = require('../models/order.model');

        const vendor = await Vendor.findOne(
            req.user.role === 'admin' && req.query.vendorId
                ? { _id: req.query.vendorId }
                : { $or: [{ ownerId: req.user._id }, { staffIds: req.user._id }] }
        );
        if (!vendor) {
            return res.status(404).json({ success: false, message: 'Shop not found' });
        }

        const now = new Date();
        // Eligible orders: paid / sent_to_shop / accepted AND past the 60s student editing deadline
        const eligibleOrders = await Order.find({
            vendorId: vendor._id,
            status: { $in: ['PAID', 'SENT_TO_SHOP', 'ACCEPTED'] },
            isArchived: { $ne: true },
            $or: [
                { editWindowEndsAt: { $lte: now } },
                { editWindowEndsAt: { $exists: false } },
                { editWindowEndsAt: null }
            ]
        })
            .populate('userId', 'name phone usn studentId collegeName')
            .populate('resourceId', 'title pageCount')
            .sort({ createdAt: 1 })
            .limit(25);

        if (eligibleOrders.length === 0) {
            return res.status(200).json({ success: true, count: 0, jobs: [] });
        }

        const orderMap = new Map(eligibleOrders.map(o => [String(o._id), o]));
        const includeRetryable = req.query.includeRetryable === 'true';
        const allowedStates = includeRetryable
            ? ['CREATED', 'VALIDATED', 'READY_FOR_AGENT', 'SUBMISSION_FAILED', 'PRINTER_OFFLINE']
            : ['CREATED', 'VALIDATED', 'READY_FOR_AGENT'];

        const printJobs = await PrintJob.find({
            orderId: { $in: eligibleOrders.map(o => o._id) },
            executionState: { $in: allowedStates }
        })
            .populate('documentId', 'originalFilename pageCount mimeType storageKeyOriginal')
            .sort({ createdAt: 1 })
            .limit(20);

        const jobs = printJobs.map(pj => {
            const ord = orderMap.get(String(pj.orderId));
            const doc = pj.documentId;
            return {
                _id: pj._id,
                printJobId: pj._id,
                orderId: ord._id,
                orderNumber: ord.orderNumber || String(ord._id),
                orderStatus: ord.status,
                executionState: pj.executionState,
                submissionCount: pj.submissionCount || 0,
                submissionIdempotencyKey: pj.submissionIdempotencyKey || `pj_${pj._id}`,
                documentName: ord.resourceId?.title || doc?.originalFilename || 'Print Document.pdf',
                studentName: ord.userId?.name || 'Student',
                originalPageCount: pj.originalPageCount || doc?.pageCount || ord.resourceId?.pageCount || 1,
                finalPrintReadyPageCount: pj.finalPrintReadyPageCount || pj.originalPageCount || doc?.pageCount || 1,
                informationSheetType: pj.informationSheetType || ord.informationSheetType || 'plain',
                infoSheetPath: `/api/vendors/agent/jobs/${pj._id}/info-sheet`,
                documentPath: `/api/vendors/agent/jobs/${pj._id}/document`,
                printSettings: {
                    copies: pj.copies || 1,
                    colorMode: pj.colorMode || 'B&W',
                    sides: pj.sides || 'single',
                    paperSize: pj.paperSize || 'A4',
                    pagesPerSheet: pj.pagesPerSheet || 1,
                    nUpOrientation: pj.nUpOrientation || 'none',
                    sheetOrientation: pj.sheetOrientation || pj.orientation || 'portrait',
                    orientation: pj.sheetOrientation || pj.orientation || 'portrait',
                    pageRange: pj.pageRange || 'all',
                    finishing: pj.finishing || 'none'
                }
            };
        });

        res.status(200).json({
            success: true,
            count: jobs.length,
            jobs
        });
    } catch (error) {
        next(error);
    }
};

/**
 * @desc    Download authoritative Front Information Sheet PDF for an agent print job
 * @route   GET /api/vendors/agent/jobs/:id/info-sheet
 * @access  Vendor / Agent
 */
const downloadAgentInfoSheet = async (req, res, next) => {
    try {
        const fs = require('fs');
        const path = require('path');
        const Document = require('../models/document.model');
        const informationSheetService = require('../services/informationSheet.service');

        const { job, order, vendor, errorStatus, errorMessage } = await resolveAuthorizedPrintJob(req.params.id, req.user);
        if (errorStatus) return res.status(errorStatus).json({ success: false, message: errorMessage });

        if (req.query.preview !== 'true' && order.editWindowEndsAt && new Date(order.editWindowEndsAt).getTime() > Date.now()) {
            return res.status(409).json({
                success: false,
                errorCode: 'ORDER_IN_EDIT_WINDOW',
                message: 'Order is still inside the 60-second student editing window.'
            });
        }

        const uploadsDir = path.join(__dirname, '../../uploads');
        let key = order.informationSheetKey || job.informationSheetKey;
        let absPath = key ? path.join(uploadsDir, key) : null;

        if (!absPath || !fs.existsSync(absPath)) {
            const doc = await Document.findById(job.documentId);
            if (!doc) {
                return res.status(404).json({ success: false, message: 'Original document not found for information sheet' });
            }
            const sheetInfo = await informationSheetService.generateAndSaveInformationSheet({
                order: {
                    ...order.toObject(),
                    userName: order.userId ? (order.userId.name || order.userId.displayName) : undefined,
                    userPhone: order.userId ? order.userId.phone : undefined,
                    userUSN: order.userId ? (order.userId.usn || order.userId.studentId || order.userId.rollNumber) : undefined,
                    collegeName: order.userId ? order.userId.collegeName : undefined,
                    vendorName: vendor ? (vendor.shopName || vendor.name) : undefined
                },
                document: doc,
                printJob: job
            });
            key = sheetInfo.relativeKey;
            absPath = sheetInfo.absolutePath;
            order.informationSheetKey = key;
            order.informationSheetType = sheetInfo.sheetType;
            order.informationSheetGeneratedAt = new Date();
            await order.save();
            job.informationSheetKey = key;
            job.informationSheetType = sheetInfo.sheetType;
            await job.save();
        }

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="infosheet-${order.orderNumber || order._id}.pdf"`);
        return fs.createReadStream(absPath).pipe(res);
    } catch (error) {
        next(error);
    }
};

/**
 * @desc    Build & download 1-copy Print-Ready PDF (with N-Up, range & rotations applied)
 * @route   GET /api/vendors/agent/jobs/:id/document
 * @access  Vendor / Agent
 */
const downloadAgentDocument = async (req, res, next) => {
    try {
        const fs = require('fs');
        const path = require('path');
        const Document = require('../models/document.model');
        const { buildPrintReadyPdf, hydrateDocumentFileIfMissing } = require('../services/printDocumentBuilder.service');

        const { job, order, errorStatus, errorMessage } = await resolveAuthorizedPrintJob(req.params.id, req.user);
        if (errorStatus) return res.status(errorStatus).json({ success: false, message: errorMessage });

        if (req.query.preview !== 'true' && order.editWindowEndsAt && new Date(order.editWindowEndsAt).getTime() > Date.now()) {
            return res.status(409).json({
                success: false,
                errorCode: 'ORDER_IN_EDIT_WINDOW',
                message: 'Order is still inside the 60-second student editing window.'
            });
        }

        const doc = await Document.findById(job.documentId);
        if (!doc) {
            return res.status(404).json({ success: false, message: 'Document record not found' });
        }
        if (doc.isDeleted || doc.cleanupStatus === 'DELETED') {
            return res.status(410).json({
                success: false,
                errorCode: 'DOCUMENT_CLEANED_AFTER_PRINT',
                message: 'Document file was automatically deleted after print completion.'
            });
        }

        const uploadsDir = path.join(__dirname, '../../uploads');
        const sourcePath = await hydrateDocumentFileIfMissing(doc, uploadsDir);
        const readyRelKey = path.join('print-ready', `${job._id}.pdf`);
        const readyAbsPath = path.join(uploadsDir, readyRelKey);

        const prepared = await buildPrintReadyPdf({
            sourcePath,
            printJob: job,
            outputPath: readyAbsPath
        });

        await job.updateOne({
            $set: {
                originalPageCount: prepared.originalPageCount,
                finalPrintReadyPageCount: prepared.finalPrintReadyPageCount,
                expectedSheets: prepared.expectedSheets,
                expectedImpressions: prepared.expectedImpressions,
                printReadyStorageKey: readyRelKey
            }
        });

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('X-CampZen-Pages-Per-Copy', String(prepared.finalPrintReadyPageCount || 1));
        res.setHeader('Content-Disposition', `inline; filename="print-ready-${order.orderNumber || job._id}.pdf"`);
        return fs.createReadStream(readyAbsPath).pipe(res);
    } catch (error) {
        if (error.message && error.message.includes('Uploaded file missing')) {
            return res.status(404).json({ success: false, errorCode: 'DOCUMENT_FILE_MISSING', message: error.message });
        }
        next(error);
    }
};

/**
 * @desc    Update Print Job Status from Windows Agent (with atomic SUBMITTING lease claim)
 * @route   POST /api/vendors/agent/jobs/:id/status
 * @access  Vendor / Agent
 */
const updateAgentJobStatus = async (req, res, next) => {
    try {
        const crypto = require('crypto');
        const PrintJob = require('../models/printJob.model');
        const Order = require('../models/order.model');
        const OrderEvent = require('../models/orderEvent.model');

        const {
            status,
            executionState: rawExecState,
            spoolerJobId,
            printerName,
            errorCode,
            error: errDetail,
            errorMessage,
            forceRetry
        } = req.body;

        const { job, order, errorStatus, errorMessage: authErr } = await resolveAuthorizedPrintJob(req.params.id, req.user);
        if (errorStatus) return res.status(errorStatus).json({ success: false, message: authErr });

        const stateAliasMap = {
            QUEUED: 'READY_FOR_AGENT',
            PROCESSING: 'SUBMITTING',
            SPOOLED: 'ACCEPTED_BY_SPOOLER',
            PHYSICALLY_PRINTED: 'COMPLETED'
        };
        const rawTarget = (rawExecState || status || '').toString().trim().toUpperCase();
        const nextState = stateAliasMap[rawTarget] || rawTarget;

        let updatedJob = job;

        if (nextState === 'SUBMITTING') {
            const claimable = forceRetry
                ? ['CREATED', 'VALIDATED', 'READY_FOR_AGENT', 'SUBMISSION_FAILED', 'PRINTER_OFFLINE', 'RECONCILIATION_REQUIRED']
                : ['CREATED', 'VALIDATED', 'READY_FOR_AGENT'];
            const now = new Date();
            const claimed = await PrintJob.findOneAndUpdate(
                {
                    _id: job._id,
                    $or: [
                        { executionState: { $in: claimable } },
                        { executionState: 'SUBMITTING', leaseExpiresAt: { $lte: now } }
                    ]
                },
                {
                    $set: {
                        executionState: 'SUBMITTING',
                        activeLeaseId: crypto.randomUUID(),
                        leaseExpiresAt: new Date(Date.now() + 120000),
                        printerId: printerName || job.printerId || 'Windows Printer',
                        submittedAt: now,
                        lastErrorCode: null,
                        lastErrorMessage: null
                    },
                    $inc: { submissionCount: 1 }
                },
                { returnDocument: 'after' }
            );
            if (!claimed) {
                return res.status(409).json({
                    success: false,
                    alreadyClaimed: true,
                    executionState: job.executionState,
                    message: `Print job is currently in state ${job.executionState} and cannot be auto-claimed.`
                });
            }
            updatedJob = claimed;
        } else {
            const updates = {};
            if (nextState) updates.executionState = nextState;
            if (spoolerJobId !== undefined) updates.spoolerJobId = Number(spoolerJobId) || null;
            if (printerName) updates.printerId = printerName;
            if (errorCode) updates.lastErrorCode = String(errorCode);
            if (errDetail || errorMessage) updates.lastErrorMessage = String(errorMessage || errDetail);
            if (nextState === 'ACCEPTED_BY_SPOOLER') updates.acceptedBySpoolerAt = new Date();
            if (nextState === 'COMPLETED') updates.completedAt = new Date();
            if (['ACCEPTED_BY_SPOOLER', 'PRINTED_PENDING_QC', 'COMPLETED', 'SUBMISSION_FAILED', 'PRINTER_OFFLINE'].includes(nextState)) {
                updates.activeLeaseId = null;
            }
            updatedJob = await PrintJob.findByIdAndUpdate(job._id, { $set: updates }, { returnDocument: 'after' });
        }

        // Advance order to PRINTING automatically when accepted by Windows Print Spooler (NEVER deletes files here!)
        if (['ACCEPTED_BY_SPOOLER', 'PRINT_STATUS_PENDING', 'PRINTED_PENDING_QC', 'COMPLETED'].includes(nextState)) {
            if (['PAID', 'SENT_TO_SHOP', 'ACCEPTED'].includes(order.status)) {
                const prevStatus = order.status;
                order.status = 'PRINTING';
                await order.save();
                await OrderEvent.create({
                    orderId: order._id,
                    fromStatus: prevStatus,
                    toStatus: 'PRINTING',
                    actorId: req.user._id,
                    note: `Automatically spooled to ${printerName || updatedJob.printerId || 'Windows Printer'}${spoolerJobId ? ` (Spooler Job #${spoolerJobId})` : ''}`
                });
            }
        }

        // Only trigger binary document cleanup when Order itself is already COMPLETED and all PrintJobs are COMPLETED
        if (nextState === 'COMPLETED' && order.status === 'COMPLETED') {
            try {
                const { cleanupCompletedOrderDocuments } = require('../services/documentCleanup.service');
                await cleanupCompletedOrderDocuments(order._id);
            } catch (cleanErr) {
                console.warn('[Agent Job Complete] Cleanup deferred:', cleanErr.message);
            }
        }

        res.status(200).json({ success: true, job: updatedJob, orderStatus: order.status });
    } catch (error) {
        next(error);
    }
};

/**
 * @desc    Toggle Shop Availability (Emergency Pause / Manual Close)
 * @route   POST /api/vendor/availability/toggle
 * @access  Vendor Owner, Admin
 */
const toggleShopAvailability = async (req, res, next) => {
    try {
        const { isTemporarilyPaused, isManuallyClosed } = req.body;
        const vendor = await Vendor.findOne({
            $or: [{ ownerId: req.user._id }, { staffIds: req.user._id }]
        });
        if (!vendor) {
            return res.status(404).json({ success: false, message: 'Shop not found' });
        }

        if (isTemporarilyPaused !== undefined) vendor.isTemporarilyPaused = Boolean(isTemporarilyPaused);
        if (isManuallyClosed !== undefined) vendor.isManuallyClosed = Boolean(isManuallyClosed);

        await vendor.save();

        const availability = vendor.getEffectiveAvailability();
        res.status(200).json({
            success: true,
            message: 'Shop availability updated',
            isTemporarilyPaused: vendor.isTemporarilyPaused,
            isManuallyClosed: vendor.isManuallyClosed,
            effectiveStatus: availability.status,
            isAvailableForOrders: availability.isAvailable,
            reason: availability.reason
        });
    } catch (error) {
        next(error);
    }
};

/**
 * @desc    Update Weekly Business Hours
 * @route   PUT /api/vendor/business-hours
 * @access  Vendor Owner, Admin
 */
const updateBusinessHours = async (req, res, next) => {
    try {
        const { businessHours, storeTimezone, holidayDates } = req.body;
        const vendor = await Vendor.findOne({
            $or: [{ ownerId: req.user._id }, { staffIds: req.user._id }]
        });
        if (!vendor) {
            return res.status(404).json({ success: false, message: 'Shop not found' });
        }

        if (businessHours) {
            vendor.businessHours = { ...vendor.businessHours, ...businessHours };
            const refDay = businessHours.monday || businessHours.tuesday || Object.values(businessHours).find(d => d && d.isOpen);
            if (refDay) {
                vendor.operatingHours = {
                    ...(vendor.operatingHours || {}),
                    open: refDay.open || vendor.operatingHours?.open || '09:00',
                    close: refDay.close || vendor.operatingHours?.close || '16:00'
                };
            }
        }
        if (storeTimezone) vendor.storeTimezone = storeTimezone;
        if (holidayDates) vendor.holidayDates = holidayDates;

        await vendor.save();

        res.status(200).json({
            success: true,
            message: 'Business hours updated successfully',
            businessHours: vendor.businessHours,
            storeTimezone: vendor.storeTimezone
        });
    } catch (error) {
        next(error);
    }
};

/**
 * @desc    Save Configured Xerox / Network Printers
 * @route   POST /api/vendor/printers
 * @access  Vendor Owner, Staff, Admin
 */
const saveConfiguredPrinters = async (req, res, next) => {
    try {
        const { printers } = req.body;
        if (!Array.isArray(printers)) {
            return res.status(400).json({ success: false, message: 'Printers array is required' });
        }

        const vendor = await Vendor.findOne({
            $or: [{ ownerId: req.user._id }, { staffIds: req.user._id }]
        });
        if (!vendor) {
            return res.status(404).json({ success: false, message: 'Shop not found' });
        }

        vendor.configuredPrinters = printers.map(p => ({
            name: p.name,
            isDefault: Boolean(p.isDefault),
            port: p.port || '',
            driver: p.driver || '',
            status: p.status || 'Ready',
            capabilities: p.capabilities || {},
            lastChecked: new Date()
        }));

        await vendor.save();

        res.status(200).json({
            success: true,
            message: 'Printers updated successfully',
            printers: vendor.configuredPrinters
        });
    } catch (error) {
        next(error);
    }
};

module.exports = {
    createVendor,
    getMyVendor,
    updateMyVendor,
    getVendors,
    getVendorById,
    getVendorScheduleAndAvailability,
    addRateCard,
    updateRateCard,
    deleteRateCard,
    getRateCards,
    addFinishingRate,
    updateFinishingRate,
    deleteFinishingRate,
    getFinishingRates,
    calculateDistanceMeters,
    isShopOpenNow,
    registerShopDevice,
    agentHeartbeat,
    getAgentPendingJobs,
    downloadAgentInfoSheet,
    downloadAgentDocument,
    updateAgentJobStatus,
    toggleShopAvailability,
    updateBusinessHours,
    saveConfiguredPrinters
};