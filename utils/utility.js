const mongoose = require("mongoose");
const { z } = require("zod");
const User = require("../models/User");
const UtilityAccount = require("../models/UtilityAccount");
const UtilitySnapshot = require("../models/UtilitySnapshot");
const { getUserMonthlySpending } = require("../services/monthlySpending.service");
const { buildCacheKey } = require("../services/refreshQueue.service");

const UTILITY_TYPES = ["electricity", "lpg", "water", "broadband", "other"];

const addAccountSchema = z.object({
    utilityType: z.enum(["electricity"]).default("electricity"),
    provider: z.string().default("sbpdcl"),
    accountNumber: z.string().regex(/^\d{6,20}$/, "Invalid CA/customer number"),
    label: z.string().max(50).optional(),
    wait: z.boolean().optional().default(true),
});

function isValidObjectId(id) {
    return mongoose.Types.ObjectId.isValid(id);
}

function parseUtilityType(value) {
    return UTILITY_TYPES.includes(value) ? value : undefined;
}

function parseAccountIds(value) {
    return String(value || "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
}

async function softDeleteUtilityAccount(req, res, next) {
    try {
        const { accountId } = req.params;
        if (!isValidObjectId(accountId)) {
            return res.status(400).json({ error: "Invalid accountId" });
        }

        const updated = await UtilityAccount.findOneAndUpdate(
            { _id: accountId, userId: req.userId, isActive: true },
            { $set: { isActive: false, lockExpiresAt: null } },
            { new: true }
        );

        if (!updated) {
            return res.status(404).json({ error: "Utility account not found" });
        }

        return res.json({
            removed: true,
            accountId: String(updated._id),
            utilityType: updated.utilityType,
            provider: updated.provider || null,
        });
    } catch (err) {
        return next(err);
    }
}

async function getProfileResponse(userId) {
    const [user, accounts, monthlySpending] = await Promise.all([
        User.findById(userId).select("name email avatarUrl authProvider role").lean(),
        UtilityAccount.find({ userId, isActive: true })
            .select("utilityType provider accountNumber label createdAt")
            .lean(),
        getUserMonthlySpending(userId, 6),
    ]);

    if (!user) return null;

    const cacheKeys = accounts.map((account) =>
        buildCacheKey(account.provider || "sbpdcl", account.accountNumber)
    );
    const snapshots = await UtilitySnapshot.find({ cacheKey: { $in: cacheKeys } }).lean();
    const snapshotByKey = new Map(
        snapshots.map((snapshot) => [snapshot.cacheKey, snapshot])
    );

    const accountDetails = accounts.map((account) => {
        const snapshot = snapshotByKey.get(
            buildCacheKey(account.provider || "sbpdcl", account.accountNumber)
        );
        const lastRecharge = snapshot?.lastRecharge || null;

        return {
            accountId: String(account._id),
            utilityType: account.utilityType,
            provider: account.provider || null,
            accountNumber: account.accountNumber,
            label: account.label || "",
            lastRecharge: lastRecharge?.amount ?? null,
            lastRechargeDate: lastRecharge?.collectionDate || null,
        };
    });

    const monthlyBill = monthlySpending.slice(-6).map((bill) => ({
        month: bill.month,
        electricity: Number(bill.electricity || 0),
        total: Number(bill.total || bill.electricity || 0),
    }));

    return {
        profile: {
            id: String(user._id),
            name: user.name,
            email: user.email,
            avatarUrl: user.avatarUrl || "",
            authProvider: user.authProvider || "local",
            role: user.role,
        },
        accountCount: accounts.length,
        accounts: accountDetails,
        monthlyBill,
    };
}

module.exports = {
    addAccountSchema,
    isValidObjectId,
    parseUtilityType,
    parseAccountIds,
    softDeleteUtilityAccount,
    getProfileResponse,
};
