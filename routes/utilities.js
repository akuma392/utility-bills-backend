const express = require("express");
const rateLimit = require("express-rate-limit");
const { z } = require("zod");
const { requireAuth } = require("../middleware/auth.middleware");
const UtilityAccount = require("../models/UtilityAccount");
const { addUserUtilityAccount, getUserUtilityAccounts } = require("../services/utilities.service");
const { enqueueUtilityRefresh, getQueueStats } = require("../services/refreshQueue.service");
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
    wait: z.boolean().optional().default(false),
});

// Add a CA/customer number (uses DB cache if < 6h, otherwise queues Playwright)
router.post("/accounts", async (req, res, next) => {
    try {
        const parsed = addAccountSchema.safeParse(req.body);
        if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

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
        });
    } catch (err) {
        return next(err);
    }
});

// List accounts from DB cache; auto-enqueues Playwright only if fetchedAt > 6h (or ?force=true)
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

        const triggerRefresh = req.query.refresh !== "false";
        const forceRefresh = req.query.force === "true";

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
        const months = Number(req.query.months || 6);
        const series = await getUserMonthlySpending(req.userId, months);
        return res.json({ months: series });
    } catch (err) {
        return next(err);
    }
});

// Manual refresh for one account (bypasses 6h TTL)
router.post("/accounts/:accountId/refresh", refreshLimiter, async (req, res, next) => {
    try {
        const account = await UtilityAccount.findOne({
            _id: req.params.accountId,
            userId: req.userId,
            isActive: true,
        }).lean();

        if (!account) return res.status(404).json({ error: "Utility account not found" });

        const queued = await enqueueUtilityRefresh(
            {
                userId: req.userId,
                utilityType: account.utilityType,
                provider: account.provider,
                accountNumber: account.accountNumber,
            },
            { force: true }
        );

        return res.status(202).json({
            accountId: String(account._id),
            queued,
            queue: getQueueStats(),
        });
    } catch (err) {
        return next(err);
    }
});

// Soft-delete an account
router.delete("/accounts/:accountId", async (req, res, next) => {
    try {
        const updated = await UtilityAccount.findOneAndUpdate(
            { _id: req.params.accountId, userId: req.userId },
            { $set: { isActive: false } },
            { new: true }
        );

        if (!updated) return res.status(404).json({ error: "Utility account not found" });
        return res.json({ removed: true, accountId: String(updated._id) });
    } catch (err) {
        return next(err);
    }
});

module.exports = router;