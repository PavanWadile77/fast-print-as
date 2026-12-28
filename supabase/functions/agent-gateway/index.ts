import { createClient } from "https://esm.sh/@supabase/supabase-js@2.120.1";
import { createRemoteJWKSet, SignJWT, importPKCS8, jwtVerify } from "https://esm.sh/jose@5.9.6";
import {
  HttpError,
  buildCorsHeaders,
  createRateLimiter,
  handleAgentGatewayRequest
} from "./logic.mjs";

const FIREBASE_PROJECT_ID = (Deno.env.get("FIREBASE_PROJECT_ID") || "fastprint-app-2026").trim();
const FIRESTORE_ROOT = `projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents`;
type PrintDestination = "pdf" | "physical";
type DestinationStatusField = "pdf_status" | "physical_print_status";
type QueuePrintStatus = "pending" | "retry_pending" | "printing";

interface FirestoreOrderDocument {
  id: string;
  updateTime: string | null;
  data: Record<string, unknown>;
}

interface DestinationPrintFailure {
  nextRetries: number;
  errorText: string;
  nextPrintStatus: "pending" | "failed";
}

type FirestorePrecondition = { updateTime: string } | { exists: boolean };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFirestoreOrderDocument(value: unknown): value is FirestoreOrderDocument {
  if (!isRecord(value) || typeof value.id !== "string") return false;
  if (value.updateTime !== null && typeof value.updateTime !== "string") return false;
  return isRecord(value.data);
}

const FIRESTORE_BASE_URL = (
  Deno.env.get("FIREBASE_FIRESTORE_BASE_URL") ||
  `https://firestore.googleapis.com/v1/${FIRESTORE_ROOT}`
).trim();
const SUPABASE_URL = (Deno.env.get("SUPABASE_URL") || "").trim();
const SUPABASE_SERVICE_ROLE_KEY = (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "").trim();
const STORAGE_BUCKET = (Deno.env.get("SUPABASE_STORAGE_BUCKET") || "print-files").trim();
const ENV_AGENT_TOKEN_SECRET = (Deno.env.get("AGENT_TOKEN_SECRET") || "").trim();
const ENV_FASTPRINT_AGENT_SECRET = (Deno.env.get("FASTPRINT_AGENT_SECRET") || "").trim();
const AGENT_TOKEN_SECRET = ENV_AGENT_TOKEN_SECRET || ENV_FASTPRINT_AGENT_SECRET;
const AGENT_TOKEN_SECRET_SOURCE = ENV_AGENT_TOKEN_SECRET
  ? "AGENT_TOKEN_SECRET"
  : ENV_FASTPRINT_AGENT_SECRET
    ? "FASTPRINT_AGENT_SECRET"
    : "missing";
const FIREBASE_SERVICE_ACCOUNT_JSON = (Deno.env.get("FIREBASE_SERVICE_ACCOUNT_JSON") || "").trim();
const FIREBASE_CLIENT_EMAIL = (Deno.env.get("FIREBASE_CLIENT_EMAIL") || "").trim();
const FIREBASE_PRIVATE_KEY = (Deno.env.get("FIREBASE_PRIVATE_KEY") || "").trim();

