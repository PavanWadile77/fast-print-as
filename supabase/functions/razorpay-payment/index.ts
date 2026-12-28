import { createRemoteJWKSet, SignJWT, importPKCS8, jwtVerify } from "https://esm.sh/jose@5.9.6";
import {
  HttpError,
  buildCorsHeaders,
  createRateLimiter,
  decodeFirestoreDocument,
  handleRazorpayRequest
} from "./logic.mjs";

const FIREBASE_PROJECT_ID = (Deno.env.get("FIREBASE_PROJECT_ID") || "fastprint-app-2026").trim();
const FIRESTORE_ROOT = `projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents`;
const FIRESTORE_BASE_URL = (
  Deno.env.get("FIREBASE_FIRESTORE_BASE_URL") ||
  `https://firestore.googleapis.com/v1/${FIRESTORE_ROOT}`
).trim();

const RAZORPAY_MODE = (Deno.env.get("RAZORPAY_MODE") || "").trim().toLowerCase();
const RAZORPAY_KEY_ID = (Deno.env.get("RAZORPAY_KEY_ID") || "").trim();
const RAZORPAY_KEY_SECRET = (Deno.env.get("RAZORPAY_KEY_SECRET") || "").trim();
const RAZORPAY_WEBHOOK_SECRET = (Deno.env.get("RAZORPAY_WEBHOOK_SECRET") || "").trim();
const FIREBASE_SERVICE_ACCOUNT_JSON = (Deno.env.get("FIREBASE_SERVICE_ACCOUNT_JSON") || "").trim();
const FIREBASE_CLIENT_EMAIL = (Deno.env.get("FIREBASE_CLIENT_EMAIL") || "").trim();
const FIREBASE_PRIVATE_KEY = (Deno.env.get("FIREBASE_PRIVATE_KEY") || "").trim();

const ALLOWED_ORIGINS = (
  Deno.env.get("ALLOWED_ORIGINS") ||
  "https://fast-print-shop.web.app,https://fast-print-shop.firebaseapp.com,https://fastprint-app-2026.web.app,https://fastprint-app-2026.firebaseapp.com"
)
  .split(",")
  .map(s => s.trim())
  .filter(Boolean);

const JWKS = createRemoteJWKSet(
  new URL("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com")
);

const rateLimiter = createRateLimiter();

let cachedAccessToken = null;
let cachedTokenExpiresAt = 0;

function getServiceAccountCredentials() {
  if (FIREBASE_SERVICE_ACCOUNT_JSON) {
    try {
      const parsed = JSON.parse(FIREBASE_SERVICE_ACCOUNT_JSON);
      if (parsed.client_email && parsed.private_key) {
        return {
          clientEmail: parsed.client_email,
          privateKey: String(parsed.private_key).replace(/\\n/g, "\n")
        };
      }
    } catch {
      throw new HttpError(500, "Invalid FIREBASE_SERVICE_ACCOUNT_JSON secret.", "server_misconfigured");
    }
  }
  if (FIREBASE_CLIENT_EMAIL && FIREBASE_PRIVATE_KEY) {
    return {
      clientEmail: FIREBASE_CLIENT_EMAIL,
      privateKey: FIREBASE_PRIVATE_KEY.replace(/\\n/g, "\n")
    };
  }
  throw new HttpError(500, "Firebase Admin credentials are not configured on Edge Function.", "server_misconfigured");
}

async function getGoogleAccessToken() {
  const now = Date.now();
  if (cachedAccessToken && now < cachedTokenExpiresAt - 60000) {
    return cachedAccessToken;
  }
  const { clientEmail, privateKey } = getServiceAccountCredentials();
  const key = await importPKCS8(privateKey, "RS256");
  const assertion = await new SignJWT({
    scope: "https://www.googleapis.com/auth/datastore"
  })
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(clientEmail)
    .setSubject(clientEmail)
    .setAudience("https://oauth2.googleapis.com/token")
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(key);

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new HttpError(502, "Failed to authenticate with Firebase Firestore.", "firestore_auth_failed");
  }
  cachedAccessToken = data.access_token;
  cachedTokenExpiresAt = now + Number(data.expires_in || 3600) * 1000;
  return cachedAccessToken;
}

