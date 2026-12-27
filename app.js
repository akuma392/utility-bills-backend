const express = require("express");
const path = require("path");
const cookieParser = require("cookie-parser");
const logger = require("morgan");
const helmet = require("helmet");
const cors = require("cors");
const mongoose = require("mongoose");
const authRouter = require("./routes/auth");
const profileRouter = require("./routes/profile");
const passport = require("./config/passport");

const env = require("./config/env");
const { connectMongo } = require("./db/mongo");
const utilitiesRouter = require("./routes/utilities");
const { getQueueStats } = require("./services/refreshQueue.service");

connectMongo().catch((err) => {
    console.error("[mongo] connection error:", err.message);
    process.exit(1);
});

const app = express();

app.set("trust proxy", 1);
app.use(
    helmet({
        crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
    })
);
app.use(
    cors({
        origin(origin, callback) {
            if (!origin) return callback(null, true);

            if (env.CORS_ORIGIN === "*") {
                return callback(null, true);
            }

            const allowedOrigins = env.CORS_ORIGIN
                .split(",")
                .map((value) => value.trim())
                .filter(Boolean);

            const allowed = allowedOrigins.some((allowedOrigin) => {
                if (allowedOrigin === "*") return true;

                if (allowedOrigin.includes("*")) {
                    const pattern = allowedOrigin
                        .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
                        .replace(/\*/g, ".*");
                    return new RegExp(`^${pattern}$`, "i").test(origin);
                }

                return allowedOrigin === origin;
            });

            if (allowed) return callback(null, true);
            return callback(new Error("Origin not allowed by CORS"));
        },
    })
);
app.use(logger("dev"));
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, "public")));
app.use(passport.initialize());

app.get("/health", (req, res) => {
    const mongoState = mongoose.connection.readyState === 1 ? "UP" : "DOWN";
    res.json({
        status: "ok",
        mongo: mongoState,
        queue: getQueueStats(),
    });
});

app.use("/api/auth", authRouter);
app.use("/api/profile", profileRouter);
app.use("/api/utilities", utilitiesRouter);

app.use((req, res) => {
    res.status(404).json({ error: "Route not found" });
});

app.use((err, req, res, next) => {
    console.error("[api] error:", err);
    res.status(err.status || 500).json({
        error: err.message || "Internal server error",
    });
});

module.exports = app;