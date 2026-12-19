// Digit limits on request bodies (Middleware/numberLimits.js): unit checks of the rules, then the REAL gateway in
// front of a fake backend / grn-service to prove the check is wired in ahead of the proxies.
//
//   cd gateway && npm test
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { kindOfKey, capOf, findNumericLimitProblems, limitNumericFields } from "../Middleware/numberLimits.js";

test("which keys are checked", () => {
  for (const [key, kind] of [
    ["qty", "qty"], ["received_qty", "qty"], ["quantity", "qty"], ["min_stock", "qty"], ["reorder_level", "qty"],
    ["unit_price", "rate"], ["rate", "rate"], ["est_cost", "rate"], ["selling_price", "rate"],
    ["invoice_amount", "amount"], ["rate_amount", "amount"], ["advance_amount", "amount"], ["freight_charges", "amount"],
    ["tax_pct", "percent"], ["discount_pct", "percent"], ["gst_rate", "percent"],
    ["delivery_days", "days"],
  ]) assert.equal(kindOfKey(key), kind, key);
});

test("ids, codes, text and unlisted keys are never checked", () => {
  for (const key of ["po_basic_sno", "prod_sno", "stock_type_sno", "supp_code", "rate_individual", "rate_sno", "remarks",
    "amount_in_words", "payment_terms", "ac_number", "sign_up_cug", "limit", "total", "rate_type", "qty_uom"]) {
    assert.equal(kindOfKey(key), null, key);
  }
});

test("caps", () => {
  assert.equal(capOf("qty"), 9999999);
  assert.equal(capOf("rate"), 9999999);
  assert.equal(capOf("amount"), 9999999999);
  assert.equal(capOf("percent"), 100);
  assert.equal(capOf("days"), 9999);
});

test("accepts values at the limit, with decimals, as strings, negative adjustments and nulls", () => {
  assert.deepEqual(findNumericLimitProblems({
    qty: 9999999, received_qty: "9999999.999", unit_price: 9999999.9999, invoice_amount: 9999999999.99,
    tax_pct: 100, discount_pct: "18.5", delivery_days: 9999, adjust_qty: -5, max_qty: null, rate_amount: "", est_cost: undefined,
  }), []);
});

test("refuses a value too big for its kind, as a number or as a string", () => {
  assert.deepEqual(findNumericLimitProblems({ qty: 10000000 }), ["Qty must not be more than 99,99,999"]);
  assert.deepEqual(findNumericLimitProblems({ unit_price: "12345678" }), ["Unit price must not be more than 99,99,999"]);
  assert.deepEqual(findNumericLimitProblems({ invoice_amount: 1e10 }), ["Invoice amount must not be more than 9,99,99,99,999"]);
  assert.deepEqual(findNumericLimitProblems({ tax_pct: 150 }), ["Tax % must not be more than 100"]);
  assert.deepEqual(findNumericLimitProblems({ delivery_days: 10000 }), ["Delivery days must not be more than 9,999"]);
  assert.deepEqual(findNumericLimitProblems({ qty: 1e21 }), ["Qty must not be more than 99,99,999"]);
  assert.deepEqual(findNumericLimitProblems({ qty: -10000000 }), ["Qty must not be more than 99,99,999"]);
});

test("names the row for a field inside a list, and reports at most 3", () => {
  assert.deepEqual(
    findNumericLimitProblems({ header: { ok: 1 }, items: [{ qty: 5 }, { qty: 123456789 }, { qty: 6 }] }),
    ["Qty must not be more than 99,99,999 (row 2)"],
  );
  const many = { items: Array.from({ length: 10 }, () => ({ qty: 99999999 })) };
  assert.equal(findNumericLimitProblems(many).length, 3);
});

