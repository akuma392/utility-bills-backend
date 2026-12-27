const mongoose = require("mongoose");
const env = require("../config/env");
const UtilitySnapshot = require("../models/UtilitySnapshot");

async function connectMongo() {
    mongoose.set("strictQuery", true);
    await mongoose.connect(env.MONGODB_URI);
    await UtilitySnapshot.updateMany(
        {
            $or: [
                { lockExpiresAt: { $type: "string" } },
                { fetchedAt: { $type: "string" } },
                { expiresAt: { $type: "string" } },
            ],
        },
        [
            {
                $set: {
                    lockExpiresAt: {
                        $cond: [{ $eq: [{ $type: "$lockExpiresAt" }, "string"] }, null, "$lockExpiresAt"],
                    },
                    fetchedAt: {
                        $cond: [{ $eq: [{ $type: "$fetchedAt" }, "string"] }, null, "$fetchedAt"],
                    },
                    expiresAt: {
                        $cond: [{ $eq: [{ $type: "$expiresAt" }, "string"] }, null, "$expiresAt"],
                    },
                },
            },
        ]
    ).catch((err) => {
        console.warn("[mongo] date field cleanup failed:", err.message);
    });
    console.log("[mongo] connected");
}

module.exports = { connectMongo };