const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env.test'), override: true });
const mongoose = require('mongoose');
const { generateToken } = require('../../src/utils/jwt');
const User = require('../../src/models/user.model');
const College = require('../../src/models/college.model');
const Vendor = require('../../src/models/vendor.model');
const RateCard = require('../../src/models/rateCard.model');
const FinishingRate = require('../../src/models/finishingRate.model');
const Document = require('../../src/models/document.model');
const Order = require('../../src/models/order.model');
const OrderEvent = require('../../src/models/orderEvent.model');
const Payment = require('../../src/models/payment.model');
const PrintJob = require('../../src/models/printJob.model');

const connectTestDB = async () => {
    if (mongoose.connection.readyState === 0) {
        await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/kami_test_db');
    }
};

const clearTestDB = async () => {
    // Safety guard: only clear local test databases
    const uri = process.env.MONGO_URI || '';
    if (!uri.includes('test') && !uri.includes('127.0.0.1') && !uri.includes('localhost')) {
        console.warn('⚠️ [SAFETY GUARD] Prevented clearTestDB on non-local/non-test database');
        return;
    }
    if (mongoose.connection.readyState !== 0) {
        const collections = mongoose.connection.collections;
        for (const key in collections) {
            await collections[key].deleteMany({});
        }
    }
};

const closeTestDB = async () => {
    if (mongoose.connection.readyState !== 0) {
        await mongoose.connection.close();
    }
};

const createTestUser = async (overrides = {}) => {
    const randomSuffix = Math.floor(1000000 + Math.random() * 9000000);
    const defaultData = {
        name: 'Test Student',
        phone: `987${randomSuffix.toString().slice(0, 7)}`,
        email: `student_${Date.now()}_${randomSuffix}@test.com`,
        password: 'password123',
        role: 'student',
        isVerified: true
    };
    const userData = { ...defaultData, ...overrides };
    const user = await User.create(userData);
    const token = generateToken(user._id);
    return { user, token };
};

module.exports = {
    connectTestDB,
    clearTestDB,
    closeTestDB,
    createTestUser
};
