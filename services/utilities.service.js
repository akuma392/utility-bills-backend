const env = require("../config/env");
const UtilityAccount = require("../models/UtilityAccount");
const UtilitySnapshot = require("../models/UtilitySnapshot");
const { enqueueUtilityRefresh } = require("./refreshQueue.service");
const { recordElectricityRechargeForUser } = require("./monthlySpending.service");
const { buildCacheKey, recordAccountBalanceHistory } = require("../utils/utility");
const { toValidDateOrNull } = require("../utils/date");

const TTL_MS = env.CACHE_TTL_HOURS * 60 * 60 * 1000;

function formatReadableDate(value) {
    const date = toValidDateOrNull(value);
    if (!date) return null;

    return new Intl.DateTimeFormat("en-IN", {
        timeZone: "Asia/Kolkata",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: true,
        timeZoneName: "short",
    }).format(date);
}

function mapSnapshotToData(doc) {
    return {
        utilityType: doc.utilityType,
        provider: doc.provider,
        accountNumber: doc.accountNumber,
        consumerName: doc.consumerName ?? null,
        discomName: doc.discomName ?? null,
        divisionName: doc.divisionName ?? null,
        subDivisionName: doc.subDivisionName ?? null,
        consumerType: doc.consumerType ?? null,
        connectionStatus: doc.connectionStatus ?? null,
        availableBalance: doc.availableBalance ?? null,
        outstandingAmount: doc.outstandingAmount ?? null,
        payableAmount: doc.payableAmount ?? null,
        billMonth: doc.billMonth ?? null,
        billIssueDate: doc.billIssueDate ?? null,
        billDueDate: doc.billDueDate ?? null,
        lastRecharge: doc.lastRecharge ?? null,
    };
}

function isSnapshotFresh(doc, now = Date.now()) {
    if (!doc?.fetchedAt) return false;
    const fetchedAt = toValidDateOrNull(doc.fetchedAt);
    if (!fetchedAt) return false;
    return now - fetchedAt.getTime() <= TTL_MS;
}

async function addUserUtilityAccount({
    userId,
    utilityType,
    provider,
    accountNumber,
    label,
    waitForInitialSync = false,
    waitTimeoutMs = 40000,
}) {
    const normalizedAccountNumber = String(accountNumber).trim();
    const key = buildCacheKey(provider, normalizedAccountNumber);
    const existingAccount = await UtilityAccount.findOne({
        userId,
        utilityType,
        provider,
        accountNumber: normalizedAccountNumber,
    }).lean();
    const existingSnap = await UtilitySnapshot.findOne({ cacheKey: key }).lean();

    let queued = false;
    if (!isSnapshotFresh(existingSnap)) {
        queued = await enqueueUtilityRefresh(
            {
                userId,
                utilityType,
                provider,
                accountNumber: normalizedAccountNumber,
            },
            { force: true, wait: true }
        );

        if (!queued) {
            if (!existingAccount) {
                await UtilitySnapshot.deleteOne({ cacheKey: key });
            }
            const err = new Error("Account number is invalid or could not be validated");
            err.status = 400;
            throw err;
        }
    }

    const account = await UtilityAccount.findOneAndUpdate(
        { userId, utilityType, provider, accountNumber: normalizedAccountNumber },
        {
            $set: { isActive: true, ...(label ? { label } : {}) },
            $setOnInsert: {
                userId,
                utilityType,
                provider,
                accountNumber: normalizedAccountNumber,
            },
        },
        { upsert: true, new: true }
    );

    if (!existingAccount && existingSnap?.fetchedAt) {
        await recordAccountBalanceHistory({
            accountId: account._id,
            utilityType,
            provider,
            accountNumber: normalizedAccountNumber,
            amount: existingSnap.availableBalance,
            recordedAt: existingSnap.fetchedAt,
        });
    }

    const [view] = await getUserUtilityAccounts({
        userId,
        accountIds: [String(account._id)],
        triggerRefresh: false,
        liveDataSource: waitForInitialSync,
    });

    return { account, view, queued };
}

