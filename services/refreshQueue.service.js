const env = require("../config/env");
const UtilitySnapshot = require("../models/UtilitySnapshot");
const { getProvider } = require("../providers/provider.registry");
const { recordElectricityRechargeForUser } = require("./monthlySpending.service");
const { buildCacheKey, recordAccountBalanceHistory } = require("../utils/utility");
const { toValidDateOrNull } = require("../utils/date");

const TTL_MS = env.CACHE_TTL_HOURS * 60 * 60 * 1000;
const LOCK_MS = env.REFRESH_LOCK_SECONDS * 1000;

let queuePromise = null;
let queue = null;
const inflight = new Map();

async function getQueue() {
    if (queue) return queue;
    if (!queuePromise) {
        queuePromise = import("p-queue").then(({ default: PQueue }) => {
            queue = new PQueue({ concurrency: env.PLAYWRIGHT_CONCURRENCY });
            return queue;
        });
    }
    return queuePromise;
}

function getQueueStats() {
    return {
        pending: queue ? queue.pending : 0,
        size: queue ? queue.size : 0,
        inflightCount: inflight.size,
    };
}

async function writeUtilityCache(cacheKey, job, payload, now = new Date()) {
    const nowDate = toValidDateOrNull(now) || new Date();
    const expiresAt = toValidDateOrNull(nowDate.getTime() + TTL_MS);
    const fetchedAt = toValidDateOrNull(nowDate);

    await UtilitySnapshot.findOneAndUpdate(
        { cacheKey },
        {
            $set: {
                cacheKey,
                utilityType: job.utilityType,
                provider: job.provider,
                accountNumber: job.accountNumber,
                consumerName: payload.consumerName ?? null,
                discomName: payload.discomName ?? null,
                divisionName: payload.divisionName ?? null,
                subDivisionName: payload.subDivisionName ?? null,
                consumerType: payload.consumerType ?? null,
                connectionStatus: payload.connectionStatus ?? null,
                availableBalance: payload.availableBalance ?? null,
                outstandingAmount: payload.outstandingAmount ?? null,
                payableAmount: payload.payableAmount ?? null,
                billMonth: payload.billMonth ?? null,
                billIssueDate: payload.billIssueDate ?? null,
                billDueDate: payload.billDueDate ?? null,
                lastRecharge: payload.lastRecharge ?? null,
                dataSource: "sbpdcl_portal",
                fetchedAt,
                expiresAt,
                status: "fresh",
                lastError: null,
                lockExpiresAt: null,
            },
        },
        { upsert: true, new: true }
    );

    await recordAccountBalanceHistory({
        accountId: job.accountId,
        utilityType: job.utilityType,
        provider: job.provider,
        accountNumber: job.accountNumber,
        amount: payload.availableBalance,
        recordedAt: fetchedAt,
    });

    if (job.userId && payload.utilityType === "electricity" && payload.lastRecharge) {
        await recordElectricityRechargeForUser({
            userId: job.userId,
            accountNumber: payload.accountNumber,
            lastRecharge: payload.lastRecharge,
            fetchedAt: nowDate,
        }).catch((err) => {
            console.warn("[spending] failed to record recharge:", err.message);
        });
    }
}

async function enqueueUtilityRefresh(job, { force = false, wait = false } = {}) {
    const providerId = String(job.provider || "sbpdcl").toLowerCase();
    const cacheKey = buildCacheKey(providerId, job.accountNumber);

    if (inflight.has(cacheKey)) {
        const existingTask = inflight.get(cacheKey);
        if (wait) return await existingTask;
        return true;
    }

    const now = toValidDateOrNull(new Date()) || new Date();
    const lockUntil = toValidDateOrNull(now.getTime() + LOCK_MS);

    const existing = await UtilitySnapshot.findOne({ cacheKey }).lean();
    const existingFetchedAt = toValidDateOrNull(existing?.fetchedAt);
    const existingExpiresAt = toValidDateOrNull(existing?.expiresAt);
    if (!force && existingFetchedAt && existingExpiresAt && existingExpiresAt > now) {
        return false;
    }

    const lockDoc = await UtilitySnapshot.findOneAndUpdate(
        {
            cacheKey,
            $or: [
                { lockExpiresAt: null },
                { lockExpiresAt: { $exists: false } },
                { lockExpiresAt: { $lte: now } },
            ],
        },
        {
            $set: {
                cacheKey,
                utilityType: job.utilityType,
                provider: providerId,
                accountNumber: job.accountNumber,
                status: "refreshing",
                lockExpiresAt: lockUntil,
            },
        },
        { upsert: true, new: true }
    );

    if (!lockDoc) return false;

    const q = await getQueue();

    const task = q
        .add(async () => {
            const provider = getProvider(job.utilityType, providerId);

            const payload = await provider.fetchByAccountNumber(job.accountNumber);
            if (!payload || !payload.accountNumber) {
                throw new Error("Account number is invalid or no account data was returned");
            }
            await writeUtilityCache(cacheKey, job, payload, new Date());
            return true;
        })
        .catch(async (err) => {
            console.error(`[refresh] failed for ${cacheKey}:`, err.message);
            await UtilitySnapshot.findOneAndUpdate(
                { cacheKey },
                {
                    $set: {
                        status: "failed",
                        lastError: err.message,
                        lockExpiresAt: null,
                    },
                }
            ).catch((cleanupErr) => {
                console.warn(`[refresh] failed to clear lock for ${cacheKey}:`, cleanupErr.message);
            });
            return false;
        })
        .finally(async () => {
            await UtilitySnapshot.findOneAndUpdate(
                { cacheKey },
                { $set: { lockExpiresAt: null } }
            ).catch((cleanupErr) => {
                console.warn(`[refresh] failed to clear lock for ${cacheKey}:`, cleanupErr.message);
            });
            inflight.delete(cacheKey);
        });

    inflight.set(cacheKey, task);
    if (wait) return await task;
    return true;
}

module.exports = {
    enqueueUtilityRefresh,
    getQueueStats,
};