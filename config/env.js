require("dotenv").config();
const { z } = require("zod");

const envSchema = z.object({
    PORT: z.coerce.number().default(4000),
    NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
    CORS_ORIGIN: z.string().default("*"),
    MONGODB_URI: z.string().min(1),
    SBPDCL_PORTAL_URL: z
        .string()
        .url()
        .default("https://wss.sbpdcl.co.in/cportal/#/guest/secure/searchbill"),
    CACHE_TTL_HOURS: z.coerce.number().positive().default(6),
    PLAYWRIGHT_CONCURRENCY: z.coerce.number().int().min(1).max(3).default(1),
    PLAYWRIGHT_DELAY_MS: z.coerce.number().int().min(0).default(2500),
    PLAYWRIGHT_TIMEOUT_MS: z.coerce.number().int().min(5000).default(35000),
    REFRESH_LOCK_SECONDS: z.coerce.number().int().positive().default(300),
    JWT_SECRET: z.string().min(16),
    JWT_EXPIRES_IN: z.string().default("7d"),
});

module.exports = envSchema.parse(process.env);