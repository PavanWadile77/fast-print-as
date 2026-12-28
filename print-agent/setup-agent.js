#!/usr/bin/env node
"use strict";

const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const admin = require("firebase-admin");
const { createClient } = require("@supabase/supabase-js");
const { discoverWindowsPrinters, parseConfiguredShopIds } = require("./agent");

const AGENT_DIR = __dirname;
const ENV_PATH = path.resolve(AGENT_DIR, ".env");
const ENV_EXAMPLE_PATH = path.resolve(AGENT_DIR, ".env.example");

function ensureEnvFromExample() {
  if (!fs.existsSync(ENV_PATH) && fs.existsSync(ENV_EXAMPLE_PATH)) {
    fs.copyFileSync(ENV_EXAMPLE_PATH, ENV_PATH);
    return true;
  }
  return false;
}

function readEnvMap(envPath = ENV_PATH) {
  if (!fs.existsSync(envPath)) return {};
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  const map = {};
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    map[key] = val;
  }
  return map;
}

function normalizePrivateKey(rawKey) {
  if (typeof rawKey !== "string") return "";
  return rawKey.includes("\\n") ? rawKey.replace(/\\n/g, "\n") : rawKey;
}

function validateServiceAccountFile(credPathRaw, expectedProjectId = "fastprint-app-2026") {
  if (!credPathRaw) {
    return { exists: false, valid: false, projectId: "", clientEmail: "", error: "GOOGLE_APPLICATION_CREDENTIALS not set" };
  }
  const resolved = path.isAbsolute(credPathRaw) ? credPathRaw : path.resolve(AGENT_DIR, credPathRaw);
  if (!fs.existsSync(resolved)) {
    return { exists: false, valid: false, resolvedPath: resolved, projectId: "", clientEmail: "", error: "Service-account JSON file not found" };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(resolved, "utf8"));
    const isSa = parsed?.type === "service_account";
    const normalizedKey = normalizePrivateKey(parsed?.private_key);
    const hasKey = normalizedKey.includes("BEGIN PRIVATE KEY");
    const hasEmail = typeof parsed?.client_email === "string" && parsed.client_email.includes("@");
    const projectId = String(parsed?.project_id || "");
    const projectMatch = !expectedProjectId || projectId === expectedProjectId;
    let rsaKeyParseOk = false;
    if (hasKey) {
      try {
        const keyObj = crypto.createPrivateKey(normalizedKey);
        rsaKeyParseOk = keyObj.asymmetricKeyType === "rsa";
      } catch {
        rsaKeyParseOk = false;
      }
    }
    if (!isSa || !hasKey || !rsaKeyParseOk || !hasEmail || !projectMatch) {
      return {
        exists: true,
        valid: false,
        resolvedPath: resolved,
        projectId,
        clientEmail: String(parsed?.client_email || ""),
        error: !projectMatch
          ? `Unexpected project_id "${projectId}" (expected "${expectedProjectId}")`
          : "Invalid or malformed Firebase service-account JSON"
      };
    }
    return {
      exists: true,
      valid: true,
      resolvedPath: resolved,
      projectId,
      clientEmail: String(parsed.client_email),
      error: ""
    };
  } catch (err) {
    return { exists: true, valid: false, resolvedPath: resolved, projectId: "", clientEmail: "", error: `Unreadable JSON: ${err.message}` };
  }
}

