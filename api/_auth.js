// Sign in with Apple helpers (no dependencies: Node crypto only).
const crypto = require("crypto");

const BUNDLE_ID = () => process.env.APPLE_BUNDLE_ID || "com.sheshbud.sylla";
const b64u = (buf) => Buffer.from(buf).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
const unb64u = (s) => Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");

let jwks = null, jwksAt = 0;
async function appleKeys() {
  if (jwks && Date.now() - jwksAt < 3600e3) return jwks;
  const r = await fetch("https://appleid.apple.com/auth/keys");
  if (!r.ok) throw new Error("apple keys " + r.status);
  jwks = (await r.json()).keys; jwksAt = Date.now();
  return jwks;
}

// Verify Apple's identity token (RS256 JWT). Returns the Apple user id (sub).
async function verifyAppleIdentityToken(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw new Error("bad token");
  const header = JSON.parse(unb64u(parts[0]).toString());
  const claims = JSON.parse(unb64u(parts[1]).toString());
  if (header.alg !== "RS256") throw new Error("bad alg");
  const jwk = (await appleKeys()).find((k) => k.kid === header.kid);
  if (!jwk) throw new Error("unknown key");
  const key = crypto.createPublicKey({ key: jwk, format: "jwk" });
  const ok = crypto.verify("RSA-SHA256", Buffer.from(parts[0] + "." + parts[1]), key, unb64u(parts[2]));
  if (!ok) throw new Error("bad signature");
  if (claims.iss !== "https://appleid.apple.com") throw new Error("bad issuer");
  if (claims.aud !== BUNDLE_ID()) throw new Error("bad audience");
  if (!claims.exp || claims.exp * 1000 < Date.now()) throw new Error("expired");
  if (!claims.sub) throw new Error("no subject");
  return String(claims.sub);
}

// Our own session token: HMAC-signed, 180 days. Needs SESSION_SECRET.
function signSession(sub) {
  if (!process.env.SESSION_SECRET) throw new Error("SESSION_SECRET not set");
  const body = b64u(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 180 * 86400 }));
  return body + "." + b64u(crypto.createHmac("sha256", process.env.SESSION_SECRET).update(body).digest());
}
function readSession(req) {
  const h = String(req.headers.authorization || "");
  if (!h.startsWith("Bearer ") || !process.env.SESSION_SECRET) return null;
  const [body, sig] = h.slice(7).split(".");
  if (!body || !sig) return null;
  const want = b64u(crypto.createHmac("sha256", process.env.SESSION_SECRET).update(body).digest());
  const a = Buffer.from(sig), b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const c = JSON.parse(unb64u(body).toString());
    if (!c.sub || c.exp * 1000 < Date.now()) return null;
    return String(c.sub);
  } catch (e) { return null; }
}

// Apple client secret (ES256 JWT) for the token and revoke endpoints.
// Needs APPLE_TEAM_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY (the .p8 contents).
const canRevoke = () => !!(process.env.APPLE_TEAM_ID && process.env.APPLE_KEY_ID && process.env.APPLE_PRIVATE_KEY);
function clientSecret() {
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ alg: "ES256", kid: process.env.APPLE_KEY_ID }));
  const body = b64u(JSON.stringify({ iss: process.env.APPLE_TEAM_ID, iat: now, exp: now + 3600, aud: "https://appleid.apple.com", sub: BUNDLE_ID() }));
  const pem = String(process.env.APPLE_PRIVATE_KEY).replace(/\\n/g, "\n");
  const sig = crypto.sign("sha256", Buffer.from(head + "." + body), { key: pem, dsaEncoding: "ieee-p1363" });
  return head + "." + body + "." + b64u(sig);
}
async function appleForm(path, fields) {
  const r = await fetch("https://appleid.apple.com/auth/" + path, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: BUNDLE_ID(), client_secret: clientSecret(), ...fields }).toString(),
  });
  const text = await r.text();
  if (!r.ok) throw new Error("apple " + path + " " + r.status);
  return text ? JSON.parse(text) : {};
}
// Trade the one-time authorization code for a refresh token (kept only so we can revoke it).
async function exchangeCode(code) { return (await appleForm("token", { code, grant_type: "authorization_code" })).refresh_token || null; }
async function revokeRefreshToken(token) { await appleForm("revoke", { token, token_type_hint: "refresh_token" }); }

module.exports = { verifyAppleIdentityToken, signSession, readSession, canRevoke, exchangeCode, revokeRefreshToken };