async function verifyFirebaseIdToken(idToken) {
  try {
    const { payload } = await jwtVerify(idToken, JWKS, {
      issuer: `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`,
      audience: FIREBASE_PROJECT_ID,
      algorithms: ["RS256"]
    });
    const uid = typeof payload.sub === "string" ? payload.sub : "";
    if (!uid || uid.length > 128) {
      throw new Error("Missing subject claim");
    }
    if (typeof payload.auth_time === "number" && payload.auth_time > Math.floor(Date.now() / 1000) + 300) {
      throw new Error("Invalid auth_time");
    }
    return { uid, email: typeof payload.email === "string" ? payload.email : "" };
  } catch (err) {
    throw new HttpError(401, `Invalid or expired Firebase ID token: ${err?.message || "unauthorized"}`, "invalid_firebase_token");
  }
}

async function firestoreGet(collection, docId) {
  const token = await getGoogleAccessToken();
  const url = `${FIRESTORE_BASE_URL}/${collection}/${encodeURIComponent(docId)}`;
  const res = await fetch(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` }
  });
  if (res.status === 404) {
    return { exists: false, updateTime: null, data: null };
  }
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new HttpError(502, `Firestore read failed (${res.status}): ${txt.slice(0, 140)}`, "firestore_unavailable");
  }
  const docJson = await res.json();
  return {
    exists: true,
    updateTime: docJson.updateTime || null,
    data: decodeFirestoreDocument(docJson)
  };
}

async function firestoreCommitWrites(writes, conflictMsg = "State changed concurrently. Please refresh and check status.") {
  const token = await getGoogleAccessToken();
  const commitUrl = `${FIRESTORE_BASE_URL}:commit`;

  const res = await fetch(commitUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ writes })
  });

  if (res.status === 400 || res.status === 409) {
    const txt = await res.text().catch(() => "");
    if (/FAILED_PRECONDITION|already exists|does not match/i.test(txt)) {
      throw new HttpError(409, conflictMsg, "concurrent_update");
    }
  }
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new HttpError(502, `Firestore commit failed (${res.status}): ${txt.slice(0, 160)}`, "firestore_write_failed");
  }
  return res.json();
}

async function firestoreCommitUpdate(collection, docId, updateTime, fields, transforms = [], conflictMsg) {
  const docName = `${FIRESTORE_ROOT}/${collection}/${docId}`;
  const writeOp = {
    update: {
      name: docName,
      fields
    },
    updateMask: {
      fieldPaths: Object.keys(fields)
    }
  };
  if (transforms.length) {
    writeOp.updateTransforms = transforms;
  }
  if (updateTime) {
    writeOp.currentDocument = { updateTime };
  }
  return firestoreCommitWrites([writeOp], conflictMsg);
}

const firestore = {
  getOrder: orderId => firestoreGet("orders", orderId),
  getPublicShop: shopId => firestoreGet("public_shops", shopId),
  getShop: shopId => firestoreGet("shops", shopId),
  getSubscriptionPayment: paymentId => firestoreGet("subscription_payments", paymentId),
  setOrderRazorpayDetails: (orderId, updateTime, { razorpayOrderId, amountPaise }) =>
    firestoreCommitUpdate(
      "orders",
      orderId,
      updateTime,
      {
        razorpay_order_id: { stringValue: razorpayOrderId },
        razorpay_amount_paise: { integerValue: String(amountPaise) }
      },
      [{ fieldPath: "updated_at", setToServerValue: "REQUEST_TIME" }],
      "Order payment state changed concurrently. Please refresh and check order status."
    ),
  markOrderPaid: (
    orderId,
    updateTime,
    { paymentMethod, collectedAmount, paymentRef, razorpayOrderId, razorpayPaymentId }
  ) =>
    firestoreCommitUpdate(
      "orders",
      orderId,
      updateTime,
      {
        payment_method: { stringValue: paymentMethod },
        payment_status: { stringValue: "paid" },
        collected_amount: { doubleValue: collectedAmount },
        payment_ref: { stringValue: paymentRef },
        payment_confirmed_by: { stringValue: "razorpay_server" },
        razorpay_order_id: { stringValue: razorpayOrderId },
        razorpay_payment_id: { stringValue: razorpayPaymentId }
      },
      [
        { fieldPath: "paid_at", setToServerValue: "REQUEST_TIME" },
        { fieldPath: "updated_at", setToServerValue: "REQUEST_TIME" }
      ],
      "Order payment state changed concurrently. Please refresh and check order status."
    ),
  markOrderRefunded: (orderId, updateTime, { refundedAmount, razorpayRefundId }) =>
    firestoreCommitUpdate(
      "orders",
      orderId,
      updateTime,
      {
        payment_status: { stringValue: "refunded" },
        refunded_amount: { doubleValue: Number(refundedAmount) },
        razorpay_refund_id: { stringValue: razorpayRefundId || "" }
      },
      [
        { fieldPath: "refunded_at", setToServerValue: "REQUEST_TIME" },
        { fieldPath: "updated_at", setToServerValue: "REQUEST_TIME" }
      ],
      "Order payment state changed concurrently. Please refresh and check order status."
    ),
  setShopSubscriptionOrder: (shopId, updateTime, { plan, razorpayOrderId }) =>
    firestoreCommitUpdate(
      "shops",
      shopId,
      updateTime,
      {
        pending_subscription_plan: { stringValue: plan },
        pending_subscription_order_id: { stringValue: razorpayOrderId }
      },
      [{ fieldPath: "updated_at", setToServerValue: "REQUEST_TIME" }],
      "Shop subscription changed concurrently. Please try again."
    ),
  activateShopSubscription: (
    shopId,
    updateTime,
    {
      plan,
      planLabel,
      days,
      amountInr,
      razorpayOrderId,
      razorpayPaymentId,
      subscriptionStartedAtIso,
      periodStartedAtIso,
      previousExpiresAtIso,
      planExpiresAtIso,
      isEarlyRenewal
    }
  ) => {
    const shopFields = {
      plan: { stringValue: plan },
      subscription_status: { stringValue: "active" },
      subscription_started_at: { timestampValue: subscriptionStartedAtIso },
      plan_expires_at: { timestampValue: planExpiresAtIso },
      plan_active: { booleanValue: true },
      plan_requested: { stringValue: "" },
      account_status: { stringValue: "active" },
      payment_status: { stringValue: "paid" },
      payment_amount: { doubleValue: Number(amountInr) },
      payment_method: { stringValue: "razorpay" },
      razorpay_order_id: { stringValue: razorpayOrderId },
      razorpay_payment_id: { stringValue: razorpayPaymentId },
      pending_subscription_plan: { stringValue: "" },
      pending_subscription_order_id: { stringValue: "" }
    };
    const publicShopFields = {
      plan_active: { booleanValue: true },
      plan_expires_at: { timestampValue: planExpiresAtIso },
      account_status: { stringValue: "active" }
    };
    const paymentFields = {
      id: { stringValue: razorpayPaymentId },
      shop_id: { stringValue: shopId },
      plan: { stringValue: plan },
      plan_label: { stringValue: planLabel },
      validity_days: { integerValue: String(days) },
      payment_amount: { doubleValue: Number(amountInr) },
      payment_status: { stringValue: "paid" },
      payment_method: { stringValue: "razorpay" },
      razorpay_order_id: { stringValue: razorpayOrderId },
      razorpay_payment_id: { stringValue: razorpayPaymentId },
      subscription_status: { stringValue: "active" },
      subscription_started_at: { timestampValue: subscriptionStartedAtIso },
      period_started_at: { timestampValue: periodStartedAtIso },
      previous_expires_at: previousExpiresAtIso ? { timestampValue: previousExpiresAtIso } : { nullValue: null },
      plan_expires_at: { timestampValue: planExpiresAtIso },
      is_renewal: { booleanValue: Boolean(isEarlyRenewal) }
    };

    const writes = [
      {
        update: { name: `${FIRESTORE_ROOT}/shops/${shopId}`, fields: shopFields },
        updateMask: { fieldPaths: Object.keys(shopFields) },
        updateTransforms: [
          { fieldPath: "payment_verified_at", setToServerValue: "REQUEST_TIME" },
          { fieldPath: "updated_at", setToServerValue: "REQUEST_TIME" }
        ],
        ...(updateTime ? { currentDocument: { updateTime } } : {})
      },
      {
        update: { name: `${FIRESTORE_ROOT}/public_shops/${shopId}`, fields: publicShopFields },
        updateMask: { fieldPaths: Object.keys(publicShopFields) },
        updateTransforms: [{ fieldPath: "updated_at", setToServerValue: "REQUEST_TIME" }]
      },
      {
        update: { name: `${FIRESTORE_ROOT}/subscription_payments/${razorpayPaymentId}`, fields: paymentFields },
        updateTransforms: [
          { fieldPath: "payment_verified_at", setToServerValue: "REQUEST_TIME" },
          { fieldPath: "created_at", setToServerValue: "REQUEST_TIME" }
        ],
        currentDocument: { exists: false }
      }
    ];

    return firestoreCommitWrites(writes, "This subscription payment was already processed.");
  }
};

function razorpayAuthHeader() {
  return "Basic " + btoa(`${RAZORPAY_KEY_ID}:${RAZORPAY_KEY_SECRET}`);
}

const razorpayApi = {
  async verifyConnection() {
    const res = await fetch("https://api.razorpay.com/v1/orders?count=1", {
      method: "GET",
      headers: {
        Authorization: razorpayAuthHeader()
      }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401) {
        throw new HttpError(
          502,
          "Razorpay Live API authentication failed. Verify matching RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.",
          "razorpay_auth_failed"
        );
      }
      const desc = data?.error?.description || `Razorpay connectivity check failed (${res.status})`;
      throw new HttpError(res.status >= 500 ? 502 : 400, desc, "razorpay_lookup_failed");
    }
    return { connected: true, entity: data?.entity || "collection" };
  },
  async createOrder({ amount, currency, receipt, notes }) {
    const res = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: {
        Authorization: razorpayAuthHeader(),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ amount, currency, receipt, notes })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401) {
        throw new HttpError(
          502,
          "Razorpay Live API authentication failed. Verify matching RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.",
          "razorpay_auth_failed"
        );
      }
      const desc = data?.error?.description || `Razorpay order creation failed (${res.status})`;
      throw new HttpError(res.status >= 500 ? 502 : 400, desc, "razorpay_order_failed");
    }
    return data;
  },
  async fetchPayment(paymentId) {
    const res = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`, {
      method: "GET",
      headers: {
        Authorization: razorpayAuthHeader()
      }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401) {
        throw new HttpError(
          502,
          "Razorpay Live API authentication failed during payment verification.",
          "razorpay_auth_failed"
        );
      }
      const desc = data?.error?.description || `Razorpay payment lookup failed (${res.status})`;
      throw new HttpError(res.status === 404 || res.status === 400 ? 400 : 502, desc, "razorpay_lookup_failed");
    }
    return data;
  },
  async refundPayment(paymentId, amountPaise) {
    const res = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}/refund`, {
      method: "POST",
      headers: {
        Authorization: razorpayAuthHeader(),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ amount: amountPaise })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401) {
        throw new HttpError(
          502,
          "Razorpay Live API authentication failed during refund.",
          "razorpay_auth_failed"
        );
      }
      const desc = data?.error?.description || `Razorpay refund failed (${res.status})`;
      throw new HttpError(res.status >= 500 ? 502 : 400, desc, "razorpay_refund_failed");
    }
    return data;
  }
};

Deno.serve(async req => {
  const origin = req.headers.get("origin") || "";
  const corsHeaders = buildCorsHeaders(origin, ALLOWED_ORIGINS);

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  try {
    const rawBody = req.method === "POST" ? await req.text().catch(() => "") : "";
    let bodyJson = null;
    if (req.method === "POST") {
      try {
        bodyJson = JSON.parse(rawBody);
      } catch {
        bodyJson = null;
      }
    }
    if (req.method === "POST" && (!bodyJson || typeof bodyJson !== "object")) {
      throw new HttpError(400, "Expected JSON request body.", "invalid_json");
    }

    const clientIp =
      req.headers.get("cf-connecting-ip") ||
      (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
      "unknown";

    const url = new URL(req.url);
    const result = await handleRazorpayRequest({
      method: req.method,
      pathname: url.pathname,
      headers: req.headers,
      bodyJson,
      rawBody,
      clientIp,
      config: {
        razorpayMode: RAZORPAY_MODE,
        razorpayKeyId: RAZORPAY_KEY_ID,
        razorpayKeySecret: RAZORPAY_KEY_SECRET,
        razorpayWebhookSecret: RAZORPAY_WEBHOOK_SECRET,
        firebaseProjectId: FIREBASE_PROJECT_ID
      },
      firestore,
      razorpayApi,
      verifyFirebaseToken: verifyFirebaseIdToken,
      rateLimiter
    });

    return new Response(JSON.stringify(result.body), {
      status: result.status,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    const code = err instanceof HttpError ? err.code : "internal_error";
    const message = err?.message || "Payment service error.";
    return new Response(JSON.stringify({ error: message, code }), {
      status,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  }
});
