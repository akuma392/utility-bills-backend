const express = require("express");
const jwt = require("jsonwebtoken");
const { z } = require("zod");
const env = require("../config/env");
const User = require("../models/User");
const { requireAuth } = require("../middleware/auth.middleware");

const router = express.Router();

const signupSchema = z.object({
    name: z.string().trim().min(2).max(100),
    email: z.string().trim().email().max(160),
    password: z.string().min(8).max(128),
});

const loginSchema = z.object({
    email: z.string().trim().email(),
    password: z.string().min(1),
});

function signToken(user) {
    return jwt.sign(
        { sub: String(user._id), email: user.email, name: user.name },
        env.JWT_SECRET,
        { expiresIn: env.JWT_EXPIRES_IN }
    );
}

// POST /api/auth/signup
router.post("/signup", async (req, res, next) => {
    try {
        const parsed = signupSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({ error: parsed.error.flatten() });
        }

        const email = parsed.data.email.toLowerCase();
        const existing = await User.findOne({ email }).lean();
        if (existing) {
            return res.status(409).json({ error: "An account with this email already exists" });
        }

        const passwordHash = await User.hashPassword(parsed.data.password);
        const user = await User.create({
            name: parsed.data.name,
            email,
            passwordHash,
        });

        const token = signToken(user);
        return res.status(201).json({
            token,
            user: { id: String(user._id), name: user.name, email: user.email },
        });
    } catch (err) {
        return next(err);
    }
});

// POST /api/auth/login
router.post("/login", async (req, res, next) => {
    try {
        const parsed = loginSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({ error: parsed.error.flatten() });
        }

        const email = parsed.data.email.toLowerCase();
        const user = await User.findOne({ email }).select("+passwordHash");
        if (!user || !(await user.verifyPassword(parsed.data.password))) {
            return res.status(401).json({ error: "Invalid email or password" });
        }

        const token = signToken(user);
        return res.json({
            token,
            user: { id: String(user._id), name: user.name, email: user.email },
        });
    } catch (err) {
        return next(err);
    }
});

// GET /api/auth/me
router.get("/me", requireAuth, async (req, res, next) => {
    try {
        const user = await User.findById(req.userId).select("name email role createdAt").lean();
        if (!user) {
            return res.status(404).json({ error: "User not found" });
        }
        return res.json({ user: { id: String(user._id), ...user } });
    } catch (err) {
        return next(err);
    }
});

module.exports = router;