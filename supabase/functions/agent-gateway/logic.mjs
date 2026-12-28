export const SAVE_AS_PDF_PRINTER = "Save as PDF";
export const PAIR_CODE_TTL_MS = 10 * 60 * 1000;
export const DEVICE_TOKEN_TTL_SECONDS = 3600;
export const SIGNED_DOWNLOAD_EXPIRY_SECONDS = 60;
export const MAX_JOB_LEASE_MS = 5 * 60 * 1000;

const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const SHOP_ID_RE = /^[A-Za-z0-9_-]{4,128}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,96}$/;

export class HttpError extends Error {
  constructor(status, message, code = "error") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function buildCorsHeaders(origin, allowedOrigins = []) {
  const isLocal = typeof origin === "string" && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
  const allowed = origin && (allowedOrigins.includes(origin) || isLocal) ? origin : allowedOrigins[0] || "*";
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-firebase-token",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin"
  };
}

export function createRateLimiter({ windowMs = 60 * 1000, max = 120 } = {}) {
  const hits = new Map();
  return function checkLimit(key, nowMs = Date.now(), customMax = max) {
    const k = String(key || "unknown");
    const entry = hits.get(k);
    if (!entry || nowMs >= entry.resetAt) {
      hits.set(k, { count: 1, resetAt: nowMs + windowMs });
      if (hits.size > 5000) {
        for (const [oldK, oldV] of hits) {
          if (nowMs >= oldV.resetAt) hits.delete(oldK);
        }
      }
      return true;
    }
    if (entry.count >= customMax) return false;
    entry.count += 1;
    return true;
  };
}

function bytesToHex(buf) {
  return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, "0")).join("");
}

function toBase64Url(input) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(str) {
  const padded = String(str || "").replace(/-/g, "+").replace(/_/g, "/") + "===".slice((String(str || "").length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text || "")));
  return bytesToHex(digest);
}

export function generatePairingCode(rngFn = b => crypto.getRandomValues(b)) {
  const rnd = new Uint8Array(8);
  rngFn(rnd);
  const chars = Array.from(rnd, n => PAIRING_ALPHABET[n % PAIRING_ALPHABET.length]).join("");
  return `FP-${chars.slice(0, 4)}-${chars.slice(4, 8)}`;
}

export function normalizePairingCode(raw) {
  const cleaned = String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const body = cleaned.startsWith("FP") ? cleaned.slice(2) : cleaned;
  if (body.length !== 8) return "";
  return `FP-${body.slice(0, 4)}-${body.slice(4, 8)}`;
}

export function generateRandomToken(byteLen = 32, rngFn = b => crypto.getRandomValues(b)) {
  const buf = new Uint8Array(byteLen);
  rngFn(buf);
  return toBase64Url(buf);
}

async function signHmacBase64Url(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return toBase64Url(sig);
}

export async function signAgentAccessToken({ deviceId, shopId, secret, nowMs = Date.now(), ttlSeconds = DEVICE_TOKEN_TTL_SECONDS }) {
  const cleanSecret = typeof secret === "string" ? secret.trim() : "";
  if (cleanSecret.length < 32) {
    throw new HttpError(500, "Server misconfigured: dedicated AGENT_TOKEN_SECRET (>= 32 chars) is required.", "server_misconfigured");
  }
  const iat = Math.floor(nowMs / 1000);
  const exp = iat + Math.max(60, Number(ttlSeconds || DEVICE_TOKEN_TTL_SECONDS));
  const header = toBase64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = toBase64Url(JSON.stringify({
    typ: "fp_agent",
    sub: deviceId,
    shop_id: shopId,
    iat,
    exp
  }));
  const signingInput = `${header}.${payload}`;
  const sig = await signHmacBase64Url(cleanSecret, signingInput);
  return { token: `${signingInput}.${sig}`, expiresAtIso: new Date(exp * 1000).toISOString(), expiresIn: exp - iat };
}

export async function verifyAgentAccessToken(token, secret, nowMs = Date.now()) {
  if (!token || typeof token !== "string") {
    throw new HttpError(401, "Missing Print Agent access token.", "invalid_agent_token");
  }
  const cleanSecret = typeof secret === "string" ? secret.trim() : "";
  if (cleanSecret.length < 32) {
    throw new HttpError(500, "Server misconfigured: dedicated AGENT_TOKEN_SECRET (>= 32 chars) is required.", "server_misconfigured");
  }
  const parts = token.trim().split(".");
  if (parts.length !== 3) {
    throw new HttpError(401, "Malformed Print Agent access token.", "invalid_agent_token");
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const expectedSig = await signHmacBase64Url(cleanSecret, `${headerB64}.${payloadB64}`);
  if (!constantTimeEqual(expectedSig, sigB64)) {
    throw new HttpError(401, "Invalid Print Agent token signature.", "invalid_agent_token");
  }
  let payload = null;
  try {
    payload = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64)));
  } catch {
    throw new HttpError(401, "Unreadable Print Agent token payload.", "invalid_agent_token");
  }
  if (!payload || payload.typ !== "fp_agent" || !DEVICE_ID_RE.test(String(payload.sub || "")) || !SHOP_ID_RE.test(String(payload.shop_id || ""))) {
    throw new HttpError(401, "Invalid Print Agent token claims.", "invalid_agent_token");
  }
  const nowSec = Math.floor(nowMs / 1000);
  if (typeof payload.exp !== "number" || payload.exp <= nowSec) {
    throw new HttpError(401, "Print Agent access token expired.", "token_expired");
  }
  return { deviceId: payload.sub, shopId: payload.shop_id, exp: payload.exp };
}

