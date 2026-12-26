const User = require("../models/User");

const MAX_MONTHS = 6;

function extractMonthKey(collectionDate, fallbackDate = new Date()) {
    if (typeof collectionDate === "string" && collectionDate.trim()) {
        const normalized = collectionDate.trim().replace(" ", "T");
        const match = normalized.match(/^(\d{4}-\d{2})/);
        if (match) return match[1];

        const parsed = new Date(normalized);
        if (!Number.isNaN(parsed.getTime())) {
            return parsed.toISOString().slice(0, 7);
        }
    }

    const fallback = new Date(fallbackDate);
    return fallback.toISOString().slice(0, 7);
}

function buildRechargeKey(lastRecharge, accountNumber) {
    if (!lastRecharge) return null;
    if (lastRecharge.transactionId) return `txn:${lastRecharge.transactionId}`;
    if (lastRecharge.receiptNo) return `rcpt:${lastRecharge.receiptNo}`;
    if (lastRecharge.collectionDate && lastRecharge.amount != null) {
        return `fallback:${accountNumber}:${lastRecharge.collectionDate}:${lastRecharge.amount}`;
    }
    return null;
}

function recomputeTotals(entry) {
    entry.electricity = Number(entry.electricity || 0);
    entry.lpg = Number(entry.lpg || 0);
    entry.water = Number(entry.water || 0);
    entry.broadband = Number(entry.broadband || 0);
    entry.total =
        entry.electricity + entry.lpg + entry.water + entry.broadband;
    return entry;
}

async function recordElectricityRechargeForUser({
    userId,
    accountNumber,
    lastRecharge,
    fetchedAt = new Date(),
}) {
    const amount = Number(lastRecharge?.amount);
    if (!userId || !Number.isFinite(amount) || amount <= 0) {
        return null;
    }

    const rechargeKey = buildRechargeKey(lastRecharge, accountNumber);
    const month = extractMonthKey(lastRecharge.collectionDate, fetchedAt);

    const user = await User.findById(userId);
    if (!user) return null;

    const list = Array.isArray(user.monthlySpending) ? user.monthlySpending : [];

    if (rechargeKey && list.some((m) => (m.rechargeIds || []).includes(rechargeKey))) {
        return list.slice(-MAX_MONTHS);
    }

    let entry = list.find((m) => m.month === month);
    if (!entry) {
        entry = {
            month,
            electricity: 0,
            lpg: 0,
            water: 0,
            broadband: 0,
            total: 0,
            rechargeIds: [],
            updatedAt: new Date(),
        };
        list.push(entry);
    }

    entry.electricity = Number(entry.electricity || 0) + amount;
    if (rechargeKey) {
        entry.rechargeIds = Array.from(new Set([...(entry.rechargeIds || []), rechargeKey]));
    }
    entry.updatedAt = new Date();
    recomputeTotals(entry);

    list.sort((a, b) => a.month.localeCompare(b.month));
    user.monthlySpending = list.slice(-MAX_MONTHS);

    await user.save();
    return user.monthlySpending;
}

async function getUserMonthlySpending(userId, months = MAX_MONTHS) {
    const user = await User.findById(userId).select("monthlySpending").lean();
    if (!user) return [];

    const sorted = [...(user.monthlySpending || [])].sort((a, b) =>
        a.month.localeCompare(b.month)
    );
    const limit = Math.min(Math.max(Number(months) || MAX_MONTHS, 1), MAX_MONTHS);
    return sorted.slice(-limit).map(({ rechargeIds, ...rest }) => rest);
}

module.exports = {
    extractMonthKey,
    recordElectricityRechargeForUser,
    getUserMonthlySpending,
};