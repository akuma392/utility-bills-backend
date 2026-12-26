const express = require("express");
const jwt = require("jsonwebtoken");
const { OAuth2Client } = require("google-auth-library");
const { z } = require("zod");
const User = require("../models/User");
const env = require("../config/env");
const { requireAuth } = require("../middleware/auth.middleware");

const router = express.Router();
const googleClient = env.GOOGLE_CLIENT_ID ? new OAuth2Client(env.GOOGLE_CLIENT_ID) : null;

function signToken(user) {
    return jwt.sign(
        { sub: String(user._id), email: user.email, role: user.role },
        env.JWT_SECRET,
        { expiresIn: env.JWT_EXPIRES_IN }
    );
}

function serializeUser(user) {
    return {
        id: String(user._id),
        name: user.name,
        email: user.email,
        avatarUrl: user.avatarUrl || "",
        authProvider: user.authProvider || "local",
        role: user.role,
        monthlySpending: [...(user.monthlySpending || [])].sort((a, b) =>
            a.month.localeCompare(b.month)
        ),
    };
}

const signupSchema = z.object({
    name: z.string().trim().min(1).max(100),
    email: z.string().trim().email(),
    password: z.string().min(6).max(128),
});

router.post("/signup", async (req, res, next) => {
    try {
        const parsed = signupSchema.safeParse(req.body);
        if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

        const email = parsed.data.email.toLowerCase();
        const existing = await User.findOne({ email }).lean();
        if (existing) return res.status(409).json({ error: "Email already registered" });

        const passwordHash = await User.hashPassword(parsed.data.password);
        const user = await User.create({
            name: parsed.data.name,
            email,
            passwordHash,
            authProvider: "local",
        });

        const token = signToken(user);
        return res.status(201).json({ token, user: serializeUser(user) });
    } catch (err) {
        return next(err);
    }
});

const loginSchema = z.object({
    email: z.string().trim().email(),
    password: z.string().min(1),
});

router.post("/login", async (req, res, next) => {
    try {
        const parsed = loginSchema.safeParse(req.body);
        if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

        const email = parsed.data.email.toLowerCase();
        const user = await User.findOne({ email }).select("+passwordHash");
        if (!user || !user.passwordHash) {
            return res.status(401).json({ error: "Invalid email or password" });
        }

        const valid = await user.verifyPassword(parsed.data.password);
        if (!valid) return res.status(401).json({ error: "Invalid email or password" });

        const token = signToken(user);
        return res.json({ token, user: serializeUser(user) });
    } catch (err) {
        return next(err);
    }
});

router.post("/google", async (req, res, next) => {
    try {
        const idToken = String(req.body?.idToken || "").trim();
        if (!idToken) return res.status(400).json({ error: "idToken is required" });
        if (!googleClient || !env.GOOGLE_CLIENT_ID) {
            return res.status(503).json({ error: "Google OAuth is not configured on server" });
        }

        const ticket = await googleClient.verifyIdToken({
            idToken,
            audience: env.GOOGLE_CLIENT_ID,
        });
        const payload = ticket.getPayload();
        const email = String(payload?.email || "").toLowerCase();
        if (!email) return res.status(400).json({ error: "Google account email missing" });

        let user = await User.findOne({ email });
        if (!user) {
            user = await User.create({
                name: payload.name || email.split("@")[0],
                email,
                googleId: payload.sub,
                authProvider: "google",
                avatarUrl: payload.picture || "",
            });
        } else {
            let dirty = false;
            if (!user.googleId && payload.sub) {
                user.googleId = payload.sub;
                dirty = true;
            }
            if (!user.avatarUrl && payload.picture) {
                user.avatarUrl = payload.picture;
                dirty = true;
            }
            if (dirty) await user.save();
        }

        const token = signToken(user);
        return res.json({ token, user: serializeUser(user) });
    } catch (err) {
        return next(err);
    }
});

router.get("/me", requireAuth, async (req, res, next) => {
    try {
        const user = await User.findById(req.userId).lean();
        if (!user) return res.status(404).json({ error: "User not found" });
        return res.json({ user: serializeUser(user) });
    } catch (err) {
        return next(err);
    }
});

const updateProfileSchema = z.object({
    name: z.string().trim().min(1).max(100).optional(),
    avatarUrl: z
        .string()
        .trim()
        .max(2_000_000)
        .refine(
            (val) =>
                val === "" ||
                /^https?:\/\//i.test(val) ||
                /^data:image\/(png|jpe?g|webp|gif);base64,/i.test(val),
            "avatarUrl must be an http(s) URL or base64 image data URL"
        )
        .optional(),
});

router.patch("/profile", requireAuth, async (req, res, next) => {
    try {
        const parsed = updateProfileSchema.safeParse(req.body);
        if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

        const update = {};
        if (parsed.data.name !== undefined) update.name = parsed.data.name;
        if (parsed.data.avatarUrl !== undefined) update.avatarUrl = parsed.data.avatarUrl;

        const user = await User.findByIdAndUpdate(
            req.userId,
            { $set: update },
            { new: true }
        ).lean();

        if (!user) return res.status(404).json({ error: "User not found" });
        return res.json({ user: serializeUser(user) });
    } catch (err) {
        return next(err);
    }
});

module.exports = router;