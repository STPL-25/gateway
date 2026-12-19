/**
 * Server-side twin of the digit limits in nt-frontend-stpl/src/lib/numberLimits.ts.
 *
 * The screens stop a quantity such as 5000000000 while it is typed, but anything that reaches the API some other
 * way (an Excel import, an old browser tab, a script) would otherwise be saved as-is and then overflow SQL
 * (qty and est_cost are decimal(10,3), i.e. 7 whole digits) or put a nonsense value on a PO. This middleware refuses
 * such a request with a 400 and a message the screen shows as its toast.
 *
 * It sits right after the request body is decrypted (so it sees plain JSON) and ahead of every proxy, which makes it
 * the one place that covers backend-stpl, grn-service, payment-service and the supplier portal.
 *
 * Like backend-stpl's normalizeTextCase it works from the KEY name, and only from an explicit list of key shapes, so
 * ids, codes and free text are never touched. Only the SIZE of a value is checked: extra decimals are left to SQL,
 * which rounds them, and a value that is not a number is ignored.
 *
 *   qty      7 whole digits        qty, quantity, received_qty, min_stock, reorder_level ...
 *   rate     7 whole digits        unit_price, rate, est_cost, cost_price, selling_price
 *   amount   10 whole digits       invoice_amount, rate_amount, advance_amount, freight_charges, other_charges ...
 *   percent  at most 100           tax_pct, discount_pct, gst_pct, gst_rate, tax_rate
 *   days     4 whole digits        delivery_days, payment_cycle_days
 */

const WHOLE_DIGITS = { qty: 7, rate: 7, amount: 10, days: 4 };

// First match wins. Keep every pattern anchored: a loose one ("rate" anywhere in the key) would catch ids and text.
const KEY_RULES = [
  ["percent", /(^|_)(pct|percent)$|^(tax_rate|gst_rate)$/],
  ["qty", /(^|_)(qty|quantity)$|^(min_stock|max_stock|current_stock|reorder_level)$/],
  ["rate", /^(unit_price|rate|est_cost|cost_price|selling_price)$|_unit_price$/],
  ["amount", /(^|_)amount$|^(freight_charges|other_charges|buyback_value|taxable_value)$/],
  ["days", /^(delivery_days|payment_cycle_days)$/],
];

// Requests the check never applies to.
const SKIP_PATHS = ["/api/secure", "/api-docs", "/api/debug"];

const MAX_DEPTH = 12;
const MAX_PROBLEMS = 3;

export function kindOfKey(key) {
  if (typeof key !== "string") return null;
  const k = key.toLowerCase();
  for (const [kind, re] of KEY_RULES) if (re.test(k)) return kind;
  return null;
}

// A real number, or a string that is nothing but a plain decimal number ("12", "-3.5").
function asNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(value)) return Number(value);
  return null;
}

/** The largest value a kind may hold, e.g. qty -> 9999999. */
export function capOf(kind) {
  return kind === "percent" ? 100 : 10 ** WHOLE_DIGITS[kind] - 1;
}

function tooBig(kind, n) {
  return kind === "percent" ? Math.abs(n) > 100 : Math.trunc(Math.abs(n)) > capOf(kind);
}

// "tax_pct" -> "Tax %", "unit_price" -> "Unit price"
function labelOf(key) {
  const text = key.replace(/_(pct|percent)$/i, " %").replace(/_/g, " ").trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Every field in `body` that is a number too big for its kind, as ready-to-show sentences. Walks nested objects and
 * arrays (PR / PO / quotation lines), naming the row for a field inside a list.
 */
export function findNumericLimitProblems(body) {
  const problems = [];

  const walk = (node, rowOf, depth) => {
    if (problems.length >= MAX_PROBLEMS || depth > MAX_DEPTH || node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach((item, i) => walk(item, rowOf ?? i + 1, depth + 1));
      return;
    }
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (value !== null && typeof value === "object") {
        walk(value, rowOf, depth + 1);
        continue;
      }
      const kind = kindOfKey(key);
      if (!kind) continue;
      const n = asNumber(value);
      if (n === null || !tooBig(kind, n)) continue;
      const cap = capOf(kind).toLocaleString("en-IN");
      problems.push(`${labelOf(key)} must not be more than ${cap}${rowOf ? ` (row ${rowOf})` : ""}`);
      if (problems.length >= MAX_PROBLEMS) return;
    }
  };

  walk(body, null, 0);
  return problems;
}

/** Express middleware: 400 `{ success:false, error, message }` when a JSON body holds a number that is too big. */
export function limitNumericFields(req, res, next) {
  if (!["POST", "PUT", "PATCH"].includes(req.method)) return next();
  if (!req.body || typeof req.body !== "object") return next();
  if (SKIP_PATHS.some((p) => req.path === p || req.path.startsWith(`${p}/`))) return next();

  const problems = findNumericLimitProblems(req.body);
  if (problems.length === 0) return next();

  const message = problems.join("; ");
  // `error` is what the screens read first (lib/errors.ts getErrorMessage); `message` is for older callers.
  return res.status(400).json({ success: false, error: message, message });
}
