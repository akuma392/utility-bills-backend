const jwt = require("jsonwebtoken");
const env = require("../config/env");

function requireAuth(req, res, next) {
    const authHeader = req.header("authorization") || "";
    const [scheme, token] = authHeader.split(" ");

    if (scheme !== "Bearer" || !token) {
        return res.status(401).json({ error: "Unauthorized: missing or invalid Bearer token" });
    }

    try {
        const payload = jwt.verify(token, env.JWT_SECRET);
        req.userId = String(payload.sub);
        req.user = { id: String(payload.sub), email: payload.email, name: payload.name };
        return next();
    } catch {
        return res.status(401).json({ error: "Unauthorized: token expired or invalid" });
    }
}

module.exports = { requireAuth };