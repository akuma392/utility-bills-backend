const env = require("../config/env");
const UtilitySnapshot = require("../models/UtilitySnapshot");
const { getProvider } = require("../providers/provider.registry");

let queuePromise = null;
const inflight = new Set();
let activeCount = 0;
let queuedCount = 0;

function getQueue() {
    if (!queuePromise) {
        queuePromise = import("p-queue").then(({ default: PQueue }) => {
            const q = new PQueue({ concurrency: env.PLAYWRIGHT_CONCURRENCY });
            q.on("active", () => {
                activeCount = q.pending;
                queuedCount = q.size;
            });
            q.on("completed", () => {
                activeCount = q.pending;
                queuedCount = q.size;
            });
            q.on("error", () => {
                activeCount = q.pending;
                queuedCount = q.size;
            });
            return q;
        });
    }
    return queuePromise;
}

const buildCacheKey = (provider, accountNumber) => `utility:${provider}:${accountNumber}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function writeUtilityCache(utilityType, provider, accountNumber, data, fetchedAt) {
    const key = buildCacheKey(provider, accountNumber);
    await UtilitySnapshot.findOneAndUpdate(
        { cacheKey: key },
        {
            $set: {
                cacheKey: key,
                utilityType,
                provider,
                accountNumber,
                ...data,
                status: "fresh",
                lockExpiresAt: null,
                lastError: null,
                fetchedAt,
            },
        },
        { upsert: true }
    );
}

async function enqueueUtilityRefresh({ utilityType, provider, accountNumber, force = false }) {
    const key = buildCacheKey(provider, accountNumber);
    if (inflight.has(key)) return false;

    const now = new Date();
    const lockExpiresAt = new Date(now.getTime() + env.PLAYWRIGHT_TIMEOUT_MS + 30000);

    await UtilitySnapshot.updateOne(
        { cacheKey: key },
        {
            $setOnInsert: { cacheKey: key, utilityType, provider, accountNumber, status: "queued" },
        },
        { upsert: true }
    );

    const lockFilter = force
        ? { cacheKey: key }
        : { cacheKey: key, $or: [{ lockExpiresAt: null }, { lockExpiresAt: { $lte: now } }] };

    const lockedDoc = await UtilitySnapshot.findOneAndUpdate(
        lockFilter,
        { $set: { status: "queued", lockExpiresAt } },
        { new: true }
    );
    if (!lockedDoc) return false;

    inflight.add(key);

    const queue = await getQueue();
    queuedCount = queue.size + 1;

    void queue.add(async () => {
        try {
            await UtilitySnapshot.updateOne(
                { cacheKey: key },
                {
                    $set: {
                        status: "refreshing",
                        lockExpiresAt: new Date(Date.now() + env.PLAYWRIGHT_TIMEOUT_MS + 30000),
                    },
                }
            );

            const adapter = getProvider(utilityType, provider);
            console.log(accountNumber, ">>>>>>>>>><<<<<<<<<<")
            const freshData = await adapter.fetchByAccountNumber(accountNumber);
            await writeUtilityCache(utilityType, provider, accountNumber, freshData, new Date());

            if (env.PLAYWRIGHT_DELAY_MS > 0) await sleep(env.PLAYWRIGHT_DELAY_MS);
        } catch (err) {
            const message = err?.message || "Failed to refresh utility snapshot";
            await UtilitySnapshot.updateOne(
                { cacheKey: key },
                { $set: { status: "failed", lockExpiresAt: null, lastError: message } }
            );
        } finally {
            inflight.delete(key);
            queuedCount = queue.size;
            activeCount = queue.pending;
        }
    });

    return true;
}

function getQueueStats() {
    return { pending: activeCount, size: queuedCount, inflightCount: inflight.size };
}

module.exports = {
    buildCacheKey,
    writeUtilityCache,
    enqueueUtilityRefresh,
    getQueueStats,
};