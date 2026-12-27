const mongoose = require("mongoose");
const { toValidDateOrNull } = require("../utils/date");

const lastRechargeSchema = new mongoose.Schema(
    {
        amount: { type: Number, default: null },
        collectionDate: { type: String, default: null },
        paymentMode: { type: String, default: null },
        transactionId: { type: String, default: null },
        receiptNo: { type: String, default: null },
    },
    { _id: false }
);

const utilitySnapshotSchema = new mongoose.Schema(
    {
        cacheKey: { type: String, required: true, unique: true, index: true },
        utilityType: {
            type: String,
            enum: ["electricity", "lpg", "water", "broadband", "other"],
            required: true,
        },
        provider: { type: String, required: true },
        accountNumber: { type: String, required: true, index: true },
        consumerName: { type: String, default: null },
        discomName: { type: String, default: null },
        divisionName: { type: String, default: null },
        subDivisionName: { type: String, default: null },
        consumerType: { type: String, default: null },
        connectionStatus: { type: String, default: null },
        availableBalance: { type: Number, default: null },
        outstandingAmount: { type: Number, default: null },
        payableAmount: { type: Number, default: null },
        billMonth: { type: String, default: null },
        billIssueDate: { type: String, default: null },
        billDueDate: { type: String, default: null },
        lastRecharge: { type: lastRechargeSchema, default: null },
        dataSource: {
            type: String,
            enum: ["pending", "sbpdcl_portal", "db_cache"],
            default: "pending",
        },
        status: {
            type: String,
            enum: ["fresh", "refreshing", "queued", "failed"],
            default: "queued",
        },
        lockExpiresAt: {
            type: Date,
            default: null,
            set: (value) => toValidDateOrNull(value),
        },
        lastError: { type: String, default: null },
        fetchedAt: { type: Date, default: null },
        expiresAt: {
            type: Date,
            default: null,
            set: (value) => toValidDateOrNull(value),
        },
    },
    { timestamps: true }
);

utilitySnapshotSchema.index({ updatedAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });

module.exports = mongoose.model("UtilitySnapshot", utilitySnapshotSchema);