async function getUserUtilityAccounts({
    userId,
    utilityType,
    accountIds,
    triggerRefresh = true,
    forceRefresh = false,
    liveDataSource = false,
}) {
    const filter = { userId, isActive: true };
    if (utilityType) filter.utilityType = utilityType;
    if (accountIds?.length) filter._id = { $in: accountIds };

    const accounts = await UtilityAccount.find(filter).sort({ createdAt: 1 }).lean();
    if (accounts.length === 0) return [];

    const keys = accounts.map((a) => buildCacheKey(a.provider, a.accountNumber));
    const snapshots = await UtilitySnapshot.find({ cacheKey: { $in: keys } }).lean();
    const snapMap = new Map(snapshots.map((s) => [s.cacheKey, s]));

    const now = Date.now();
    const views = [];

    for (let i = 0; i < accounts.length; i++) {
        const acc = accounts[i];
        const key = keys[i];
        let snap = snapMap.get(key);
        let didLiveRefresh = false;

        let fetchedAtDate = toValidDateOrNull(snap?.fetchedAt);
        let data = fetchedAtDate ? mapSnapshotToData(snap) : null;
        const storedExpiresAt = toValidDateOrNull(snap?.expiresAt);
        let expiresAtDate = storedExpiresAt
            || (fetchedAtDate ? toValidDateOrNull(fetchedAtDate.getTime() + TTL_MS) : null);
        let isStale = !fetchedAtDate
            || !expiresAtDate
            || expiresAtDate.getTime() <= now;

        // Backfill existing cached snapshots idempotently if not yet recorded
        if (acc.utilityType === "electricity" && snap?.lastRecharge) {
            await recordElectricityRechargeForUser({
                userId,
                accountNumber: acc.accountNumber,
                lastRecharge: snap.lastRecharge,
                fetchedAt: fetchedAtDate || new Date(now),
            }).catch(() => { });
        }

        if (triggerRefresh && (forceRefresh || isStale)) {
            const refreshSucceeded = await enqueueUtilityRefresh(
                {
                    userId,
                    accountId: String(acc._id),
                    utilityType: acc.utilityType,
                    provider: acc.provider || "sbpdcl",
                    accountNumber: acc.accountNumber,
                },
                { force: true, wait: true }
            );

            if (refreshSucceeded) {
                snap = await UtilitySnapshot.findOne({ cacheKey: key }).lean();
                snapMap.set(key, snap);
                didLiveRefresh = true;

                fetchedAtDate = toValidDateOrNull(snap?.fetchedAt);
                data = fetchedAtDate ? mapSnapshotToData(snap) : null;
                const refreshedExpiresAt = toValidDateOrNull(snap?.expiresAt);
                expiresAtDate = refreshedExpiresAt
                    || (fetchedAtDate
                        ? toValidDateOrNull(fetchedAtDate.getTime() + TTL_MS)
                        : null);
                isStale = !fetchedAtDate
                    || !expiresAtDate
                    || expiresAtDate.getTime() <= now;
            }
        }

        const dbStatus = snap?.status;
        let status = "cached";
        if (!data) {
            status =
                dbStatus === "failed"
                    ? "failed"
                    : dbStatus === "refreshing"
                        ? "refreshing"
                        : "queued";
        } else if (isStale) {
            status = "stale_refreshing";
        } else if ((liveDataSource || didLiveRefresh) && snap?.dataSource === "sbpdcl_portal") {
            status = "fresh";
        } else if (dbStatus === "failed") {
            status = "failed";
        }

        const isPortalData = snap?.dataSource === "sbpdcl_portal";
        const source = !data
            ? "pending"
            : isStale
                ? "db_stale_cache"
                : (liveDataSource || didLiveRefresh) && isPortalData
                    ? "sbpdcl_portal"
                    : "db_cache";
        const dataStatus = !data
            ? "pending"
            : isStale
                ? "cached"
                : (liveDataSource || didLiveRefresh) && isPortalData
                    ? "fresh"
                    : "cached";

        views.push({
            accountId: String(acc._id),
            utilityType: acc.utilityType,
            provider: acc.provider || "sbpdcl",
            accountNumber: acc.accountNumber,
            label: acc.label ?? null,
            data,
            fetchedAt: fetchedAtDate ? fetchedAtDate.toISOString() : null,
            fetchedAtReadable: formatReadableDate(fetchedAtDate),
            cacheExpiresAt: expiresAtDate ? expiresAtDate.toISOString() : null,
            cacheExpiresAtReadable: formatReadableDate(expiresAtDate),
            isStale,
            dataStatus,
            source,
            sourceLabel: dataStatus === "fresh"
                ? "Fresh data from SBPDCL portal"
                : dataStatus === "cached"
                    ? "Cached data from database"
                    : "Data pending",
            status,
            lastError: snap?.lastError ?? null,
        });
    }

    return views;
}

module.exports = { addUserUtilityAccount, getUserUtilityAccounts };