test("ignores a non-numeric value under a checked key, and does not recurse forever", () => {
  assert.deepEqual(findNumericLimitProblems({ qty: "lots", unit_price: "1e99", rate_amount: "12,345,678,901" }), []);
  const deep = {}; let cur = deep;
  for (let i = 0; i < 50; i++) { cur.next = {}; cur = cur.next; }
  assert.deepEqual(findNumericLimitProblems(deep), []);
});

const run = (req) => {
  const out = { status: null, body: null, nexted: false };
  const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
  limitNumericFields(req, res, () => { out.nexted = true; });
  return out;
};

test("middleware: 400 with the message in `error` (what the screens show) and `message`", () => {
  const r = run({ method: "POST", path: "/api/pr/create", body: { items: [{ qty: 50000000 }] } });
  assert.equal(r.status, 400);
  assert.equal(r.nexted, false);
  assert.equal(r.body.success, false);
  assert.equal(r.body.error, "Qty must not be more than 99,99,999 (row 1)");
  assert.equal(r.body.message, r.body.error);
});

test("middleware: passes valid bodies, GETs, bodiless requests and login routes", () => {
  assert.equal(run({ method: "POST", path: "/api/pr/create", body: { qty: 5 } }).nexted, true);
  assert.equal(run({ method: "GET", path: "/api/pr/list", body: { qty: 5e9 } }).nexted, true);
  assert.equal(run({ method: "POST", path: "/api/pr/create", body: undefined }).nexted, true);
  assert.equal(run({ method: "POST", path: "/api/secure/login", body: { qty: 5e9 } }).nexted, true);
});

// ---- the real gateway: the check runs before the request is proxied ---------------------------------------------
const GATEWAY_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const fake = () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ success: true }));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, seen, port: server.address().port })));
};

let backend, grn, gwProc, gwPort;
before(async () => {
  backend = await fake();
  grn = await fake();
  gwPort = await freePort();
  gwProc = spawn(process.execPath, ["index.js"], {
    cwd: GATEWAY_DIR,
    env: {
      ...process.env, NODE_ENV: "test", PORT: String(gwPort), SESSION_SECRET: "s",
      BACKEND_URL: `http://127.0.0.1:${backend.port}`, GRN_SERVICE_URL: `http://127.0.0.1:${grn.port}`,
      NOTIFY_SERVICE_URL: "http://127.0.0.1:9", PAYMENT_SERVICE_URL: "http://127.0.0.1:9", CRYPTO_SECRET: "x", CRYPTO_SALT: "y",
    },
    stdio: "ignore",
  });
  for (let i = 0; i < 100; i++) {
    try { await fetch(`http://127.0.0.1:${gwPort}/gateway/health`, { signal: AbortSignal.timeout(500) }); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  backend.seen.length = 0; grn.seen.length = 0;
});
after(async () => {
  gwProc?.kill();
  for (const f of [backend, grn]) await new Promise((r) => f?.server.close(r));
});

const post = (urlPath, body) => fetch(`http://127.0.0.1:${gwPort}${urlPath}`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});

test("gateway: an oversized quantity never reaches backend, grn-service or the supplier portal", async () => {
  for (const [svc, urlPath] of [[backend, "/api/pr/create"], [grn, "/api/grn/create"], [grn, "/api/supplier/rfq/1/quote"]]) {
    svc.seen.length = 0;
    const res = await post(urlPath, { lines: [{ unit_price: 5, qty: 5000000000 }] });
    const body = await res.json();
    assert.equal(res.status, 400, urlPath);
    assert.match(body.error, /^Qty must not be more than 99,99,999 \(row 1\)$/, urlPath);
    assert.equal(svc.seen.length, 0, `${urlPath} must not be proxied`);
  }
});

test("gateway: a normal quantity is proxied as before", async () => {
  backend.seen.length = 0;
  const res = await post("/api/pr/create", { items: [{ qty: 9999999, unit_price: 12.5, tax_pct: 18 }] });
  assert.notEqual(res.status, 400);
  assert.equal(backend.seen.length, 1);
});
