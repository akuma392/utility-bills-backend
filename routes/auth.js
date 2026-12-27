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

const DEFAULT_FRONTEND_ORIGIN = "https://utility-bills-ui.netlify.app";
const ALLOWED_FRONTEND_ORIGINS = new Set([
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    DEFAULT_FRONTEND_ORIGIN,
]);

function normalizeOrigin(origin) {
    const value = String(origin || "").trim().replace(/\/+$/, "");
    try {
        const parsed = new URL(value);
        return `${parsed.protocol}//${parsed.host}`;
    } catch {
        return "";
    }
}

function getAllowedFrontendOrigins() {
    const origins = new Set(ALLOWED_FRONTEND_ORIGINS);

    for (const value of [
        process.env.FRONTEND_URL,
        ...(String(env.CORS_ORIGIN || "").split(",")),
    ]) {
        const origin = normalizeOrigin(value);
        if (origin) origins.add(origin);
    }

    return origins;
}

function resolveFrontendOrigin(req, stateOrigin) {
    const origins = getAllowedFrontendOrigins();
    const requestedOrigin = normalizeOrigin(req.query?.origin);
    if (origins.has(requestedOrigin)) return requestedOrigin;

    const savedOrigin = normalizeOrigin(stateOrigin);
    if (origins.has(savedOrigin)) return savedOrigin;

    const envOrigin = normalizeOrigin(process.env.FRONTEND_URL);
    if (origins.has(envOrigin)) return envOrigin;

    return DEFAULT_FRONTEND_ORIGIN;
}

function escapeForInlineScript(value) {
    return JSON.stringify(value).replace(/</g, "\\u003c");
}

function sendAuthPopupPage(res, frontendOrigin, payload) {
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
    res.setHeader(
        "Content-Security-Policy",
        "default-src 'none'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"
    );
    res.setHeader("Content-Type", "text/html; charset=utf-8");

    const success = payload.type === "GOOGLE_AUTH_SUCCESS";
    const fallbackUrl = success
        ? `${frontendOrigin}/#token=${encodeURIComponent(payload.token)}`
        : `${frontendOrigin}/?auth=google_failed`;

    return res.send(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Signing in...</title>
  </head>
  <body>
    <script>
      (function () {
        var payload = ${escapeForInlineScript(payload)};
        var targetOrigin = ${escapeForInlineScript(frontendOrigin)};
        var fallbackUrl = ${escapeForInlineScript(fallbackUrl)};
        try {
          if (window.opener && !window.opener.closed) {
            window.opener.postMessage(payload, targetOrigin);
            window.close();
            return;
          }
        } catch (e) {}
        window.location.replace(fallbackUrl);
      })();
    </script>
  </body>
</html>`);
}

function getGoogleCallbackUrl(req) {
    if (GOOGLE_CALLBACK_URL) return GOOGLE_CALLBACK_URL;
    return `${req.protocol}://${req.get("host")}/api/auth/google/callback`;
}

function consumeOAuthState(state) {
    if (!state) return null;
    const exp = oauthStates.get(state);
    const origin = oauthStates.get(`${state}:origin`) || "";
    oauthStates.delete(state);
    oauthStates.delete(`${state}:origin`);
    if (!exp || exp <= Date.now()) return null;
    return { origin };
}

function createOAuthState(origin) {
    const now = Date.now();
    for (const [key, exp] of oauthStates.entries()) {
        if (key.endsWith(":origin")) continue;
        if (exp <= now) {
            oauthStates.delete(key);
            oauthStates.delete(`${key}:origin`);
        }
    }
    const state = crypto.randomBytes(24).toString("hex");
    oauthStates.set(state, now + STATE_TTL_MS);
    oauthStates.set(`${state}:origin`, origin || "");
    return state;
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

    const requestedOrigin = resolveFrontendOrigin(req);
    const state = createOAuthState(requestedOrigin);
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
    const code = String(req.query?.code || "");
    const state = String(req.query?.state || "");
    const oauthState = consumeOAuthState(state);
    const frontendOrigin = resolveFrontendOrigin(req, oauthState?.origin);

    try {
        if (!code || !oauthState) {
            return sendAuthPopupPage(res, frontendOrigin, {
                type: "GOOGLE_AUTH_FAILURE",
                error: "Invalid or expired OAuth state",
            });
        }
        if (!googleClient || !GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
            return sendAuthPopupPage(res, frontendOrigin, {
                type: "GOOGLE_AUTH_FAILURE",
                error: "Google OAuth is not configured",
            });
        }

        const { tokens } = await googleClient.getToken({
            code,
            redirect_uri: getGoogleCallbackUrl(req),
        });

        if (!tokens?.id_token) {
            return sendAuthPopupPage(res, frontendOrigin, {
                type: "GOOGLE_AUTH_FAILURE",
                error: "Google did not return an ID token",
            });
        }

        const ticket = await googleClient.verifyIdToken({
            idToken: tokens.id_token,
            audience: GOOGLE_CLIENT_ID,
        });

        const user = await upsertGoogleUser(ticket.getPayload());
        const token = signToken(user);

        return sendAuthPopupPage(res, frontendOrigin, {
            type: "GOOGLE_AUTH_SUCCESS",
            token,
            user: serializeUser(user),
        });
    } catch (err) {
        console.error("[auth/google/callback] error:", err.message);
        return sendAuthPopupPage(res, frontendOrigin, {
            type: "GOOGLE_AUTH_FAILURE",
            error: err.status === 400 || err.status === 401
                ? err.message
                : "Google authentication failed",
        });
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