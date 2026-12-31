const mongoose = require("mongoose");

function sanitizeDate(value) {
    if (!value) return null;
    const d = value instanceof Date ? value : new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
}

const accountHistoryReadingSchema = new mongoose.Schema(
    {
        amount: { type: Number, required: true },
        time: { type: Date, required: true },
    },
    { _id: false }
);

const accountHistoryDaySchema = new mongoose.Schema(
    {
        date: { type: String, required: true },
        readings: { type: [accountHistoryReadingSchema], default: [] },
    },
    { _id: false }
);

const utilityAccountSchema = new mongoose.Schema(
    {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
        utilityType: { type: String, default: "electricity" },
        provider: {
            type: String,
            default: "sbpdcl",
        },
        accountNumber: { type: String, required: true },
        label: { type: String, default: "" },
        isActive: { type: Boolean, default: true },
        data: { type: mongoose.Schema.Types.Mixed, default: {} },
        history: { type: [accountHistoryDaySchema], default: [] },
        lastFetchedAt: { type: Date, default: null, set: sanitizeDate },
        lastRefreshedAt: { type: Date, default: null, set: sanitizeDate },
        cacheExpiresAt: { type: Date, default: null, set: sanitizeDate },
        lockExpiresAt: { type: Date, default: null, set: sanitizeDate },
        cacheStatus: {
            type: String,
            enum: ["Fresh Cache", "Stale / Refreshing", "Live Scrape", "Cache Fallback"],
            default: "Cache Fallback",
        },
        lastRefreshError: { type: String, default: null },
    },
    { timestamps: true }
);

utilityAccountSchema.index(
    { userId: 1, utilityType: 1, provider: 1, accountNumber: 1 },
    { unique: true }
);

module.exports = mongoose.model("UtilityAccount", utilityAccountSchema);