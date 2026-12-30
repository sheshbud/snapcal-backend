// Sign in with Apple (optional) for the iOS app.
//   POST {action:"apple", identityToken, authorizationCode}  -> session token
//   POST {action:"delete"} with Authorization: Bearer <session> -> erase account
// Env: SESSION_SECRET (required), APPLE_BUNDLE_ID (default com.sheshbud.sylla),
//      APPLE_TEAM_ID + APPLE_KEY_ID + APPLE_PRIVATE_KEY (to revoke tokens on delete),
//      RC_SECRET_API_KEY (optional: also delete the RevenueCat customer).
const { readJson, setCors, db, cleanDevice, deviceAccount, getBalance } = require("./_limits.js");
const { verifyAppleIdentityToken, signSession, readSession, canRevoke, exchangeCode, revokeRefreshToken } = require("./_auth.js");

module.exports = async (req, res) => {
  setCors(req, res);
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Use POST" });
  if (!process.env.SESSION_SECRET) return res.status(503).json({ error: "Sign in isn't set up yet." });

  const body = readJson(req);
  if (!body) return res.status(400).json({ error: "Bad request" });

  try {
    if (body.action === "apple") {
      const device = cleanDevice(req.headers["x-snapcal-device"]);
      if (!device) return res.status(400).json({ error: "Missing device id" });
      let sub;
      try { sub = await verifyAppleIdentityToken(body.identityToken); }
      catch (e) { return res.status(401).json({ error: "Couldn't verify Sign in with Apple." }); }
      const acct = "a_" + sub;

      // First sign-in for this Apple ID: move this device's guest balance onto it.
      const [first] = await db([["SET", "apple:" + sub + ":created", "1", "NX"]]);
      if (first === "OK") {
        const [moved] = await db([["GETDEL", "bal:" + deviceAccount(device)]]);
        const n = parseInt(moved || "0", 10);
        if (n > 0) await db([["INCRBY", "bal:" + acct, n]]);
      }
      // Keep a refresh token only so the account can be revoked on delete.
      if (canRevoke() && body.authorizationCode) {
        try {
          const rt = await exchangeCode(String(body.authorizationCode));
          if (rt) await db([["SET", "apple:" + sub + ":rt", rt]]);
        } catch (e) { console.error("apple code exchange:", e.message); }
      }
      return res.status(200).json({ session: signSession(sub), account: acct, balance: await getBalance(acct) });
    }

    if (body.action === "delete") {
      const sub = readSession(req);
      if (!sub) return res.status(401).json({ error: "Sign in again to delete your account." });
      const acct = "a_" + sub;
      let revoked = false;
      const [rt] = await db([["GET", "apple:" + sub + ":rt"]]);
      if (rt && canRevoke()) {
        try { await revokeRefreshToken(rt); revoked = true; } catch (e) { console.error("apple revoke:", e.message); }
      }
      if (process.env.RC_SECRET_API_KEY) {
        try {
          await fetch("https://api.revenuecat.com/v1/subscribers/" + encodeURIComponent(acct), {
            method: "DELETE", headers: { Authorization: "Bearer " + process.env.RC_SECRET_API_KEY },
          });
        } catch (e) { console.error("revenuecat delete:", e.message); }
      }
      await db([["DEL", "bal:" + acct, "apple:" + sub + ":rt", "apple:" + sub + ":created"]]);
      return res.status(200).json({ deleted: true, revoked });
    }

    return res.status(400).json({ error: "Unknown action" });
  } catch (e) {
    console.error("auth:", e.message);
    return res.status(503).json({ error: "Something went wrong. Try again." });
  }
};
