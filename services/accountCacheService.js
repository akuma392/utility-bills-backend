const UtilityAccount = require("../models/UtilityAccount");
const { scrapeSbpdclAccount } = require("./playwrightScraper");

const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const LOCK_TTL_MS = 2 * 60 * 1000; // 2 minutes
const inflightScrapes = new Map();

function isCacheFresh(account, nowMs = Date.now()) {
    if (!account?.cacheExpiresAt) return false;
    const expiresMs = new Date(account.cacheExpiresAt).getTime();
    return Number.isFinite(expiresMs) && expiresMs > nowMs;
}

function serializeAccount(doc, source) {
    const nowMs = Date.now();
    const expiresMs = doc.cacheExpiresAt ? new Date(doc.cacheExpiresAt).getTime() : 0;
    const remainingMs = Math.max(0, expiresMs - nowMs);
    const refreshedAt = doc.lastRefreshedAt || doc.lastFetchedAt || null;

    return {
        accountId: String(doc._id),
        utilityType: doc.utilityType,
        accountNumber: doc.accountNumber,
        label: doc.label,
        data: doc.data || {},
        lastFetchedAt: doc.lastFetchedAt,
        lastRefreshedAt: refreshedAt,
        cacheExpiresAt: doc.cacheExpiresAt,
        cacheRemainingMs: remainingMs,
        cacheStatus: source === "playwright" ? "Live Scrape" : isCacheFresh(doc, nowMs) ? "Fresh Cache" : "Cache Fallback",
        source,
        refreshing: Boolean(doc.lockExpiresAt && new Date(doc.lockExpiresAt).getTime() > nowMs),
        lastRefreshError: doc.lastRefreshError || null,
    };
}

async function runPlaywrightRefresh(accountId, userId) {
    const key = String(accountId);
    if (inflightScrapes.has(key)) {
        return inflightScrapes.get(key);
    }

    const job = (async () => {
        const now = new Date();
        const lockUntil = new Date(now.getTime() + LOCK_TTL_MS);

        // Clear any corrupted non-Date lock values first if present, then acquire atomic lock
        const locked = await UtilityAccount.findOneAndUpdate(
            {
                _id: accountId,
                userId,
                $or: [
                    { lockExpiresAt: null },
                    { lockExpiresAt: { $exists: false } },
                    { lockExpiresAt: { $lte: now } },
                ],
            },
            {
                $set: {
                    lockExpiresAt: lockUntil,
                    cacheStatus: "Stale / Refreshing",
                    lastRefreshError: null,
                },
            },
            { new: true }
        );

        const account = locked || (await UtilityAccount.findOne({ _id: accountId, userId }));
        if (!account) return null;

        try {
            const scraped = await scrapeSbpdclAccount(account.accountNumber);
            const completedAt = new Date();
            const nextExpiry = new Date(completedAt.getTime() + CACHE_TTL_MS);

            const updated = await UtilityAccount.findOneAndUpdate(
                { _id: accountId, userId },
                {
                    $set: {
                        data: { ...(account.data || {}), ...scraped },
                        lastFetchedAt: completedAt,
                        lastRefreshedAt: completedAt,
                        cacheExpiresAt: nextExpiry,
                        lockExpiresAt: null,
                        cacheStatus: "Live Scrape",
                        lastRefreshError: null,
                    },
                },
                { new: true }
            );

            return { doc: updated, source: "playwright", refreshed: true };
        } catch (err) {
            const fallback = await UtilityAccount.findOneAndUpdate(
                { _id: accountId, userId },
                {
                    $set: {
                        lockExpiresAt: null,
                        cacheStatus: "Cache Fallback",
                        lastRefreshError: err?.message || "Playwright scrape failed",
                    },
                },
                { new: true }
            );

            return {
                doc: fallback,
                source: "cache",
                refreshed: false,
                error: err?.message || "Playwright scrape failed",
            };
        }
    })().finally(() => {
        inflightScrapes.delete(key);
    });

    inflightScrapes.set(key, job);
    return job;
}

async function resolveAccountForRead(account, userId, { force = false } = {}) {
    const nowMs = Date.now();
    if (!force && isCacheFresh(account, nowMs)) {
        return { doc: account, source: "cache", refreshed: false };
    }
    return runPlaywrightRefresh(account._id, userId);
}

module.exports = {
    CACHE_TTL_MS,
    isCacheFresh,
    serializeAccount,
    runPlaywrightRefresh,
    resolveAccountForRead,
};