async function verifyServiceAccountWithGoogle(resolvedCredPath, fetchImpl = globalThis.fetch) {
  try {
    const parsed = JSON.parse(fs.readFileSync(resolvedCredPath, "utf8"));
    const clientEmail = String(parsed?.client_email || "");
    const keyId = String(parsed?.private_key_id || "");
    const normalizedKey = normalizePrivateKey(parsed?.private_key);
    if (!clientEmail || !keyId || !normalizedKey) {
      return { checked: false, activeKeyFound: false, signatureVerified: false, activeKeyCount: 0, error: "Missing service-account metadata" };
    }
    const url = `https://www.googleapis.com/robot/v1/metadata/x509/${encodeURIComponent(clientEmail)}`;
    const res = await fetchImpl(url);
    if (!res.ok) {
      return { checked: false, activeKeyFound: false, signatureVerified: false, activeKeyCount: 0, error: `Public cert lookup HTTP ${res.status}` };
    }
    const certs = await res.json();
    const activeIds = Object.keys(certs || {});
    const activeKeyFound = activeIds.includes(keyId);
    if (!activeKeyFound) {
      return {
        checked: true,
        activeKeyFound: false,
        signatureVerified: false,
        activeKeyCount: activeIds.length,
        error: `Service-account key is revoked or deleted in Google Cloud IAM (not present among the ${activeIds.length} active keys for ${clientEmail}).`
      };
    }
    const pub = crypto.createPublicKey(certs[keyId]);
    const priv = crypto.createPrivateKey(normalizedKey);
    const sig = crypto.sign("RSA-SHA256", Buffer.from("fastprint-key-check"), priv);
    const signatureVerified = crypto.verify("RSA-SHA256", Buffer.from("fastprint-key-check"), pub, sig);
    return {
      checked: true,
      activeKeyFound: true,
      signatureVerified,
      activeKeyCount: activeIds.length,
      error: signatureVerified ? "" : "Local private key does not match Google's active public certificate."
    };
  } catch (err) {
    return { checked: false, activeKeyFound: false, signatureVerified: false, activeKeyCount: 0, error: err.message };
  }
}

function initFirebaseForCheck(resolvedCredPath, projectId) {
  if (admin.apps.length) return admin.app();
  const sa = JSON.parse(fs.readFileSync(resolvedCredPath, "utf8"));
  if (typeof sa.private_key === "string") {
    sa.private_key = normalizePrivateKey(sa.private_key);
  }
  return admin.initializeApp({
    credential: admin.credential.cert(sa),
    projectId: sa.project_id || projectId || "fastprint-app-2026"
  });
}

