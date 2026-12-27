const passport = require("passport");
const { Strategy: GoogleStrategy } = require("passport-google-oauth20");
const User = require("../models/User");
const env = require("../config/env");

if (env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
    passport.use(
        new GoogleStrategy(
            {
                clientID: env.GOOGLE_CLIENT_ID,
                clientSecret: process.env.GOOGLE_CLIENT_SECRET,
                callbackURL:
                    process.env.GOOGLE_CALLBACK_URL || "/api/auth/google/callback",
            },
            async (_accessToken, _refreshToken, profile, done) => {
                try {
                    const primaryEmail = profile.emails?.find((e) => e.verified)?.value ||
                        profile.emails?.[0]?.value;
                    const email = String(primaryEmail || "").toLowerCase().trim();
                    if (!email) {
                        return done(new Error("Google account email missing"));
                    }

                    const avatarUrl = profile.photos?.[0]?.value || "";
                    let user = await User.findOne({ email });

                    if (!user) {
                        user = await User.create({
                            name: profile.displayName || email.split("@")[0],
                            email,
                            googleId: profile.id,
                            authProvider: "google",
                            avatarUrl,
                        });
                    } else {
                        let dirty = false;
                        if (!user.googleId && profile.id) {
                            user.googleId = profile.id;
                            dirty = true;
                        }
                        if (!user.avatarUrl && avatarUrl) {
                            user.avatarUrl = avatarUrl;
                            dirty = true;
                        }
                        if (dirty) await user.save();
                    }

                    return done(null, user);
                } catch (err) {
                    return done(err);
                }
            }
        )
    );
}

module.exports = passport;