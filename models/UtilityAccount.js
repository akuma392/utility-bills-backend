const mongoose = require("mongoose");

function sanitizeDate(value) {
    if (!value) return null;
    const d = value instanceof Date ? value : new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
}

const utilityAccountSchema = new mongoose.Schema(
    {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
        utilityType: { type: String, default: "electricity" },
        accountNumber: { type: String, required: true },
        label: { type: String, default: "" },
        data: { type: mongoose.Schema.Types.Mixed, default: {} },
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

module.exports = mongoose.model("UtilityAccount", utilityAccountSchema);