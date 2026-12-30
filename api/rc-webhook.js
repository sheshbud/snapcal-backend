// RevenueCat webhook: credits scan packs to the buyer's account.
// In RevenueCat > Project > Integrations > Webhooks, point it here and set
// the Authorization header to the same value as RC_WEBHOOK_AUTH.
// The app logs into RevenueCat with our account id ("d_<device>" or
// "a_<Apple user id>"), so app_user_id says whose balance to credit.
const { db, packs } = require("./_limits.js");

module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ error: "Use POST" });
  const want = process.env.RC_WEBHOOK_AUTH;
  if (!want || String(req.headers.authorization || "") !== want) return res.status(401).json({ error: "unauthorized" });

  let body;
  try { body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {}); }
  catch (e) { return res.status(400).json({ error: "bad json" }); }
  const ev = body.event || {};
  const scans = packs()[ev.product_id];
  const acct = String(ev.app_user_id || "");
  if (!scans || !/^(d|a)_[A-Za-z0-9.\-]{1,100}$/.test(acct)) return res.status(200).json({ ignored: true });

  let delta = 0;
  if (ev.type === "NON_RENEWING_PURCHASE" || ev.type === "INITIAL_PURCHASE") delta = scans;
  else if (ev.type === "CANCELLATION" && ev.cancel_reason === "CUSTOMER_SUPPORT") delta = -scans; // Apple refund
  if (!delta) return res.status(200).json({ ignored: true });

  try {
    // RevenueCat retries webhooks: credit each event id only once.
    const [fresh] = await db([["SET", "rcevt:" + String(ev.id || ""), "1", "NX"]]);
    if (fresh !== "OK") return res.status(200).json({ duplicate: true });
    try { await db([["INCRBY", "bal:" + acct, delta], ["EXPIRE", "rcevt:" + String(ev.id || ""), 60 * 86400]]); }
    catch (e) { await db([["DEL", "rcevt:" + String(ev.id || "")]]).catch(() => {}); throw e; }
    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error("rc webhook:", e.message);
    return res.status(500).json({ error: "store" });
  }
};
