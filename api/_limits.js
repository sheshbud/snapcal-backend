// Shared helpers: CORS allow-list, the scan-balance store, and pack config.

// ALLOWED_ORIGIN may list several origins separated by commas, e.g.
//   https://getsylla.vercel.app,capacitor://localhost
function setCors(req, res) {
  const list = String(process.env.ALLOWED_ORIGIN || "*").split(",").map((s) => s.trim()).filter(Boolean);
  const origin = String(req.headers.origin || "");
  // Pick the value from our own list (never the raw request header).
  let allow = list[0] || "*";
  if (list.includes("*")) allow = "*";
  else {
    for (const allowed of list) { if (allowed === origin) allow = allowed; }
  }
  res.setHeader("Access-Control-Allow-Origin", allow);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, x-snapcal-device, x-snapcal-key");
}

// --- Store -----------------------------------------------------------------
// Scan balances are money, so production needs Upstash Redis (Vercel
// Marketplace sets KV_REST_API_URL / KV_REST_API_TOKEN, or the older
// UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN; either pair works).
// Without it a small in-memory store is used: fine for local testing only.
const REDIS_URL = () => process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = () => process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const hasRedis = () => !!(REDIS_URL() && REDIS_TOKEN());
const mem = new Map();
function memRun([cmd, key, ...a]) {
  const n = (v) => parseInt(v || "0", 10);
  switch (cmd) {
    case "GET": return mem.has(key) ? String(mem.get(key)) : null;
    case "SET": { if (a.includes("NX") && mem.has(key)) return null; mem.set(key, String(a[0])); return "OK"; }
    case "INCRBY": { const v = n(mem.get(key)) + n(a[0]); mem.set(key, String(v)); return v; }
    case "GETDEL": { const v = mem.has(key) ? String(mem.get(key)) : null; mem.delete(key); return v; }
    case "DEL": { let c = 0; for (const k of [key, ...a]) if (mem.delete(k)) c++; return c; }
    case "EXPIRE": return 1;
    default: throw new Error("mem: unsupported " + cmd);
  }
}
async function db(cmds) {
  if (!hasRedis()) return cmds.map(memRun);
  const r = await fetch(REDIS_URL() + "/pipeline", {
    method: "POST",
    headers: { Authorization: "Bearer " + REDIS_TOKEN(), "Content-Type": "application/json" },
    body: JSON.stringify(cmds),
  });
  if (!r.ok) throw new Error("store " + r.status);
  const out = await r.json();
  for (const x of out) if (x.error) throw new Error("store: " + x.error);
  return out.map((x) => x.result);
}

// --- Accounts and balances --------------------------------------------------
// Guest account: "d_<device id>". Apple account: "a_<Apple user id>".
// The same string is the RevenueCat app user id, so purchases land here.
const FREE_SCANS = parseInt(process.env.FREE_SCANS || "3", 10);
const FREE_GRANTS_PER_IP_DAY = parseInt(process.env.FREE_GRANTS_PER_IP_DAY || "10", 10);
const cleanDevice = (v) => String(v || "").replace(/[^A-Za-z0-9-]/g, "").slice(0, 64);
const deviceAccount = (device) => "d_" + device;
const dayKey = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());

// First time a device is seen it gets FREE_SCANS, once ever. A per-IP daily
// cap on new grants stops someone farming free scans with fresh device ids.
async function ensureFreeGrant(device, ip) {
  const [fresh] = await db([["SET", "free:" + device, "1", "NX"]]);
  if (fresh !== "OK") return;
  const ipKey = "freeip:" + dayKey() + ":" + ip;
  const [count] = await db([["INCRBY", ipKey, 1], ["EXPIRE", ipKey, 172800]]);
  if (count > FREE_GRANTS_PER_IP_DAY) return;
  await db([["INCRBY", "bal:" + deviceAccount(device), FREE_SCANS]]);
}
async function getBalance(acct) { const [v] = await db([["GET", "bal:" + acct]]); return parseInt(v || "0", 10); }
async function addBalance(acct, n) { const [v] = await db([["INCRBY", "bal:" + acct, n]]); return v; }
// Spend one scan atomically; returns the new balance, or -1 if there was none.
async function spendOne(acct) {
  const v = await addBalance(acct, -1);
  if (v < 0) { await addBalance(acct, 1); return -1; }
  return v;
}

// Pack product ids -> scans, e.g. "sylla_scans_10:10,sylla_scans_30:30".
function packs() {
  const m = {};
  String(process.env.PACKS || "sylla_scans_10:10,sylla_scans_30:30").split(",").forEach((p) => {
    const [id, n] = p.split(":").map((s) => (s || "").trim());
    if (id && parseInt(n, 10) > 0) m[id] = parseInt(n, 10);
  });
  return m;
}

// Request body as an object (Vercel parses JSON bodies; tolerate raw strings).
function readJson(req) {
  if (req.body && typeof req.body === "object") return req.body;
  try { return JSON.parse(String(req.body || "{}")); } catch (e) { return null; }
}

module.exports = { readJson, setCors, db, hasRedis, FREE_SCANS, cleanDevice, deviceAccount, ensureFreeGrant, getBalance, addBalance, spendOne, packs };
