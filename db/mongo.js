const mongoose = require("mongoose");
const env = require("../config/env");

async function connectMongo() {
    mongoose.set("strictQuery", true);
    await mongoose.connect(env.MONGODB_URI);
    console.log("[mongo] connected");
}

module.exports = { connectMongo };