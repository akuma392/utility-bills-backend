const express = require("express");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { OAuth2Client } = require("google-auth-library");
const { z } = require("zod");
const User = require("../models/User");
const env = require("../config/env");
const { requireAuth } = require("../middleware/auth.middleware");

const router = express.Router();

const GOOGLE_CLIENT_ID =
    process.env.GOOGLE_CLIENT_ID || process.env.CLIENT_ID_GOOGLE || "";
const GOOGLE_CLIENT_SECRET =
    process.env.GOOGLE_CLIENT_SECRET || process.env.CLIENT_SECRET_GOOGLE || "";
const GOOGLE_CALLBACK_URL = process.env.GOOGLE_CALLBACK_URL || "";
const googleClient = GOOGLE_CLIENT_ID
    ? new OAuth2Client(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_CALLBACK_URL)
    : null;

// Short-lived in-memory CSRF state store (for multi-instance deploys, use Redis/Mongo TTL)
const oauthStates = new Map();
const STATE_TTL_MS = 10 * 60 * 1000;

function getGoogleCallbackUrl(req) {
    if (GOOGLE_CALLBACK_URL) return GOOGLE_CALLBACK_URL;
    return `${req.protocol}://${req.get("host")}/api/auth/google/callback`;
}

function createOAuthState() {
    const now = Date.now();
    for (const [key, exp] of oauthStates.entries()) {
        if (exp <= now) oauthStates.delete(key);
    }
    const state = crypto.randomBytes(24).toString("hex");
    oauthStates.set(state, now + STATE_TTL_MS);
    return state;
}

function consumeOAuthState(state) {
    if (!state) return false;
    const exp = oauthStates.get(state);
    oauthStates.delete(state);
    return Boolean(exp && exp > Date.now());
}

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

async function upsertGoogleUser(payload) {
    const email = String(payload?.email || "").toLowerCase().trim();
    if (!email) {
        const err = new Error("Google account email missing");
        err.status = 400;
        throw err;
    }
    if (payload?.email_verified === false) {
        const err = new Error("Google account email is not verified");
        err.status = 401;
        throw err;
    }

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

    return user;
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

// Redirect flow: GET /api/auth/google -> Google consent screen
router.get("/google", (req, res) => {
    if (!googleClient || !GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
        return res.status(503).json({ error: "Google OAuth redirect is not configured on server" });
    }

    const state = createOAuthState();
    const callbackUrl = getGoogleCallbackUrl(req);
    const authUrl = googleClient.generateAuthUrl({
        access_type: "online",
        scope: ["openid", "profile", "email"],
        prompt: "select_account",
        state,
        redirect_uri: callbackUrl,
    });

    return res.redirect(authUrl);
});

// Redirect callback: GET /api/auth/google/callback -> exchange code and return token + user JSON
router.get("/google/callback", async (req, res, next) => {
    try {
        const code = String(req.query?.code || "");
        const state = String(req.query?.state || "");

        if (!code || !consumeOAuthState(state)) {
            return res.status(400).json({ error: "Invalid or expired OAuth state" });
        }
        if (!googleClient || !GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
            return res.status(503).json({ error: "Google OAuth is not configured on server" });
        }

        const { tokens } = await googleClient.getToken({
            code,
            redirect_uri: getGoogleCallbackUrl(req),
        });

        if (!tokens?.id_token) {
            return res.status(400).json({ error: "Google did not return an ID token" });
        }

        const ticket = await googleClient.verifyIdToken({
            idToken: tokens.id_token,
            audience: GOOGLE_CLIENT_ID,
        });

        const user = await upsertGoogleUser(ticket.getPayload());
        const token = signToken(user);

        return res.json({ token, user: serializeUser(user) });
    } catch (err) {
        console.error("[auth/google/callback] error:", err.message);
        return next(err);
    }
});

// ID-token flow (GIS / @react-oauth/google): POST /api/auth/google
router.post("/google", async (req, res, next) => {
    try {
        const idToken = String(req.body?.idToken || req.body?.credential || "").trim();
        if (!idToken) return res.status(400).json({ error: "idToken is required" });
        if (!googleClient || !GOOGLE_CLIENT_ID) {
            return res.status(503).json({ error: "Google OAuth is not configured on server" });
        }

        const ticket = await googleClient.verifyIdToken({
            idToken,
            audience: GOOGLE_CLIENT_ID,
        });

        const user = await upsertGoogleUser(ticket.getPayload());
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