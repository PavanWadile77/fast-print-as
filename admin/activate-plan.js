#!/usr/bin/env node
"use strict";

const path = require("path");
const fs = require("fs");
require("dotenv").config({ path: path.resolve(__dirname, ".env") });
require("dotenv").config({ path: path.resolve(__dirname, "..", ".env") });

const admin = require("firebase-admin");

const PLANS = {
  weekly: { days: 7, priceInr: 49 },
  monthly: { days: 28, priceInr: 149 },
  yearly: { days: 365, priceInr: 999 }
};

function initAdmin() {
  if (admin.apps.length) return;
  const projectId = process.env.FIREBASE_PROJECT_ID || "fastprint-app-2026";
  const credPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;

  if (process.env.FIRESTORE_EMULATOR_HOST) {
    admin.initializeApp({ projectId });
    return;
  }

  if (!credPath) {
    throw new Error("Set GOOGLE_APPLICATION_CREDENTIALS to the path of your Firebase service-account JSON file.");
  }
  const resolved = path.isAbsolute(credPath) ? credPath : path.resolve(__dirname, credPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Service account JSON not found at: ${resolved}`);
  }
  const serviceAccount = JSON.parse(fs.readFileSync(resolved, "utf8"));
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    projectId: serviceAccount.project_id || projectId
  });
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--shop" && argv[i + 1]) out.shop = argv[++i];
    else if (a === "--plan" && argv[i + 1]) out.plan = argv[++i];
    else if (a === "--list-requests") out.listRequests = true;
    else if (a === "--suspend") out.suspend = true;
    else if (a === "--unsuspend") out.unsuspend = true;
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  initAdmin();
  const db = admin.firestore();

  if (args.listRequests) {
    const snap = await db.collection("shops").where("plan_requested", "in", ["weekly", "monthly", "yearly"]).get();
    if (snap.empty) {
      console.log("No pending subscription requests.");
      return;
    }
    snap.forEach(doc => {
      const s = doc.data();
      console.log(`${doc.id} | ${s.shop_name} | requested=${s.plan_requested} | ref=FP-${doc.id}-${s.plan_requested}`);
    });
    return;
  }

  if (!args.shop) {
    console.error("Usage:");
    console.error("  node activate-plan.js --list-requests");
    console.error("  node activate-plan.js --shop <shopId> --plan <weekly|monthly|yearly>");
    console.error("  node activate-plan.js --shop <shopId> --suspend | --unsuspend");
    process.exit(1);
  }

  const shopRef = db.collection("shops").doc(args.shop);
  const publicShopRef = db.collection("public_shops").doc(args.shop);
  const snap = await shopRef.get();
  if (!snap.exists) {
    throw new Error(`Shop not found: ${args.shop}`);
  }

  if (args.suspend || args.unsuspend) {
    const account_status = args.suspend ? "suspended" : "active";
    const batch = db.batch();
    batch.update(shopRef, {
      account_status,
      updated_at: admin.firestore.FieldValue.serverTimestamp()
    });
    batch.set(publicShopRef, {
      account_status,
      updated_at: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    await batch.commit();
    console.log(`Shop ${args.shop} account_status updated to ${account_status}`);
    return;
  }

  const planSpec = PLANS[args.plan];
  if (!planSpec) {
    throw new Error(`Invalid --plan "${args.plan}". Use "weekly", "monthly", or "yearly".`);
  }

  const current = snap.data();
  const nowMs = Date.now();
  const existingExpMs = current.plan_expires_at?.toMillis ? current.plan_expires_at.toMillis() : 0;
  const isEarlyRenewal = existingExpMs > nowMs;
  const baseMs = Math.max(nowMs, existingExpMs);
  const newExpiresAt = admin.firestore.Timestamp.fromMillis(baseMs + planSpec.days * 86400 * 1000);
  const existingStartTs = current.subscription_started_at || current.created_at;
  const startedAt = isEarlyRenewal && existingStartTs ? existingStartTs : admin.firestore.Timestamp.fromMillis(nowMs);

  const batch = db.batch();
  batch.update(shopRef, {
    plan: args.plan,
    subscription_status: "active",
    subscription_started_at: startedAt,
    plan_active: true,
    plan_requested: "",
    account_status: "active",
    plan_expires_at: newExpiresAt,
    updated_at: admin.firestore.FieldValue.serverTimestamp()
  });
  batch.set(publicShopRef, {
    id: args.shop,
    shop_name: current.shop_name,
    phone: current.phone,
    address: current.address,
    city: current.city,
    upi: current.upi,
    rates: current.rates,
    plan_active: true,
    plan_expires_at: newExpiresAt,
    account_status: "active",
    updated_at: admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true });
  await batch.commit();

  console.log(`Activated ${args.plan} plan (₹${planSpec.priceInr}, +${planSpec.days} days) for shop ${args.shop}.`);
  console.log(`New expiry: ${newExpiresAt.toDate().toISOString()}`);
}

main().catch(err => {
  console.error("Admin script failed:", err.message);
  process.exit(1);
});
