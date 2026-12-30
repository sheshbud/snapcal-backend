// SnapCal backend — secure scan endpoint.
// The app sends a photo here; this calls Claude with your secret key and
// returns the calendar name + dated events. The key never leaves the server.
//
// Env vars (set in Vercel project settings):
//   ANTHROPIC_API_KEY   (required) your sk-ant-... key
//   ALLOWED_ORIGIN      (recommended) comma-separated, e.g.
//                       https://getsylla.vercel.app,capacitor://localhost
//   KV_REST_API_URL / KV_REST_API_TOKEN (or UPSTASH_REDIS_REST_*)  (required in production) scan balances
//   FREE_SCANS          (optional) free scans per new device, once ever, default 3
//   SESSION_SECRET      (for Sign in with Apple) long random string
//   APP_SHARED_KEY      (optional) a long random string; the app must send it too
//
// Abuse protection built in: requires a device id, rate-limits per device/IP,
// and rejects oversized payloads. For durable limits across all servers, add
// Upstash Redis later (see REVIEW-CHECKLIST.md).

const { sanitizeEvents, sanitizeText } = require("./_lib.js");
const { setCors, cleanDevice, deviceAccount, ensureFreeGrant, getBalance, addBalance, spendOne } = require("./_limits.js");
const { readSession } = require("./_auth.js");
const OUT_MSG = "You're out of scans.";

const WINDOW_MS = 60 * 60 * 1000; // 1 hour
const MAX_PER_WINDOW = 25;        // scans per device/IP per hour
const hits = new Map();
function rateLimited(key) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < WINDOW_MS);
  if (arr.length >= MAX_PER_WINDOW) { hits.set(key, arr); return true; }
  arr.push(now); hits.set(key, arr);
  if (hits.size > 5000) { for (const k of hits.keys()) { if ((hits.get(k) || []).every((t) => now - t > WINDOW_MS)) hits.delete(k); } }
  return false;
}

