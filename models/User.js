const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");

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