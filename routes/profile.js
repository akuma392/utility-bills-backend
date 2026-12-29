const express = require("express");
const { requireAuth } = require("../middleware/auth.middleware");
const { getProfileResponse } = require("../utils/utility");

const router = express.Router();
router.use(requireAuth);

router.get("/", async (req, res, next) => {
    try {
        const response = await getProfileResponse(req.userId);
        if (!response) return res.status(404).json({ error: "User not found" });
        return res.json(response);
    } catch (err) {
        return next(err);
    }
});

module.exports = router;