export function isOrderEligibleForPrint(order, shop, maxRetries = 3) {
  if (!order || !shop) return { ok: false, reason: "missing_context" };
  if (shop.id && order.shop_id && order.shop_id !== shop.id) {
    return { ok: false, reason: "shop_id_mismatch" };
  }
  if (shop.account_status && shop.account_status !== "active") {
    return { ok: false, reason: `shop_account_${shop.account_status}` };
  }
  if (shop.plan_active === false) {
    return { ok: false, reason: "shop_plan_inactive" };
  }
  if (order.printed === true || order.print_status === "completed") {
    return { ok: false, reason: "already_printed" };
  }
  if (["Cancelled", "Canceled", "cancelled", "canceled"].includes(String(order.status || ""))) {
    return { ok: false, reason: "order_cancelled" };
  }
  if (order.print_status === "cancelled" || order.payment_status === "cancelled" || order.payment_status === "refunded") {
    return { ok: false, reason: "cancelled_or_refunded" };
  }
  if (order.payment_status === "failed") {
    return { ok: false, reason: "payment_failed" };
  }
  if (order.status === "Ready" || order.status === "Collected") {
    return { ok: false, reason: "order_already_ready" };
  }
  if (order.files_deleted === true) {
    return { ok: false, reason: "files_deleted" };
  }
  const files = Array.isArray(order.files) ? order.files : [];
  if (!files.some(f => f && !f.deleted && f.path)) {
    return { ok: false, reason: "no_printable_files" };
  }
  // The Agent may only process orders whose current Firestore payment state is
  // paid. UPI owner confirmation and Razorpay server verification remain the
  // authorities for this field.
  if (order.payment_status !== "paid") {
    return { ok: false, reason: order.payment_status === "pending" ? "payment_pending" : "payment_not_confirmed" };
  }
  if (!shop.printer) {
    return { ok: false, reason: "no_printer_selected" };
  }
  const attempts = Number(order.print_attempts ?? order.retry_count ?? 0);
  if (order.print_status !== "retry_pending" && attempts >= maxRetries) {
    return { ok: false, reason: "max_retries_reached" };
  }
  const manualRequested = Boolean(order.print_requested_at) || order.status === "Printing" || order.print_status === "retry_pending";
  if (!shop.auto_print && !manualRequested) return { ok: false, reason: "auto_print_disabled" };
  return { ok: true, reason: "paid_ready" };
}

export function isAvailablePhysicalPrinter(printer) {
  if (!printer || printer.virtual === true || printer.spooler_available !== true) return false;
  if (!String(printer.name || "").trim() || !String(printer.driver_name || "").trim() || !String(printer.port_name || "").trim()) return false;
  if (printer.online !== true || printer.work_offline === true || printer.paused === true) return false;
  if (String(printer.detected_error || "").trim()) return false;
  if (/offline|error|unavailable|not available|pending deletion|jam|paper out|door open|no toner|intervention/i.test(String(printer.status || ""))) return false;
  if (/^(portprompt:|nul:|shrfax:|file:|foxit|pdf)/i.test(String(printer.port_name || "").trim())) return false;
  return true;
}

export function isDestinationOrderEligible(order, shop, destination, maxRetries = 3) {
  if (!order || !shop) return { ok: false, reason: "missing_context" };
  if (shop.id && order.shop_id !== shop.id) return { ok: false, reason: "shop_id_mismatch" };
  if (shop.account_status && shop.account_status !== "active") return { ok: false, reason: `shop_account_${shop.account_status}` };
  if (shop.plan_active === false) return { ok: false, reason: "shop_plan_inactive" };
  if (["Cancelled", "Canceled", "cancelled", "canceled"].includes(String(order.status || "")) || order.print_status === "cancelled") {
    return { ok: false, reason: "order_cancelled" };
  }
  if (order.payment_status !== "paid") {
    const method = String(order.payment_method || order.payment || "").toLowerCase();
    if (method === "razorpay") return { ok: false, reason: "awaiting_razorpay_verification" };
    if (method === "upi") return { ok: false, reason: "awaiting_upi_confirmation" };
    return { ok: false, reason: order.payment_status === "failed" ? "payment_failed" : "payment_not_confirmed" };
  }
  if (["cancelled", "refunded", "failed", "pending"].includes(order.payment_status)) return { ok: false, reason: "payment_not_printable" };
  if (destination === "physical" && ["Ready", "Collected"].includes(order.status)) {
    return { ok: false, reason: "order_already_ready" };
  }
  if (destination === "physical" && order.printed === true) return { ok: false, reason: "already_printed" };
  if (destination === "pdf" && !["Received", "Printing", "Ready"].includes(order.status)) {
    return { ok: false, reason: "order_not_pdf_eligible" };
  }
  if (order.files_deleted === true) return { ok: false, reason: "files_deleted" };
  const files = Array.isArray(order.files) ? order.files : [];
  const fileReady = files.some(f => f && !f.deleted && f.path);
  if (!fileReady) return { ok: false, reason: "no_printable_files" };
  const statusField = destination === "pdf" ? "pdf_status" : "physical_print_status";
  const status = String(order[statusField] || "");
  if (status !== "pending" && status !== "retry_pending") return { ok: false, reason: status === "completed" ? "destination_completed" : "destination_not_queued" };
  const attemptsField = destination === "pdf" ? "pdf_attempts" : "physical_print_attempts";
  const attempts = Number(order[attemptsField] || 0);
  if (attempts >= maxRetries) return { ok: false, reason: "max_retries_reached" };
  if (destination === "physical") {
    const selected = String(order.physical_print_printer || "").trim();
    const match = (Array.isArray(shop.available_printers) ? shop.available_printers : [])
      .find(p => p && String(p.name || "") === selected);
    if (!selected || !isAvailablePhysicalPrinter(match)) return { ok: false, reason: "physical_printer_unavailable" };
  } else if (destination !== "pdf") {
    return { ok: false, reason: "invalid_destination" };
  }
  return { ok: true, reason: "paid_ready" };
}

export function resolveGatewayRoute(pathname = "", bodyJson = null) {
  const clean = String(pathname || "").replace(/\/+$/, "");
  for (const r of [
    "customer-order-status",
    "create-pairing-code",
    "list-devices",
    "revoke-device",
    "pair-device",
    "refresh-token",
    "report-printers",
    "poll-jobs",
    "acquire-lock",
    "file-printed",
    "complete-job",
    "fail-job",
    "test-print-result",
    "cleanup-expired"
  ]) {
    if (clean.endsWith(`/${r}`)) return r;
  }
  const action = String(bodyJson?.action || "").trim();
  return action || "";
}

function extractFirebaseToken(headers) {
  const xTok = String(headers.get("x-firebase-token") || "").trim();
  if (xTok) return xTok;
  return "";
}

function extractBearerToken(headers) {
  const auth = String(headers.get("authorization") || "");
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : "";
}

