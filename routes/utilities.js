const express = require("express");
const rateLimit = require("express-rate-limit");
const { requireAuth } = require("../middleware/auth.middleware");
const UtilityAccount = require("../models/UtilityAccount");
const {
    addAccountSchema,
    isValidObjectId,
    parseUtilityType,
    parseAccountIds,
    softDeleteUtilityAccount,
    getUtilityAccountDetails,
} = require("../utils/utility");
const {
    addUserUtilityAccount,
    getUserUtilityAccounts,
} = require("../services/utilities.service");
const {
    enqueueUtilityRefresh,
    getQueueStats,
} = require("../services/refreshQueue.service");
const { getUserMonthlySpending } = require("../services/monthlySpending.service");
const { toValidDateOrNull } = require("../utils/date");

const router = express.Router();
router.use(requireAuth);

const AUTO_REFRESH_AFTER_MS = 8 * 60 * 60 * 1000;

const refreshLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 15,
    standardHeaders: true,
    legacyHeaders: false,
});

function hasSyncOlderThan(accounts, now = Date.now()) {
    return accounts.some((account) => {
        const fetchedAt = toValidDateOrNull(account.fetchedAt);
        return !fetchedAt || now - fetchedAt.getTime() > AUTO_REFRESH_AFTER_MS;
    });
}

async function refreshAllActiveAccounts(userId) {
    const accounts = await UtilityAccount.find({
        userId,
        isActive: true,
    }).sort({ createdAt: 1 }).lean();

    return Promise.all(
        accounts.map((account) =>
            enqueueUtilityRefresh(
                {
                    userId,
                    accountId: String(account._id),
                    utilityType: account.utilityType,
                    provider: account.provider || "sbpdcl",
                    accountNumber: account.accountNumber,
                },
                { force: true, wait: true }
            )
        )
    );
}

// Add a CA/customer number (uses DB cache if < 6h, otherwise runs/queues Playwright)
router.post("/accounts", async (req, res, next) => {
    try {
        const parsed = addAccountSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({ error: parsed.error.flatten() });
        }

        const { wait, ...accountInput } = parsed.data;
        const result = await addUserUtilityAccount({
            userId: req.userId,
            ...accountInput,
            waitForInitialSync: wait,
        });

        return res.status(201).json({
            account: result.account,
            snapshot: result.view,
            queued: result.queued,
            queue: getQueueStats(),
        });
    } catch (err) {
        return next(err);
    }
});

// List accounts from MongoDB, refreshing all accounts if any sync is over 8 hours old.
router.get("/accounts", async (req, res, next) => {
    try {
        const utilityType = parseUtilityType(req.query.type);
        const accountIds = parseAccountIds(req.query.accountIds);

        const filters = {
            userId: req.userId,
            utilityType,
            accountIds: accountIds.length ? accountIds : undefined,
        };
        let accounts = await getUserUtilityAccounts({
            ...filters,
            triggerRefresh: false,
        });

        if (hasSyncOlderThan(accounts)) {
            await refreshAllActiveAccounts(req.userId);
            accounts = await getUserUtilityAccounts({
                ...filters,
                triggerRefresh: false,
                liveDataSource: true,
            });
        }

        return res.json({
            supportedTypes: ["electricity"],
            ttlHours: Number(process.env.CACHE_TTL_HOURS || 6),
            accounts,
            queue: getQueueStats(),
        });
    } catch (err) {
        return next(err);
    }
});

// Rolling 6-month spending ledger for the bottom bar chart
router.get("/spending", async (req, res, next) => {
    try {
        const months = Math.min(24, Math.max(1, Number(req.query.months || 6)));
        const series = await getUserMonthlySpending(req.userId, months);
        return res.json({ months: series });
    } catch (err) {
        return next(err);
    }
});

router.get("/accounts/:accountId/details", async (req, res, next) => {
    try {
        const { accountId } = req.params;
        if (!isValidObjectId(accountId)) {
            return res.status(400).json({ error: "Invalid accountId" });
        }

        const details = await getUtilityAccountDetails(req.userId, accountId);
        if (!details) {
            return res.status(404).json({ error: "Utility account not found" });
        }

        return res.json(details);
    } catch (err) {
        return next(err);
    }
});

