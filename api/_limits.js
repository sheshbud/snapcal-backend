// Shared helpers: CORS allow-list and the free daily scan limit.

// ALLOWED_ORIGIN may list several origins separated by commas, e.g.
//   https://getsylla.vercel.app,capacitor://localhost
// The browser only accepts one origin per response, so echo the caller's
// origin back when it is on the list.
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
}

// Free daily scans per device, with a looser per-IP backstop so one person
// can't dodge the limit by clearing app data, while a shared campus network
// (many students behind one IP) still works.
const DAILY_LIMIT = parseInt(process.env.DAILY_SCAN_LIMIT || "5", 10);
const DAILY_IP_LIMIT = parseInt(process.env.DAILY_IP_SCAN_LIMIT || "25", 10);

// Day boundary in US Eastern time so "tomorrow" matches the user's evening.
function dayKey() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
}

// Durable counts need Upstash Redis (add it from the Vercel Marketplace; it
// sets UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN). Without it the
// counts live in memory and reset whenever a server instance restarts.
const mem = new Map();
const hasRedis = () => !!(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);
async function redis(cmds) {
  const r = await fetch(process.env.UPSTASH_REDIS_REST_URL + "/pipeline", {
    method: "POST",
    headers: { Authorization: "Bearer " + process.env.UPSTASH_REDIS_REST_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify(cmds),
  });
  if (!r.ok) throw new Error("redis " + r.status);
  return (await r.json()).map((x) => x.result);
}
const TTL = 60 * 60 * 48;

async function getCounts(device, ip) {
  const d = "scan:" + dayKey() + ":d:" + device, i = "scan:" + dayKey() + ":i:" + ip;
  if (hasRedis()) {
    const [a, b] = await redis([["GET", d], ["GET", i]]);
    return { device: parseInt(a || "0", 10), ip: parseInt(b || "0", 10) };
  }
  return { device: mem.get(d) || 0, ip: mem.get(i) || 0 };
}
async function bump(device, ip, by) {
  const d = "scan:" + dayKey() + ":d:" + device, i = "scan:" + dayKey() + ":i:" + ip;
  if (hasRedis()) {
    const out = await redis([["INCRBY", d, by], ["EXPIRE", d, TTL], ["INCRBY", i, by], ["EXPIRE", i, TTL]]);
    return { device: out[0], ip: out[2] };
  }
  if (mem.size > 20000) mem.clear();
  mem.set(d, (mem.get(d) || 0) + by); mem.set(i, (mem.get(i) || 0) + by);
  return { device: mem.get(d), ip: mem.get(i) };
}
const remainingFrom = (c) => Math.max(0, Math.min(DAILY_LIMIT - c.device, DAILY_IP_LIMIT - c.ip));
const OUT_MSG = "You've used today's free scans. Come back tomorrow.";

module.exports = { setCors, DAILY_LIMIT, DAILY_IP_LIMIT, getCounts, bump, remainingFrom, OUT_MSG };
