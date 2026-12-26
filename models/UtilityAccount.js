const mongoose = require("mongoose");

const utilityAccountSchema = new mongoose.Schema(
    {
        userId: { type: String, required: true, index: true },
        utilityType: {
            type: String,
            enum: ["electricity", "lpg", "water", "broadband", "other"],
            required: true,
            default: "electricity",
        },
        provider: { type: String, required: true, default: "sbpdcl" },
        accountNumber: { type: String, required: true, trim: true },
        label: { type: String, default: null, trim: true },
        isActive: { type: Boolean, default: true },
    },
    { timestamps: true }
);

utilityAccountSchema.index(
    { userId: 1, utilityType: 1, provider: 1, accountNumber: 1 },
    { unique: true }
);

module.exports = mongoose.model("UtilityAccount", utilityAccountSchema);