// Hard refresh for ONE account (bypasses 6h TTL, awaits Playwright by default)
router.post("/accounts/:accountId/refresh", refreshLimiter, async (req, res, next) => {
    try {
        const { accountId } = req.params;
        if (!isValidObjectId(accountId)) {
            return res.status(400).json({ error: "Invalid accountId" });
        }

        const account = await UtilityAccount.findOne({
            _id: accountId,
            userId: req.userId,
            isActive: true,
        }).lean();

        if (!account) {
            return res.status(404).json({ error: "Utility account not found" });
        }

        const asyncMode = req.query.async === "true" || req.body?.async === true;

        const jobResult = await enqueueUtilityRefresh(
            {
                userId: req.userId,
                accountId: String(account._id),
                utilityType: account.utilityType,
                provider: account.provider || "sbpdcl",
                accountNumber: account.accountNumber,
            },
            { force: true, wait: !asyncMode }
        );

        if (asyncMode) {
            return res.status(202).json({
                accountId: String(account._id),
                queued: jobResult,
                queue: getQueueStats(),
            });
        }

        // Re-read updated account from MongoDB so lastRefreshedAt, cacheExpiresAt, and data are fresh
        const refreshedAccounts = await getUserUtilityAccounts({
            userId: req.userId,
            accountIds: [String(account._id)],
            triggerRefresh: false,
            forceRefresh: false,
            liveDataSource: true,
        });

        const updatedAccount = refreshedAccounts[0] || null;

        if (jobResult === false) {
            return res.status(502).json({
                accountId: String(account._id),
                account: updatedAccount,
                refreshed: false,
                job: false,
                queue: getQueueStats(),
            });
        }

        return res.status(200).json({
            accountId: String(account._id),
            account: updatedAccount,
            refreshed: true,
            job: jobResult,
            queue: getQueueStats(),
        });
    } catch (err) {
        return next(err);
    }
});

// Refresh all active accounts for the authenticated user and return their latest saved data.
router.get("/account/refreshData", refreshLimiter, async (req, res, next) => {
    try {
        const refreshResults = await refreshAllActiveAccounts(req.userId);

        if (refreshResults.some((result) => result === false)) {
            const err = new Error("Failed to refresh one or more utility accounts");
            err.status = 502;
            throw err;
        }

        const refreshedAccounts = await getUserUtilityAccounts({
            userId: req.userId,
            triggerRefresh: false,
            liveDataSource: true,
        });

        return res.json(
            refreshedAccounts.map((account) => ({
                accountNumber: account.accountNumber,
                remainingAmount: account.data?.availableBalance ?? null,
                syncDateTimeReadable: account.fetchedAtReadable,
            }))
        );
    } catch (err) {
        return next(err);
    }
});

// Hard refresh for ALL active accounts (Sync All)
router.post("/refresh-all", refreshLimiter, async (req, res, next) => {
    try {
        const accounts = await UtilityAccount.find({
            userId: req.userId,
            isActive: true,
        }).lean();

        for (const account of accounts) {
            await enqueueUtilityRefresh(
                {
                    userId: req.userId,
                    accountId: String(account._id),
                    utilityType: account.utilityType,
                    provider: account.provider || "sbpdcl",
                    accountNumber: account.accountNumber,
                },
                { force: true, wait: true }
            );
        }

        const refreshedAccounts = await getUserUtilityAccounts({
            userId: req.userId,
            triggerRefresh: false,
            forceRefresh: false,
            liveDataSource: true,
        });

        return res.status(200).json({
            refreshed: true,
            accounts: refreshedAccounts,
            queue: getQueueStats(),
        });
    } catch (err) {
        return next(err);
    }
});

router.delete("/accounts/:accountId", softDeleteUtilityAccount);
router.delete("/accounts/:accountId/delete", softDeleteUtilityAccount);

module.exports = router;