const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");

const monthlySpendingSchema = new mongoose.Schema(
    {
        month: { type: String, required: true }, // "YYYY-MM"
        electricity: { type: Number, default: 0 },
        lpg: { type: Number, default: 0 },
        water: { type: Number, default: 0 },
        broadband: { type: Number, default: 0 },
        total: { type: Number, default: 0 },
        rechargeIds: { type: [String], default: [] },
        updatedAt: { type: Date, default: Date.now },
    },
    { _id: false }
);

const userSchema = new mongoose.Schema(
    {
        name: { type: String, required: true, trim: true, maxlength: 100 },
        email: {
            type: String,
            required: true,
            unique: true,
            lowercase: true,
            trim: true,
            index: true,
        },
        passwordHash: { type: String, required: true, select: false },
        role: { type: String, enum: ["user"], default: "user" },
        monthlySpending: { type: [monthlySpendingSchema], default: [] },
    },
    { timestamps: true }
);

userSchema.methods.verifyPassword = function verifyPassword(plainPassword) {
    return bcrypt.compare(plainPassword, this.passwordHash);
};

userSchema.statics.hashPassword = function hashPassword(plainPassword) {
    return bcrypt.hash(plainPassword, 12);
};

module.exports = mongoose.model("User", userSchema);