async function inspectLocalSetup() {
  ensureEnvFromExample();
  const env = readEnvMap();
  const projectId = env.FIREBASE_PROJECT_ID || process.env.FIREBASE_PROJECT_ID || "fastprint-app-2026";
  const credSetting = env.GOOGLE_APPLICATION_CREDENTIALS || process.env.GOOGLE_APPLICATION_CREDENTIALS || "../secrets/service-account.json";
  const cred = validateServiceAccountFile(credSetting, projectId);
  const { shopIds, invalid: invalidShopIds } = parseConfiguredShopIds({
    SHOP_ID: env.SHOP_ID || process.env.SHOP_ID || "",
    SHOP_IDS: env.SHOP_IDS || process.env.SHOP_IDS || ""
  });
  const supabaseUrl = (env.SUPABASE_URL || process.env.SUPABASE_URL || "https://loxtnccfwlwmfjujrhiq.supabase.co").trim();
  const supabaseBucket = (env.SUPABASE_STORAGE_BUCKET || process.env.SUPABASE_STORAGE_BUCKET || "print-files").trim();
  const serviceRoleKey = (env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  const pdfOutputDir = path.resolve(AGENT_DIR, env.PDF_OUTPUT_DIR || process.env.PDF_OUTPUT_DIR || "saved-pdfs");

  let pdfDirWritable = false;
  try {
    fs.mkdirSync(pdfOutputDir, { recursive: true });
    const probe = path.join(pdfOutputDir, `.probe-${process.pid}.tmp`);
    fs.writeFileSync(probe, "ok");
    fs.rmSync(probe, { force: true });
    pdfDirWritable = true;
  } catch {
    pdfDirWritable = false;
  }

  let detectedPrinters = [];
  try {
    detectedPrinters = await discoverWindowsPrinters({ includeVirtual: true });
  } catch {
    detectedPrinters = [];
  }

  const missing = [];
  if (!cred.valid) missing.push("GOOGLE_APPLICATION_CREDENTIALS");
  if (!serviceRoleKey) missing.push("SUPABASE_SERVICE_ROLE_KEY");
  if (!shopIds.length) missing.push("SHOP_ID / SHOP_IDS");
  if (invalidShopIds.length) missing.push(`INVALID_SHOP_IDS(${invalidShopIds.join(",")})`);

  return {
    ready: missing.length === 0 && pdfDirWritable,
    missing,
    envExists: fs.existsSync(ENV_PATH),
    projectId,
    cred,
    shopIdConfigured: shopIds.length > 0 && invalidShopIds.length === 0,
    shopIdsConfiguredCount: shopIds.length,
    shopIdPreview: shopIds.length ? shopIds.map(id => `${id.slice(0, 6)}...`).join(", ") : "",
    invalidShopIds,
    supabaseUrl,
    supabaseBucket,
    supabaseServiceRoleConfigured: Boolean(serviceRoleKey),
    pdfOutputDir,
    pdfDirWritable,
    physicalPrinters: detectedPrinters.filter(p => !p.virtual).map(p => ({ name: p.name, status: p.status, online: p.online, default: p.default })),
    virtualPrinters: detectedPrinters.filter(p => p.virtual).map(p => ({ name: p.name, status: p.status, default: p.default }))
  };
}

async function listShopsFromFirestore() {
  const status = await inspectLocalSetup();
  if (!status.cred.valid) {
    return { ok: false, error: status.cred.error, shops: [] };
  }
  initFirebaseForCheck(status.cred.resolvedPath, status.projectId);
  const authUids = new Set();
  try {
    const usersRes = await admin.auth().listUsers(500);
    for (const u of usersRes.users || []) authUids.add(u.uid);
  } catch {
    // Keep going even if auth listUsers is unavailable; verifiedOwner defaults conservatively
  }
  const snap = await admin.firestore().collection("shops").limit(50).get();
  const shops = snap.docs.map(d => {
    const data = d.data() || {};
    const ownerEmail = String(data.owner_email || "");
    const verifiedOwner = authUids.has(d.id) && !/@example\.com$/i.test(ownerEmail);
    return {
      id: d.id,
      shop_name: String(data.shop_name || "Unnamed Shop"),
      owner_email: ownerEmail,
      printer: String(data.printer || ""),
      verifiedOwner
    };
  });
  return { ok: true, shops };
}

async function validateAllConnections() {
  const status = await inspectLocalSetup();
  const env = readEnvMap();
  const { shopIds, invalid: invalidShopIds } = parseConfiguredShopIds({
    SHOP_ID: env.SHOP_ID || process.env.SHOP_ID || "",
    SHOP_IDS: env.SHOP_IDS || process.env.SHOP_IDS || ""
  });
  const checks = {
    envFile: status.envExists,
    serviceAccount: status.cred.valid,
    serviceAccountActive: false,
    shopIdConfigured: status.shopIdConfigured,
    shopIdsCount: shopIds.length,
    supabaseKeyConfigured: status.supabaseServiceRoleConfigured,
    pdfDirWritable: status.pdfDirWritable,
    firebaseConnection: false,
    shopDocFound: false,
    validatedShops: [],
    missingShopIds: [],
    supabaseConnection: false,
    errors: []
  };

  if (!status.cred.valid) checks.errors.push(status.cred.error);
  if (!shopIds.length) checks.errors.push("SHOP_ID / SHOP_IDS is missing in print-agent/.env");
  if (invalidShopIds.length) checks.errors.push(`Invalid SHOP_ID / SHOP_IDS format: ${invalidShopIds.join(", ")}`);
  if (!status.supabaseServiceRoleConfigured) checks.errors.push("SUPABASE_SERVICE_ROLE_KEY is missing in print-agent/.env");
  if (!status.pdfDirWritable) checks.errors.push(`Cannot write to PDF output folder: ${status.pdfOutputDir}`);

  if (status.cred.valid) {
    const certRes = await verifyServiceAccountWithGoogle(status.cred.resolvedPath);
    if (certRes.checked && (!certRes.activeKeyFound || !certRes.signatureVerified)) {
      checks.serviceAccountActive = false;
      checks.errors.push(certRes.error);
    } else if (certRes.checked) {
      checks.serviceAccountActive = true;
    }

    try {
      initFirebaseForCheck(status.cred.resolvedPath, status.projectId);
      if (shopIds.length) {
        let allFound = true;
        for (const sid of shopIds) {
          const docSnap = await admin.firestore().collection("shops").doc(sid).get();
          checks.firebaseConnection = true;
          if (!docSnap.exists) {
            allFound = false;
            checks.missingShopIds.push(sid);
            checks.errors.push(`Shop document not found in Firestore for configured SHOP_ID: ${sid}`);
          } else {
            const d = docSnap.data() || {};
            checks.validatedShops.push({
              id: sid,
              shop_name: String(d.shop_name || sid),
              printer: String(d.printer || "")
            });
          }
        }
        checks.shopDocFound = allFound && checks.validatedShops.length === shopIds.length;
      } else {
        await admin.firestore().collection("public_shops").limit(1).get();
        checks.firebaseConnection = true;
      }
      if (!certRes.checked) checks.serviceAccountActive = true;
    } catch (err) {
      const msg = String(err?.message || "");
      if (certRes.checked && !certRes.activeKeyFound) {
        checks.errors.push("Firebase Admin failed (16 UNAUTHENTICATED) because the service-account key is revoked or deleted.");
      } else {
        checks.errors.push(`Firebase Admin error: ${msg}`);
      }
    }
  }

  const serviceRoleKey = (env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (serviceRoleKey) {
    try {
      const supabase = createClient(status.supabaseUrl, serviceRoleKey, {
        auth: { persistSession: false, autoRefreshToken: false }
      });
      const { data, error } = await supabase.storage.getBucket(status.supabaseBucket);
      if (error || !data) {
        checks.errors.push(`Supabase Storage check failed: ${error?.message || "bucket unavailable"}`);
      } else {
        checks.supabaseConnection = true;
      }
    } catch (err) {
      checks.errors.push(`Supabase Storage error: ${err.message}`);
    }
  }

  const ok =
    checks.envFile &&
    checks.serviceAccount &&
    checks.serviceAccountActive &&
    checks.shopIdConfigured &&
    checks.supabaseKeyConfigured &&
    checks.pdfDirWritable &&
    checks.firebaseConnection &&
    checks.shopDocFound &&
    checks.supabaseConnection &&
    checks.errors.length === 0;

  return { ready: ok, ok, status, checks };
}

if (require.main === module) {
  const rawArgs = process.argv.slice(2);
  const args = new Set(rawArgs);
  (async () => {
    if (args.has("--check-candidate")) {
      const candPath = rawArgs[rawArgs.indexOf("--check-candidate") + 1] || "";
      const fileRes = validateServiceAccountFile(candPath, "fastprint-app-2026");
      if (!fileRes.valid) {
        console.log(JSON.stringify({ active: false, valid: false, error: fileRes.error }));
        process.exit(1);
      }
      const certRes = await verifyServiceAccountWithGoogle(fileRes.resolvedPath);
      const active = certRes.checked ? (certRes.activeKeyFound && certRes.signatureVerified) : true;
      console.log(JSON.stringify({ active, valid: true, clientEmail: fileRes.clientEmail, error: certRes.error || "" }));
      process.exit(active ? 0 : 1);
    }
    if (args.has("--list-shops")) {
      const res = await listShopsFromFirestore();
      console.log(JSON.stringify(res));
      process.exit(res.ok ? 0 : 1);
    }
    if (args.has("--validate-all")) {
      const res = await validateAllConnections();
      console.log(JSON.stringify(res));
      process.exit(res.ready ? 0 : 2);
    }
    const status = await inspectLocalSetup();
    console.log(JSON.stringify(status));
    process.exit(status.ready ? 0 : 2);
  })().catch(err => {
    console.error(JSON.stringify({ ready: false, ok: false, error: err.message }));
    process.exit(1);
  });
}

module.exports = {
  ensureEnvFromExample,
  readEnvMap,
  normalizePrivateKey,
  validateServiceAccountFile,
  verifyServiceAccountWithGoogle,
  inspectLocalSetup,
  listShopsFromFirestore,
  validateAllConnections
};