function sanitizeAvailablePrinters(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList.slice(0, 40).filter(p => p && p.name).map(p => ({
    name: String(p.name).slice(0, 200),
    status: String(p.status || "Normal").slice(0, 60),
    online: Boolean(p.online),
    spooler_available: p.spooler_available === true,
    work_offline: Boolean(p.work_offline),
    paused: Boolean(p.paused),
    default: Boolean(p.default),
    virtual: Boolean(p.virtual),
    duplex_supported: typeof p.duplex_supported === "boolean" ? p.duplex_supported : null,
    driver_name: String(p.driver_name || "").slice(0, 120),
    port_name: String(p.port_name || "").slice(0, 80),
    connection_type: String(p.connection_type || "Local").slice(0, 40),
    job_count: Math.max(0, Number(p.job_count || 0)),
    detected_error: String(p.detected_error || "").slice(0, 80)
  }));
}

function isShopOrderFilePath(objectPath, shopId, orderId) {
  return String(objectPath || "").startsWith(`uploads/${shopId}/${orderId}/`);
}

function isOrderSafeForGatewayCleanup(order) {
  if (!order) return false;
  if (order.active_print_destination || order.print_lock_id) return false;
  const printStatus = String(order.print_status || "");
  const payStatus = String(order.payment_status || "");
  const pdfStatus = String(order.pdf_status || "");
  const physicalStatus = String(order.physical_print_status || "");
  const blockedStates = new Set(["pending", "printing", "failed", "retry_pending", "cancelled"]);
  if (blockedStates.has(printStatus)) return false;
  if (payStatus === "cancelled" || payStatus === "refunded") return false;
  if (blockedStates.has(pdfStatus) || blockedStates.has(physicalStatus)) return false;

  const files = Array.isArray(order.files) ? order.files.filter(f => f && !f.deleted && f.path) : [];
  if (pdfStatus || physicalStatus) {
    if (pdfStatus && pdfStatus !== "completed") return false;
    if (physicalStatus && physicalStatus !== "completed") return false;
    if (pdfStatus !== "completed" && physicalStatus !== "completed") return false;
    if (pdfStatus === "completed" && files.some(f => f.pdf_generated !== true)) return false;
    if (physicalStatus === "completed" && files.some(f => f.printed !== true)) return false;
    return true;
  }

  return order.printed === true && (!printStatus || printStatus === "completed");
}

function toShopSafeSnapshot(shopData) {
  if (!shopData) return {};
  return {
    id: shopData.id || "",
    shop_name: shopData.shop_name || "",
    printer: shopData.printer || "",
    printer_mode: shopData.printer_mode || "",
    printer_status: shopData.printer_status || "",
    auto_print: Boolean(shopData.auto_print),
    allow_cash_auto_print: Boolean(shopData.allow_cash_auto_print),
    include_virtual_printers: Boolean(shopData.include_virtual_printers),
    file_retention: "immediate",
    account_status: shopData.account_status || "active",
    plan_active: shopData.plan_active !== false,
    rates: shopData.rates || {},
    printer_refresh_requested_at: shopData.printer_refresh_requested_at || null,
    printer_refresh_completed_at: shopData.printer_refresh_completed_at || null,
    test_print_requested_at: shopData.test_print_requested_at || null,
    test_print_completed_at: shopData.test_print_completed_at || null
  };
}