function getGatewayEnvDiagnostics() {
  const hasSaJson = (() => {
    if (!FIREBASE_SERVICE_ACCOUNT_JSON) return false;
    try {
      const p = JSON.parse(FIREBASE_SERVICE_ACCOUNT_JSON);
      return Boolean(p?.client_email && p?.private_key);
    } catch {
      return false;
    }
  })();
  const hasSplitSa = Boolean(FIREBASE_CLIENT_EMAIL && FIREBASE_PRIVATE_KEY);
  const envPresent = {
    AGENT_TOKEN_SECRET: Boolean(ENV_AGENT_TOKEN_SECRET && ENV_AGENT_TOKEN_SECRET.length >= 32),
    FASTPRINT_AGENT_SECRET: Boolean(ENV_FASTPRINT_AGENT_SECRET && ENV_FASTPRINT_AGENT_SECRET.length >= 32),
    FIREBASE_PROJECT_ID: Boolean(FIREBASE_PROJECT_ID),
    FIREBASE_SERVICE_ACCOUNT_JSON: hasSaJson,
    FIREBASE_SERVICE_ACCOUNT_SPLIT: hasSplitSa,
    SUPABASE_URL: Boolean(SUPABASE_URL),
    SUPABASE_SERVICE_ROLE_KEY: Boolean(SUPABASE_SERVICE_ROLE_KEY),
    SUPABASE_STORAGE_BUCKET: Boolean(STORAGE_BUCKET)
  };
  const missingEnvNames = [];
  if (!AGENT_TOKEN_SECRET || AGENT_TOKEN_SECRET.length < 32) missingEnvNames.push("AGENT_TOKEN_SECRET");
  if (!envPresent.FIREBASE_SERVICE_ACCOUNT_JSON && !envPresent.FIREBASE_SERVICE_ACCOUNT_SPLIT) {
    missingEnvNames.push("FIREBASE_SERVICE_ACCOUNT_JSON");
  }
  if (!envPresent.SUPABASE_URL) missingEnvNames.push("SUPABASE_URL");
  if (!envPresent.SUPABASE_SERVICE_ROLE_KEY) missingEnvNames.push("SUPABASE_SERVICE_ROLE_KEY");
  return {
    ok: missingEnvNames.length === 0,
    secretSource: AGENT_TOKEN_SECRET_SOURCE,
    envPresent,
    missingEnvNames
  };
}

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
let cachedSupabase = null;
let cachedAccessToken = null;
let cachedTokenExpiresAt = 0;

function getSupabaseAdmin() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    throw new HttpError(500, "Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY on Edge Function.", "server_misconfigured");
  }
  if (!cachedSupabase) {
    cachedSupabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false }
    });
  }
  return cachedSupabase;
}

function getServiceAccountCredentials() {
  if (FIREBASE_SERVICE_ACCOUNT_JSON) {
    const parsed = JSON.parse(FIREBASE_SERVICE_ACCOUNT_JSON);
    if (parsed.client_email && parsed.private_key) {
      return {
        clientEmail: parsed.client_email,
        privateKey: String(parsed.private_key).replace(/\\n/g, "\n")
      };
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
  if (cachedAccessToken && now < cachedTokenExpiresAt - 60000) return cachedAccessToken;
  const { clientEmail, privateKey } = getServiceAccountCredentials();
  const key = await importPKCS8(privateKey, "RS256");
  const assertion = await new SignJWT({ scope: "https://www.googleapis.com/auth/datastore" })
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
    if (!uid || uid.length > 128) throw new Error("Missing subject claim");
    return { uid, email: typeof payload.email === "string" ? payload.email : "" };
  } catch (err) {
    throw new HttpError(401, `Invalid or expired Firebase ID token: ${err?.message || "unauthorized"}`, "invalid_firebase_token");
  }
}

function decodeFirestoreValue(val) {
  if (!val || typeof val !== "object") return null;
  if ("nullValue" in val) return null;
  if ("booleanValue" in val) return Boolean(val.booleanValue);
  if ("integerValue" in val) return Number(val.integerValue);
  if ("doubleValue" in val) return Number(val.doubleValue);
  if ("stringValue" in val) return String(val.stringValue);
  if ("timestampValue" in val) return String(val.timestampValue);
  if ("arrayValue" in val) return (val.arrayValue?.values || []).map(decodeFirestoreValue);
  if ("mapValue" in val) {
    const out = {};
    for (const [k, v] of Object.entries(val.mapValue?.fields || {})) out[k] = decodeFirestoreValue(v);
    return out;
  }
  return null;
}

function decodeDoc(docJson) {
  const out = {};
  for (const [k, v] of Object.entries(docJson?.fields || {})) out[k] = decodeFirestoreValue(v);
  return out;
}

function encodeValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") {
    return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  }
  if (typeof v === "string") return { stringValue: v };
  if (v && typeof v === "object" && v.__timestampIso) return { timestampValue: v.__timestampIso };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(encodeValue) } };
  if (typeof v === "object") {
    const fields = {};
    for (const [k, val] of Object.entries(v)) {
      if (val !== undefined) fields[k] = encodeValue(val);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(v) };
}

function encodeFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined) fields[k] = encodeValue(v);
  }
  return fields;
}

