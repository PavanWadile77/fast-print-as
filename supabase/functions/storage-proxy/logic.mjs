export const BUCKET_NAME = "print-files";
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_FILES_PER_ORDER = 3;
export const SIGNED_DOWNLOAD_EXPIRY_SECONDS = 60;
export const CLEANUP_WINDOW_MS = 15 * 60 * 1000;
export const RATE_LIMIT_WINDOW_MS = 60 * 1000;
export const RATE_LIMIT_MAX_REQUESTS = 25;

export const MIME_BY_EXT = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png"
};
export const ALLOWED_MIME_TYPES = [...new Set(Object.values(MIME_BY_EXT))];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHOP_ID_RE = /^[A-Za-z0-9_-]{6,128}$/;
const SAFE_UPLOAD_FILE_RE = /^([0-9]+)-[A-Za-z0-9._-]+\.(pdf|doc|docx|jpg|jpeg|png)$/i;

export class HttpError extends Error {
  constructor(status, message, code = "error") {
    super(message);
    this.status = status;
    this.code = code;
  }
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

function toHex(buf) {
  return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function computeHmacHex(secret, message) {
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

export async function signCleanupToken(secret, shopId, orderId, expiresAt, paths) {
  const msg = `fp-cleanup:${shopId}:${orderId}:${expiresAt}:${paths.join("|")}`;
  return computeHmacHex(secret, msg);
}

export async function verifyCleanupToken(secret, shopId, orderId, expiresAt, paths, token) {
  if (!token || typeof token !== "string") return false;
  const expected = await signCleanupToken(secret, shopId, orderId, expiresAt, paths);
  return constantTimeEqual(expected, token);
}

export function buildCorsHeaders(origin, allowedOrigins = []) {
  const isLocal = typeof origin === "string" && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
  const allowed = origin && (allowedOrigins.includes(origin) || isLocal) ? origin : allowedOrigins[0] || "*";
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-firebase-token",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Vary": "Origin"
  };
}

export function validateUploadFileSpec(spec, expectedIndex) {
  if (!spec || typeof spec !== "object") {
    throw new HttpError(400, "Invalid file metadata.", "invalid_file");
  }
  const fileName = String(spec.fileName || "").trim();
  const contentType = String(spec.contentType || "").trim().toLowerCase();
  const size = Number(spec.size);

  if (!fileName || fileName.length > 200 || fileName.includes("..") || fileName.includes("/") || fileName.includes("\\")) {
    throw new HttpError(400, "Invalid upload file name.", "invalid_filename");
  }
  const m = fileName.match(SAFE_UPLOAD_FILE_RE);
  if (!m) {
    throw new HttpError(400, `Unsupported or invalid file name "${fileName}". Allowed: PDF, DOC, DOCX, JPG, PNG.`, "unsupported_file_type");
  }
  const idx = Number(m[1]);
  const ext = m[2].toLowerCase();
  if (idx !== expectedIndex) {
    throw new HttpError(400, "File index mismatch in upload request.", "invalid_file_index");
  }
  const expectedMime = MIME_BY_EXT[ext];
  if (!expectedMime || contentType !== expectedMime) {
    throw new HttpError(400, `MIME type "${contentType}" does not match .${ext} file.`, "invalid_mime_type");
  }
  if (!Number.isInteger(size) || size <= 0) {
    throw new HttpError(400, "Uploaded file must be non-empty.", "empty_file");
  }
  if (size > MAX_FILE_BYTES) {
    throw new HttpError(413, `File "${fileName}" exceeds the 20 MB maximum size limit.`, "file_too_large");
  }

  return { fileName, contentType: expectedMime, size };
}

export function validatePathMatchesShopOrder(objectPath, shopId, orderId) {
  if (typeof objectPath !== "string" || objectPath.includes("..")) {
    throw new HttpError(400, "Invalid storage object path.", "invalid_path");
  }
  const prefix = `uploads/${shopId}/${orderId}/`;
  if (!objectPath.startsWith(prefix)) {
    throw new HttpError(403, "Storage object path does not belong to this shop/order.", "path_forbidden");
  }
  const leaf = objectPath.slice(prefix.length);
  if (!SAFE_UPLOAD_FILE_RE.test(leaf) || leaf.length > 200) {
    throw new HttpError(400, "Invalid storage file leaf name.", "invalid_path");
  }
  return objectPath;
}

export async function fetchPublicShop({ firestoreBaseUrl, fetchImpl, shopId }) {
  const url = `${firestoreBaseUrl}/public_shops/${encodeURIComponent(shopId)}`;
  const res = await fetchImpl(url, { method: "GET" });
  if (res.status === 404) {
    throw new HttpError(404, "Shop not found.", "shop_not_found");
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new HttpError(502, `Could not verify shop in Firestore (${res.status}): ${errText.slice(0, 160)}`, "firestore_unavailable");
  }
  const docJson = await res.json();
  return decodeFirestoreDocument(docJson);
}

export async function fetchOwnerOrder({ firestoreBaseUrl, fetchImpl, orderId, idToken }) {
  const url = `${firestoreBaseUrl}/orders/${encodeURIComponent(orderId)}`;
  const res = await fetchImpl(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${idToken}` }
  });
  if (res.status === 404) {
    throw new HttpError(404, "Order not found.", "order_not_found");
  }
  if (res.status === 403 || res.status === 401) {
    throw new HttpError(403, "You do not have permission to access this order.", "order_forbidden");
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new HttpError(502, `Could not load order from Firestore (${res.status}): ${errText.slice(0, 160)}`, "firestore_unavailable");
  }
  const docJson = await res.json();
  return decodeFirestoreDocument(docJson);
}

export function assertShopIsActive(shop, nowMs = Date.now()) {
  if (!shop || shop.plan_active !== true || shop.account_status !== "active") {
    throw new HttpError(403, "This shop is not accepting online orders right now.", "shop_inactive");
  }
  const expiresAt = shop.plan_expires_at ? new Date(shop.plan_expires_at) : null;
  if (!expiresAt || Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= nowMs) {
    throw new HttpError(403, "This shop's subscription has expired.", "shop_expired");
  }
}

async function ensurePrivateBucket(storageClient, bucket) {
  const { data: bucketInfo, error } = await storageClient.getBucket(bucket);
  if (!error && bucketInfo) {
    if (bucketInfo.public === true) {
      throw new HttpError(500, `Bucket "${bucket}" is public; refusing insecure configuration.`, "bucket_not_private");
    }
    return bucketInfo;
  }
  const { error: createErr } = await storageClient.createBucket(bucket, {
    public: false,
    fileSizeLimit: MAX_FILE_BYTES,
    allowedMimeTypes: ALLOWED_MIME_TYPES
  });
  if (createErr && !/already exists/i.test(createErr.message || "")) {
    throw new HttpError(502, `Could not provision private bucket "${bucket}": ${createErr.message}`, "bucket_unavailable");
  }
  return { id: bucket, public: false };
}

export async function handleStorageProxyRequest({
  method,
  headers,
  bodyJson,
  clientIp = "unknown",
  nowMs = Date.now(),
  config,
  storageClient,
  verifyFirebaseToken,
  fetchImpl = fetch,
  rateLimiter
}) {
  const bucket = config.bucket || BUCKET_NAME;

  if (method === "GET") {
    const { data: bucketInfo, error } = await storageClient.getBucket(bucket);
    const exists = Boolean(bucketInfo && !error);
    return {
      status: 200,
      body: {
        ok: true,
        bucket,
        bucketExists: exists,
        bucketPrivate: exists ? bucketInfo.public === false : false,
        maxFileBytes: MAX_FILE_BYTES,
        allowedMimeTypes: ALLOWED_MIME_TYPES
      }
    };
  }

  if (method !== "POST") {
    throw new HttpError(405, "Method not allowed.", "method_not_allowed");
  }

  const action = String(bodyJson?.action || "");
  const headerFirebaseToken = String(headers.get("x-firebase-token") || "").trim();
  const bearerToken = (() => {
    const auth = headers.get("authorization") || "";
    const m = auth.match(/^Bearer\s+(.+)$/i);
    return m ? m[1].trim() : "";
  })();
  const firebaseToken = headerFirebaseToken || bearerToken;

  if (action === "prepare-upload") {
    if (rateLimiter && !rateLimiter(`upload:${clientIp}`, nowMs)) {
      throw new HttpError(429, "Too many upload requests. Please wait a minute and try again.", "rate_limited");
    }

    const shopId = String(bodyJson?.shopId || "").trim();
    const orderId = String(bodyJson?.orderId || "").trim();
    const rawFiles = bodyJson?.files;

    if (!SHOP_ID_RE.test(shopId)) {
      throw new HttpError(400, "Invalid shop ID.", "invalid_shop_id");
    }
    if (!UUID_RE.test(orderId)) {
      throw new HttpError(400, "Invalid order ID.", "invalid_order_id");
    }
    if (!Array.isArray(rawFiles) || rawFiles.length < 1 || rawFiles.length > MAX_FILES_PER_ORDER) {
      throw new HttpError(400, `Orders must contain 1 to ${MAX_FILES_PER_ORDER} files.`, "invalid_file_count");
    }

    // Only verify Firebase ID token if explicitly passed in x-firebase-token (never confuse gateway anon Bearer).
    if (headerFirebaseToken) {
      await verifyFirebaseToken(headerFirebaseToken);
    }

    const validatedFiles = rawFiles.map((spec, idx) => validateUploadFileSpec(spec, idx));
    const shop = await fetchPublicShop({
      firestoreBaseUrl: config.firestoreBaseUrl,
      fetchImpl,
      shopId
    });
    assertShopIsActive(shop, nowMs);
    await ensurePrivateBucket(storageClient, bucket);

    const uploads = [];
    for (const vf of validatedFiles) {
      const objectPath = `uploads/${shopId}/${orderId}/${vf.fileName}`;
      const { data, error } = await storageClient.from(bucket).createSignedUploadUrl(objectPath, { upsert: false });
      if (error || !data?.signedUrl || !data?.token) {
        throw new HttpError(502, `Could not create Supabase signed upload URL: ${error?.message || "missing signedUrl"}`, "storage_sign_failed");
      }
      uploads.push({
        bucket,
        path: objectPath,
        signedUrl: data.signedUrl,
        token: data.token,
        contentType: vf.contentType,
        size: vf.size
      });
    }

    const cleanupExpiresAt = nowMs + CLEANUP_WINDOW_MS;
    const paths = uploads.map(u => u.path);
    const cleanupToken = await signCleanupToken(config.hmacSecret, shopId, orderId, cleanupExpiresAt, paths);

    return {
      status: 200,
      body: {
        bucket,
        uploads,
        cleanupToken,
        cleanupExpiresAt
      }
    };
  }

  if (action === "cleanup-failed-order") {
    const shopId = String(bodyJson?.shopId || "").trim();
    const orderId = String(bodyJson?.orderId || "").trim();
    const paths = Array.isArray(bodyJson?.paths) ? bodyJson.paths : [];
    const cleanupExpiresAt = Number(bodyJson?.cleanupExpiresAt);
    const cleanupToken = String(bodyJson?.cleanupToken || "");

    if (!SHOP_ID_RE.test(shopId) || !UUID_RE.test(orderId)) {
      throw new HttpError(400, "Invalid cleanup identifiers.", "invalid_cleanup_request");
    }
    if (!paths.length || paths.length > MAX_FILES_PER_ORDER) {
      throw new HttpError(400, "Invalid cleanup file list.", "invalid_cleanup_request");
    }
    if (!Number.isFinite(cleanupExpiresAt) || nowMs > cleanupExpiresAt) {
      throw new HttpError(403, "Cleanup authorization has expired.", "cleanup_expired");
    }

    const validatedPaths = paths.map(p => validatePathMatchesShopOrder(p, shopId, orderId));
    const ok = await verifyCleanupToken(config.hmacSecret, shopId, orderId, cleanupExpiresAt, validatedPaths, cleanupToken);
    if (!ok) {
      throw new HttpError(403, "Invalid cleanup authorization token.", "invalid_cleanup_token");
    }

    const { error } = await storageClient.from(bucket).remove(validatedPaths);
    if (error) {
      throw new HttpError(502, `Could not remove failed upload files: ${error.message}`, "storage_delete_failed");
    }

    return {
      status: 200,
      body: { removed: validatedPaths }
    };
  }

  if (action === "owner-download-url") {
    if (!firebaseToken) {
      throw new HttpError(401, "Missing Firebase ID token.", "unauthenticated");
    }
    const authUser = await verifyFirebaseToken(firebaseToken);
    const ownerUid = authUser.uid;
    const orderId = String(bodyJson?.orderId || "").trim();
    const objectPath = String(bodyJson?.path || "").trim();

    if (!UUID_RE.test(orderId)) {
      throw new HttpError(400, "Invalid order ID.", "invalid_order_id");
    }
    validatePathMatchesShopOrder(objectPath, ownerUid, orderId);

    const order = await fetchOwnerOrder({
      firestoreBaseUrl: config.firestoreBaseUrl,
      fetchImpl,
      orderId,
      idToken: firebaseToken
    });
    if (order.shop_id !== ownerUid) {
      throw new HttpError(403, "Authenticated user does not own this order.", "order_forbidden");
    }
    const files = Array.isArray(order.files) ? order.files : [];
    const matching = files.find(f => f && f.path === objectPath && !f.deleted);
    if (!matching) {
      throw new HttpError(404, "File not found on this order or already deleted.", "file_not_found");
    }

    const { data, error } = await storageClient.from(bucket).createSignedUrl(objectPath, SIGNED_DOWNLOAD_EXPIRY_SECONDS);
    if (error || !data?.signedUrl) {
      throw new HttpError(502, `Could not create signed download URL: ${error?.message || "missing signedUrl"}`, "storage_sign_failed");
    }

    return {
      status: 200,
      body: {
        bucket,
        path: objectPath,
        signedUrl: data.signedUrl,
        expiresIn: SIGNED_DOWNLOAD_EXPIRY_SECONDS
      }
    };
  }

  if (action === "owner-delete-files") {
    if (!firebaseToken) {
      throw new HttpError(401, "Missing Firebase ID token.", "unauthenticated");
    }
    const authUser = await verifyFirebaseToken(firebaseToken);
    const ownerUid = authUser.uid;
    const orderId = String(bodyJson?.orderId || "").trim();
    const paths = Array.isArray(bodyJson?.paths) ? bodyJson.paths : [];

    if (!UUID_RE.test(orderId)) {
      throw new HttpError(400, "Invalid order ID.", "invalid_order_id");
    }
    if (!paths.length || paths.length > MAX_FILES_PER_ORDER) {
      throw new HttpError(400, "Provide 1 to 3 file paths to delete.", "invalid_file_count");
    }

    const validatedPaths = paths.map(p => validatePathMatchesShopOrder(p, ownerUid, orderId));
    const order = await fetchOwnerOrder({
      firestoreBaseUrl: config.firestoreBaseUrl,
      fetchImpl,
      orderId,
      idToken: firebaseToken
    });
    if (order.shop_id !== ownerUid) {
      throw new HttpError(403, "Authenticated user does not own this order.", "order_forbidden");
    }

    const orderPaths = new Set((Array.isArray(order.files) ? order.files : []).map(f => f?.path).filter(Boolean));
    for (const p of validatedPaths) {
      if (!orderPaths.has(p)) {
        throw new HttpError(404, `File path "${p}" does not belong to order ${orderId}.`, "file_not_found");
      }
    }

    const { error } = await storageClient.from(bucket).remove(validatedPaths);
    if (error) {
      throw new HttpError(502, `Could not delete files from Supabase Storage: ${error.message}`, "storage_delete_failed");
    }

    return {
      status: 200,
      body: { deleted: validatedPaths }
    };
  }

  throw new HttpError(400, `Unsupported action "${action}".`, "invalid_action");
}
