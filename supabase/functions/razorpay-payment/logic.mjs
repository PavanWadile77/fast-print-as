export const MIN_AMOUNT_PAISE = 100;
export const RATE_LIMIT_WINDOW_MS = 60 * 1000;
export const RATE_LIMIT_MAX_REQUESTS = 30;
export const DAY_MS = 86400 * 1000;

export const SUBSCRIPTION_PLANS = Object.freeze({
  weekly: { id: "weekly", label: "Weekly", amountInr: 49, amountPaise: 4900, days: 7 },
  monthly: { id: "monthly", label: "Monthly", amountInr: 149, amountPaise: 14900, days: 28 },
  yearly: { id: "yearly", label: "Yearly", amountInr: 999, amountPaise: 99900, days: 365 }
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class HttpError extends Error {
  constructor(status, message, code = "error") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function round2(n) {
  return Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
}

export function createRateLimiter({ windowMs = RATE_LIMIT_WINDOW_MS, max = RATE_LIMIT_MAX_REQUESTS } = {}) {
  const hits = new Map();
  return function checkLimit(key, nowMs = Date.now()) {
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
    if (entry.count >= max) return false;
    entry.count += 1;
    return true;
  };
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

function toHex(buf) {
  return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, "0")).join("");
}

export function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function computeHmacSha256Hex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return toHex(sig);
}

export async function verifyRazorpaySignature({ orderId, paymentId, signature, keySecret }) {
  if (!orderId || !paymentId || !signature || !keySecret) return false;
  const expected = await computeHmacSha256Hex(keySecret, `${orderId}|${paymentId}`);
  return constantTimeEqual(expected, String(signature).trim().toLowerCase());
}

export function decodeFirestoreValue(val) {
  if (!val || typeof val !== "object") return null;
  if ("nullValue" in val) return null;
  if ("booleanValue" in val) return Boolean(val.booleanValue);
  if ("integerValue" in val) return Number(val.integerValue);
  if ("doubleValue" in val) return Number(val.doubleValue);
  if ("stringValue" in val) return String(val.stringValue);
  if ("timestampValue" in val) return String(val.timestampValue);
  if ("arrayValue" in val) {
    const arr = Array.isArray(val.arrayValue?.values) ? val.arrayValue.values : [];
    return arr.map(decodeFirestoreValue);
  }
  if ("mapValue" in val) {
    const fields = val.mapValue?.fields || {};
    const out = {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = decodeFirestoreValue(v);
    }
    return out;
  }
  return null;
}

export function decodeFirestoreDocument(docJson) {
  const fields = docJson?.fields || {};
  const out = {};
  for (const [k, v] of Object.entries(fields)) {
    out[k] = decodeFirestoreValue(v);
  }
  return out;
}

export function assertLiveModeCredentials(keyId, keySecret, mode) {
  const cleanMode = String(mode || "").trim().toLowerCase();
  if (!cleanMode) {
    throw new HttpError(500, "RAZORPAY_MODE is not configured. Set RAZORPAY_MODE=live.", "razorpay_mode_invalid");
  }
  if (cleanMode !== "live") {
    throw new HttpError(500, "Only Razorpay Live Mode (RAZORPAY_MODE=live) is permitted.", "test_mode_blocked");
  }
  const cleanKeyId = String(keyId || "").trim();
  const cleanSecret = String(keySecret || "").trim();
  if (!cleanKeyId || !cleanSecret) {
    throw new HttpError(500, "Razorpay live credentials are not configured.", "razorpay_not_configured");
  }
  if (cleanKeyId.startsWith("rzp_test_")) {
    throw new HttpError(500, "Test Mode Razorpay credentials (rzp_test_*) are not permitted in Live Mode.", "test_mode_blocked");
  }
  if (!cleanKeyId.startsWith("rzp_live_")) {
    throw new HttpError(500, "Invalid Razorpay Live Key ID. Expected credentials starting with rzp_live_.", "invalid_razorpay_key");
  }
  if (cleanSecret.startsWith("rzp_live_") || cleanSecret.startsWith("rzp_test_")) {
    throw new HttpError(500, "Invalid RAZORPAY_KEY_SECRET format (looks like a Key ID).", "razorpay_key_mismatch");
  }
}

export function assertShopIsActive(shop, nowMs = Date.now()) {
  if (!shop || shop.plan_active !== true || shop.account_status !== "active") {
    throw new HttpError(403, "This shop is not accepting online payments right now.", "shop_inactive");
  }
  const expiresAt = shop.plan_expires_at ? new Date(shop.plan_expires_at) : null;
  if (!expiresAt || Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= nowMs) {
    throw new HttpError(403, "This shop's subscription has expired.", "shop_expired");
  }
}

export function hasExplicitDoubleRates(rates) {
  return Boolean(
    rates &&
    rates.bw_double !== undefined &&
    rates.bw_double !== null &&
    rates.bw_double !== "" &&
    rates.color_double !== undefined &&
    rates.color_double !== null &&
    rates.color_double !== "" &&
    Number.isFinite(Number(rates.bw_double)) &&
    Number.isFinite(Number(rates.color_double))
  );
}

export function parsePageRangeCount(rawText, maxPages) {
  const max = Math.max(1, Number(maxPages || 1));
  const raw = String(rawText || "").trim();
  if (!raw) return max;
  const seen = new Set();
  for (const part of raw.split(",").map(s => s.trim())) {
    if (!part) throw new HttpError(400, "Invalid page range in order.", "invalid_page_range");
    const rm = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (rm) {
      const a = parseInt(rm[1], 10);
      const b = parseInt(rm[2], 10);
      if (a < 1 || b < a || b > max) {
        throw new HttpError(400, "Invalid page range bounds in order.", "invalid_page_range");
      }
      for (let p = a; p <= b; p++) seen.add(p);
      continue;
    }
    const sm = part.match(/^(\d+)$/);
    if (sm) {
      const p = parseInt(sm[1], 10);
      if (p < 1 || p > max) {
        throw new HttpError(400, "Invalid page number in order.", "invalid_page_range");
      }
      seen.add(p);
      continue;
    }
    throw new HttpError(400, "Invalid page range syntax in order.", "invalid_page_range");
  }
  return seen.size || max;
}

export function calculateOrderItemTotalInr(f, rates) {
  const pageCount = Math.max(1, Number(f?.page_count || f?.billable_pages || 1));
  const billablePages = parsePageRangeCount(f?.pages, pageCount);
  if (f?.billable_pages !== undefined && Number(f.billable_pages) !== billablePages) {
    throw new HttpError(400, "Order billable page count does not match page range.", "price_mismatch");
  }
  const copies = Math.max(1, Number(f?.copies || 1));
  const r = rates || {};
  const isColor = f?.color === "Color";
  const singleRate = isColor ? Number(r.color ?? 0) : Number(r.bw ?? 0);
  let perCopyPrint = 0;
  if (f?.sides === "Double") {
    if (hasExplicitDoubleRates(r)) {
      const doubleRate = isColor ? Number(r.color_double ?? 0) : Number(r.bw_double ?? 0);
      perCopyPrint = Math.floor(billablePages / 2) * doubleRate + (billablePages % 2) * singleRate;
    } else {
      perCopyPrint = billablePages * singleRate * 0.85;
    }
  } else {
    perCopyPrint = billablePages * singleRate;
  }
  const bindRate = f?.binding === "Spiral" ? Number(r.spiral ?? 0) : f?.binding === "Staple" ? Number(r.staple ?? 0) : 0;
  const expRate = f?.urgency === "Express" ? Number(r.express ?? 0) : 0;
  return round2((perCopyPrint + bindRate) * copies + expRate);
}

export function recalculateOrderTotalInr(order, rates) {
  const files = Array.isArray(order?.files) ? order.files : [];
  if (!files.length || !rates) return 0;
  let sum = 0;
  for (const f of files) {
    sum = round2(sum + calculateOrderItemTotalInr(f, rates));
  }
  return sum;
}

export function getAuthoritativeOrderPaise(order, shopRates = null) {
  const verified = Number(order?.verified_total);
  if (Number.isFinite(verified) && verified > 0) {
    return Math.round(verified * 100);
  }
  if (Array.isArray(order?.files) && order.files.length > 0 && shopRates) {
    const recalculated = recalculateOrderTotalInr(order, shopRates);
    const clientTotal = Number(order?.total);
    if (Number.isFinite(clientTotal) && Math.abs(recalculated - clientTotal) > 0.05) {
      throw new HttpError(400, "Order total does not match shop print pricing.", "price_mismatch");
    }
    if (!Number.isFinite(recalculated) || recalculated <= 0) return 0;
    return Math.round(recalculated * 100);
  }
  const rawTotal = Number(order?.total);
  if (!Number.isFinite(rawTotal) || rawTotal <= 0) return 0;
  return Math.round(rawTotal * 100);
}

export function resolveRoute(pathname = "", bodyJson = null) {
  const clean = String(pathname || "").replace(/\/+$/, "");
  if (clean.endsWith("/verify-config")) return "verify-config";
  if (clean.endsWith("/webhook")) return "webhook";
  if (clean.endsWith("/refund-payment")) return "refund-payment";
  if (clean.endsWith("/create-subscription-order")) return "create-subscription-order";
  if (clean.endsWith("/verify-subscription-payment")) return "verify-subscription-payment";
  if (clean.endsWith("/create-order")) return "create-order";
  if (clean.endsWith("/verify-payment")) return "verify-payment";
  const action = String(bodyJson?.action || "").trim();
  if (
    action === "verify-config" ||
    action === "webhook" ||
    action === "refund-payment" ||
    action === "create-order" ||
    action === "verify-payment" ||
    action === "create-subscription-order" ||
    action === "verify-subscription-payment"
  ) {
    return action;
  }
  return "";
}

export function getSubscriptionPlanSpec(planId) {
  const key = String(planId || "").trim().toLowerCase();
  return SUBSCRIPTION_PLANS[key] || null;
}

export function calculateSubscriptionWindow({ existingExpiresAt, existingStartedAt, planDays, nowMs = Date.now() }) {
  const days = Number(planDays);
  if (!Number.isFinite(days) || days <= 0) {
    throw new HttpError(400, "Invalid subscription plan validity days.", "invalid_plan");
  }
  const existingExpDate = existingExpiresAt ? new Date(existingExpiresAt) : null;
  const existingExpMs = existingExpDate && !Number.isNaN(existingExpDate.getTime()) ? existingExpDate.getTime() : 0;
  const isEarlyRenewal = existingExpMs > nowMs;
  const baseMs = isEarlyRenewal ? existingExpMs : nowMs;
  const newExpiresMs = baseMs + days * DAY_MS;

  const existingStartDate = existingStartedAt ? new Date(existingStartedAt) : null;
  const existingStartMs = existingStartDate && !Number.isNaN(existingStartDate.getTime()) ? existingStartDate.getTime() : 0;
  const startedMs = isEarlyRenewal && existingStartMs > 0 ? existingStartMs : nowMs;

  return {
    isEarlyRenewal,
    startedAtMs: startedMs,
    startedAtIso: new Date(startedMs).toISOString(),
    periodStartedAtIso: new Date(baseMs).toISOString(),
    previousExpiresAtIso: existingExpMs > 0 ? new Date(existingExpMs).toISOString() : null,
    expiresAtMs: newExpiresMs,
    expiresAtIso: new Date(newExpiresMs).toISOString(),
    remainingDays: Math.max(0, Math.ceil((newExpiresMs - nowMs) / DAY_MS))
  };
}

function extractFirebaseToken(headers) {
  const xTok = String(headers.get("x-firebase-token") || "").trim();
  if (xTok) return xTok;
  const auth = headers.get("authorization") || "";
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : "";
}

export async function handleRazorpayRequest({
  method,
  pathname,
  headers,
  bodyJson,
  rawBody = "",
  clientIp = "unknown",
  nowMs = Date.now(),
  config,
  firestore,
  razorpayApi,
  verifyFirebaseToken,
  rateLimiter
}) {
  if (method !== "POST") {
    throw new HttpError(405, "Method not allowed.", "method_not_allowed");
  }

  const route = resolveRoute(pathname, bodyJson);
  if (!route) {
    throw new HttpError(
      404,
      "Endpoint not found. Use /create-order, /verify-payment, /refund-payment, /create-subscription-order, /verify-subscription-payment, /verify-config, or /webhook.",
      "not_found"
    );
  }

  assertLiveModeCredentials(config.razorpayKeyId, config.razorpayKeySecret, config.razorpayMode);

  if (rateLimiter && !rateLimiter(`rzp:${route}:${clientIp}`, nowMs)) {
    throw new HttpError(429, "Too many payment requests. Please wait a moment and try again.", "rate_limited");
  }

  if (route === "webhook") {
    const webhookSecret = String(config.razorpayWebhookSecret || "").trim();
    if (!webhookSecret) {
      throw new HttpError(500, "Razorpay webhook secret is not configured.", "webhook_not_configured");
    }
    const sigHeader = String(headers.get("x-razorpay-signature") || "").trim().toLowerCase();
    const payloadString = rawBody || JSON.stringify(bodyJson || {});
    if (!sigHeader) {
      throw new HttpError(400, "Missing x-razorpay-signature header.", "invalid_signature");
    }
    const expectedSig = await computeHmacSha256Hex(webhookSecret, payloadString);
    if (!constantTimeEqual(expectedSig, sigHeader)) {
      throw new HttpError(400, "Invalid Razorpay webhook signature.", "invalid_signature");
    }
    const event = String(bodyJson?.event || "");
    if (event !== "payment.captured") {
      return { status: 200, body: { ok: true, ignored: true, event } };
    }
    const payEntity = bodyJson?.payload?.payment?.entity;
    const payId = String(payEntity?.id || "").trim();
    if (!payId) {
      throw new HttpError(400, "Missing payment ID in webhook payload.", "invalid_request");
    }
    const payment = await razorpayApi.fetchPayment(payId);
    if (!payment || payment.id !== payId || payment.status !== "captured" || String(payment.currency || "").toUpperCase() !== "INR") {
      throw new HttpError(400, "Webhook payment is not captured in INR.", "payment_not_captured");
    }
    const notes = payment.notes || {};
    if (notes.type === "subscription" && notes.fastprint_shop_id) {
      const shopId = String(notes.fastprint_shop_id).trim();
      const planSpec = getSubscriptionPlanSpec(notes.plan);
      if (!planSpec) throw new HttpError(400, "Invalid subscription plan in webhook notes.", "invalid_plan");
      if (Number(payment.amount) !== planSpec.amountPaise) {
        throw new HttpError(400, "Webhook subscription amount mismatch.", "amount_mismatch");
      }
      const existingPayDoc = firestore.getSubscriptionPayment ? await firestore.getSubscriptionPayment(payId) : null;
      if (existingPayDoc?.exists) {
        return { status: 200, body: { ok: true, alreadyActivated: true, type: "subscription", shopId, razorpayPaymentId: payId } };
      }
      const shopDoc = await firestore.getShop(shopId);
      if (!shopDoc?.exists) throw new HttpError(404, "Shop not found for webhook.", "shop_not_found");
      const shop = shopDoc.data;
      if (shop.razorpay_payment_id === payId && shop.payment_status === "paid") {
        return { status: 200, body: { ok: true, alreadyActivated: true, type: "subscription", shopId, razorpayPaymentId: payId } };
      }
      const windowSpec = calculateSubscriptionWindow({
        existingExpiresAt: shop.plan_expires_at,
        existingStartedAt: shop.subscription_started_at || shop.created_at,
        planDays: planSpec.days,
        nowMs
      });
      await firestore.activateShopSubscription(shopId, shopDoc.updateTime, {
        plan: planSpec.id,
        planLabel: planSpec.label,
        days: planSpec.days,
        amountInr: planSpec.amountInr,
        razorpayOrderId: String(payment.order_id || ""),
        razorpayPaymentId: payId,
        subscriptionStartedAtIso: windowSpec.startedAtIso,
        periodStartedAtIso: windowSpec.periodStartedAtIso,
        previousExpiresAtIso: windowSpec.previousExpiresAtIso,
        planExpiresAtIso: windowSpec.expiresAtIso,
        isEarlyRenewal: windowSpec.isEarlyRenewal
      });
      return { status: 200, body: { ok: true, alreadyActivated: false, type: "subscription", shopId, razorpayPaymentId: payId } };
    }
    const orderId = String(notes.fastprint_order_id || "").trim();
    if (!UUID_RE.test(orderId)) {
      return { status: 200, body: { ok: true, ignored: true, reason: "no_fastprint_order_id" } };
    }
    const orderDoc = await firestore.getOrder(orderId);
    if (!orderDoc?.exists) throw new HttpError(404, "Order not found for webhook.", "order_not_found");
    const order = orderDoc.data;
    if (order.payment_status === "paid") {
      return { status: 200, body: { ok: true, alreadyPaid: true, type: "order", orderId, razorpayPaymentId: payId } };
    }
    if (order.razorpay_order_id && order.razorpay_order_id !== payment.order_id) {
      throw new HttpError(400, "Webhook payment order ID mismatch.", "payment_order_mismatch");
    }
    const shopDoc = await firestore.getPublicShop(order.shop_id);
    const expectedPaise = getAuthoritativeOrderPaise(order, shopDoc?.data?.rates || null);
    if (Number(payment.amount) !== expectedPaise) {
      throw new HttpError(400, "Webhook payment amount mismatch.", "amount_mismatch");
    }
    await firestore.markOrderPaid(orderId, orderDoc.updateTime, {
      paymentMethod: "razorpay",
      collectedAmount: round2(expectedPaise / 100),
      paymentRef: payId,
      razorpayOrderId: String(payment.order_id || ""),
      razorpayPaymentId: payId
    });
    return { status: 200, body: { ok: true, alreadyPaid: false, type: "order", orderId, razorpayPaymentId: payId } };
  }

  const firebaseToken = extractFirebaseToken(headers);
  if (!firebaseToken) {
    throw new HttpError(401, "Missing Firebase ID token.", "unauthenticated");
  }
  const authUser = await verifyFirebaseToken(firebaseToken);
  if (!authUser?.uid) {
    throw new HttpError(401, "Invalid Firebase user.", "invalid_firebase_token");
  }

  if (route === "verify-config") {
    const shopDoc = firestore.getShop ? await firestore.getShop(authUser.uid) : { exists: false };
    const rzpConn = razorpayApi?.verifyConnection ? await razorpayApi.verifyConnection() : { connected: true };
    return {
      status: 200,
      body: {
        ok: true,
        mode: "live",
        keyMode: "rzp_live",
        razorpayConnected: Boolean(rzpConn?.connected ?? true),
        firestoreConnected: true,
        shopFound: Boolean(shopDoc?.exists)
      }
    };
  }

  if (route === "create-subscription-order") {
    const planSpec = getSubscriptionPlanSpec(bodyJson?.plan);
    if (!planSpec) {
      throw new HttpError(400, "Invalid subscription plan. Select weekly, monthly, or yearly.", "invalid_plan");
    }
    const shopDoc = await firestore.getShop(authUser.uid);
    if (!shopDoc || !shopDoc.exists) {
      throw new HttpError(404, "Shop profile not found for this owner.", "shop_not_found");
    }
    const shop = shopDoc.data;
    if (shop.owner_uid && shop.owner_uid !== authUser.uid) {
      throw new HttpError(403, "You do not have permission to purchase a subscription for this shop.", "shop_forbidden");
    }
    if (shop.account_status === "suspended") {
      throw new HttpError(403, "This shop account is suspended. Contact support before renewing.", "shop_suspended");
    }

    const receipt = `sub_${authUser.uid.replace(/[^a-zA-Z0-9]/g, "").slice(0, 14)}_${planSpec.id}_${nowMs.toString(36)}`.slice(0, 40);
    const rzpOrder = await razorpayApi.createOrder({
      amount: planSpec.amountPaise,
      currency: "INR",
      receipt,
      notes: {
        type: "subscription",
        fastprint_shop_id: authUser.uid,
        plan: planSpec.id,
        days: String(planSpec.days)
      }
    });
    if (!rzpOrder?.id) {
      throw new HttpError(502, "Razorpay did not return a subscription order ID.", "razorpay_error");
    }

    await firestore.setShopSubscriptionOrder(authUser.uid, shopDoc.updateTime, {
      plan: planSpec.id,
      razorpayOrderId: rzpOrder.id
    });

    return {
      status: 200,
      body: {
        shopId: authUser.uid,
        plan: planSpec.id,
        planLabel: planSpec.label,
        days: planSpec.days,
        amount: Number(rzpOrder.amount ?? planSpec.amountPaise),
        amountInr: planSpec.amountInr,
        currency: "INR",
        razorpayOrderId: rzpOrder.id,
        keyId: config.razorpayKeyId,
        shopName: shop.shop_name || "Fast Print",
        ownerEmail: authUser.email || shop.owner_email || "",
        ownerPhone: shop.phone || ""
      }
    };
  }

  if (route === "verify-subscription-payment") {
    const razorpayOrderId = String(bodyJson?.razorpay_order_id || "").trim();
    const razorpayPaymentId = String(bodyJson?.razorpay_payment_id || "").trim();
    const razorpaySignature = String(bodyJson?.razorpay_signature || "").trim();

    if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
      throw new HttpError(400, "Missing Razorpay subscription verification fields.", "invalid_request");
    }

    const shopDoc = await firestore.getShop(authUser.uid);
    if (!shopDoc || !shopDoc.exists) {
      throw new HttpError(404, "Shop profile not found.", "shop_not_found");
    }
    const shop = shopDoc.data;
    if (shop.owner_uid && shop.owner_uid !== authUser.uid) {
      throw new HttpError(403, "You do not have permission to activate this shop's subscription.", "shop_forbidden");
    }

    // Idempotent duplicate check (prevents duplicate activation from repeated callbacks or webhooks)
    const existingPayDoc = firestore.getSubscriptionPayment
      ? await firestore.getSubscriptionPayment(razorpayPaymentId)
      : null;
    if (existingPayDoc?.exists) {
      const existingPay = existingPayDoc.data;
      if (existingPay.shop_id !== authUser.uid) {
        throw new HttpError(403, "This payment belongs to a different shop.", "payment_forbidden");
      }
      if (existingPay.razorpay_order_id && existingPay.razorpay_order_id !== razorpayOrderId) {
        throw new HttpError(409, "Payment ID was already verified against a different order.", "already_activated");
      }
      const existingExpMs = existingPay.plan_expires_at ? new Date(existingPay.plan_expires_at).getTime() : 0;
      return {
        status: 200,
        body: {
          ok: true,
          alreadyActivated: true,
          shopId: authUser.uid,
          plan: existingPay.plan,
          planLabel: existingPay.plan_label || getSubscriptionPlanSpec(existingPay.plan)?.label || existingPay.plan,
          days: Number(existingPay.validity_days || 0),
          paymentStatus: "paid",
          paymentAmount: Number(existingPay.payment_amount || 0),
          paymentMethod: existingPay.payment_method || "razorpay",
          subscriptionStatus: "active",
          subscriptionStartedAt: existingPay.subscription_started_at || null,
          planExpiresAt: existingPay.plan_expires_at || null,
          remainingDays: existingExpMs > nowMs ? Math.ceil((existingExpMs - nowMs) / DAY_MS) : 0,
          razorpayOrderId,
          razorpayPaymentId
        }
      };
    }

    if (shop.razorpay_payment_id === razorpayPaymentId && shop.payment_status === "paid" && shop.razorpay_order_id === razorpayOrderId) {
      const expMs = shop.plan_expires_at ? new Date(shop.plan_expires_at).getTime() : 0;
      const spec = getSubscriptionPlanSpec(shop.plan);
      return {
        status: 200,
        body: {
          ok: true,
          alreadyActivated: true,
          shopId: authUser.uid,
          plan: shop.plan,
          planLabel: spec?.label || shop.plan,
          days: spec?.days || 0,
          paymentStatus: "paid",
          paymentAmount: Number(shop.payment_amount || spec?.amountInr || 0),
          paymentMethod: shop.payment_method || "razorpay",
          subscriptionStatus: shop.subscription_status || "active",
          subscriptionStartedAt: shop.subscription_started_at || null,
          planExpiresAt: shop.plan_expires_at || null,
          remainingDays: expMs > nowMs ? Math.ceil((expMs - nowMs) / DAY_MS) : 0,
          razorpayOrderId,
          razorpayPaymentId
        }
      };
    }

    if (!shop.pending_subscription_order_id || shop.pending_subscription_order_id !== razorpayOrderId) {
      throw new HttpError(400, "Razorpay order ID does not match this shop's pending subscription checkout.", "order_mismatch");
    }

    const planSpec = getSubscriptionPlanSpec(shop.pending_subscription_plan);
    if (!planSpec) {
      throw new HttpError(400, "Pending subscription plan is missing or invalid.", "invalid_plan");
    }
    if (bodyJson?.plan && String(bodyJson.plan).trim().toLowerCase() !== planSpec.id) {
      throw new HttpError(400, "Subscription plan does not match the created Razorpay order.", "plan_mismatch");
    }

    const sigValid = await verifyRazorpaySignature({
      orderId: razorpayOrderId,
      paymentId: razorpayPaymentId,
      signature: razorpaySignature,
      keySecret: config.razorpayKeySecret
    });
    if (!sigValid) {
      throw new HttpError(400, "Invalid Razorpay payment signature.", "invalid_signature");
    }

    const payment = await razorpayApi.fetchPayment(razorpayPaymentId);
    if (!payment || payment.id !== razorpayPaymentId) {
      throw new HttpError(502, "Unable to fetch payment details from Razorpay.", "razorpay_lookup_failed");
    }
    if (payment.order_id !== razorpayOrderId) {
      throw new HttpError(400, "Payment does not belong to the expected Razorpay order.", "payment_order_mismatch");
    }
    if (String(payment.currency || "").toUpperCase() !== "INR") {
      throw new HttpError(400, "Payment currency must be INR.", "currency_mismatch");
    }
    if (Number(payment.amount) !== planSpec.amountPaise) {
      throw new HttpError(400, "Paid amount does not match subscription plan price.", "amount_mismatch");
    }
    if (payment.status !== "captured") {
      throw new HttpError(400, `Payment status is "${payment.status || "unknown"}", expected "captured".`, "payment_not_captured");
    }

    const windowSpec = calculateSubscriptionWindow({
      existingExpiresAt: shop.plan_expires_at,
      existingStartedAt: shop.subscription_started_at || shop.created_at,
      planDays: planSpec.days,
      nowMs
    });

    await firestore.activateShopSubscription(authUser.uid, shopDoc.updateTime, {
      plan: planSpec.id,
      planLabel: planSpec.label,
      days: planSpec.days,
      amountInr: planSpec.amountInr,
      razorpayOrderId,
      razorpayPaymentId,
      subscriptionStartedAtIso: windowSpec.startedAtIso,
      periodStartedAtIso: windowSpec.periodStartedAtIso,
      previousExpiresAtIso: windowSpec.previousExpiresAtIso,
      planExpiresAtIso: windowSpec.expiresAtIso,
      isEarlyRenewal: windowSpec.isEarlyRenewal
    });

    return {
      status: 200,
      body: {
        ok: true,
        alreadyActivated: false,
        shopId: authUser.uid,
        plan: planSpec.id,
        planLabel: planSpec.label,
        days: planSpec.days,
        isRenewal: windowSpec.isEarlyRenewal,
        paymentStatus: "paid",
        paymentAmount: planSpec.amountInr,
        paymentMethod: "razorpay",
        subscriptionStatus: "active",
        subscriptionStartedAt: windowSpec.startedAtIso,
        planExpiresAt: windowSpec.expiresAtIso,
        remainingDays: windowSpec.remainingDays,
        razorpayOrderId,
        razorpayPaymentId
      }
    };
  }

  const orderId = String(bodyJson?.orderId || "").trim();
  if (!UUID_RE.test(orderId)) {
    throw new HttpError(400, "Invalid order ID.", "invalid_order_id");
  }

  const orderDoc = await firestore.getOrder(orderId);
  if (!orderDoc || !orderDoc.exists) {
    throw new HttpError(404, "Order not found.", "order_not_found");
  }
  const order = orderDoc.data;

  if (route === "refund-payment") {
    if (order.shop_id !== authUser.uid) {
      throw new HttpError(403, "Only the shop owner can refund a Razorpay payment.", "order_forbidden");
    }
    if (order.payment !== "Razorpay" && order.payment_method !== "razorpay") {
      throw new HttpError(400, "Only Razorpay orders use gateway refund verification.", "invalid_payment_method");
    }
    if (order.payment_status === "refunded") {
      throw new HttpError(409, "Order is already refunded.", "already_refunded");
    }
    if (order.payment_status !== "paid" || !order.razorpay_payment_id) {
      throw new HttpError(400, "Order has no verified paid Razorpay transaction to refund.", "not_paid");
    }
    const amountPaise = Math.round(Number(order.collected_amount || 0) * 100);
    if (!Number.isInteger(amountPaise) || amountPaise < MIN_AMOUNT_PAISE) {
      throw new HttpError(400, "Invalid collected amount for Razorpay refund.", "amount_below_minimum");
    }
    const refundRes = razorpayApi?.refundPayment
      ? await razorpayApi.refundPayment(order.razorpay_payment_id, amountPaise)
      : null;
    if (!refundRes?.id) {
      throw new HttpError(502, "Razorpay did not return a refund ID.", "razorpay_refund_failed");
    }
    const refundedAmount = round2(Number(refundRes.amount ?? amountPaise) / 100);
    await firestore.markOrderRefunded(orderId, orderDoc.updateTime, {
      refundedAmount,
      razorpayRefundId: refundRes.id
    });
    return {
      status: 200,
      body: {
        ok: true,
        orderId,
        paymentStatus: "refunded",
        refundedAmount,
        razorpayRefundId: refundRes.id
      }
    };
  }

  if (!order.customer_uid || order.customer_uid !== authUser.uid) {
    throw new HttpError(403, "You do not have permission to access payment for this order.", "order_forbidden");
  }

  if (route === "create-order") {
    if (order.payment_status === "paid") {
      throw new HttpError(409, "Order has already been paid.", "already_paid");
    }
    if (order.payment_status === "cancelled" || order.payment_status === "refunded") {
      throw new HttpError(400, "This order is cancelled or refunded and cannot be paid.", "order_not_payable");
    }

    const shopDoc = await firestore.getPublicShop(order.shop_id);
    if (!shopDoc || !shopDoc.exists) {
      throw new HttpError(404, "Shop not found.", "shop_not_found");
    }
    assertShopIsActive(shopDoc.data, nowMs);

    const amountPaise = getAuthoritativeOrderPaise(order, shopDoc.data.rates || null);
    if (!Number.isInteger(amountPaise) || amountPaise < MIN_AMOUNT_PAISE) {
      throw new HttpError(400, "Minimum online payment amount is ₹1.00 (100 paise).", "amount_below_minimum");
    }

    const receipt = `fp_${orderId.replace(/-/g, "").slice(0, 24)}_${nowMs.toString(36)}`.slice(0, 40);
    const rzpOrder = await razorpayApi.createOrder({
      amount: amountPaise,
      currency: "INR",
      receipt,
      notes: {
        fastprint_order_id: orderId,
        shop_id: String(order.shop_id || ""),
        customer_uid: authUser.uid
      }
    });

    if (!rzpOrder?.id) {
      throw new HttpError(502, "Razorpay did not return an order ID.", "razorpay_error");
    }

    await firestore.setOrderRazorpayDetails(orderId, orderDoc.updateTime, {
      razorpayOrderId: rzpOrder.id,
      amountPaise
    });

    return {
      status: 200,
      body: {
        orderId,
        razorpayOrderId: rzpOrder.id,
        amount: Number(rzpOrder.amount ?? amountPaise),
        currency: "INR",
        keyId: config.razorpayKeyId,
        shopName: shopDoc.data.shop_name || "Fast Print"
      }
    };
  }

  // route === "verify-payment"
  const razorpayOrderId = String(bodyJson?.razorpay_order_id || "").trim();
  const razorpayPaymentId = String(bodyJson?.razorpay_payment_id || "").trim();
  const razorpaySignature = String(bodyJson?.razorpay_signature || "").trim();

  if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
    throw new HttpError(400, "Missing Razorpay payment verification fields.", "invalid_request");
  }

  // Idempotent / duplicate payment guard
  if (order.payment_status === "paid") {
    if (order.razorpay_payment_id === razorpayPaymentId && order.razorpay_order_id === razorpayOrderId) {
      return {
        status: 200,
        body: {
          ok: true,
          alreadyPaid: true,
          orderId,
          paymentMethod: order.payment_method || "razorpay",
          paymentStatus: "paid",
          collectedAmount: Number(order.collected_amount || 0),
          razorpayOrderId,
          razorpayPaymentId
        }
      };
    }
    throw new HttpError(409, "Order is already marked paid.", "already_paid");
  }

  if (order.payment_status === "cancelled" || order.payment_status === "refunded") {
    throw new HttpError(400, "Cancelled or refunded orders cannot be verified as paid.", "order_not_payable");
  }

  if (!order.razorpay_order_id || order.razorpay_order_id !== razorpayOrderId) {
    throw new HttpError(400, "Razorpay order ID does not match this FastPrint order.", "order_mismatch");
  }

  const sigValid = await verifyRazorpaySignature({
    orderId: razorpayOrderId,
    paymentId: razorpayPaymentId,
    signature: razorpaySignature,
    keySecret: config.razorpayKeySecret
  });
  if (!sigValid) {
    throw new HttpError(400, "Invalid Razorpay payment signature.", "invalid_signature");
  }

  // Independently verify payment with Razorpay API
  const payment = await razorpayApi.fetchPayment(razorpayPaymentId);
  if (!payment || payment.id !== razorpayPaymentId) {
    throw new HttpError(502, "Unable to fetch payment details from Razorpay.", "razorpay_lookup_failed");
  }
  if (payment.order_id !== razorpayOrderId) {
    throw new HttpError(400, "Payment does not belong to the expected Razorpay order.", "payment_order_mismatch");
  }
  if (String(payment.currency || "").toUpperCase() !== "INR") {
    throw new HttpError(400, "Payment currency must be INR.", "currency_mismatch");
  }

  const shopDocForRates = order.shop_id ? await firestore.getPublicShop(order.shop_id) : null;
  const expectedPaise = getAuthoritativeOrderPaise(order, shopDocForRates?.data?.rates || null);
  if (Number(payment.amount) !== expectedPaise) {
    throw new HttpError(400, "Paid amount does not match authoritative order total.", "amount_mismatch");
  }
  if (payment.status !== "captured") {
    throw new HttpError(400, `Payment status is "${payment.status || "unknown"}", expected "captured".`, "payment_not_captured");
  }

  const collectedAmount = round2(expectedPaise / 100);
  await firestore.markOrderPaid(orderId, orderDoc.updateTime, {
    paymentMethod: "razorpay",
    collectedAmount,
    paymentRef: razorpayPaymentId,
    razorpayOrderId,
    razorpayPaymentId
  });

  return {
    status: 200,
    body: {
      ok: true,
      alreadyPaid: false,
      orderId,
      paymentMethod: "razorpay",
      paymentStatus: "paid",
      collectedAmount,
      razorpayOrderId,
      razorpayPaymentId
    }
  };
}