module.exports = async (req, res) => {
  setCors(req, res);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST" && req.method !== "GET") return res.status(405).json({ error: "Use POST" });

  if (!process.env.ANTHROPIC_API_KEY) return res.status(500).json({ error: "Server missing ANTHROPIC_API_KEY" });

  // Optional shared app key
  if (process.env.APP_SHARED_KEY && req.headers["x-snapcal-key"] !== process.env.APP_SHARED_KEY) {
    return res.status(401).json({ error: "Not authorized" });
  }

  // Device verification: the app must identify itself with a device id
  const device = cleanDevice(req.headers["x-snapcal-device"]);
  if (!device) return res.status(400).json({ error: "Missing device id" });

  // Rate limit by device, with IP as a backstop
  const ip = (req.headers["x-forwarded-for"] || "").toString().split(",")[0].trim() || "noip";

  // Scan balance: a signed-in Apple account, otherwise this device's guest
  // account. New devices get their free scans once. Photos, PDFs, and pasted
  // text all cost one scan. GET only reports the balance.
  const appleSub = readSession(req);
  const acct = appleSub ? "a_" + appleSub : deviceAccount(device);
  let balance;
  try {
    await ensureFreeGrant(device, ip);
    balance = await getBalance(acct);
  } catch (e) { console.error("store:", e.message); return res.status(503).json({ error: "Scanning is busy. Try again in a minute." }); }
  if (req.method === "GET") return res.status(200).json({ balance, account: acct, signedIn: !!appleSub });
  if (balance <= 0) return res.status(402).json({ error: OUT_MSG, balance: 0 });

  if (rateLimited("d:" + device) || rateLimited("i:" + ip)) {
    return res.status(429).json({ error: "Too many scans. Try again later." });
  }

  let after = null;
  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const { image, mediaType, isPdf } = body;
    // Pasted or uploaded text takes the text path; the image path is unchanged.
    const pasted = typeof body.text === "string" ? body.text.trim() : "";
    const isText = pasted.length > 0;
    if (isText) {
      if (pasted.length > 20000) return res.status(413).json({ error: "That text is too long. Trim it under 20,000 characters." });
    } else {
      if (!image) return res.status(400).json({ error: "No image data sent" });
      if (image.length > 7_000_000) return res.status(413).json({ error: "Image too large" });
    }

    const today = new Date().toISOString().slice(0, 10);
    const intro = isText
      ? "Read the schedule text below (a schedule, calendar, syllabus, or similar). Do not transcribe it back. Do two jobs:"
      : "Look at this document (a schedule, calendar, syllabus, or similar). Do not transcribe the body text. Do two jobs:";
    const prompt = `${intro}
1) Read the big title or header and turn it into a short calendar name (e.g. "Millbrook Athletics May 2024").
2) Read the month and year, then list EVERY dated item on the page.

Today is ${today}.

Return ONLY one compact JSON object. No prose, no explanation, no code fences:
{"cal":"short calendar name from the title","items":[{"t":"short title","d":"YYYY-MM-DD","h":"HH:MM 24h or null","y":"type"}]}

"y" must be one of: assignment, exam, quiz, reading, project, presentation, class, event, holiday, payment, other.
Use "presentation" for presentations, case presentations, pitches, demos, oral reports, defenses. Use "event" for games, matches, activities, meetings, pep rallies, banquets. Use "exam" for tests, midterms, finals.

Rules:
- Use the month and year shown in the document. If a year is missing, pick the next occurrence on or after today.
- "h" is null unless a clock time is shown. TBD or no time means null. Never invent times.
- Skip empty "No Events" cells. Deduplicate. Be thorough: capture every dated entry, even on a packed calendar.`;

    const content = isText
      ? [{ type: "text", text: prompt + "\n\nSchedule text:\n" + pasted }]
      : [
          isPdf
            ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: image } }
            : { type: "image", source: { type: "base64", media_type: mediaType || "image/jpeg", data: image } },
          { type: "text", text: prompt },
        ];

    try { after = await spendOne(acct); }
    catch (e) { console.error("store:", e.message); return res.status(503).json({ error: "Scanning is busy. Try again in a minute." }); }
    if (after < 0) { after = null; return res.status(402).json({ error: OUT_MSG, balance: 0 }); }
    const refund = () => addBalance(acct, 1).catch(() => {});

    const apiResp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6", // confirm current id at docs.claude.com/en/docs/about-claude/models
        max_tokens: 4096,
        messages: [{ role: "user", content }],
      }),
    });

    const data = await apiResp.json();
    if (data.error) {
      console.error("model error:", data.error.message);
      await refund();
      return res.status(502).json({ error: "Model error" }); // do not echo model text to the client
    }

    const outText = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
    let items = [], cal = "";
    const oa = outText.indexOf("{"), oz = outText.lastIndexOf("}");
    let obj = null;
    if (oa !== -1 && oz > oa) { try { obj = JSON.parse(outText.slice(oa, oz + 1)); } catch (_) {} }
    if (obj && Array.isArray(obj.items)) { items = obj.items; cal = obj.cal || ""; }
    else {
      const a = outText.indexOf("["), z = outText.lastIndexOf("]");
      const slice = a !== -1 ? outText.slice(a, z > a ? z + 1 : outText.length) : outText;
      try { items = JSON.parse(slice); }
      catch (_) { items = (slice.match(/\{[^{}]*\}/g) || []).map((m) => { try { return JSON.parse(m); } catch (e) { return null; } }).filter(Boolean); }
      const cm = outText.match(/"cal"\s*:\s*"([^"]+)"/); if (cm) cal = cm[1];
    }

    const events = sanitizeEvents(items); // validate + strip injection before returning

    return res.status(200).json({ cal: sanitizeText(cal), items: events, balance: after });
  } catch (e) {
    if (after !== null) await addBalance(acct, 1).catch(() => {});
    return res.status(500).json({ error: e.message || "Server error" });
  }
};