export async function handleAgentGatewayRequest({
  method,
  pathname,
  headers,
  bodyJson,
  clientIp = "unknown",
  nowMs = Date.now(),
  config,
  firestore,
  storage,
  verifyFirebaseToken,
  rateLimiter,
  rngFn
}) {
  if (method !== "POST") {
    throw new HttpError(405, "Method not allowed.", "method_not_allowed");
  }
  const route = resolveGatewayRoute(pathname, bodyJson);
  if (!route) {
    throw new HttpError(404, "Agent gateway endpoint not found.", "not_found");
  }

  const tightLimit = route === "pair-device" || route === "create-pairing-code" ? 12 : (route === "customer-order-status" ? 60 : 120);
  if (rateLimiter && !rateLimiter(`ag:${route}:${clientIp}`, nowMs, tightLimit)) {
    throw new HttpError(429, "Too many Print Agent requests. Please wait a moment.", "rate_limited");
  }

  // ---------- Customer Order Payment & Print Status (Read-Only, Zero PII) ----------
  if (route === "customer-order-status") {
    const orderId = String(bodyJson?.orderId || "").trim();
    const shopId = String(bodyJson?.shopId || "").trim();
    const token = String(bodyJson?.token || "").trim();
    if (!UUID_RE.test(orderId) || !SHOP_ID_RE.test(shopId) || !/^[0-9]{4}$/.test(token)) {
      throw new HttpError(400, "Invalid order tracking parameters.", "invalid_tracking_request");
    }
    const orderDoc = await firestore.getOrder(orderId);
    if (!orderDoc?.exists) {
      throw new HttpError(404, "Order not found.", "order_not_found");
    }
    const order = orderDoc.data;
    if (order.shop_id !== shopId || String(order.token || "") !== token) {
      throw new HttpError(403, "Forbidden: order tracking details do not match.", "order_forbidden");
    }
    const fbToken = extractFirebaseToken(headers) || extractBearerToken(headers);
    if (order.customer_uid && fbToken) {
      const fbUser = await verifyFirebaseToken(fbToken);
      if (fbUser.uid !== order.customer_uid && fbUser.uid !== order.shop_id) {
        throw new HttpError(403, "Forbidden: authenticated account does not match order.", "order_forbidden");
      }
    }
    const paymentStatus = typeof order.payment_status === "string" && order.payment_status
      ? order.payment_status
      : (order.paid_at ? "paid" : "pending");
    const printStatus = typeof order.print_status === "string" && order.print_status
      ? order.print_status
      : (order.printed ? "completed" : "pending");
    return {
      status: 200,
      body: {
        ok: true,
        orderId,
        shopId,
        token: String(order.token || ""),
        payment: String(order.payment || "UPI"),
        paymentMethod: String(order.payment_method || ""),
        paymentStatus,
        status: String(order.status || "Received"),
        printStatus,
        printed: Boolean(order.printed),
        total: Number(order.total || 0),
        paidAt: order.paid_at || null,
        paymentConfirmedBy: String(order.payment_confirmed_by || "")
      }
    };
  }

  // ---------- Owner Dashboard Routes (Firebase Owner Auth) ----------
  if (route === "create-pairing-code" || route === "list-devices" || route === "revoke-device") {
    const fbToken = extractFirebaseToken(headers) || extractBearerToken(headers);
    if (!fbToken) {
      throw new HttpError(401, "Missing Firebase owner authentication token.", "unauthenticated");
    }
    const owner = await verifyFirebaseToken(fbToken);
    if (!owner?.uid || !SHOP_ID_RE.test(owner.uid)) {
      throw new HttpError(401, "Invalid Firebase owner account.", "invalid_firebase_token");
    }
    const shopDoc = await firestore.getShop(owner.uid);
    if (!shopDoc?.exists) {
      throw new HttpError(404, "Shop profile not found for this owner account.", "shop_not_found");
    }
    const shop = shopDoc.data;
    if (shop.owner_uid && shop.owner_uid !== owner.uid) {
      throw new HttpError(403, "Forbidden shop access.", "shop_forbidden");
    }

    if (route === "create-pairing-code") {
      if (shop.account_status === "suspended") {
        throw new HttpError(403, "Suspended shops cannot register Print Agents.", "shop_suspended");
      }
      if (!config?.agentTokenSecret || String(config.agentTokenSecret).trim().length < 32) {
        throw new HttpError(500, "Server misconfigured: dedicated AGENT_TOKEN_SECRET (>= 32 chars) is required.", "server_misconfigured");
      }
      const pairingCode = generatePairingCode(rngFn);
      const codeHash = await sha256Hex(pairingCode);
      const expiresAtIso = new Date(nowMs + PAIR_CODE_TTL_MS).toISOString();
      await firestore.createPairCode(codeHash, {
        code_hash: codeHash,
        shop_id: owner.uid,
        shop_name: String(shop.shop_name || "FastPrint Shop"),
        owner_email: String(owner.email || shop.owner_email || ""),
        used: false,
        expires_at: expiresAtIso
      });
      return {
        status: 200,
        body: {
          ok: true,
          pairingCode,
          shopId: owner.uid,
          shopName: String(shop.shop_name || "FastPrint Shop"),
          expiresAt: expiresAtIso
        }
      };
    }

    if (route === "list-devices") {
      const devices = await firestore.listShopDevices(owner.uid);
      return {
        status: 200,
        body: {
          ok: true,
          shopId: owner.uid,
          devices: (devices || []).map(d => ({
            id: d.id,
            device_name: d.device_name || "Windows PC",
            agent_version: d.agent_version || "",
            revoked: Boolean(d.revoked),
            created_at: d.created_at || null,
            last_seen: d.last_seen || null,
            revoked_at: d.revoked_at || null
          }))
        }
      };
    }

    // route === "revoke-device"
    const deviceId = String(bodyJson?.deviceId || "").trim();
    if (!DEVICE_ID_RE.test(deviceId)) {
      throw new HttpError(400, "Invalid device ID.", "invalid_device_id");
    }
    const devDoc = await firestore.getDevice(deviceId);
    if (!devDoc?.exists) {
      throw new HttpError(404, "Agent device not found.", "device_not_found");
    }
    if (devDoc.data.shop_id !== owner.uid) {
      throw new HttpError(403, "You cannot revoke a device belonging to another shop.", "device_forbidden");
    }
    await firestore.revokeDevice(deviceId, devDoc.updateTime);
    return {
      status: 200,
      body: { ok: true, deviceId, revoked: true }
    };
  }

  // ---------- Pairing & Short-Lived Token Refresh Routes ----------
  if (route === "pair-device") {
    const pairingCode = normalizePairingCode(bodyJson?.pairingCode);
    if (!pairingCode) {
      throw new HttpError(400, "Invalid pairing code format. Expected FP-XXXX-XXXX.", "invalid_pairing_code");
    }
    const codeHash = await sha256Hex(pairingCode);
    const pairDoc = await firestore.getPairCode(codeHash);
    if (!pairDoc?.exists) {
      throw new HttpError(400, "Pairing code is invalid or expired.", "invalid_pairing_code");
    }
    const pairData = pairDoc.data;
    if (pairData.used === true) {
      throw new HttpError(409, "Pairing code has already been used. Generate a new code.", "pairing_code_used");
    }
    const expMs = pairData.expires_at ? new Date(pairData.expires_at).getTime() : 0;
    if (!expMs || expMs <= nowMs) {
      throw new HttpError(400, "Pairing code expired. Generate a new code in Print Settings.", "pairing_code_expired");
    }
    const shopId = String(pairData.shop_id || "").trim();
    const shopDoc = await firestore.getShop(shopId);
    if (!shopDoc?.exists) {
      throw new HttpError(404, "Shop no longer exists.", "shop_not_found");
    }
    if (shopDoc.data.account_status === "suspended") {
      throw new HttpError(403, "Shop account is suspended.", "shop_suspended");
    }

    const deviceName = String(bodyJson?.deviceName || "Windows PC").trim().slice(0, 80) || "Windows PC";
    const agentVersion = String(bodyJson?.agentVersion || "2.0.0").trim().slice(0, 32) || "2.0.0";
    const deviceId = `dev_${generateRandomToken(12, rngFn).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 18)}`;
    const deviceSecret = generateRandomToken(32, rngFn);
    const tokenHash = await sha256Hex(deviceSecret);

    await firestore.consumePairCodeAndCreateDevice(codeHash, pairDoc.updateTime, {
      deviceId,
      deviceData: {
        id: deviceId,
        shop_id: shopId,
        device_name: deviceName,
        agent_version: agentVersion,
        token_hash: tokenHash,
        revoked: false
      }
    });

    const jwt = await signAgentAccessToken({
      deviceId,
      shopId,
      secret: config.agentTokenSecret,
      nowMs
    });

    return {
      status: 200,
      body: {
        ok: true,
        shopId,
        shopName: String(shopDoc.data.shop_name || pairData.shop_name || "FastPrint Shop"),
        deviceId,
        deviceSecret,
        accessToken: jwt.token,
        expiresAt: jwt.expiresAtIso,
        expiresIn: jwt.expiresIn
      }
    };
  }

  if (route === "refresh-token") {
    const deviceId = String(bodyJson?.deviceId || "").trim();
    const deviceSecret = String(bodyJson?.deviceSecret || "").trim();
    if (!DEVICE_ID_RE.test(deviceId) || !deviceSecret) {
      throw new HttpError(401, "Missing device credentials.", "invalid_device_credentials");
    }
    const devDoc = await firestore.getDevice(deviceId);
    if (!devDoc?.exists) {
      throw new HttpError(401, "Print Agent device is not registered.", "device_not_found");
    }
    const dev = devDoc.data;
    if (dev.revoked === true) {
      throw new HttpError(403, "This Print Agent device has been revoked by the shop owner.", "device_revoked");
    }
    const incomingHash = await sha256Hex(deviceSecret);
    if (!constantTimeEqual(incomingHash, String(dev.token_hash || ""))) {
      throw new HttpError(401, "Invalid Print Agent device secret.", "invalid_device_credentials");
    }
    const shopDoc = await firestore.getShop(dev.shop_id);
    if (!shopDoc?.exists) {
      throw new HttpError(404, "Registered shop not found.", "shop_not_found");
    }
    if (shopDoc.data.account_status === "suspended") {
      throw new HttpError(403, "This shop account is suspended.", "shop_suspended");
    }
    await firestore.touchDevice(deviceId, String(bodyJson?.agentVersion || dev.agent_version || ""));
    const jwt = await signAgentAccessToken({
      deviceId,
      shopId: dev.shop_id,
      secret: config.agentTokenSecret,
      nowMs
    });
    return {
      status: 200,
      body: {
        ok: true,
        shopId: dev.shop_id,
        shopName: String(shopDoc.data.shop_name || "FastPrint Shop"),
        accessToken: jwt.token,
        expiresAt: jwt.expiresAtIso,
        expiresIn: jwt.expiresIn
      }
    };
  }

  // ---------- Authenticated Shop-Scoped Agent Routes ----------
  const bearer = extractBearerToken(headers);
  const authClaims = await verifyAgentAccessToken(bearer, config.agentTokenSecret, nowMs);
  const devDoc = await firestore.getDevice(authClaims.deviceId);
  if (!devDoc?.exists || devDoc.data.shop_id !== authClaims.shopId) {
    throw new HttpError(401, "Registered Print Agent device was removed.", "device_not_found");
  }
  if (devDoc.data.revoked === true) {
    throw new HttpError(403, "Print Agent device has been revoked by shop owner.", "device_revoked");
  }
  const shopDoc = await firestore.getShop(authClaims.shopId);
  if (!shopDoc?.exists) {
    throw new HttpError(404, "Shop profile not found.", "shop_not_found");
  }
  const shop = { id: authClaims.shopId, ...shopDoc.data };
  const shopId = authClaims.shopId;

  if (route === "report-printers") {
    const allDetected = sanitizeAvailablePrinters(bodyJson?.availablePrinters);
    const includeVirtual = Boolean(shop.include_virtual_printers);
    const selectableEntries = allDetected.filter(p => includeVirtual || !p.virtual);
    const selectableNames = selectableEntries.map(p => p.name);
    const defaultPrinter = String(bodyJson?.defaultPrinter || allDetected.find(p => p.default)?.name || "").trim();
    const computerName = String(bodyJson?.computerName || devDoc.data.device_name || "Windows PC").slice(0, 80);
    const agentVersion = String(bodyJson?.agentVersion || devDoc.data.agent_version || "2.0.0").slice(0, 32);
    const discoveryError = String(bodyJson?.discoveryError || "").slice(0, 240);

    let selectedPrinter = String(shop.printer || "").trim();
    const isPdfMode = selectedPrinter === SAVE_AS_PDF_PRINTER;
    const patch = {
      shop_id: shopId,
      agent_status: "connected",
      computer_name: computerName,
      agent_version: agentVersion,
      printer_mode: isPdfMode ? "save_as_pdf" : "physical_printer",
      pdf_output_dir: String(bodyJson?.pdfOutputDir || "").slice(0, 260),
      pdf_server_port: bodyJson?.pdfServerPort ? Number(bodyJson.pdfServerPort) : null,
      printers: selectableNames,
      available_printers: allDetected,
      default_printer: defaultPrinter || null
    };
    if (bodyJson?.markRefreshComplete) {
      patch.markRefreshComplete = true;
    }
    if (!selectedPrinter && defaultPrinter && (!allDetected.length || selectableNames.includes(defaultPrinter))) {
      selectedPrinter = defaultPrinter;
      patch.printer = selectedPrinter;
      patch.printer_auto_selected = true;
    }
    const match = selectedPrinter && !isPdfMode ? allDetected.find(p => p.name === selectedPrinter) : null;
    const isOnline = isPdfMode ? true : Boolean(match && match.online);
    patch.selected_printer = selectedPrinter || null;
    patch.printer_status = isPdfMode
      ? "online"
      : !selectedPrinter
        ? "unknown"
        : isOnline
          ? "online"
          : (match?.paused ? "paused" : "offline");
    patch.printerOnlineForTimestamp = Boolean(isOnline || (!selectedPrinter && allDetected.some(p => p.online)));

    if (isPdfMode) {
      patch.agent_error = null;
    } else if (discoveryError && !allDetected.length) {
      patch.agent_error = `Windows printer scan failed: ${discoveryError}`;
    } else if (!allDetected.length) {
      patch.agent_error = "No physical printers detected on this Windows PC. Connect a printer or select Save as PDF.";
    } else if (selectedPrinter && !isOnline) {
      patch.agent_error = `Printer offline – connect printer to continue. (${selectedPrinter}: ${match ? match.status : "not detected"})`;
    } else if (allDetected.length && !selectableEntries.length) {
      patch.agent_error = `Only virtual printers found (${allDetected.map(p => p.name).join(", ")}). Connect a physical printer or select Save as PDF.`;
    } else {
      patch.agent_error = null;
    }

    await firestore.updateShopPrinters(shopId, patch, authClaims.deviceId);
    const updatedShop = { ...shop, ...patch };
    return {
      status: 200,
      body: {
        ok: true,
        shop: toShopSafeSnapshot(updatedShop)
      }
    };
  }

  if (route === "poll-jobs") {
    const maxRetries = Math.max(1, Math.min(10, Number(bodyJson?.maxRetries || 3)));
    const [orders, pdfOrders, physicalOrders] = await Promise.all([
      firestore.queryPendingOrdersForShop(shopId),
      typeof firestore.queryPendingDestinationOrdersForShop === "function"
        ? firestore.queryPendingDestinationOrdersForShop(shopId, "pdf_status")
        : Promise.resolve([]),
      typeof firestore.queryPendingDestinationOrdersForShop === "function"
        ? firestore.queryPendingDestinationOrdersForShop(shopId, "physical_print_status")
        : Promise.resolve([])
    ]);
    const activeCandidates = [];
    const seen = new Set();
    for (const oDoc of orders || []) {
      const data = oDoc.data;
      if (data.shop_id !== shopId) continue;
      // An order with an explicit destination request is never also sent
      // through the legacy shop-default-printer path.
      if (data.pdf_status || data.physical_print_status) continue;
      if (data.print_status === "printing") {
        const lockUntilMs = data.print_lock_until ? new Date(data.print_lock_until).getTime() : 0;
        if (lockUntilMs <= nowMs) {
          await firestore.releaseStaleOrderLock(oDoc.id, oDoc.updateTime);
          data.print_status = "retry_pending";
        }
      }
      if (data.print_status === "failed") {
        const attempts = Number(data.print_attempts ?? data.retry_count ?? 0);
        if (attempts < maxRetries) {
          await firestore.promoteFailedOrderRetry(oDoc.id, oDoc.updateTime);
          data.print_status = "retry_pending";
        }
      }
      const elig = isOrderEligibleForPrint(data, shop, maxRetries);
      if (elig.ok) {
        activeCandidates.push({
          id: oDoc.id,
          token: data.token || "",
          status: data.status || "Received",
          print_status: data.print_status || "pending",
          payment: data.payment || "",
          payment_status: data.payment_status || "",
          retry_count: Number(data.print_attempts ?? data.retry_count ?? 0),
          files_count: Array.isArray(data.files) ? data.files.length : 0
        });
        seen.add(`${oDoc.id}:legacy`);
      }
    }
    for (const [destination, docs] of [["pdf", pdfOrders || []], ["physical", physicalOrders || []]]) {
      for (const oDoc of docs) {
        const data = oDoc.data;
        if (!data || data.shop_id !== shopId || seen.has(`${oDoc.id}:${destination}`)) continue;
        const statusField = destination === "pdf" ? "pdf_status" : "physical_print_status";
        if (data[statusField] === "printing") {
          const lockUntilMs = data.print_lock_until ? new Date(data.print_lock_until).getTime() : 0;
          if (lockUntilMs > nowMs) continue;
          await firestore.releaseStaleOrderLock(oDoc.id, oDoc.updateTime, destination);
          data[statusField] = "retry_pending";
          data.print_lock_id = null;
          data.print_lock_until = null;
          data.active_print_destination = null;
        }
        const elig = isDestinationOrderEligible(data, shop, destination, maxRetries);
        if (!elig.ok) continue;
        activeCandidates.push({
          id: oDoc.id,
          token: data.token || "",
          status: data.status || "Received",
          destination,
          printer: destination === "physical" ? String(data.physical_print_printer || "") : null,
          pdf_status: data.pdf_status || "",
          physical_print_status: data.physical_print_status || "",
          payment: data.payment || "",
          payment_status: data.payment_status || "",
          retry_count: Number(destination === "pdf" ? data.pdf_attempts || 0 : data.physical_print_attempts || 0),
          files_count: Array.isArray(data.files) ? data.files.length : 0
        });
        seen.add(`${oDoc.id}:${destination}`);
      }
    }
    return {
      status: 200,
      body: {
        ok: true,
        shop: toShopSafeSnapshot(shop),
        orders: activeCandidates
      }
    };
  }

  if (route === "test-print-result") {
    const ok = Boolean(bodyJson?.ok);
    const printer = String(bodyJson?.printer || shop.printer || "").slice(0, 200);
    const errorMsg = ok ? null : String(bodyJson?.error || "Test print failed.").slice(0, 400);
    await firestore.updateTestPrintResult(shopId, { ok, printer, error: errorMsg });
    await firestore.addPrintLog(shopId, {
      order_id: null,
      job_id: `test-${authClaims.deviceId}`,
      agent_instance: authClaims.deviceId,
      printer,
      status: ok ? "test_print_completed" : "test_print_failed",
      error: errorMsg
    });
    return { status: 200, body: { ok: true } };
  }

  if (route === "cleanup-expired") {
    const cutoffIso = new Date(nowMs - 24 * 3600 * 1000).toISOString();
    const expiredDocs = await firestore.queryExpiredCleanupOrders(shopId, cutoffIso);
    let cleanedOrders = 0;
    for (const oDoc of expiredDocs || []) {
      const order = oDoc.data;
      if (!order || order.shop_id !== shopId || order.files_deleted === true) continue;
      if (!isOrderSafeForGatewayCleanup(order)) continue;
      const files = Array.isArray(order.files) ? order.files : [];
      const toRemove = files.filter(f => f && !f.deleted && isShopOrderFilePath(f.path, shopId, oDoc.id)).map(f => f.path);
      const delRes = toRemove.length ? await storage.removeFiles(toRemove) : { deletedPaths: [], errors: [] };
      const delSet = new Set(delRes.deletedPaths || []);
      const updatedFiles = files.map(f => (f && f.path && delSet.has(f.path) ? { ...f, path: "", deleted: true } : f));
      const allDeleted = !(delRes.errors || []).length;
      await firestore.markOrderFilesDeleted(oDoc.id, {
        files: updatedFiles,
        allDeleted,
        reason: allDeleted ? "printed" : "cleanup_pending",
        error: (delRes.errors || []).join("; ").slice(0, 400) || null
      });
      cleanedOrders += 1;
    }
    return { status: 200, body: { ok: true, cleanedOrders } };
  }

  // Order-scoped device routes: ALWAYS enforce order.shop_id === token.shop_id
  const orderId = String(bodyJson?.orderId || "").trim();
  if (!UUID_RE.test(orderId)) {
    throw new HttpError(400, "Invalid order ID.", "invalid_order_id");
  }
  const orderDoc = await firestore.getOrder(orderId);
  if (!orderDoc?.exists) {
    throw new HttpError(404, "Order not found.", "order_not_found");
  }
  const order = orderDoc.data;
  if (order.shop_id !== shopId) {
    throw new HttpError(403, "Forbidden: this order belongs to a different shop.", "order_forbidden");
  }

  if (route === "acquire-lock") {
    const maxRetries = Math.max(1, Math.min(10, Number(bodyJson?.maxRetries || 3)));
    const destination = bodyJson?.destination === "pdf" || bodyJson?.destination === "physical"
      ? bodyJson.destination
      : "legacy";
    const elig = destination === "legacy"
      ? isOrderEligibleForPrint(order, shop, maxRetries)
      : isDestinationOrderEligible(order, shop, destination, maxRetries);
    if (!elig.ok) {
      return { status: 200, body: { ok: false, acquired: false, reason: elig.reason } };
    }
    const lockUntilMs = order.print_lock_until ? new Date(order.print_lock_until).getTime() : 0;
    if (order.print_lock_id && lockUntilMs > nowMs) {
      return { status: 200, body: { ok: false, acquired: false, reason: "order_job_already_running" } };
    }
    const completedJobIds = Array.isArray(order.completed_job_ids) ? order.completed_job_ids : [];
    if (destination === "legacy" && order.print_job_id && completedJobIds.includes(order.print_job_id)) {
      return { status: 200, body: { ok: false, acquired: false, reason: "duplicate_job_prevented" } };
    }

    const jobId = `job_${generateRandomToken(16, rngFn).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 22)}`;
    const leaseUntilIso = new Date(nowMs + MAX_JOB_LEASE_MS).toISOString();
    const selectedPrinter = destination === "pdf"
      ? SAVE_AS_PDF_PRINTER
      : destination === "physical"
        ? String(order.physical_print_printer || "").trim()
        : String(shop.printer || "").trim();
    const filesWithUrls = [];
    for (const f of Array.isArray(order.files) ? order.files : []) {
      const alreadyDone = destination === "pdf" ? f?.pdf_generated === true : f?.printed === true;
      if (!f || f.deleted || alreadyDone || !f.path) {
        filesWithUrls.push({ ...f, downloadUrl: "" });
        continue;
      }
      if (!isShopOrderFilePath(f.path, shopId, orderId)) {
        throw new HttpError(403, "Invalid storage file path for this shop order.", "invalid_storage_path");
      }
      const signedUrl = await storage.createSignedDownloadUrl(f.path, SIGNED_DOWNLOAD_EXPIRY_SECONDS);
      filesWithUrls.push({ ...f, downloadUrl: signedUrl });
    }

    await firestore.acquireOrderLock(orderId, orderDoc.updateTime, {
      status: destination === "pdf" || order.status === "Ready" || order.status === "Collected" ? order.status : "Printing",
      print_lock_id: authClaims.deviceId,
      print_lock_until: leaseUntilIso,
      print_job_id: jobId,
      print_printer: selectedPrinter || null,
      destination,
      printer: selectedPrinter || null
    });
    await firestore.addPrintLog(shopId, {
      order_id: orderId,
      job_id: jobId,
      agent_instance: authClaims.deviceId,
      printer: selectedPrinter,
      mode: destination === "pdf" || (destination === "legacy" && selectedPrinter === SAVE_AS_PDF_PRINTER)
        ? "save_as_pdf"
        : "physical_printer",
      status: "printing"
    });

    return {
      status: 200,
      body: {
        ok: true,
        acquired: true,
        shop: toShopSafeSnapshot(shop),
        order: {
          id: orderId,
          shop_id: shopId,
          token: order.token || "",
          status: order.status || "Received",
          total: Number(order.total || 0),
          print_job_id: jobId,
          destination,
          printer: selectedPrinter,
          files: filesWithUrls
        }
      }
    };
  }

  if (route === "file-printed") {
    const destination = bodyJson?.destination === "pdf" || bodyJson?.destination === "physical"
      ? bodyJson.destination
      : "legacy";
    const fileIndex = Number(bodyJson?.fileIndex);
    const jobId = String(bodyJson?.jobId || "").trim();
    const files = Array.isArray(order.files) ? order.files.map(f => ({ ...f })) : [];
    if (!Number.isInteger(fileIndex) || fileIndex < 0 || fileIndex >= files.length) {
      throw new HttpError(400, "Invalid file index.", "invalid_request");
    }
    if (!jobId || (order.print_job_id && order.print_job_id !== jobId)) {
      throw new HttpError(409, "Print job ID does not match active order lock.", "job_mismatch");
    }
    if (destination !== "legacy" && order.active_print_destination !== destination) {
      throw new HttpError(409, "Destination does not match the active order job.", "destination_mismatch");
    }
    if (destination !== "legacy" && order.payment_status !== "paid") {
      throw new HttpError(409, "Order payment is no longer eligible for printing.", "payment_not_confirmed");
    }
    const target = files[fileIndex];
    if (!target || target.deleted || !target.path) {
      throw new HttpError(409, "This order file is no longer available.", "file_unavailable");
    }
    if (destination === "pdf") {
      target.pdf_generated = true;
      target.pdf_job_id = jobId;
    } else {
      target.printed = true;
      target.print_job_id = jobId;
    }
    if (bodyJson?.verifiedPages !== undefined) target.verified_pages = Number(bodyJson.verifiedPages);
    if (bodyJson?.verifiedPrice !== undefined) target.verified_price = Number(bodyJson.verifiedPrice);
    if (bodyJson?.pdfMeta && typeof bodyJson.pdfMeta === "object") {
      target.pdf_generated = Boolean(bodyJson.pdfMeta.pdf_generated);
      if (bodyJson.pdfMeta.output_pdf_name) target.output_pdf_name = String(bodyJson.pdfMeta.output_pdf_name).slice(0, 160);
      if (bodyJson.pdfMeta.output_pdf_path) target.output_pdf_path = String(bodyJson.pdfMeta.output_pdf_path).slice(0, 260);
      if (bodyJson.pdfMeta.output_pdf_size !== undefined) target.output_pdf_size = Number(bodyJson.pdfMeta.output_pdf_size);
      if (bodyJson.pdfMeta.output_pdf_url) target.output_pdf_url = String(bodyJson.pdfMeta.output_pdf_url).slice(0, 400);
      if (bodyJson.pdfMeta.preserved_original_pdf !== undefined) target.preserved_original_pdf = Boolean(bodyJson.pdfMeta.preserved_original_pdf);
    }
    await firestore.updateOrderFiles(orderId, files);
    return { status: 200, body: { ok: true } };
  }

  if (route === "complete-job") {
    const destination = bodyJson?.destination === "pdf" || bodyJson?.destination === "physical"
      ? bodyJson.destination
      : "legacy";
    const jobId = String(bodyJson?.jobId || "").trim();
    if (!jobId || (order.print_job_id && order.print_job_id !== jobId)) {
      throw new HttpError(409, "Print job ID does not match active order lock.", "job_mismatch");
    }
    if (destination !== "legacy" && order.active_print_destination !== destination) {
      throw new HttpError(409, "Destination does not match the active order job.", "destination_mismatch");
    }
    if (destination !== "legacy" && order.payment_status !== "paid") {
      throw new HttpError(409, "Order payment is no longer eligible for printing.", "payment_not_confirmed");
    }
    const isPdfMode = destination === "pdf" || (destination === "legacy" && String(shop.printer || "") === SAVE_AS_PDF_PRINTER);
    const files = Array.isArray(order.files) ? order.files.map(f => ({ ...f })) : [];
    const completedFiles = files.filter(f => f && !f.deleted && f.path);
    const allDestinationFilesDone = completedFiles.length > 0 && completedFiles.every(f => isPdfMode ? f.pdf_generated === true : f.printed === true);
    if (!allDestinationFilesDone) {
      throw new HttpError(409, "The order still has files that have not completed this destination.", "job_files_incomplete");
    }
    const verifiedTotal = Number(bodyJson?.verifiedTotal ?? order.total ?? 0);
    const priceMismatch = Boolean(bodyJson?.priceMismatch);
    const pdfOutputDir = isPdfMode ? String(bodyJson?.pdfOutputDir || "").slice(0, 260) : null;
    const nextPdfStatus = destination === "pdf" ? "completed" : String(order.pdf_status || "");
    const nextPhysicalStatus = destination === "physical" ? "completed" : String(order.physical_print_status || "");
    const otherDestinationStatus = destination === "pdf"
      ? nextPhysicalStatus
      : destination === "physical"
        ? nextPdfStatus
        : "";
    const nextPrintStatus = ["pending", "retry_pending", "printing"].includes(otherDestinationStatus)
      ? "pending"
      : "completed";
    const bothDestinationsCompleted =
      destination !== "legacy" &&
      nextPdfStatus === "completed" &&
      nextPhysicalStatus === "completed";
    const shouldDeleteNow =
      destination === "legacy"
        ? nextPrintStatus === "completed"
        : bothDestinationsCompleted;

    await firestore.completeOrderJob(orderId, {
      status: order.status === "Ready" || order.status === "Collected" ? order.status : "Printing",
      isPdfMode,
      destination,
      printer: destination === "physical" ? String(order.physical_print_printer || "") : shop.printer,
      keepFiles: !shouldDeleteNow,
      nextPrintStatus,
      printed: order.printed === true,
      pdfOutputDir,
      verifiedTotal,
      priceMismatch,
      jobId
    });
    await firestore.addPrintLog(shopId, {
      order_id: orderId,
      job_id: jobId,
      agent_instance: authClaims.deviceId,
      printer: destination === "physical" ? String(order.physical_print_printer || "") : (shop.printer || null),
      mode: isPdfMode ? "save_as_pdf" : "physical_printer",
      status: "completed",
      verified_total: verifiedTotal
    });

    // Keep source files while a sibling destination is active/pending/failed,
    // or when only one destination was requested so the owner can still run the other.
    // Delete immediately once legacy printing completes OR both requested destinations succeed.
    let filesDeleted = false;
    if (!shouldDeleteNow) {
      filesDeleted = false;
    } else {
      const toRemove = files.filter(f => f && !f.deleted && isShopOrderFilePath(f.path, shopId, orderId)).map(f => f.path);
      const delRes = toRemove.length ? await storage.removeFiles(toRemove) : { deletedPaths: [], errors: [] };
      const delSet = new Set(delRes.deletedPaths || []);
      const updatedFiles = files.map(f => (f && f.path && delSet.has(f.path) ? { ...f, path: "", deleted: true } : f));
      const allDeleted = !(delRes.errors || []).length;
      filesDeleted = allDeleted;
      await firestore.markOrderFilesDeleted(orderId, {
        files: updatedFiles,
        allDeleted,
        reason: allDeleted ? "printed" : "cleanup_pending",
        error: (delRes.errors || []).join("; ").slice(0, 400) || null
      });
    }

    return { status: 200, body: { ok: true, filesDeleted } };
  }

  if (route === "fail-job") {
    const keepPending = Boolean(bodyJson?.keepPending);
    const errMsg = String(bodyJson?.error || "Printing failed.").slice(0, 400);
    const destination = bodyJson?.destination === "pdf" || bodyJson?.destination === "physical"
      ? bodyJson.destination
      : "legacy";
    if (destination !== "legacy" && order.active_print_destination !== destination) {
      throw new HttpError(409, "Destination does not match the active order job.", "destination_mismatch");
    }
    if (keepPending) {
      if (destination === "legacy") await firestore.resetOrderPendingOffline(orderId, errMsg);
      else await firestore.resetDestinationPendingOffline(orderId, destination, errMsg);
      return { status: 200, body: { ok: true, printStatus: "pending", destination } };
    }
    const maxRetries = Math.max(1, Math.min(10, Number(bodyJson?.maxRetries || 3)));
    const attempts = destination === "pdf"
      ? Number(order.pdf_attempts || 0)
      : destination === "physical"
        ? Number(order.physical_print_attempts || 0)
        : Number(order.print_attempts ?? order.retry_count ?? 0);
    const nextRetries = attempts + 1;
    const formattedErr = nextRetries >= maxRetries
      ? `Printing failed after ${nextRetries} attempts: ${errMsg}`
      : `Failed (attempt ${nextRetries}/${maxRetries}): ${errMsg}`;
    if (destination === "legacy") {
      await firestore.markOrderPrintFailed(orderId, { nextRetries, errorText: formattedErr });
    } else {
      const otherStatus = destination === "pdf"
        ? String(order.physical_print_status || "")
        : String(order.pdf_status || "");
      const nextPrintStatus = ["pending", "retry_pending", "printing"].includes(otherStatus) ? "pending" : "failed";
      await firestore.markDestinationPrintFailed(orderId, destination, { nextRetries, errorText: formattedErr, nextPrintStatus });
    }
    await firestore.addPrintLog(shopId, {
      order_id: orderId,
      job_id: order.print_job_id || null,
      agent_instance: authClaims.deviceId,
      printer: destination === "physical" ? String(order.physical_print_printer || "") : (shop.printer || null),
      status: "failed",
      attempt: nextRetries,
      error: errMsg
    });
    return { status: 200, body: { ok: true, printStatus: "failed", destination, attempts: nextRetries } };
  }

  throw new HttpError(404, "Endpoint not found.", "not_found");
}
