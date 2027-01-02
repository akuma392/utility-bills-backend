const mongoose = require("mongoose");
const { z } = require("zod");
const User = require("../models/User");
const UtilityAccount = require("../models/UtilityAccount");
const UtilitySnapshot = require("../models/UtilitySnapshot");
const { getUserMonthlySpending } = require("../services/monthlySpending.service");
const { toValidDateOrNull } = require("./date");

const UTILITY_TYPES = ["electricity", "lpg", "water", "broadband", "other"];
const HISTORY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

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

function buildCacheKey(provider, accountNumber) {
    const providerId = String(provider || "sbpdcl").toLowerCase();
    return `utility:${providerId}:${String(accountNumber).trim()}`;
}

function getLocalDateKey(date) {
    const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Kolkata",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
    return `${values.day}/${values.month}/${values.year}`;
}

async function recordAccountBalanceHistory({
    accountId,
    utilityType,
    provider,
    accountNumber,
    amount,
    recordedAt = new Date(),
}) {
    if (amount === null || amount === undefined || amount === "") return;
    const numericAmount = Number(amount);
    const timestamp = toValidDateOrNull(recordedAt);
    if (!Number.isFinite(numericAmount) || !timestamp) return;

    const filter = accountId
        ? { _id: accountId, isActive: true }
        : { utilityType, provider, accountNumber, isActive: true };
    const accounts = await UtilityAccount.find(filter);
    const cutoff = timestamp.getTime() - HISTORY_WINDOW_MS;
    const dateKey = getLocalDateKey(timestamp);

    for (const account of accounts) {
        const history = (account.history || [])
            .map((day) => {
                const latestReading = (day.readings || [])
                    .map((reading) => ({
                        reading,
                        time: toValidDateOrNull(reading.time),
                    }))
                    .filter(({ time }) => time && time.getTime() >= cutoff)
                    .sort((left, right) => left.time.getTime() - right.time.getTime())
                    .pop();

                return {
                    date: day.date,
                    readings: latestReading ? [latestReading.reading] : [],
                };
            })
            .filter((day) => day.readings.length > 0);

        let day = history.find((entry) => entry.date === dateKey);
        if (!day) {
            day = { date: dateKey, readings: [] };
            history.push(day);
        }

        const latestExistingTime = toValidDateOrNull(day.readings[0]?.time);
        if (!latestExistingTime || timestamp.getTime() >= latestExistingTime.getTime()) {
            day.readings = [{ amount: numericAmount, time: timestamp }];
        }
        history.sort((left, right) => {
            const [leftDay, leftMonth, leftYear] = left.date.split("/").map(Number);
            const [rightDay, rightMonth, rightYear] = right.date.split("/").map(Number);
            return (leftYear * 10000 + leftMonth * 100 + leftDay)
                - (rightYear * 10000 + rightMonth * 100 + rightDay);
        });

        account.history = history;
        await account.save();
    }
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

async function getUtilityAccountDetails(userId, accountId) {
    const account = await UtilityAccount.findOne({
        _id: accountId,
        userId,
        isActive: true,
    }).lean();
    if (!account) return null;

    const cacheKey = buildCacheKey(account.provider || "sbpdcl", account.accountNumber);
    const snapshot = await UtilitySnapshot.findOne({ cacheKey })
        .select("consumerName availableBalance")
        .lean();

    return {
        accountNumber: account.accountNumber,
        consumerName: snapshot?.consumerName ?? account.data?.consumerName ?? null,
        availableBalance: snapshot?.availableBalance ?? account.data?.availableBalance ?? null,
        history: account.history || [],
    };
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
    buildCacheKey,
    recordAccountBalanceHistory,
    softDeleteUtilityAccount,
    getUtilityAccountDetails,
    getProfileResponse,
};