async function firestoreGet(collection, docId) {
  const token = await getGoogleAccessToken();
  const res = await fetch(`${FIRESTORE_BASE_URL}/${collection}/${encodeURIComponent(docId)}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (res.status === 404) return { exists: false, updateTime: null, data: null };
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new HttpError(502, `Firestore read failed (${res.status}): ${txt.slice(0, 140)}`, "firestore_unavailable");
  }
  const docJson = await res.json();
  return { id: docId, exists: true, updateTime: docJson.updateTime || null, data: decodeDoc(docJson) };
}

async function firestoreRunQuery(structuredQuery) {
  const token = await getGoogleAccessToken();
  const res = await fetch(`${FIRESTORE_BASE_URL}:runQuery`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ structuredQuery })
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new HttpError(502, `Firestore query failed (${res.status}): ${txt.slice(0, 140)}`, "firestore_unavailable");
  }
  const rows = await res.json();
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row?.document) continue;
    const parts = String(row.document.name || "").split("/");
    out.push({ id: parts[parts.length - 1], updateTime: row.document.updateTime || null, data: decodeDoc(row.document) });
  }
  return out;
}

async function firestoreCommit(writes, conflictMsg = "Concurrent update conflict.") {
  const token = await getGoogleAccessToken();
  const res = await fetch(`${FIRESTORE_BASE_URL}:commit`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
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

function updateWrite(
  collection: string,
  docId: string,
  plainFields: Record<string, unknown>,
  serverTimeFields: string[] = [],
  precondition: FirestorePrecondition | null = null
) {
  const fields = encodeFields(plainFields);
  const op = {
    update: { name: `${FIRESTORE_ROOT}/${collection}/${docId}`, fields },
    updateMask: { fieldPaths: Object.keys(fields) }
  };
  if (serverTimeFields.length) {
    op.updateTransforms = serverTimeFields.map(fieldPath => ({ fieldPath, setToServerValue: "REQUEST_TIME" }));
  }
  if (precondition) op.currentDocument = precondition;
  return op;
}

const firestore = {
  getShop: shopId => firestoreGet("shops", shopId),
  getOrder: orderId => firestoreGet("orders", orderId),
  getPairCode: codeHash => firestoreGet("agent_pair_codes", codeHash),
  getDevice: deviceId => firestoreGet("agent_devices", deviceId),
  createPairCode: (codeHash, data) =>
    firestoreCommit([
      updateWrite(
        "agent_pair_codes",
        codeHash,
        { ...data, expires_at: { __timestampIso: data.expires_at } },
        ["created_at"],
        { exists: false }
      )
    ]),
  listShopDevices: shopId =>
    firestoreRunQuery({
      from: [{ collectionId: "agent_devices" }],
      where: {
        fieldFilter: {
          field: { fieldPath: "shop_id" },
          op: "EQUAL",
          value: { stringValue: shopId }
        }
      },
      orderBy: [{ field: { fieldPath: "created_at" }, direction: "DESCENDING" }],
      limit: 25
    }),
  revokeDevice: (deviceId, updateTime) =>
    firestoreCommit([
      updateWrite("agent_devices", deviceId, { revoked: true }, ["revoked_at", "updated_at"], updateTime ? { updateTime } : null)
    ]),
  consumePairCodeAndCreateDevice: (codeHash, pairUpdateTime, { deviceId, deviceData }) =>
    firestoreCommit(
      [
        updateWrite("agent_pair_codes", codeHash, { used: true, paired_device_id: deviceId }, ["used_at"], { updateTime: pairUpdateTime }),
        updateWrite("agent_devices", deviceId, deviceData, ["created_at", "last_seen", "updated_at"], { exists: false })
      ],
      "Pairing code already consumed."
    ),
  touchDevice: (deviceId, agentVersion) =>
    firestoreCommit([
      updateWrite("agent_devices", deviceId, agentVersion ? { agent_version: agentVersion } : { revoked: false }, ["last_seen", "updated_at"])
    ]),
  updateShopPrinters: (shopId, patch, deviceId) => {
    const shopFields = {
      shop_id: patch.shop_id,
      agent_status: patch.agent_status,
      computer_name: patch.computer_name,
      agent_version: patch.agent_version,
      printer_mode: patch.printer_mode,
      pdf_output_dir: patch.pdf_output_dir,
      pdf_server_port: patch.pdf_server_port,
      printers: patch.printers,
      available_printers: patch.available_printers,
      default_printer: patch.default_printer,
      selected_printer: patch.selected_printer,
      printer_status: patch.printer_status,
      agent_error: patch.agent_error
    };
    if (patch.printer !== undefined) shopFields.printer = patch.printer;
    if (patch.printer_auto_selected !== undefined) shopFields.printer_auto_selected = patch.printer_auto_selected;
    const serverFields = ["last_seen", "agent_last_seen", "updated_at"];
    if (patch.markRefreshComplete) serverFields.push("printer_refresh_completed_at");
    if (patch.printerOnlineForTimestamp) serverFields.push("printer_last_seen");
    return firestoreCommit([
      updateWrite("shops", shopId, shopFields, serverFields),
      updateWrite("agent_devices", deviceId, { computer_name: patch.computer_name }, ["last_seen", "updated_at"])
    ]);
  },
  queryPendingOrdersForShop: shopId =>
    firestoreRunQuery({
      from: [{ collectionId: "orders" }],
      where: {
        compositeFilter: {
          op: "AND",
          filters: [
            { fieldFilter: { field: { fieldPath: "shop_id" }, op: "EQUAL", value: { stringValue: shopId } } },
            { fieldFilter: { field: { fieldPath: "printed" }, op: "EQUAL", value: { booleanValue: false } } }
          ]
        }
      },
      orderBy: [{ field: { fieldPath: "created_at" }, direction: "ASCENDING" }],
      limit: 50
    }),
  queryPendingDestinationOrdersForShop: async (
    shopId: string,
    destinationField: DestinationStatusField
  ): Promise<FirestoreOrderDocument[]> => {
    // Reuse the already indexed (shop_id, print_status, created_at) query shape.
    // The owner writes a shared queue marker when requesting either destination;
    // destination state itself remains isolated in its own field.
    const statuses: QueuePrintStatus[] = ["pending", "retry_pending", "printing"];
    const batches = await Promise.all(statuses.map(printStatus => firestoreRunQuery({
      from: [{ collectionId: "orders" }],
      where: {
        compositeFilter: {
          op: "AND",
          filters: [
            { fieldFilter: { field: { fieldPath: "shop_id" }, op: "EQUAL", value: { stringValue: shopId } } },
            { fieldFilter: { field: { fieldPath: "print_status" }, op: "EQUAL", value: { stringValue: printStatus } } }
          ]
        }
      },
      orderBy: [{ field: { fieldPath: "created_at" }, direction: "ASCENDING" }],
      limit: 100
    })));
    const eligibleStatuses = new Set<string>(statuses);
    const unique = new Map<string, FirestoreOrderDocument>();
    const rows: unknown[] = batches.flat();
    for (const value of rows) {
      if (!isFirestoreOrderDocument(value)) continue;
      const destinationStatus = value.data[destinationField];
      if (value.data.shop_id === shopId && typeof destinationStatus === "string" && eligibleStatuses.has(destinationStatus)) {
        unique.set(value.id, value);
      }
    }
    return [...unique.values()];
  },
  queryExpiredCleanupOrders: (shopId, cutoffIso) =>
    firestoreRunQuery({
      from: [{ collectionId: "orders" }],
      where: {
        compositeFilter: {
          op: "AND",
          filters: [
            { fieldFilter: { field: { fieldPath: "shop_id" }, op: "EQUAL", value: { stringValue: shopId } } },
            { fieldFilter: { field: { fieldPath: "files_deleted" }, op: "EQUAL", value: { booleanValue: false } } },
            { fieldFilter: { field: { fieldPath: "created_at" }, op: "LESS_THAN", value: { timestampValue: cutoffIso } } }
          ]
        }
      },
      limit: 40
    }),
  releaseStaleOrderLock: (orderId, updateTime, destination = "legacy") =>
    firestoreCommit([
      updateWrite("orders", orderId, destination === "legacy"
        ? { print_status: "retry_pending", print_lock_id: null, print_lock_until: null, active_print_destination: null }
        : {
            print_status: "retry_pending",
            [destination === "pdf" ? "pdf_status" : "physical_print_status"]: "retry_pending",
            print_lock_id: null,
            print_lock_until: null,
            active_print_destination: null
          }, ["updated_at"], updateTime ? { updateTime } : null)
    ]),
  promoteFailedOrderRetry: (orderId, updateTime) =>
    firestoreCommit([
      updateWrite("orders", orderId, { print_status: "retry_pending" }, ["updated_at"], updateTime ? { updateTime } : null)
    ]),
  acquireOrderLock: (orderId, updateTime, lockData) =>
    firestoreCommit(
      [
        updateWrite(
          "orders",
          orderId,
          {
            status: lockData.status,
            print_lock_id: lockData.print_lock_id,
            print_lock_until: { __timestampIso: lockData.print_lock_until },
            print_job_id: lockData.print_job_id,
            active_print_destination: lockData.destination,
            print_status: "printing",
            print_error: null,
            print_printer: lockData.printer,
            ...(lockData.destination === "pdf" ? { pdf_status: "printing", pdf_error: null } : {}),
            ...(lockData.destination === "physical" ? { physical_print_status: "printing", physical_print_error: null } : {})
          },
          ["print_started_at", "updated_at"],
          updateTime ? { updateTime } : null
        )
      ],
      "Order lock already held."
    ),
  updateOrderFiles: (orderId, files) =>
    firestoreCommit([updateWrite("orders", orderId, { files }, ["updated_at"])]),
  completeOrderJob: (orderId, payload) => {
    const isDestination = payload.destination === "pdf" || payload.destination === "physical";
    const isPdf = payload.destination === "pdf" || (!isDestination && payload.isPdfMode);
    const fields = isDestination
      ? {
          status: payload.destination === "physical" ? payload.status : undefined,
          print_status: payload.nextPrintStatus || (payload.destination === "pdf" ? "pending" : "completed"),
          print_mode: isPdf ? "save_as_pdf" : "physical_printer",
          pdf_status: isPdf ? "completed" : undefined,
          physical_print_status: isPdf ? undefined : "completed",
          pdf_error: isPdf ? null : undefined,
          physical_print_error: isPdf ? undefined : null,
          pdf_generated: isPdf ? true : undefined,
          pdf_output_dir: isPdf ? payload.pdfOutputDir : undefined,
          printed: isPdf ? payload.printed === true : true,
          print_printer: isPdf ? null : payload.printer,
          verified_total: payload.verifiedTotal,
          price_mismatch: payload.priceMismatch,
          print_error: null,
          print_lock_id: null,
          print_lock_until: null,
          active_print_destination: null
        }
      : {
          status: payload.status,
          print_status: "completed",
          print_mode: isPdf ? "save_as_pdf" : "physical_printer",
          pdf_generated: isPdf,
          pdf_output_dir: payload.pdfOutputDir,
          printed: true,
          verified_total: payload.verifiedTotal,
          price_mismatch: payload.priceMismatch,
          print_error: null,
          print_lock_id: null,
          print_lock_until: null
        };
    const cleanFields = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
    const transforms = [
      { fieldPath: "completed_job_ids", appendMissingElements: { values: [{ stringValue: payload.jobId }] } },
      { fieldPath: "updated_at", setToServerValue: "REQUEST_TIME" },
      ...(isPdf ? [{ fieldPath: "pdf_generated_at", setToServerValue: "REQUEST_TIME" }] : [])
    ];
    if (!isDestination || !isPdf) transforms.push({ fieldPath: "print_completed_at", setToServerValue: "REQUEST_TIME" });
    if (!isDestination || !isPdf) transforms.push({ fieldPath: "printed_at", setToServerValue: "REQUEST_TIME" });
    if (isDestination && isPdf) transforms.push({ fieldPath: "pdf_completed_at", setToServerValue: "REQUEST_TIME" });
    if (isDestination && !isPdf) transforms.push({ fieldPath: "physical_print_completed_at", setToServerValue: "REQUEST_TIME" });
    return firestoreCommit([{
      update: { name: `${FIRESTORE_ROOT}/orders/${orderId}`, fields: encodeFields(cleanFields) },
      updateMask: { fieldPaths: Object.keys(cleanFields) },
      updateTransforms: transforms
    }]);
  },
  markOrderFilesDeleted: (orderId, { files, allDeleted, reason, error }) =>
    firestoreCommit([
      updateWrite("orders", orderId, {
        files,
        files_deleted: allDeleted,
        file_deleted_reason: reason,
        file_delete_error: error
      }, allDeleted ? ["files_deleted_at", "updated_at"] : ["updated_at"])
    ]),
  resetOrderPendingOffline: (orderId, errMsg) =>
    firestoreCommit([
      updateWrite("orders", orderId, {
        print_status: "pending",
        print_error: errMsg,
        print_lock_id: null,
        print_lock_until: null
      }, ["updated_at"])
    ]),
  resetDestinationPendingOffline: (orderId: string, destination: PrintDestination, errMsg: string) => {
    const statusField = destination === "pdf" ? "pdf_status" : "physical_print_status";
    const errorField = destination === "pdf" ? "pdf_error" : "physical_print_error";
    return firestoreCommit([updateWrite("orders", orderId, {
      [statusField]: "pending",
      [errorField]: errMsg,
      print_status: "pending",
      print_lock_id: null,
      print_lock_until: null,
      active_print_destination: null
    }, ["updated_at"])]);
  },
  markDestinationPrintFailed: (
    orderId: string,
    destination: PrintDestination,
    { nextRetries, errorText, nextPrintStatus }: DestinationPrintFailure
  ) => {
    const statusField = destination === "pdf" ? "pdf_status" : "physical_print_status";
    const errorField = destination === "pdf" ? "pdf_error" : "physical_print_error";
    const attemptsField = destination === "pdf" ? "pdf_attempts" : "physical_print_attempts";
    return firestoreCommit([updateWrite("orders", orderId, {
      [statusField]: "failed",
      [errorField]: errorText,
      [attemptsField]: nextRetries,
      print_status: nextPrintStatus || "failed",
      print_lock_id: null,
      print_lock_until: null,
      active_print_destination: null
    }, ["last_print_attempt_at", "updated_at"])]);
  },
  markOrderPrintFailed: (orderId, { nextRetries, errorText }) =>
    firestoreCommit([
      updateWrite("orders", orderId, {
        print_status: "failed",
        retry_count: nextRetries,
        print_attempts: nextRetries,
        print_error: errorText,
        print_lock_id: null,
        print_lock_until: null
      }, ["last_print_attempt_at", "updated_at"])
    ]),
  updateTestPrintResult: (shopId, { ok, printer, error }) =>
    firestoreCommit([
      updateWrite(
        "shops",
        shopId,
        ok
          ? { printer_status: "online", test_print_status: "completed", test_print_printer: printer, test_print_error: null }
          : { test_print_status: "failed", test_print_printer: printer, test_print_error: error },
        ok
          ? ["printer_last_seen", "last_seen", "agent_last_seen", "test_print_completed_at", "updated_at"]
          : ["test_print_completed_at", "updated_at"]
      )
    ]),
  addPrintLog: (shopId, entry) =>
    firestoreCommit([
      updateWrite("print_logs", crypto.randomUUID(), { shop_id: shopId, ...entry }, ["created_at"], { exists: false })
    ]).catch(() => {})
};

const storage = {
  async createSignedDownloadUrl(objectPath, expiresSec) {
    const supa = getSupabaseAdmin();
    const { data, error } = await supa.storage.from(STORAGE_BUCKET).createSignedUrl(objectPath, expiresSec);
    if (error || !data?.signedUrl) {
      throw new HttpError(502, `Failed to sign download URL: ${error?.message || "unavailable"}`, "storage_sign_failed");
    }
    return data.signedUrl;
  },
  async removeFiles(paths) {
    const supa = getSupabaseAdmin();
    const { error } = await supa.storage.from(STORAGE_BUCKET).remove(paths);
    if (error && !/not found/i.test(error.message || "")) {
      return { deletedPaths: [], errors: [error.message] };
    }
    return { deletedPaths: paths, errors: [] };
  }
};

Deno.serve(async req => {
  const origin = req.headers.get("origin") || "";
  const corsHeaders = buildCorsHeaders(origin, ALLOWED_ORIGINS);
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  const url = new URL(req.url);
  if (req.method === "GET" && url.pathname.replace(/\/+$/, "").endsWith("/health")) {
    const diag = getGatewayEnvDiagnostics();
    return new Response(JSON.stringify({ function: "agent-gateway", ...diag }), {
      status: diag.ok ? 200 : 503,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  }
  try {
    const bodyJson = req.method === "POST" ? await req.json().catch(() => null) : null;
    if (req.method === "POST" && (!bodyJson || typeof bodyJson !== "object")) {
      throw new HttpError(400, "Expected JSON request body.", "invalid_json");
    }
    const clientIp =
      req.headers.get("cf-connecting-ip") ||
      (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
      "unknown";
    const result = await handleAgentGatewayRequest({
      method: req.method,
      pathname: url.pathname,
      headers: req.headers,
      bodyJson,
      clientIp,
      config: { agentTokenSecret: AGENT_TOKEN_SECRET },
      firestore,
      storage,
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
    return new Response(JSON.stringify({ error: err?.message || "Agent gateway error.", code }), {
      status,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  }
});
