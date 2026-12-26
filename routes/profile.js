const express = require("express");
const { requireAuth } = require("../middleware/auth.middleware");
const User = require("../models/User");
const UtilityAccount = require("../models/UtilityAccount");
const { getUserMonthlySpending } = require("../services/monthlySpending.service");

const router = express.Router();
router.use(requireAuth);

router.get("/", async (req, res, next) => {
    try {
        const [user, accounts, monthlyBills] = await Promise.all([
            User.findById(req.userId).select("name email avatarUrl authProvider role").lean(),
            UtilityAccount.find({ userId: req.userId, isActive: true })
                .select("utilityType provider accountNumber label createdAt")
                .lean(),
            getUserMonthlySpending(req.userId, 6),
        ]);

        if (!user) return res.status(404).json({ error: "User not found" });

        return res.json({
            profile: {
                id: String(user._id),
                name: user.name,
                email: user.email,
                avatarUrl: user.avatarUrl || "",
                authProvider: user.authProvider || "local",
                role: user.role,
            },
            accountCount: accounts.length,
            accounts,
            monthlyBills,
        });
    } catch (err) {
        return next(err);
    }
});

module.exports = router;