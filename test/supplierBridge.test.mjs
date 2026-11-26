// Integration test: boots the REAL gateway (index.js) in front of fake backend / grn / notification servers and checks
// which Authorization header each downstream service receives when the browser sends a STAFF session cookie and no
// Authorization header of its own (what happens when a CDN drops the supplier's header on a GET).
//
//   cd gateway && npm test            (node --test test/)
//   GATEWAY_ENTRY=./index.old.js ...  runs the same checks against another copy of the gateway
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const GATEWAY_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = process.env.GATEWAY_ENTRY || "index.js";
const SESSION_SECRET = "test-session-secret";
const STAFF_JWT = "STAFF.JWT.TOKEN";

// cookie-parser's signed cookie: "s:" + value + "." + base64(HMAC-SHA256(value)) without padding, URL-encoded.
const signedSessionCookie = () => {
  const value = "sess-1234";
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(value).digest("base64").replace(/=+$/, "");
  return `sessionId=${encodeURIComponent(`s:${value}.${sig}`)}`;
};

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

// A fake downstream service: records the Authorization header of every request it receives.
const fake = (name, handler) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization ?? null });
    if (handler?.(req, res)) return;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ success: true, from: name }));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ name, server, seen, port: server.address().port })));
};

let backend, grn, notify, gateway, gwPort, gwProc;

before(async () => {
  backend = await fake("backend", (req, res) => {
    if (req.url === "/internal/session-jwt") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jwt: STAFF_JWT }));
      return true;
    }
  });
  grn = await fake("grn");
  notify = await fake("notify");
  gwPort = await freePort();
  gwProc = spawn(process.execPath, [ENTRY], {
    cwd: GATEWAY_DIR,
    env: {
      ...process.env, NODE_ENV: "test", PORT: String(gwPort), SESSION_SECRET,
      BACKEND_URL: `http://127.0.0.1:${backend.port}`, GRN_SERVICE_URL: `http://127.0.0.1:${grn.port}`,
      NOTIFY_SERVICE_URL: `http://127.0.0.1:${notify.port}`, PAYMENT_SERVICE_URL: "http://127.0.0.1:9",
      CRYPTO_SECRET: "x", CRYPTO_SALT: "y",
    },
    stdio: "ignore",
  });
  for (let i = 0; i < 100; i++) { // wait until the gateway accepts connections
    try { await fetch(`http://127.0.0.1:${gwPort}/gateway/health`, { signal: AbortSignal.timeout(500) }); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  backend.seen.length = 0; // the readiness probe above hit the fakes
  grn.seen.length = 0;
  notify.seen.length = 0;
});

after(async () => {
  gwProc?.kill();
  for (const f of [backend, grn, notify]) await new Promise((r) => f?.server.close(r));
});

// Sends a request through the gateway as a browser with a staff session cookie and (optionally) its own Authorization.
async function call(method, urlPath, { authorization, svc }) {
  svc.seen.length = 0;
  const headers = { cookie: signedSessionCookie(), "content-type": "application/json" };
  if (authorization) headers.authorization = authorization;
  const res = await fetch(`http://127.0.0.1:${gwPort}${urlPath}`, { method, headers, body: ["GET", "DELETE"].includes(method) ? undefined : "{}" });
  await res.arrayBuffer();
  assert.equal(svc.seen.length, 1, `${method} ${urlPath} should reach ${svc.name} exactly once (reached ${svc.seen.length})`);
  return svc.seen[0].auth;
}

test("supplier GET with no Authorization header does NOT get the staff jwt injected", async () => {
  assert.equal(await call("GET", "/api/supplier/pos", { svc: grn }), null);
  assert.equal(await call("GET", "/api/supplier/kyc?x=1", { svc: grn }), null);
  assert.equal(await call("GET", "/api/supplier/pos/", { svc: grn }), null);
});

test("supplier bell (notification-service) does NOT get the staff jwt injected", async () => {
  assert.equal(await call("GET", "/api/notifications/supplier", { svc: notify }), null);
  assert.equal(await call("PATCH", "/api/notifications/supplier/read-all", { svc: notify }), null);
  assert.equal(await call("DELETE", "/api/notifications/supplier/abc", { svc: notify }), null);
});

test("a supplier's own Authorization header is passed through untouched", async () => {
  assert.equal(await call("GET", "/api/supplier/pos", { authorization: "Bearer SUPPLIER.JWT", svc: grn }), "Bearer SUPPLIER.JWT");
  assert.equal(await call("GET", "/api/notifications/supplier", { authorization: "Bearer SUPPLIER.JWT", svc: notify }), "Bearer SUPPLIER.JWT");
});

test("staff invite button (/api/supplier/invite) still uses the staff session cookie", async () => {
  assert.equal(await call("POST", "/api/supplier/invite", { svc: grn }), `Bearer ${STAFF_JWT}`);
  assert.equal(await call("POST", "/api/supplier/invite/", { svc: grn }), `Bearer ${STAFF_JWT}`);
});

test("staff grn-service and staff notification routes still use the staff session cookie", async () => {
  assert.equal(await call("GET", "/api/grn/anything", { svc: grn }), `Bearer ${STAFF_JWT}`);
  assert.equal(await call("GET", "/api/inventory/list", { svc: grn }), `Bearer ${STAFF_JWT}`);
  assert.equal(await call("GET", "/api/notifications", { svc: notify }), `Bearer ${STAFF_JWT}`);
  assert.equal(await call("GET", "/api/notifications/schedules", { svc: notify }), `Bearer ${STAFF_JWT}`);
});

test("the invite exception cannot be unlocked through the query string", async () => {
  assert.equal(await call("GET", "/api/supplier/pos?next=/api/supplier/invite", { svc: grn }), null);
});
