const express = require("express");
const mongoose = require("mongoose");
const rateLimit = require("express-rate-limit");
const { z } = require("zod");
const { requireAuth } = require("../middleware/auth.middleware");
const UtilityAccount = require("../models/UtilityAccount");
const {
    addUserUtilityAccount,
    getUserUtilityAccounts,
} = require("../services/utilities.service");
const {
    enqueueUtilityRefresh,
    getQueueStats,
} = require("../services/refreshQueue.service");
const { getUserMonthlySpending } = require("../services/monthlySpending.service");

const router = express.Router();
router.use(requireAuth);

const refreshLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 15,
    standardHeaders: true,
    legacyHeaders: false,
});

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

// List accounts from DB cache; auto-triggers Playwright only if cache expired (or ?force=true)
router.get("/accounts", async (req, res, next) => {
    try {
        const typeParam = req.query.type;
        const utilityType = ["electricity", "lpg", "water", "broadband", "other"].includes(typeParam)
            ? typeParam
            : undefined;

        const accountIds = String(req.query.accountIds || "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);

        const forceRefresh = req.query.force === "true";
        // Cache-first on normal loads; expired cache is refreshed automatically.
        const triggerRefresh = req.query.refresh !== "false" || forceRefresh;

        const accounts = await getUserUtilityAccounts({
            userId: req.userId,
            utilityType,
            accountIds: accountIds.length ? accountIds : undefined,
            triggerRefresh,
            forceRefresh,
        });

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

// Soft-delete an account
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

        if (!updated) return res.status(404).json({ error: "Utility account not found" });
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

router.delete("/accounts/:accountId", softDeleteUtilityAccount);
router.delete("/accounts/:accountId/delete", softDeleteUtilityAccount);

module.exports = router;