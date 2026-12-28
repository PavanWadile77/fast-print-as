#!/usr/bin/env node
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { execFileSync } = require("child_process");

const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds
} = require("@firebase/rules-unit-testing");
const { initializeApp, deleteApp } = require("firebase/app");
const {
  getAuth,
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut
} = require("firebase/auth");
const {
  getFirestore,
  connectFirestoreEmulator,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  writeBatch,
  collection,
  query,
  where,
  orderBy,
  limit,
  getDocs,
  onSnapshot,
  serverTimestamp,
  Timestamp
} = require("firebase/firestore");
const { pathToFileURL } = require("url");
const { PDFDocument } = require("pdf-lib");

const admin = require("../print-agent/node_modules/firebase-admin");
const agentMod = require("../print-agent/agent.js");

const PROJECT_ID = "fastprint-app-2026";
const BUCKET_NAME = "print-files";
const HOSTING_URL = "http://127.0.0.1:5000";

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err.stack || err.message });
    console.error(`FAIL  ${name}\n      ${err.stack || err.message}`);
  }
}

async function createSamplePdf(pageCount = 3) {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) {
    const p = pdf.addPage([595, 842]);
    p.drawText(`FastPrint Test Page ${i + 1}`, { x: 50, y: 780, size: 18 });
  }
  return Buffer.from(await pdf.save());
}

function createSamplePng() {
  return Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==",
    "base64"
  );
}

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function buildValidOrderPayload(shopId, orderId, rates, overrides = {}) {
  const file0 = {
    bucket: BUCKET_NAME,
    name: "notes.pdf",
    path: `uploads/${shopId}/${orderId}/0-notes.pdf`,
    content_type: "application/pdf",
    size: 10240,
    page_count: 5,
    billable_pages: 4,
    copies: 2,
    color: "B&W",
    sides: "Double",
    paper: "A4",
    orientation: "Portrait",
    pages: "1-3, 5",
    binding: "Spiral",
    urgency: "Express",
    summary: "2 copies | B&W | Double-sided | A4 | Portrait | Pages 1-3, 5 | Spiral bind | EXPRESS",
    price: round2(4 * rates.bw * 0.85 * 2 + rates.spiral * 2 + rates.express),
    printed: false,
    deleted: false
  };
  return {
    id: orderId,
    shop_id: shopId,
    token: "4242",
    customer_name: "Test Customer",
    phone: "9876543210",
    payment: "UPI",
    status: "Received",
    total: file0.price,
    files: [file0],
    printed: false,
    files_deleted: false,
    printed_at: null,
    print_error: null,
    retry_count: 0,
    created_at: serverTimestamp(),
    updated_at: serverTimestamp(),
    ...overrides
  };
}

async function createShopPair(db, uid, email, shopName, ownerName, phone, upi, rates) {
  const trialExpiry = Timestamp.fromMillis(Date.now() + 30 * 86400 * 1000);
  const batch = writeBatch(db);
  batch.set(doc(db, "shops", uid), {
    id: uid,
    owner_uid: uid,
    owner_email: email,
    shop_name: shopName,
    owner_name: ownerName,
    phone,
    address: "12 MG Road",
    city: "Pune",
    upi,
    rates,
    auto_print: true,
    printer: "",
    printers: [],
    agent_last_seen: null,
    plan: "trial",
    plan_active: true,
    plan_expires_at: trialExpiry,
    plan_requested: "",
    account_status: "active",
    created_at: serverTimestamp(),
    updated_at: serverTimestamp()
  });
  batch.set(doc(db, "public_shops", uid), {
    id: uid,
    shop_name: shopName,
    phone,
    address: "12 MG Road",
    city: "Pune",
    upi,
    rates,
    plan_active: true,
    plan_expires_at: trialExpiry,
    account_status: "active",
    updated_at: serverTimestamp()
  });
  await batch.commit();
}

async function run() {
  const rulesDir = path.resolve(__dirname, "..");
  const firestoreRules = fs.readFileSync(path.join(rulesDir, "firestore.rules"), "utf8");
  const storageRules = fs.readFileSync(path.join(rulesDir, "storage.rules"), "utf8");

  const testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { host: "127.0.0.1", port: 8080, rules: firestoreRules }
  });

  await testEnv.clearFirestore();

  process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
  process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
  process.env.FIREBASE_PROJECT_ID = PROJECT_ID;

  if (!admin.apps.length) {
    admin.initializeApp({ projectId: PROJECT_ID });
  }
  const adminDb = admin.firestore();

  const supaStore = new Map();
  const mockSupabaseStorage = {
    buckets: new Map([[BUCKET_NAME, { id: BUCKET_NAME, public: false, file_size_limit: 20 * 1024 * 1024 }]]),
    async getBucket(id) {
      const b = this.buckets.get(id);
      return b ? { data: b, error: null } : { data: null, error: { message: "Not found" } };
    },
    async createBucket(id, opts) {
      this.buckets.set(id, { id, public: Boolean(opts?.public) });
      return { data: { name: id }, error: null };
    },
    from(bucketId) {
      return {
        async createSignedUploadUrl(objPath) {
          return {
            data: { signedUrl: `https://loxtnccfwlwmfjujrhiq.supabase.co/storage/v1/object/upload/sign/${bucketId}/${objPath}?token=sim`, token: "sim", path: objPath },
            error: null
          };
        },
        async createSignedUrl(objPath, exp) {
          return supaStore.has(`${bucketId}/${objPath}`)
            ? { data: { signedUrl: `https://loxtnccfwlwmfjujrhiq.supabase.co/storage/v1/object/sign/${bucketId}/${objPath}?token=dl&exp=${exp}` }, error: null }
            : { data: null, error: { message: "Object not found" } };
        },
        async remove(paths) {
          for (const p of paths) supaStore.delete(`${bucketId}/${p}`);
          return { data: paths, error: null };
        }
      };
    }
  };
  const supaAgentAdapter = {
    async saveMock(objPath, buf) { supaStore.set(`${BUCKET_NAME}/${objPath}`, Buffer.from(buf)); },
    hasMock(objPath) { return supaStore.has(`${BUCKET_NAME}/${objPath}`); },
    async downloadToFile(fileObj, dest) {
      const buf = supaStore.get(`${fileObj.bucket || BUCKET_NAME}/${fileObj.path}`);
      if (!buf) throw new Error(`Object not found: ${fileObj.path}`);
      fs.writeFileSync(dest, buf);
      return dest;
    },
    async removeFile(fileObj) {
      supaStore.delete(`${fileObj.bucket || BUCKET_NAME}/${fileObj.path}`);
    }
  };

  const clientApp = initializeApp({
    apiKey: "demo-fastprint-emulator",
    authDomain: "fastprint-app-2026.firebaseapp.com",
    projectId: PROJECT_ID,
    storageBucket: BUCKET_NAME,
    appId: "1:000000000000:web:test"
  }, "client-test");

  const clientAuth = getAuth(clientApp);
  const clientDb = getFirestore(clientApp);
  connectAuthEmulator(clientAuth, "http://127.0.0.1:9099", { disableWarnings: true });
  connectFirestoreEmulator(clientDb, "127.0.0.1", 8080);

  let shopAId = "";
  let shopBId = "";
  const expiredShopId = "expired-shop-uid";
  const suspendedShopId = "suspended-shop-uid";
  const defaultRates = { bw: 2, color: 10, spiral: 30, staple: 2, express: 10 };

  await test("1. Hybrid Firebase + Supabase Storage project files exist and zero Firebase Storage imports remain", async () => {
    const html = fs.readFileSync(path.join(rulesDir, "public", "index.html"), "utf8");
    const appJs = fs.readFileSync(path.join(rulesDir, "public", "app.js"), "utf8");
    const agentJs = fs.readFileSync(path.join(rulesDir, "print-agent", "agent.js"), "utf8");
    const pkg = fs.readFileSync(path.join(rulesDir, "print-agent", "package.json"), "utf8");
    assert(html.includes("/supabase-config.js"), "Missing /supabase-config.js in index.html");
    assert(!/firebase-storage\.js/.test(appJs), "app.js must not use Firebase Storage");
    assert(!/admin\.storage\s*\(/.test(agentJs), "agent.js must not use admin.storage()");
    assert(pkg.includes('"@supabase/supabase-js": "'), "print-agent missing pinned @supabase/supabase-js");
    assert(fs.existsSync(path.join(rulesDir, "supabase", "config.toml")));
    assert(fs.existsSync(path.join(rulesDir, "supabase", "functions", "storage-proxy", "index.ts")));
    assert(fs.existsSync(path.join(rulesDir, "supabase", "functions", "storage-proxy", "logic.mjs")));
    assert(fs.existsSync(path.join(rulesDir, "package.json")));
    assert(fs.existsSync(path.join(rulesDir, "print-agent", ".env.example")));
    assert(fs.existsSync(path.join(rulesDir, "public", "404.html")));
    assert(html.includes('id="cRates"'), "Customer rates display container missing");
    assert(appJs.includes("parsePageRangeStrict"), "Strict page-range validation missing");
  });

  await test("2. Firebase Hosting serves /, ?shop=, configs, assets, and proper 404 page", async () => {
    const rHome = await fetch(`${HOSTING_URL}/`);
    assert.strictEqual(rHome.status, 200);
    assert(/Fast\s*Print/i.test(await rHome.text()));

    const rShop = await fetch(`${HOSTING_URL}/?shop=test-shop`);
    assert.strictEqual(rShop.status, 200);

    const rCfg = await fetch(`${HOSTING_URL}/firebase-config.js`);
    assert.strictEqual(rCfg.status, 200);

    const rSupaCfg = await fetch(`${HOSTING_URL}/supabase-config.js`);
    assert.strictEqual(rSupaCfg.status, 200);

    const rApp = await fetch(`${HOSTING_URL}/app.js`);
    assert.strictEqual(rApp.status, 200);

    const r404 = await fetch(`${HOSTING_URL}/nonexistent-route-12345`);
    assert.strictEqual(r404.status, 404);
    assert((await r404.text()).includes("Page not found"));
  });

  await test("3. Auth registration, atomic shops+public_shops 30-day trial creation, login & logout", async () => {
    const credA = await createUserWithEmailAndPassword(clientAuth, "ownera@fastprint.test", "secret123");
    shopAId = credA.user.uid;
    await createShopPair(clientDb, shopAId, credA.user.email, "Alpha Print Hub", "Alice Owner", "9876543210", "alphaprint@okaxis", defaultRates);

    const snapA = await getDoc(doc(clientDb, "shops", shopAId));
    const pubA = await getDoc(doc(clientDb, "public_shops", shopAId));
    assert(snapA.exists() && pubA.exists());
    assert.strictEqual(snapA.data().plan, "trial");
    assert.strictEqual(pubA.data().owner_email, undefined, "public_shops must not contain owner_email");

    await signOut(clientAuth);
    assert.strictEqual(clientAuth.currentUser, null);
    await signInWithEmailAndPassword(clientAuth, "ownera@fastprint.test", "secret123");
    assert.strictEqual(clientAuth.currentUser.uid, shopAId);
    await signOut(clientAuth);

    const credB = await createUserWithEmailAndPassword(clientAuth, "ownerb@fastprint.test", "secret123");
    shopBId = credB.user.uid;
    await createShopPair(clientDb, shopBId, credB.user.email, "Beta Print", "Bob Owner", "9123456789", "betaprint@ybl", defaultRates);
    await signOut(clientAuth);

    // Seed expired and suspended shops via Admin SDK
    const pastTs = admin.firestore.Timestamp.fromMillis(Date.now() - 86400 * 1000);
    await adminDb.collection("shops").doc(expiredShopId).set({
      id: expiredShopId, owner_uid: expiredShopId, owner_email: "exp@fastprint.test",
      shop_name: "Expired Shop", owner_name: "Exp", phone: "9000000001", address: "Old", city: "Mumbai", upi: "exp@upi",
      rates: defaultRates, auto_print: true, printer: "Mock", printers: ["Mock"], agent_last_seen: null,
      plan: "trial", plan_active: true, plan_expires_at: pastTs, plan_requested: "", account_status: "active",
      created_at: admin.firestore.FieldValue.serverTimestamp(), updated_at: admin.firestore.FieldValue.serverTimestamp()
    });
    await adminDb.collection("public_shops").doc(expiredShopId).set({
      id: expiredShopId, shop_name: "Expired Shop", phone: "9000000001", address: "Old", city: "Mumbai", upi: "exp@upi",
      rates: defaultRates, plan_active: true, plan_expires_at: pastTs, account_status: "active",
      updated_at: admin.firestore.FieldValue.serverTimestamp()
    });

    const futureTs = admin.firestore.Timestamp.fromMillis(Date.now() + 15 * 86400 * 1000);
    await adminDb.collection("shops").doc(suspendedShopId).set({
      id: suspendedShopId, owner_uid: suspendedShopId, owner_email: "susp@fastprint.test",
      shop_name: "Suspended Shop", owner_name: "Susp", phone: "9000000002", address: "Block", city: "Delhi", upi: "susp@upi",
      rates: defaultRates, auto_print: true, printer: "Mock", printers: ["Mock"], agent_last_seen: null,
      plan: "monthly", plan_active: true, plan_expires_at: futureTs, plan_requested: "", account_status: "suspended",
      created_at: admin.firestore.FieldValue.serverTimestamp(), updated_at: admin.firestore.FieldValue.serverTimestamp()
    });
    await adminDb.collection("public_shops").doc(suspendedShopId).set({
      id: suspendedShopId, shop_name: "Suspended Shop", phone: "9000000002", address: "Block", city: "Delhi", upi: "susp@upi",
      rates: defaultRates, plan_active: true, plan_expires_at: futureTs, account_status: "suspended",
      updated_at: admin.firestore.FieldValue.serverTimestamp()
    });
  });

  await test("4. Firestore Security Rules isolate private shops vs public_shops and protect subscriptions", async () => {
    const anonDb = testEnv.unauthenticatedContext().firestore();
    const ownerADb = testEnv.authenticatedContext(shopAId, { email: "ownera@fastprint.test" }).firestore();
    const ownerBDb = testEnv.authenticatedContext(shopBId, { email: "ownerb@fastprint.test" }).firestore();
    const ownerCDb = testEnv.authenticatedContext("brand-new-uid", { email: "new@fastprint.test" }).firestore();

    // Private shops/{shopId} unreadable by anon & other owners; list denied
    await assertFails(getDoc(doc(anonDb, "shops", shopAId)));
    await assertFails(getDoc(doc(ownerBDb, "shops", shopAId)));
    await assertSucceeds(getDoc(doc(ownerADb, "shops", shopAId)));
    await assertFails(getDocs(collection(anonDb, "shops")));
    await assertFails(getDocs(collection(ownerADb, "shops")));

    // public_shops/{shopId} readable by anon; list denied
    const pubSnap = await assertSucceeds(getDoc(doc(anonDb, "public_shops", shopAId)));
    assert.strictEqual(pubSnap.data().shop_name, "Alpha Print Hub");
    await assertFails(getDocs(collection(anonDb, "public_shops")));

    // Cannot create shop with forged owner_email or forged yearly plan
    await assertFails(setDoc(doc(ownerCDb, "shops", "brand-new-uid"), {
      id: "brand-new-uid", owner_uid: "brand-new-uid", owner_email: "forged@evil.test",
      shop_name: "Hacker", owner_name: "H", phone: "9999999999", address: "X", city: "Y", upi: "hack@upi",
      rates: defaultRates, auto_print: true, printer: "", printers: [], agent_last_seen: null,
      plan: "trial", plan_active: true, plan_expires_at: Timestamp.fromMillis(Date.now() + 30 * 86400 * 1000),
      plan_requested: "", account_status: "active", created_at: serverTimestamp(), updated_at: serverTimestamp()
    }));
    await assertFails(setDoc(doc(ownerCDb, "public_shops", "brand-new-uid"), {
      id: "brand-new-uid", shop_name: "Solo Public", phone: "9999999999", address: "X", city: "Y", upi: "hack@upi",
      rates: defaultRates, plan_active: true, plan_expires_at: Timestamp.fromMillis(Date.now() + 30 * 86400 * 1000),
      account_status: "active", updated_at: serverTimestamp()
    }));

    // Owner A can update allowed settings on both shops & public_shops
    const b = writeBatch(ownerADb);
    b.update(doc(ownerADb, "shops", shopAId), {
      rates: { bw: 3, color: 12, spiral: 35, staple: 5, express: 15 },
      plan_requested: "monthly",
      updated_at: serverTimestamp()
    });
    b.update(doc(ownerADb, "public_shops", shopAId), {
      rates: { bw: 3, color: 12, spiral: 35, staple: 5, express: 15 },
      updated_at: serverTimestamp()
    });
    await assertSucceeds(b.commit());

    // Owner A CANNOT modify subscription fields on either shops or public_shops
    await assertFails(updateDoc(doc(ownerADb, "shops", shopAId), { plan: "yearly", updated_at: serverTimestamp() }));
    await assertFails(updateDoc(doc(ownerADb, "shops", shopAId), { plan_active: false, updated_at: serverTimestamp() }));
    await assertFails(updateDoc(doc(ownerADb, "shops", shopAId), { plan_expires_at: Timestamp.fromMillis(Date.now() + 365 * 86400 * 1000), updated_at: serverTimestamp() }));
    await assertFails(updateDoc(doc(ownerADb, "public_shops", shopAId), { plan_expires_at: Timestamp.fromMillis(Date.now() + 365 * 86400 * 1000), updated_at: serverTimestamp() }));
    await assertFails(updateDoc(doc(ownerADb, "public_shops", shopAId), { plan_active: false, updated_at: serverTimestamp() }));
    await assertFails(updateDoc(doc(ownerADb, "public_shops", shopAId), { account_status: "suspended", updated_at: serverTimestamp() }));

    // Owner B cannot modify Owner A; nobody can delete shops or public_shops
    await assertFails(updateDoc(doc(ownerBDb, "shops", shopAId), { shop_name: "Hijack", updated_at: serverTimestamp() }));
    await assertFails(updateDoc(doc(ownerBDb, "public_shops", shopAId), { shop_name: "Hijack", updated_at: serverTimestamp() }));
    await assertFails(deleteDoc(doc(ownerADb, "shops", shopAId)));
    await assertFails(deleteDoc(doc(ownerADb, "public_shops", shopAId)));

    // Restore defaultRates & test 7-key double-sided sheet pricing rules
    const sheetRates = { bw: 2, bw_double: 3, color: 10, color_double: 15, spiral: 30, staple: 2, express: 10 };
    const bSheet = writeBatch(ownerADb);
    bSheet.update(doc(ownerADb, "shops", shopAId), { rates: sheetRates, file_retention: "immediate", updated_at: serverTimestamp() });
    bSheet.update(doc(ownerADb, "public_shops", shopAId), { rates: sheetRates, updated_at: serverTimestamp() });
    await assertSucceeds(bSheet.commit());

    const oddId = crypto.randomUUID();
    const evenId = crypto.randomUUID();
    const mkFile = (oid, opts) => ({
      bucket: BUCKET_NAME,
      name: "doc.pdf",
      path: `uploads/${shopAId}/${oid}/0-a1b2c3d4-doc.pdf`,
      content_type: "application/pdf",
      size: 2048,
      page_count: opts.pages,
      billable_pages: opts.pages,
      copies: opts.copies || 1,
      color: opts.color,
      sides: opts.sides,
      paper: "A4",
      orientation: "Portrait",
      pages: "",
      binding: "None",
      urgency: "Normal",
      summary: "sheet test",
      price: opts.price,
      printed: false,
      deleted: false
    });
    // Odd 5 pages B&W double-sided: 2 full sheets * 3 + 1 odd page * 2 = 8.00
    await assertSucceeds(setDoc(doc(anonDb, "orders", oddId), {
      id: oddId, shop_id: shopAId, token: "6123", customer_name: "Odd Duplex", phone: "9876543210", payment: "UPI", status: "Received",
      total: 8, files: [mkFile(oddId, { pages: 5, color: "B&W", sides: "Double", price: 8 })],
      printed: false, files_deleted: false, printed_at: null, print_error: null, retry_count: 0,
      payment_status: "pending", collected_amount: 0, paid_at: null, print_status: "pending", print_attempts: 0,
      customer_uid: null, created_at: serverTimestamp(), updated_at: serverTimestamp()
    }));
    // Wrong odd calculation (naive 5 * 3 = 15) rejected by rules
    await assertFails(setDoc(doc(anonDb, "orders", evenId), {
      id: evenId, shop_id: shopAId, token: "6124", customer_name: "Wrong Price", phone: "9876543210", payment: "UPI", status: "Received",
      total: 15, files: [mkFile(evenId, { pages: 5, color: "B&W", sides: "Double", price: 15 })],
      printed: false, files_deleted: false, printed_at: null, print_error: null, retry_count: 0,
      payment_status: "pending", collected_amount: 0, paid_at: null, print_status: "pending", print_attempts: 0,
      customer_uid: null, created_at: serverTimestamp(), updated_at: serverTimestamp()
    }));
    // Even 4 pages Color double-sided x 2 copies = (2 * 15) * 2 = 60.00
    await assertSucceeds(setDoc(doc(anonDb, "orders", evenId), {
      id: evenId, shop_id: shopAId, token: "6125", customer_name: "Even Duplex", phone: "9876543210", payment: "UPI", status: "Received",
      total: 60, files: [mkFile(evenId, { pages: 4, copies: 2, color: "Color", sides: "Double", price: 60 })],
      printed: false, files_deleted: false, printed_at: null, print_error: null, retry_count: 0,
      payment_status: "pending", collected_amount: 0, paid_at: null, print_status: "pending", print_attempts: 0,
      customer_uid: null, created_at: serverTimestamp(), updated_at: serverTimestamp()
    }));
    await adminDb.collection("orders").doc(oddId).delete();
    await adminDb.collection("orders").doc(evenId).delete();

    // Restore defaultRates
    const b2 = writeBatch(ownerADb);
    b2.update(doc(ownerADb, "shops", shopAId), { rates: defaultRates, updated_at: serverTimestamp() });
    b2.update(doc(ownerADb, "public_shops", shopAId), { rates: defaultRates, updated_at: serverTimestamp() });
    await assertSucceeds(b2.commit());
  });

  await test("5. Trusted admin script syncs Monthly/Yearly plans and suspend/unsuspend across shops & public_shops", async () => {
    const adminScript = path.join(rulesDir, "admin", "activate-plan.js");
    const listOut = execFileSync("node", [adminScript, "--list-requests"], { env: { ...process.env }, encoding: "utf8" });
    assert(listOut.includes(shopAId));

    execFileSync("node", [adminScript, "--shop", shopAId, "--plan", "monthly"], { env: { ...process.env }, encoding: "utf8" });
    let s = (await adminDb.collection("shops").doc(shopAId).get()).data();
    let p = (await adminDb.collection("public_shops").doc(shopAId).get()).data();
    assert.strictEqual(s.plan, "monthly");
    assert.strictEqual(s.plan_requested, "");
    assert.strictEqual(s.plan_expires_at.toMillis(), p.plan_expires_at.toMillis());

    execFileSync("node", [adminScript, "--shop", shopAId, "--plan", "yearly"], { env: { ...process.env }, encoding: "utf8" });
    s = (await adminDb.collection("shops").doc(shopAId).get()).data();
    p = (await adminDb.collection("public_shops").doc(shopAId).get()).data();
    assert.strictEqual(s.plan, "yearly");
    assert.strictEqual(s.plan_expires_at.toMillis(), p.plan_expires_at.toMillis());

    execFileSync("node", [adminScript, "--shop", shopAId, "--suspend"], { env: { ...process.env }, encoding: "utf8" });
    assert.strictEqual((await adminDb.collection("public_shops").doc(shopAId).get()).data().account_status, "suspended");
    execFileSync("node", [adminScript, "--shop", shopAId, "--unsuspend"], { env: { ...process.env }, encoding: "utf8" });
    assert.strictEqual((await adminDb.collection("public_shops").doc(shopAId).get()).data().account_status, "active");
  });

  await test("6. Supabase storage-proxy authorizes active shops, enforces 20MB/MIME/rate limits, cleans up failures, and authenticates owners via Firestore Emulator", async () => {
    const proxyMod = await import(pathToFileURL(path.join(rulesDir, "supabase", "functions", "storage-proxy", "logic.mjs")).href);
    const emulatorFirestoreRest = `http://127.0.0.1:8080/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
    const proxyCfg = {
      bucket: BUCKET_NAME,
      firestoreBaseUrl: emulatorFirestoreRest,
      hmacSecret: "emulator-test-secret"
    };
    const limiter = proxyMod.createRateLimiter({ max: 25 });

    // Sign in Owner A & Owner B against Auth Emulator to get real emulator JWTs & UIDs
    const credA = await signInWithEmailAndPassword(clientAuth, "ownera@fastprint.test", "secret123");
    const tokenA = await credA.user.getIdToken();
    await signOut(clientAuth);
    const credB = await signInWithEmailAndPassword(clientAuth, "ownerb@fastprint.test", "secret123");
    const tokenB = await credB.user.getIdToken();
    await signOut(clientAuth);

    const decodeEmulatorToken = async t => {
      const payload = JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString("utf8"));
      return { uid: payload.user_id || payload.sub };
    };

    const orderId = crypto.randomUUID();
    const prep = await proxyMod.handleStorageProxyRequest({
      method: "POST",
      headers: new Headers(),
      bodyJson: {
        action: "prepare-upload",
        shopId: shopAId,
        orderId,
        files: [
          { index: 0, fileName: "0-a1b2c3d4-doc.pdf", contentType: "application/pdf", size: 2048 },
          { index: 1, fileName: "1-e5f6a7b8-pic.png", contentType: "image/png", size: 1024 }
        ]
      },
      config: proxyCfg,
      storageClient: mockSupabaseStorage,
      verifyFirebaseToken: decodeEmulatorToken,
      rateLimiter: limiter
    });
    assert.strictEqual(prep.status, 200);
    assert.strictEqual(prep.body.uploads.length, 2);
    await supaAgentAdapter.saveMock(prep.body.uploads[0].path, await createSamplePdf(1));
    await supaAgentAdapter.saveMock(prep.body.uploads[1].path, createSamplePng());

    // Rejected cases: expired, suspended, >20MB, bad extension/MIME, mismatched MIME, >3 files
    const expectErr = async (bodyJson, expectedStatus) => {
      let caught = null;
      try {
        await proxyMod.handleStorageProxyRequest({
          method: "POST",
          headers: new Headers(),
          bodyJson,
          config: proxyCfg,
          storageClient: mockSupabaseStorage,
          verifyFirebaseToken: decodeEmulatorToken,
          rateLimiter: limiter
        });
      } catch (e) { caught = e; }
      assert(caught && caught.status === expectedStatus, `Expected ${expectedStatus}, got ${caught?.status || "ok"}`);
    };

    await expectErr({ action: "prepare-upload", shopId: expiredShopId, orderId, files: [{ index: 0, fileName: "0-a1-t.pdf", contentType: "application/pdf", size: 100 }] }, 403);
    await expectErr({ action: "prepare-upload", shopId: suspendedShopId, orderId, files: [{ index: 0, fileName: "0-a1-t.pdf", contentType: "application/pdf", size: 100 }] }, 403);
    await expectErr({ action: "prepare-upload", shopId: "nonexistent-shop-xyz", orderId, files: [{ index: 0, fileName: "0-a1-t.pdf", contentType: "application/pdf", size: 100 }] }, 404);
    await expectErr({ action: "prepare-upload", shopId: shopAId, orderId, files: [{ index: 0, fileName: "0-a1-huge.pdf", contentType: "application/pdf", size: 20 * 1024 * 1024 + 1 }] }, 413);
    await expectErr({ action: "prepare-upload", shopId: shopAId, orderId, files: [{ index: 0, fileName: "0-a1-bad.exe", contentType: "application/x-msdownload", size: 100 }] }, 400);
    await expectErr({ action: "prepare-upload", shopId: shopAId, orderId, files: [{ index: 0, fileName: "0-a1-fake.pdf", contentType: "image/png", size: 100 }] }, 400);

    // Tampered cleanup token fails; valid cleanup removes failed uploads
    await expectErr({
      action: "cleanup-failed-order",
      shopId: shopAId,
      orderId,
      paths: [prep.body.uploads[0].path],
      cleanupExpiresAt: prep.body.cleanupExpiresAt,
      cleanupToken: "0".repeat(64)
    }, 403);
    await proxyMod.handleStorageProxyRequest({
      method: "POST",
      headers: new Headers(),
      bodyJson: {
        action: "cleanup-failed-order",
        shopId: shopAId,
        orderId,
        paths: [prep.body.uploads[1].path, prep.body.uploads[0].path].sort(),
        cleanupExpiresAt: prep.body.cleanupExpiresAt,
        cleanupToken: (await proxyMod.signCleanupToken(proxyCfg.hmacSecret, shopAId, orderId, prep.body.cleanupExpiresAt, [prep.body.uploads[1].path, prep.body.uploads[0].path].sort()))
      },
      config: proxyCfg,
      storageClient: mockSupabaseStorage,
      verifyFirebaseToken: decodeEmulatorToken
    });
    assert.strictEqual(supaAgentAdapter.hasMock(prep.body.uploads[0].path), false);

    // Re-create order in Firestore & test Owner A vs Owner B / Unauth signed download & delete
    const dlOrderId = crypto.randomUUID();
    const dlPath = `uploads/${shopAId}/${dlOrderId}/0-real1234-doc.pdf`;
    await supaAgentAdapter.saveMock(dlPath, await createSamplePdf(1));
    const anonDb = testEnv.unauthenticatedContext().firestore();
    const validOrder = buildValidOrderPayload(shopAId, dlOrderId, defaultRates);
    validOrder.files[0].path = dlPath;
    await assertSucceeds(setDoc(doc(anonDb, "orders", dlOrderId), validOrder));

    // Unauth & Owner B rejected
    await expectErr({ action: "owner-download-url", orderId: dlOrderId, path: dlPath }, 401);
    let bDenied = null;
    try {
      await proxyMod.handleStorageProxyRequest({
        method: "POST",
        headers: new Headers({ "x-firebase-token": tokenB }),
        bodyJson: { action: "owner-download-url", orderId: dlOrderId, path: dlPath },
        config: proxyCfg,
        storageClient: mockSupabaseStorage,
        verifyFirebaseToken: decodeEmulatorToken
      });
    } catch (e) { bDenied = e; }
    assert(bDenied && bDenied.status === 403);

    // Owner A receives signed download URL & can delete
    const dlRes = await proxyMod.handleStorageProxyRequest({
      method: "POST",
      headers: new Headers({ "x-firebase-token": tokenA }),
      bodyJson: { action: "owner-download-url", orderId: dlOrderId, path: dlPath },
      config: proxyCfg,
      storageClient: mockSupabaseStorage,
      verifyFirebaseToken: decodeEmulatorToken
    });
    assert.strictEqual(dlRes.status, 200);
    assert(dlRes.body.signedUrl.includes("/storage/v1/object/sign/print-files/"));

    const delRes = await proxyMod.handleStorageProxyRequest({
      method: "POST",
      headers: new Headers({ "x-firebase-token": tokenA }),
      bodyJson: { action: "owner-delete-files", orderId: dlOrderId, paths: [dlPath] },
      config: proxyCfg,
      storageClient: mockSupabaseStorage,
      verifyFirebaseToken: decodeEmulatorToken
    });
    assert.strictEqual(delRes.status, 200);
    assert.strictEqual(supaAgentAdapter.hasMock(dlPath), false);
    await adminDb.collection("orders").doc(dlOrderId).delete();
  });

  await test("7. Firestore Rules validate server-side pricing, bucket='print-files', <=20MB, max 3 files, and restricted owner updates", async () => {
    const anonDb = testEnv.unauthenticatedContext().firestore();
    const ownerADb = testEnv.authenticatedContext(shopAId, { email: "ownera@fastprint.test" }).firestore();
    const ownerBDb = testEnv.authenticatedContext(shopBId, { email: "ownerb@fastprint.test" }).firestore();

    const validId = crypto.randomUUID();
    await assertSucceeds(setDoc(doc(anonDb, "orders", validId), buildValidOrderPayload(shopAId, validId, defaultRates)));

    const badBucketId = crypto.randomUUID();
    const badBucketPayload = buildValidOrderPayload(shopAId, badBucketId, defaultRates);
    badBucketPayload.files[0].bucket = "wrong-bucket";
    await assertFails(setDoc(doc(anonDb, "orders", badBucketId), badBucketPayload));

    const hugeFileId = crypto.randomUUID();
    const hugePayload = buildValidOrderPayload(shopAId, hugeFileId, defaultRates);
    hugePayload.files[0].size = 20 * 1024 * 1024 + 1;
    await assertFails(setDoc(doc(anonDb, "orders", hugeFileId), hugePayload));

    const singleFilePrice = round2(2 * defaultRates.bw);
    const makeFile = (oid, i) => ({
      bucket: BUCKET_NAME,
      name: `doc${i}.pdf`,
      path: `uploads/${shopAId}/${oid}/${i}-doc${i}.pdf`,
      content_type: "application/pdf",
      size: 2048,
      page_count: 2,
      billable_pages: 2,
      copies: 1,
      color: "B&W",
      sides: "Single",
      paper: "A4",
      orientation: "Portrait",
      pages: "",
      binding: "None",
      urgency: "Normal",
      summary: "1 copy | B&W | Single-sided | A4 | Portrait | Pages All",
      price: singleFilePrice,
      printed: false,
      deleted: false
    });

    // Max 3 files boundary succeeds; 4 files rejected
    const maxId = crypto.randomUUID();
    await assertSucceeds(setDoc(doc(anonDb, "orders", maxId), {
      id: maxId, shop_id: shopAId, token: "8888", customer_name: "Bulk", phone: "9876543210", payment: "Cash",
      status: "Received", total: round2(singleFilePrice * 3), files: Array.from({ length: 3 }, (_, i) => makeFile(maxId, i)),
      printed: false, files_deleted: false, printed_at: null, print_error: null, retry_count: 0,
      payment_status: "pending", collected_amount: 0, paid_at: null,
      print_status: "pending", print_attempts: 0, customer_uid: null,
      created_at: serverTimestamp(), updated_at: serverTimestamp()
    }));

    const overMaxId = crypto.randomUUID();
    await assertFails(setDoc(doc(anonDb, "orders", overMaxId), {
      id: overMaxId, shop_id: shopAId, token: "8889", customer_name: "TooMany", phone: "9876543210", payment: "Cash",
      status: "Received", total: round2(singleFilePrice * 4), files: Array.from({ length: 4 }, (_, i) => makeFile(overMaxId, i)),
      printed: false, files_deleted: false, printed_at: null, print_error: null, retry_count: 0,
      payment_status: "pending", collected_amount: 0, paid_at: null,
      print_status: "pending", print_attempts: 0, customer_uid: null,
      created_at: serverTimestamp(), updated_at: serverTimestamp()
    }));

    // Required non-whitespace customer_name + optional valid Indian 10-digit mobile enforcement in Firestore Rules
    for (const badName of [null, "", "   ", "\t\n "]) {
      const badNameId = crypto.randomUUID();
      await assertFails(
        setDoc(doc(anonDb, "orders", badNameId), buildValidOrderPayload(shopAId, badNameId, defaultRates, {
          customer_name: badName,
          phone: "9876543210"
        }))
      );
    }
    const emptyNameNoPhoneId = crypto.randomUUID();
    await assertFails(
      setDoc(doc(anonDb, "orders", emptyNameNoPhoneId), buildValidOrderPayload(shopAId, emptyNameNoPhoneId, defaultRates, {
        customer_name: "",
        phone: null
      }))
    );

    for (const optPhone of [null, ""]) {
      const noPhoneOrderId = crypto.randomUUID();
      await assertSucceeds(
        setDoc(doc(anonDb, "orders", noPhoneOrderId), buildValidOrderPayload(shopAId, noPhoneOrderId, defaultRates, {
          customer_name: "Asha Verma",
          phone: optPhone
        }))
      );
      const savedNoPhone = (await adminDb.collection("orders").doc(noPhoneOrderId).get()).data();
      assert.strictEqual(savedNoPhone.customer_name, "Asha Verma");
      assert.strictEqual(savedNoPhone.phone, optPhone);
      await adminDb.collection("orders").doc(noPhoneOrderId).delete();
    }

    for (const badPhone of ["987654321", "1234567890", "5123456789", "98765abcde", "+919876543210"]) {
      const badPhoneId = crypto.randomUUID();
      await assertFails(
        setDoc(doc(anonDb, "orders", badPhoneId), buildValidOrderPayload(shopAId, badPhoneId, defaultRates, {
          customer_name: "Asha Verma",
          phone: badPhone
        }))
      );
    }

    const validPhoneOrderId = crypto.randomUUID();
    await assertSucceeds(
      setDoc(doc(anonDb, "orders", validPhoneOrderId), buildValidOrderPayload(shopAId, validPhoneOrderId, defaultRates, {
        customer_name: "Asha Verma",
        phone: "6123456789"
      }))
    );
    const savedValidPhoneOrder = (await adminDb.collection("orders").doc(validPhoneOrderId).get()).data();
    assert.strictEqual(savedValidPhoneOrder.customer_name, "Asha Verma");
    assert.strictEqual(savedValidPhoneOrder.phone, "6123456789");
    await adminDb.collection("orders").doc(validPhoneOrderId).delete();

    // Existing historical order with phone: null still remains readable & manageable by owner
    const legacyNullPhoneId = crypto.randomUUID();
    await adminDb.collection("orders").doc(legacyNullPhoneId).set({
      ...buildValidOrderPayload(shopAId, legacyNullPhoneId, defaultRates, { phone: null }),
      payment_status: "pending", collected_amount: 0, paid_at: null, print_status: "pending", print_attempts: 0, customer_uid: null,
      created_at: admin.firestore.FieldValue.serverTimestamp(), updated_at: admin.firestore.FieldValue.serverTimestamp()
    });
    const ownerCheckDb = testEnv.authenticatedContext(shopAId, { email: "ownera@fastprint.test" }).firestore();
    await assertSucceeds(getDoc(doc(ownerCheckDb, "orders", legacyNullPhoneId)));
    await assertSucceeds(updateDoc(doc(ownerCheckDb, "orders", legacyNullPhoneId), {
      payment_status: "paid",
      collected_amount: buildValidOrderPayload(shopAId, legacyNullPhoneId, defaultRates).total,
      paid_at: serverTimestamp(),
      payment_confirmed_by: "owner",
      updated_at: serverTimestamp()
    }));
    await adminDb.collection("orders").doc(legacyNullPhoneId).delete();

    // Tampering checks
    const badTotalId = crypto.randomUUID();
    await assertFails(setDoc(doc(anonDb, "orders", badTotalId), buildValidOrderPayload(shopAId, badTotalId, defaultRates, { total: 1 })));

    const badEnumId = crypto.randomUUID();
    const badEnumPayload = buildValidOrderPayload(shopAId, badEnumId, defaultRates);
    badEnumPayload.files[0].color = "Neon";
    await assertFails(setDoc(doc(anonDb, "orders", badEnumId), badEnumPayload));

    const badEmptyPagesId = crypto.randomUUID();
    const badPagesPayload = buildValidOrderPayload(shopAId, badEmptyPagesId, defaultRates);
    badPagesPayload.files[0].pages = "";
    badPagesPayload.files[0].billable_pages = 1; // page_count is 5, empty pages must bill all 5
    badPagesPayload.files[0].price = round2(1 * defaultRates.bw * 0.85 * 2 + defaultRates.spiral * 2 + defaultRates.express);
    badPagesPayload.total = badPagesPayload.files[0].price;
    await assertFails(setDoc(doc(anonDb, "orders", badEmptyPagesId), badPagesPayload));

    // Expired & suspended shops reject orders
    const expId = crypto.randomUUID();
    await assertFails(setDoc(doc(anonDb, "orders", expId), buildValidOrderPayload(expiredShopId, expId, defaultRates)));
    const suspId = crypto.randomUUID();
    await assertFails(setDoc(doc(anonDb, "orders", suspId), buildValidOrderPayload(suspendedShopId, suspId, defaultRates)));

    // Isolation: anon & Owner B cannot read/update Owner A's order
    await assertFails(getDoc(doc(anonDb, "orders", validId)));
    await assertFails(getDocs(collection(anonDb, "orders")));
    await assertFails(getDoc(doc(ownerBDb, "orders", validId)));
    await assertFails(updateDoc(doc(ownerBDb, "orders", validId), { status: "Ready", updated_at: serverTimestamp() }));

    // Restricted owner updates: forward-only status, no un-printing, no total tampering
    await assertFails(updateDoc(doc(ownerADb, "orders", validId), { total: 9999, updated_at: serverTimestamp() }));
    await assertFails(updateDoc(doc(ownerADb, "orders", validId), { status: "Collected", updated_at: serverTimestamp() })); // cannot skip Ready
    await assertSucceeds(updateDoc(doc(ownerADb, "orders", validId), { status: "Ready", printed: true, files_deleted: true, updated_at: serverTimestamp() }));
    await assertFails(updateDoc(doc(ownerADb, "orders", validId), { status: "Printing", updated_at: serverTimestamp() })); // backward forbidden
    await assertFails(updateDoc(doc(ownerADb, "orders", validId), { printed: false, updated_at: serverTimestamp() })); // un-print forbidden
    await assertSucceeds(updateDoc(doc(ownerADb, "orders", validId), { status: "Collected", updated_at: serverTimestamp() }));

    await adminDb.collection("orders").doc(validId).delete();
    await adminDb.collection("orders").doc(maxId).delete();
  });

  await test("8. Real-time order updates, Windows printer detection, magic-byte image/PDF slicing, suspension & offline checks", async () => {
    const printers = await agentMod.listPrinters();
    assert(Array.isArray(printers) && printers.length > 0);
    assert(printers.some(p => /Microsoft Print to PDF/i.test(p)));

    // Magic-byte check: valid PNG bytes even with .jpg filename, invalid bytes rejected
    assert.strictEqual(agentMod.detectImageFormat(createSamplePng()), "png");
    assert.strictEqual(agentMod.detectImageFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "jpeg");
    assert.strictEqual(agentMod.detectImageFormat(Buffer.from("NOTANIMAGE")), null);
    const tmpImg = path.join(require("os").tmpdir(), `fp-magic-${Date.now()}.jpg`);
    const tmpOut = tmpImg.replace(/\.jpg$/, ".pdf");
    fs.writeFileSync(tmpImg, createSamplePng());
    await agentMod.convertImageToPdf(tmpImg, tmpOut, "A4", "Portrait");
    assert(fs.existsSync(tmpOut));
    fs.rmSync(tmpImg, { force: true });
    fs.rmSync(tmpOut, { force: true });

    const bwOpts = agentMod.buildWindowsPrintOptions("HP LaserJet", {
      copies: 3, color: "B&W", sides: "Double", paper: "Legal", orientation: "Landscape"
    });
    assert.deepStrictEqual(bwOpts, {
      printer: "HP LaserJet", copies: 3, paperSize: "legal", orientation: "landscape",
      monochrome: true, side: "duplexlong", scale: "fit", silent: true
    });

    await signInWithEmailAndPassword(clientAuth, "ownera@fastprint.test", "secret123");
    let snapshotHits = 0;
    const unsub = onSnapshot(
      query(collection(clientDb, "orders"), where("shop_id", "==", shopAId), orderBy("created_at", "desc")),
      () => { snapshotHits++; }
    );

    const printedCalls = [];
    let simulatedPrinters = ["OneNote (Desktop)", "Microsoft Print to PDF"];
    const agent = agentMod.createAgent({
      db: adminDb,
      storage: supaAgentAdapter,
      shopId: shopAId,
      maxRetries: 3,
      listPrintersFn: async () => simulatedPrinters,
      printerFn: async (pdfPath, printer, fileItem) => {
        const doc = await PDFDocument.load(fs.readFileSync(pdfPath));
        printedCalls.push({ printer, pagesInPdf: doc.getPageCount(), copies: fileItem.copies });
      }
    });

    await agent.reportPrinters();
    await updateDoc(doc(clientDb, "shops", shopAId), { printer: "OneNote (Desktop)", auto_print: false, updated_at: serverTimestamp() });

    const orderId = crypto.randomUUID();
    const pdf5 = await createSamplePdf(5);
    const png1 = createSamplePng();
    const pdfPath = `uploads/${shopAId}/${orderId}/0-book.pdf`;
    const pngPath = `uploads/${shopAId}/${orderId}/1-id.png`;
    await supaAgentAdapter.saveMock(pdfPath, pdf5);
    await supaAgentAdapter.saveMock(pngPath, png1);

    const p0Price = round2(3 * defaultRates.color * 0.85 * 2 + defaultRates.spiral * 2);
    const p1Price = round2(1 * defaultRates.bw * 1 + defaultRates.express);
    const total = round2(p0Price + p1Price);

    const anonDb = testEnv.unauthenticatedContext().firestore();
    await assertSucceeds(setDoc(doc(anonDb, "orders", orderId), {
      id: orderId, shop_id: shopAId, token: "5678", customer_name: "Priya", phone: "9988776655", payment: "UPI",
      status: "Received", total,
      files: [
        {
          bucket: BUCKET_NAME, name: "book.pdf", path: pdfPath, content_type: "application/pdf", size: pdf5.length,
          page_count: 5, billable_pages: 3, copies: 2, color: "Color", sides: "Double", paper: "A4",
          orientation: "Portrait", pages: "1-2, 4", binding: "Spiral", urgency: "Normal",
          summary: "2 copies | Color | Double-sided | A4 | Portrait | Pages 1-2, 4 | Spiral bind",
          price: p0Price, printed: false, deleted: false
        },
        {
          bucket: BUCKET_NAME, name: "id.png", path: pngPath, content_type: "image/png", size: png1.length,
          page_count: 1, billable_pages: 1, copies: 1, color: "B&W", sides: "Single", paper: "Letter",
          orientation: "Landscape", pages: "", binding: "None", urgency: "Express",
          summary: "1 copy | B&W | Single-sided | Letter | Landscape | Pages All | EXPRESS",
          price: p1Price, printed: false, deleted: false
        }
      ],
      printed: false, files_deleted: false, printed_at: null, print_error: null, retry_count: 0,
      payment_status: "pending", collected_amount: 0, paid_at: null,
      print_status: "pending", print_attempts: 0, customer_uid: null,
      created_at: serverTimestamp(), updated_at: serverTimestamp()
    }));

    await new Promise(r => setTimeout(r, 250));
    assert(snapshotHits >= 1);

    // 1. auto_print off -> skipped
    assert.strictEqual(await agent.processOrder(orderId), false);
    // Pending UPI remains unprinted until the owner confirms payment.
    assert.strictEqual((await adminDb.collection("orders").doc(orderId).get()).data().print_status, "pending");
    await adminDb.collection("orders").doc(orderId).update({
      payment_status: "paid", collected_amount: total, paid_at: admin.firestore.FieldValue.serverTimestamp(),
      payment_confirmed_by: "owner"
    });
    // 2. suspended shop -> skipped
    await adminDb.collection("shops").doc(shopAId).update({ account_status: "suspended", auto_print: true });
    assert.strictEqual(await agent.processOrder(orderId), false);
    await adminDb.collection("shops").doc(shopAId).update({ account_status: "active" });
    // 3. offline printer -> records error and aborts safely
    simulatedPrinters = ["Different Printer"];
    assert.strictEqual(await agent.processOrder(orderId), false);
    const errOrder = (await adminDb.collection("orders").doc(orderId).get()).data();
    assert(errOrder.print_error.includes("offline or not installed"));

    // 4. printer back online & owner triggers retry reset -> prints & deletes files
    simulatedPrinters = ["OneNote (Desktop)", "Microsoft Print to PDF"];
    const ownerADb = testEnv.authenticatedContext(shopAId, { email: "ownera@fastprint.test" }).firestore();
    await assertSucceeds(updateDoc(doc(ownerADb, "orders", orderId), {
      status: "Printing", retry_count: 0, print_error: null, updated_at: serverTimestamp()
    }));
    assert.strictEqual(await agent.processOrder(orderId), true);
    assert.strictEqual(printedCalls.length, 2);
    assert.strictEqual(printedCalls[0].pagesInPdf, 3);
    assert.strictEqual(printedCalls[1].pagesInPdf, 1);

    assert.strictEqual(supaAgentAdapter.hasMock(pdfPath), false);
    assert.strictEqual(supaAgentAdapter.hasMock(pngPath), false);
    assert.strictEqual(await agent.processOrder(orderId), false, "Duplicate print prevented");

    unsub();
    await signOut(clientAuth);
  });

  await test("9. Partial-failure retry skips already-printed files and 24h cleanup purges expired files", async () => {
    await adminDb.collection("shops").doc(shopAId).update({
      printer: "Microsoft Print to PDF", auto_print: true, account_status: "active"
    });
    const retryOrderId = crypto.randomUUID();
    const pdf1 = await createSamplePdf(1);
    const pdf2 = await createSamplePdf(1);
    const p1 = `uploads/${shopAId}/${retryOrderId}/0-a.pdf`;
    const p2 = `uploads/${shopAId}/${retryOrderId}/1-b.pdf`;
    await supaAgentAdapter.saveMock(p1, pdf1);
    await supaAgentAdapter.saveMock(p2, pdf2);

    await adminDb.collection("orders").doc(retryOrderId).set({
      id: retryOrderId, shop_id: shopAId, token: "9901", customer_name: "Retry", phone: null, payment: "Cash",
      status: "Received", total: 4,
      files: [
        { bucket: BUCKET_NAME, name: "a.pdf", path: p1, content_type: "application/pdf", size: pdf1.length, page_count: 1, billable_pages: 1, copies: 1, color: "B&W", sides: "Single", paper: "A4", orientation: "Portrait", pages: "", binding: "None", urgency: "Normal", summary: "a", price: 2, printed: false, deleted: false },
        { bucket: BUCKET_NAME, name: "b.pdf", path: p2, content_type: "application/pdf", size: pdf2.length, page_count: 1, billable_pages: 1, copies: 1, color: "B&W", sides: "Single", paper: "A4", orientation: "Portrait", pages: "", binding: "None", urgency: "Normal", summary: "b", price: 2, printed: false, deleted: false }
      ],
      printed: false, files_deleted: false, printed_at: null, print_error: null, retry_count: 0,
      payment_status: "paid", collected_amount: 4, paid_at: admin.firestore.FieldValue.serverTimestamp(),
      payment_confirmed_by: "owner",
      created_at: admin.firestore.FieldValue.serverTimestamp(), updated_at: admin.firestore.FieldValue.serverTimestamp()
    });

    let callNum = 0;
    const printedFiles = [];
    const flakyAgent = agentMod.createAgent({
      db: adminDb, storage: supaAgentAdapter, shopId: shopAId, maxRetries: 3,
      listPrintersFn: async () => ["Microsoft Print to PDF"],
      printerFn: async pdfPath => {
        callNum++;
        if (callNum === 2) throw new Error("Simulated jam on file 2");
        printedFiles.push(path.basename(pdfPath));
      }
    });
    assert.strictEqual(await flakyAgent.processOrder(retryOrderId), false);
    assert.strictEqual(printedFiles.length, 1);

    const healthyPrinted = [];
    const healthyAgent = agentMod.createAgent({
      db: adminDb, storage: supaAgentAdapter, shopId: shopAId, maxRetries: 3,
      listPrintersFn: async () => ["Microsoft Print to PDF"],
      printerFn: async pdfPath => { healthyPrinted.push(path.basename(pdfPath)); }
    });
    assert.strictEqual(await healthyAgent.processOrder(retryOrderId), true);
    assert.strictEqual(healthyPrinted.length, 1);
    assert(healthyPrinted[0].includes("1-b.pdf"));

    // 24h expiry cleanup
    const oldOrderId = crypto.randomUUID();
    const oldPath = `uploads/${shopAId}/${oldOrderId}/0-old.pdf`;
    await supaAgentAdapter.saveMock(oldPath, pdf1);
    await adminDb.collection("orders").doc(oldOrderId).set({
      id: oldOrderId, shop_id: shopAId, token: "0001", customer_name: "Old", phone: null, payment: "Cash",
      status: "Received", total: 2,
      files: [{ bucket: BUCKET_NAME, name: "old.pdf", path: oldPath, content_type: "application/pdf", size: pdf1.length, page_count: 1, billable_pages: 1, copies: 1, color: "B&W", sides: "Single", paper: "A4", orientation: "Portrait", pages: "", binding: "None", urgency: "Normal", summary: "old", price: 2, printed: false, deleted: false }],
      printed: true, files_deleted: false, printed_at: null, print_error: null, retry_count: 0,
      created_at: admin.firestore.Timestamp.fromMillis(Date.now() - 25 * 3600 * 1000),
      updated_at: admin.firestore.FieldValue.serverTimestamp()
    });
    await healthyAgent.cleanupExpiredFiles(24 * 3600 * 1000);
    assert.strictEqual(supaAgentAdapter.hasMock(oldPath), false);

    // Pending, printing, failed, cancelled & retry_pending orders older than 24h must NEVER have files deleted
    const protectedIds = [];
    for (const st of ["pending", "printing", "failed", "retry_pending", "cancelled"]) {
      const pId = crypto.randomUUID();
      const pFile = `uploads/${shopAId}/${pId}/0-keep-${st}.pdf`;
      protectedIds.push({ pId, pFile });
      await supaAgentAdapter.saveMock(pFile, pdf1);
      await adminDb.collection("orders").doc(pId).set({
        id: pId, shop_id: shopAId, token: "0002", customer_name: `Keep-${st}`, phone: null, payment: "UPI",
        status: "Received", total: 2,
        files: [{ bucket: BUCKET_NAME, name: `keep-${st}.pdf`, path: pFile, content_type: "application/pdf", size: pdf1.length, page_count: 1, billable_pages: 1, copies: 1, color: "B&W", sides: "Single", paper: "A4", orientation: "Portrait", pages: "", binding: "None", urgency: "Normal", summary: st, price: 2, printed: false, deleted: false }],
        printed: false, print_status: st, files_deleted: false, printed_at: null, print_error: st === "failed" ? "Err" : null, retry_count: st === "failed" ? 1 : 0,
        created_at: admin.firestore.Timestamp.fromMillis(Date.now() - 26 * 3600 * 1000),
        updated_at: admin.firestore.FieldValue.serverTimestamp()
      });
    }
    await healthyAgent.cleanupExpiredFiles(24 * 3600 * 1000);
    for (const { pId, pFile } of protectedIds) {
      assert.strictEqual(supaAgentAdapter.hasMock(pFile), true, `Must NEVER delete file for ${pFile}`);
      const snap = (await adminDb.collection("orders").doc(pId).get()).data();
      assert.strictEqual(snap.files_deleted, false);
      await adminDb.collection("orders").doc(pId).delete();
    }
  });

  await test("10. Security Rules enforce initial unpaid/pending fields, strictly validated owner payment & queue transitions, and print_logs isolation", async () => {
    const anonDb = testEnv.unauthenticatedContext().firestore();
    const ownerADb = testEnv.authenticatedContext(shopAId, { email: "ownera@fastprint.test" }).firestore();
    const ownerBDb = testEnv.authenticatedContext(shopBId, { email: "ownerb@fastprint.test" }).firestore();

    // Owner A can toggle allow_cash_auto_print & immediate retention, CANNOT select 24h retention or write agent telemetry
    await assertSucceeds(updateDoc(doc(ownerADb, "shops", shopAId), { allow_cash_auto_print: true, file_retention: "immediate", updated_at: serverTimestamp() }));
    await assertFails(updateDoc(doc(ownerADb, "shops", shopAId), { file_retention: "24h", updated_at: serverTimestamp() }));
    await assertSucceeds(updateDoc(doc(ownerADb, "shops", shopAId), { allow_cash_auto_print: false, updated_at: serverTimestamp() }));
    await assertFails(updateDoc(doc(ownerADb, "shops", shopAId), { printer_status: "online", updated_at: serverTimestamp() }));
    await assertFails(updateDoc(doc(ownerADb, "shops", shopAId), { default_printer: "Fake Printer", updated_at: serverTimestamp() }));
    await assertFails(updateDoc(doc(ownerADb, "shops", shopAId), { printer_last_seen: serverTimestamp(), updated_at: serverTimestamp() }));

    // Customer CANNOT forge paid or completed order on create
    const forgedPayId = crypto.randomUUID();
    await assertFails(setDoc(doc(anonDb, "orders", forgedPayId), buildValidOrderPayload(shopAId, forgedPayId, defaultRates, {
      payment_status: "paid", collected_amount: 50, paid_at: null, print_status: "pending", print_attempts: 0, customer_uid: null
    })));
    const forgedPrintId = crypto.randomUUID();
    await assertFails(setDoc(doc(anonDb, "orders", forgedPrintId), buildValidOrderPayload(shopAId, forgedPrintId, defaultRates, {
      payment_status: "pending", collected_amount: 0, paid_at: null, print_status: "completed", print_attempts: 0, customer_uid: null
    })));

    // Customer CAN create order with forced unpaid/pending fields
    const secOrderId = crypto.randomUUID();
    const validNewOrder = buildValidOrderPayload(shopAId, secOrderId, defaultRates, {
      payment_status: "pending",
      collected_amount: 0,
      paid_at: null,
      print_status: "pending",
      print_attempts: 0,
      customer_uid: null
    });
    await assertSucceeds(setDoc(doc(anonDb, "orders", secOrderId), validNewOrder));

    // Verify 3-file 22-field customer order (including Double-sided) stays well under Firestore Rules expression limit
    const maxNewId = crypto.randomUUID();
    const maxNewFile = i => ({
      bucket: BUCKET_NAME, name: `f${i}.pdf`, path: `uploads/${shopAId}/${maxNewId}/${i}-f${i}.pdf`,
      content_type: "application/pdf", size: 2048, page_count: 2, billable_pages: 2, copies: 1,
      color: "B&W", sides: "Double", paper: "A4", orientation: "Portrait", pages: "",
      binding: "None", urgency: "Normal", summary: "1 copy", price: round2(2 * defaultRates.bw * 0.85),
      printed: false, deleted: false
    });
    await assertSucceeds(setDoc(doc(anonDb, "orders", maxNewId), {
      id: maxNewId, shop_id: shopAId, token: "7771", customer_name: "Three Files", phone: "9876543210", payment: "UPI",
      status: "Received", total: round2(2 * defaultRates.bw * 0.85 * 3),
      files: [maxNewFile(0), maxNewFile(1), maxNewFile(2)],
      printed: false, files_deleted: false, printed_at: null, print_error: null, retry_count: 0,
      payment_status: "pending", collected_amount: 0, paid_at: null, print_status: "pending", print_attempts: 0,
      customer_uid: null, created_at: serverTimestamp(), updated_at: serverTimestamp()
    }));
    await adminDb.collection("orders").doc(maxNewId).delete();

    // Owner CANNOT confirm wrong collected_amount or forge print_status='completed' or tamper verified_total
    await assertFails(updateDoc(doc(ownerADb, "orders", secOrderId), {
      payment_status: "paid", collected_amount: 999, paid_at: serverTimestamp(), payment_confirmed_by: "owner", updated_at: serverTimestamp()
    }));
    await assertFails(updateDoc(doc(ownerADb, "orders", secOrderId), {
      print_status: "completed", updated_at: serverTimestamp()
    }));
    await assertFails(updateDoc(doc(ownerADb, "orders", secOrderId), {
      verified_total: 1, updated_at: serverTimestamp()
    }));

    // Owner CAN confirm exact payment once, CANNOT confirm twice, CAN refund once, CANNOT un-refund
    await assertSucceeds(updateDoc(doc(ownerADb, "orders", secOrderId), {
      payment_status: "paid", collected_amount: validNewOrder.total, paid_at: serverTimestamp(),
      payment_confirmed_by: "owner", payment_ref: "Owner confirmed UPI", updated_at: serverTimestamp()
    }));
    await assertFails(updateDoc(doc(ownerADb, "orders", secOrderId), {
      payment_status: "paid", collected_amount: validNewOrder.total, paid_at: serverTimestamp(),
      payment_confirmed_by: "owner", updated_at: serverTimestamp()
    }));
    await assertFails(updateDoc(doc(ownerADb, "orders", secOrderId), {
      payment_status: "refunded", refunded_amount: validNewOrder.total + 5, refunded_at: serverTimestamp(), updated_at: serverTimestamp()
    }));
    await assertSucceeds(updateDoc(doc(ownerADb, "orders", secOrderId), {
      payment_status: "refunded", refunded_amount: validNewOrder.total, refunded_at: serverTimestamp(), updated_at: serverTimestamp()
    }));
    await assertFails(updateDoc(doc(ownerADb, "orders", secOrderId), {
      payment_status: "paid", collected_amount: validNewOrder.total, paid_at: serverTimestamp(),
      payment_confirmed_by: "owner", updated_at: serverTimestamp()
    }));

    // Owner CAN trigger Print Now & Cancel Print on unpaid order; Owner B blocked
    const qOrderId = crypto.randomUUID();
    await assertSucceeds(setDoc(doc(anonDb, "orders", qOrderId), buildValidOrderPayload(shopAId, qOrderId, defaultRates, {
      payment: "Cash", payment_status: "pending", collected_amount: 0, paid_at: null, print_status: "pending", print_attempts: 0, customer_uid: null
    })));
    await assertSucceeds(updateDoc(doc(ownerADb, "orders", qOrderId), {
      status: "Printing", print_status: "pending", print_requested_at: serverTimestamp(), updated_at: serverTimestamp()
    }));
    await assertFails(updateDoc(doc(ownerBDb, "orders", qOrderId), {
      print_status: "cancelled", print_cancelled_at: serverTimestamp(), updated_at: serverTimestamp()
    }));
    await assertSucceeds(updateDoc(doc(ownerADb, "orders", qOrderId), {
      print_status: "cancelled", print_cancelled_at: serverTimestamp(),
      payment_status: "cancelled", cancelled_at: serverTimestamp(), updated_at: serverTimestamp()
    }));

    // print_logs isolation: owner read-only, client write denied
    const logRef = adminDb.collection("print_logs").doc();
    await logRef.set({ shop_id: shopAId, order_id: secOrderId, status: "completed", created_at: admin.firestore.FieldValue.serverTimestamp() });
    await assertSucceeds(getDoc(doc(ownerADb, "print_logs", logRef.id)));
    await assertFails(getDoc(doc(ownerBDb, "print_logs", logRef.id)));
    await assertFails(setDoc(doc(ownerADb, "print_logs", "fake-log"), { shop_id: shopAId, status: "completed" }));

    await adminDb.collection("orders").doc(secOrderId).delete();
    await adminDb.collection("orders").doc(qOrderId).delete();
    await logRef.delete();
  });

  await test("11. Default printer auto-select, no silent overwrite, UPI/Cash payment gating, offline pending queue, restart recovery & retry cap", async () => {
    const anonDb = testEnv.unauthenticatedContext().firestore();
    const ownerADb = testEnv.authenticatedContext(shopAId, { email: "ownera@fastprint.test" }).firestore();

    // Reset shop printer to empty -> agent auto-selects Windows default printer once
    await adminDb.collection("shops").doc(shopAId).update({
      printer: "", auto_print: true, allow_cash_auto_print: false, account_status: "active", plan_active: true
    });
    let livePrinters = ["Microsoft Print to PDF", "HP LaserJet Pro"];
    const printedEvents = [];
    let shouldFailNext = false;

    const qAgent = agentMod.createAgent({
      db: adminDb,
      storage: supaAgentAdapter,
      shopId: shopAId,
      maxRetries: 2,
      listPrintersFn: async () => livePrinters,
      getDefaultPrinterFn: async () => "Microsoft Print to PDF",
      printerFn: async (pdfPath, printer) => {
        if (shouldFailNext) throw new Error("Simulated spooler error");
        printedEvents.push({ pdfPath: path.basename(pdfPath), printer });
      }
    });

    await qAgent.reportPrinters();
    let shopDoc = (await adminDb.collection("shops").doc(shopAId).get()).data();
    assert.strictEqual(shopDoc.printer, "Microsoft Print to PDF");
    assert.strictEqual(shopDoc.default_printer, "Microsoft Print to PDF");
    assert.strictEqual(shopDoc.printer_status, "online");
    assert.strictEqual(shopDoc.printer_auto_selected, true);

    // Owner changes printer manually -> reportPrinters MUST NOT overwrite manual selection
    await assertSucceeds(updateDoc(doc(ownerADb, "shops", shopAId), { printer: "HP LaserJet Pro", updated_at: serverTimestamp() }));
    await qAgent.reportPrinters();
    shopDoc = (await adminDb.collection("shops").doc(shopAId).get()).data();
    assert.strictEqual(shopDoc.printer, "HP LaserJet Pro");

    // 1. UPI order requires owner payment confirmation before automatic printing
    const upiId = crypto.randomUUID();
    const pdf1 = await createSamplePdf(1);
    const upiPath = `uploads/${shopAId}/${upiId}/0-upi.pdf`;
    await supaAgentAdapter.saveMock(upiPath, pdf1);
    const upiPrice = round2(1 * defaultRates.bw);
    await assertSucceeds(setDoc(doc(anonDb, "orders", upiId), {
      id: upiId, shop_id: shopAId, token: "3101", customer_name: "UPI User", phone: "9876543210", payment: "UPI",
      status: "Received", total: upiPrice,
      files: [{ bucket: BUCKET_NAME, name: "upi.pdf", path: upiPath, content_type: "application/pdf", size: pdf1.length, page_count: 1, billable_pages: 1, copies: 1, color: "B&W", sides: "Single", paper: "A4", orientation: "Portrait", pages: "", binding: "None", urgency: "Normal", summary: "1 copy", price: upiPrice, printed: false, deleted: false }],
      printed: false, files_deleted: false, printed_at: null, print_error: null, retry_count: 0,
      payment_status: "pending", collected_amount: 0, paid_at: null, print_status: "pending", print_attempts: 0,
      customer_uid: null, created_at: serverTimestamp(), updated_at: serverTimestamp()
    }));

    assert.strictEqual(await qAgent.processOrder(upiId), false);
    assert.strictEqual((await adminDb.collection("orders").doc(upiId).get()).data().print_status, "pending");

    await assertSucceeds(updateDoc(doc(ownerADb, "orders", upiId), {
      payment_status: "paid", collected_amount: upiPrice, paid_at: serverTimestamp(),
      payment_confirmed_by: "owner", updated_at: serverTimestamp()
    }));
    assert.strictEqual(await qAgent.processOrder(upiId), true);
    let upiDone = (await adminDb.collection("orders").doc(upiId).get()).data();
    assert.strictEqual(upiDone.print_status, "completed");
    assert.strictEqual(upiDone.printed, true);
    assert(upiDone.print_job_id && Array.isArray(upiDone.completed_job_ids) && upiDone.completed_job_ids.includes(upiDone.print_job_id));
    // Duplicate print attempt returns false and prints nothing extra
    const countBeforeDup = printedEvents.length;
    assert.strictEqual(await qAgent.processOrder(upiId), false);
    assert.strictEqual(printedEvents.length, countBeforeDup);

    // 2. Cash order blocked when allow_cash_auto_print=false, prints when true WITHOUT marking paid
    const cashId = crypto.randomUUID();
    const cashPath = `uploads/${shopAId}/${cashId}/0-cash.pdf`;
    await supaAgentAdapter.saveMock(cashPath, pdf1);
    await assertSucceeds(setDoc(doc(anonDb, "orders", cashId), {
      id: cashId, shop_id: shopAId, token: "3102", customer_name: "Cash User", phone: "9876543210", payment: "Cash",
      status: "Received", total: upiPrice,
      files: [{ bucket: BUCKET_NAME, name: "cash.pdf", path: cashPath, content_type: "application/pdf", size: pdf1.length, page_count: 1, billable_pages: 1, copies: 1, color: "B&W", sides: "Single", paper: "A4", orientation: "Portrait", pages: "", binding: "None", urgency: "Normal", summary: "1 copy", price: upiPrice, printed: false, deleted: false }],
      printed: false, files_deleted: false, printed_at: null, print_error: null, retry_count: 0,
      payment_status: "pending", collected_amount: 0, paid_at: null, print_status: "pending", print_attempts: 0,
      customer_uid: null, created_at: serverTimestamp(), updated_at: serverTimestamp()
    }));

    assert.strictEqual(await qAgent.processOrder(cashId), false);
    await assertSucceeds(updateDoc(doc(ownerADb, "shops", shopAId), { allow_cash_auto_print: true, updated_at: serverTimestamp() }));
    assert.strictEqual(await qAgent.processOrder(cashId), false, "Pending cash orders must not print even when cash auto-print is enabled");
    const cashDone = (await adminDb.collection("orders").doc(cashId).get()).data();
    assert.strictEqual(cashDone.print_status, "pending");
    assert.strictEqual(cashDone.payment_status, "pending");
    assert.strictEqual(cashDone.collected_amount, 0);

    // 3. Offline printer keeps paid order pending & skips retries, then prints when back online
    const offId = crypto.randomUUID();
    const offPath = `uploads/${shopAId}/${offId}/0-off.pdf`;
    await supaAgentAdapter.saveMock(offPath, pdf1);
    await adminDb.collection("orders").doc(offId).set({
      id: offId, shop_id: shopAId, token: "3103", customer_name: "Offline Wait", phone: null, payment: "UPI",
      status: "Received", total: upiPrice,
      files: [{ bucket: BUCKET_NAME, name: "off.pdf", path: offPath, content_type: "application/pdf", size: pdf1.length, page_count: 1, billable_pages: 1, copies: 1, color: "B&W", sides: "Single", paper: "A4", orientation: "Portrait", pages: "", binding: "None", urgency: "Normal", summary: "1 copy", price: upiPrice, printed: false, deleted: false }],
      printed: false, files_deleted: false, printed_at: null, print_error: null, retry_count: 0,
      payment_status: "paid", collected_amount: upiPrice, paid_at: admin.firestore.FieldValue.serverTimestamp(),
      print_status: "pending", print_attempts: 0,
      created_at: admin.firestore.FieldValue.serverTimestamp(), updated_at: admin.firestore.FieldValue.serverTimestamp()
    });
    livePrinters = ["Microsoft Print to PDF"]; // HP LaserJet Pro is offline
    assert.strictEqual(await qAgent.processOrder(offId), false);
    const offOrder = (await adminDb.collection("orders").doc(offId).get()).data();
    assert.strictEqual(offOrder.print_status, "pending");
    assert.strictEqual(offOrder.print_attempts, 0);
    assert.strictEqual((await adminDb.collection("shops").doc(shopAId).get()).data().printer_status, "offline");

    livePrinters = ["Microsoft Print to PDF", "HP LaserJet Pro"];
    assert.strictEqual(await qAgent.processOrder(offId), true);
    assert.strictEqual((await adminDb.collection("orders").doc(offId).get()).data().print_status, "completed");

    // 4. Crash recovery: expired lock in 'printing' with file 0 already printed skips file 0 and prints only file 1
    const recId = crypto.randomUUID();
    const recPath1 = `uploads/${shopAId}/${recId}/1-second.pdf`;
    await supaAgentAdapter.saveMock(recPath1, pdf1);
    await adminDb.collection("orders").doc(recId).set({
      id: recId, shop_id: shopAId, token: "3104", customer_name: "Crash Recover", phone: null, payment: "UPI",
      status: "Printing", total: upiPrice * 2,
      files: [
        { bucket: BUCKET_NAME, name: "first.pdf", path: "", content_type: "application/pdf", size: pdf1.length, page_count: 1, billable_pages: 1, copies: 1, color: "B&W", sides: "Single", paper: "A4", orientation: "Portrait", pages: "", binding: "None", urgency: "Normal", summary: "1 copy", price: upiPrice, printed: true, deleted: true, verified_price: upiPrice },
        { bucket: BUCKET_NAME, name: "second.pdf", path: recPath1, content_type: "application/pdf", size: pdf1.length, page_count: 1, billable_pages: 1, copies: 1, color: "B&W", sides: "Single", paper: "A4", orientation: "Portrait", pages: "", binding: "None", urgency: "Normal", summary: "1 copy", price: upiPrice, printed: false, deleted: false }
      ],
      printed: false, files_deleted: false, printed_at: null, print_error: null, retry_count: 0,
      payment_status: "paid", collected_amount: upiPrice * 2, paid_at: admin.firestore.FieldValue.serverTimestamp(),
      print_status: "printing", print_attempts: 0,
      print_lock_id: "crashed-agent", print_lock_until: admin.firestore.Timestamp.fromMillis(Date.now() - 10000),
      created_at: admin.firestore.FieldValue.serverTimestamp(), updated_at: admin.firestore.FieldValue.serverTimestamp()
    });
    const beforeRec = printedEvents.length;
    await qAgent.checkPendingOrders();
    assert.strictEqual(printedEvents.length, beforeRec + 1);
    assert(printedEvents[printedEvents.length - 1].pdfPath.includes("1-second.pdf"));
    assert.strictEqual((await adminDb.collection("orders").doc(recId).get()).data().print_status, "completed");

    // 5. Max retries stop indefinite auto-retry until owner explicitly clicks Retry Print
    const failId = crypto.randomUUID();
    const failPath = `uploads/${shopAId}/${failId}/0-fail.pdf`;
    await supaAgentAdapter.saveMock(failPath, pdf1);
    await adminDb.collection("orders").doc(failId).set({
      id: failId, shop_id: shopAId, token: "3105", customer_name: "Retry Cap", phone: null, payment: "UPI",
      status: "Received", total: upiPrice,
      files: [{ bucket: BUCKET_NAME, name: "fail.pdf", path: failPath, content_type: "application/pdf", size: pdf1.length, page_count: 1, billable_pages: 1, copies: 1, color: "B&W", sides: "Single", paper: "A4", orientation: "Portrait", pages: "", binding: "None", urgency: "Normal", summary: "1 copy", price: upiPrice, printed: false, deleted: false }],
      printed: false, files_deleted: false, printed_at: null, print_error: null, retry_count: 0,
      payment_status: "paid", collected_amount: upiPrice, paid_at: admin.firestore.FieldValue.serverTimestamp(),
      print_status: "pending", print_attempts: 0,
      created_at: admin.firestore.FieldValue.serverTimestamp(), updated_at: admin.firestore.FieldValue.serverTimestamp()
    });
    shouldFailNext = true;
    const qAgent2 = agentMod.createAgent({
      db: adminDb, storage: supaAgentAdapter, shopId: shopAId, maxRetries: 2,
      listPrintersFn: async () => livePrinters,
      getDefaultPrinterFn: async () => "Microsoft Print to PDF",
      printerFn: async () => { throw new Error("Simulated spooler error"); }
    });
    const qAgent3 = agentMod.createAgent({
      db: adminDb, storage: supaAgentAdapter, shopId: shopAId, maxRetries: 2,
      listPrintersFn: async () => livePrinters,
      getDefaultPrinterFn: async () => "Microsoft Print to PDF",
      printerFn: async () => { throw new Error("Simulated spooler error"); }
    });
    assert.strictEqual(await qAgent2.processOrder(failId), false); // attempt 1
    assert.strictEqual(await qAgent3.processOrder(failId), false); // attempt 2 -> maxRetries reached
    let capped = (await adminDb.collection("orders").doc(failId).get()).data();
    assert.strictEqual(capped.print_status, "failed");
    assert.strictEqual(capped.print_attempts, 2);
    // 3rd automatic attempt is blocked cleanly
    shouldFailNext = false;
    assert.strictEqual(await qAgent.processOrder(failId), false);

    // Owner clicks Retry Print -> succeeds
    await assertSucceeds(updateDoc(doc(ownerADb, "orders", failId), {
      status: "Printing", print_status: "retry_pending", retry_count: 0, print_error: null,
      print_requested_at: serverTimestamp(), updated_at: serverTimestamp()
    }));
    assert.strictEqual(await qAgent.processOrder(failId), true);
    assert.strictEqual((await adminDb.collection("orders").doc(failId).get()).data().print_status, "completed");

    qAgent.stopTimers();
    qAgent2.stopTimers();
    qAgent3.stopTimers();
    for (const id of [upiId, cashId, offId, recId, failId]) {
      await adminDb.collection("orders").doc(id).delete();
    }
  });

  await test("12. Razorpay Firestore Security Rules & Print Agent verified-payment queue gating", async () => {
    const custUid = "cust-rzp-emul-1";
    const custDb = testEnv.authenticatedContext(custUid, { email: "cust@fastprint.test" }).firestore();
    const otherCustDb = testEnv.authenticatedContext("cust-rzp-emul-2", { email: "other@fastprint.test" }).firestore();
    const ownerADb = testEnv.authenticatedContext(shopAId, { email: "ownera@fastprint.test" }).firestore();

    await adminDb.collection("shops").doc(shopAId).update({
      printer: "Microsoft Print to PDF",
      auto_print: true,
      allow_cash_auto_print: true,
      account_status: "active",
      plan_active: true
    });

    const rzpPrice = round2(1 * defaultRates.bw);
    const pdf1 = await createSamplePdf(1);

    // 1. Customer CANNOT spoof another user's customer_uid
    const spoofId = crypto.randomUUID();
    await assertFails(setDoc(doc(custDb, "orders", spoofId), buildValidOrderPayload(shopAId, spoofId, defaultRates, {
      payment: "Razorpay", payment_status: "pending", collected_amount: 0, paid_at: null, print_status: "pending", print_attempts: 0,
      customer_uid: "someone-else-uid"
    })));

    // 2. Customer CANNOT create pre-paid Razorpay order
    const forgedRzpId = crypto.randomUUID();
    await assertFails(setDoc(doc(custDb, "orders", forgedRzpId), buildValidOrderPayload(shopAId, forgedRzpId, defaultRates, {
      payment: "Razorpay", payment_status: "paid", collected_amount: rzpPrice, paid_at: null, print_status: "pending", print_attempts: 0,
      customer_uid: custUid
    })));

    // 3. Authenticated customer CAN create unpaid Razorpay order bound to their customer_uid
    const rzpOrderId = crypto.randomUUID();
    const rzpPath = `uploads/${shopAId}/${rzpOrderId}/0-rzp.pdf`;
    await supaAgentAdapter.saveMock(rzpPath, pdf1);
    await assertSucceeds(setDoc(doc(custDb, "orders", rzpOrderId), {
      id: rzpOrderId, shop_id: shopAId, token: "4101", customer_name: "Razorpay User", phone: "9876543210", payment: "Razorpay",
      status: "Received", total: rzpPrice,
      files: [{ bucket: BUCKET_NAME, name: "rzp.pdf", path: rzpPath, content_type: "application/pdf", size: pdf1.length, page_count: 1, billable_pages: 1, copies: 1, color: "B&W", sides: "Single", paper: "A4", orientation: "Portrait", pages: "", binding: "None", urgency: "Normal", summary: "1 copy", price: rzpPrice, printed: false, deleted: false }],
      printed: false, files_deleted: false, printed_at: null, print_error: null, retry_count: 0,
      payment_status: "pending", collected_amount: 0, paid_at: null, print_status: "pending", print_attempts: 0,
      customer_uid: custUid, created_at: serverTimestamp(), updated_at: serverTimestamp()
    }));

    // 4. Customers cannot update any order from frontend (neither self nor other customer)
    await assertFails(updateDoc(doc(custDb, "orders", rzpOrderId), { payment_status: "paid", collected_amount: rzpPrice }));
    await assertFails(updateDoc(doc(otherCustDb, "orders", rzpOrderId), { payment_status: "paid", collected_amount: rzpPrice }));

    // 5. Owner CANNOT manually mark a Razorpay order paid or write Razorpay gateway fields
    await assertFails(updateDoc(doc(ownerADb, "orders", rzpOrderId), {
      payment_status: "paid",
      collected_amount: rzpPrice,
      paid_at: serverTimestamp(),
      payment_confirmed_by: "owner",
      updated_at: serverTimestamp()
    }));
    await assertFails(updateDoc(doc(ownerADb, "orders", rzpOrderId), {
      payment_method: "razorpay",
      razorpay_payment_id: "pay_forged",
      updated_at: serverTimestamp()
    }));

    // 6. Unpaid Razorpay order stays pending in Print Agent even if allow_cash_auto_print=true
    const rzpAgent = agentMod.createAgent({
      db: adminDb,
      storage: supaAgentAdapter,
      shopId: shopAId,
      listPrintersFn: async () => ["Microsoft Print to PDF"],
      getDefaultPrinterFn: async () => "Microsoft Print to PDF",
      printerFn: async () => {}
    });
    assert.strictEqual(await rzpAgent.processOrder(rzpOrderId), false);
    assert.strictEqual((await adminDb.collection("orders").doc(rzpOrderId).get()).data().print_status, "pending");

    // 7. Trusted backend (Edge Function via Firebase Admin) records verified Razorpay payment
    await adminDb.collection("orders").doc(rzpOrderId).update({
      payment_method: "razorpay",
      payment_status: "paid",
      collected_amount: rzpPrice,
      paid_at: admin.firestore.FieldValue.serverTimestamp(),
      payment_ref: "pay_emul_123456",
      payment_confirmed_by: "razorpay_server",
      razorpay_order_id: "order_emul_123456",
      razorpay_payment_id: "pay_emul_123456",
      updated_at: admin.firestore.FieldValue.serverTimestamp()
    });

    // Owner still cannot tamper with Razorpay collected_amount, gateway fields, or client-forge refund after payment
    await assertFails(updateDoc(doc(ownerADb, "orders", rzpOrderId), {
      collected_amount: rzpPrice + 100,
      updated_at: serverTimestamp()
    }));
    await assertFails(updateDoc(doc(ownerADb, "orders", rzpOrderId), {
      payment_method: "Cash",
      updated_at: serverTimestamp()
    }));
    await assertFails(updateDoc(doc(ownerADb, "orders", rzpOrderId), {
      payment_status: "refunded",
      refunded_amount: rzpPrice,
      refunded_at: serverTimestamp(),
      updated_at: serverTimestamp()
    }));

    // 8. Print Agent now automatically prints the verified paid Razorpay order
    assert.strictEqual(await rzpAgent.processOrder(rzpOrderId), true);
    const doneRzp = (await adminDb.collection("orders").doc(rzpOrderId).get()).data();
    assert.strictEqual(doneRzp.print_status, "completed");
    assert.strictEqual(doneRzp.payment_status, "paid");
    assert.strictEqual(doneRzp.payment_method, "razorpay");

    rzpAgent.stopTimers();
    await adminDb.collection("orders").doc(rzpOrderId).delete();
  });

  await test("13. Razorpay subscription purchase, renewal validity, security rules & payment history isolation", async () => {
    const anonDb = testEnv.unauthenticatedContext().firestore();
    const ownerADb = testEnv.authenticatedContext(shopAId, { email: "ownera@fastprint.test" }).firestore();
    const ownerBDb = testEnv.authenticatedContext(shopBId, { email: "ownerb@fastprint.test" }).firestore();
    const razorpayMod = await import(pathToFileURL(path.join(rulesDir, "supabase", "functions", "razorpay-payment", "logic.mjs")).href);

    const adminScript = path.join(rulesDir, "admin", "activate-plan.js");
    execFileSync("node", [adminScript, "--shop", shopAId, "--plan", "weekly"], { env: { ...process.env }, encoding: "utf8" });
    assert.strictEqual((await adminDb.collection("shops").doc(shopAId).get()).data().plan, "weekly");

    // Set shopA expired so Weekly starts fresh from nowMs, then verify owner cannot self-activate or forge payment fields
    const nowMs = Date.now();
    const DAY = razorpayMod.DAY_MS;
    const pastExpiry = admin.firestore.Timestamp.fromMillis(nowMs - 2 * DAY);
    await adminDb.collection("shops").doc(shopAId).update({
      plan: "trial",
      subscription_status: "expired",
      plan_active: true,
      plan_expires_at: pastExpiry,
      razorpay_payment_id: "",
      razorpay_order_id: "",
      payment_status: ""
    });
    await adminDb.collection("public_shops").doc(shopAId).update({
      plan_active: true,
      plan_expires_at: pastExpiry
    });

    // 1. Security rules block client forgery of subscription or payment fields
    await assertFails(updateDoc(doc(ownerADb, "shops", shopAId), { subscription_status: "active", updated_at: serverTimestamp() }));
    await assertFails(updateDoc(doc(ownerADb, "shops", shopAId), { payment_status: "paid", payment_amount: 149, updated_at: serverTimestamp() }));
    await assertFails(updateDoc(doc(ownerADb, "shops", shopAId), { razorpay_payment_id: "pay_forged_1", updated_at: serverTimestamp() }));
    await assertFails(updateDoc(doc(ownerADb, "shops", shopAId), { pending_subscription_order_id: "order_forged", updated_at: serverTimestamp() }));
    await assertFails(setDoc(doc(ownerADb, "subscription_payments", "pay_forged_1"), { shop_id: shopAId, plan: "yearly" }));

    const LIVE_KEY_ID = "rzp_live_emul_sub";
    const TEST_KEY_SECRET = "emul_sub_secret_12345";
    let seq = 0;
    let mockRzpPayment = null;
    const createdPaymentIds = [];

    const emulFirestore = {
      getShop: async uid => {
        const sSnap = await adminDb.collection("shops").doc(uid).get();
        if (!sSnap.exists) return { exists: false, data: null };
        const raw = sSnap.data();
        const data = { ...raw };
        for (const k of ["plan_expires_at", "subscription_started_at", "created_at", "updated_at", "payment_verified_at"]) {
          if (data[k]?.toDate) data[k] = data[k].toDate().toISOString();
        }
        return { exists: true, updateTime: sSnap.updateTime?.toDate?.()?.toISOString() || "emul", data };
      },
      getSubscriptionPayment: async payId => {
        const pSnap = await adminDb.collection("subscription_payments").doc(payId).get();
        if (!pSnap.exists) return { exists: false, data: null };
        const data = { ...pSnap.data() };
        for (const k of ["plan_expires_at", "subscription_started_at", "period_started_at", "payment_verified_at", "created_at"]) {
          if (data[k]?.toDate) data[k] = data[k].toDate().toISOString();
        }
        return { exists: true, data };
      },
      setShopSubscriptionOrder: async (uid, _ut, { plan, razorpayOrderId }) => {
        await adminDb.collection("shops").doc(uid).update({
          pending_subscription_plan: plan,
          pending_subscription_order_id: razorpayOrderId,
          updated_at: admin.firestore.FieldValue.serverTimestamp()
        });
      },
      activateShopSubscription: async (uid, _ut, payload) => {
        const startedTs = admin.firestore.Timestamp.fromMillis(new Date(payload.subscriptionStartedAtIso).getTime());
        const periodTs = admin.firestore.Timestamp.fromMillis(new Date(payload.periodStartedAtIso).getTime());
        const expiresTs = admin.firestore.Timestamp.fromMillis(new Date(payload.planExpiresAtIso).getTime());
        const prevTs = payload.previousExpiresAtIso
          ? admin.firestore.Timestamp.fromMillis(new Date(payload.previousExpiresAtIso).getTime())
          : null;

        const batch = adminDb.batch();
        batch.update(adminDb.collection("shops").doc(uid), {
          plan: payload.plan,
          subscription_status: "active",
          subscription_started_at: startedTs,
          plan_expires_at: expiresTs,
          plan_active: true,
          plan_requested: "",
          account_status: "active",
          payment_status: "paid",
          payment_amount: payload.amountInr,
          payment_method: "razorpay",
          razorpay_order_id: payload.razorpayOrderId,
          razorpay_payment_id: payload.razorpayPaymentId,
          pending_subscription_plan: "",
          pending_subscription_order_id: "",
          payment_verified_at: admin.firestore.FieldValue.serverTimestamp(),
          updated_at: admin.firestore.FieldValue.serverTimestamp()
        });
        batch.update(adminDb.collection("public_shops").doc(uid), {
          plan_active: true,
          plan_expires_at: expiresTs,
          account_status: "active",
          updated_at: admin.firestore.FieldValue.serverTimestamp()
        });
        batch.create(adminDb.collection("subscription_payments").doc(payload.razorpayPaymentId), {
          id: payload.razorpayPaymentId,
          shop_id: uid,
          plan: payload.plan,
          plan_label: payload.planLabel,
          validity_days: payload.days,
          payment_amount: payload.amountInr,
          payment_status: "paid",
          payment_method: "razorpay",
          razorpay_order_id: payload.razorpayOrderId,
          razorpay_payment_id: payload.razorpayPaymentId,
          subscription_status: "active",
          subscription_started_at: startedTs,
          period_started_at: periodTs,
          previous_expires_at: prevTs,
          plan_expires_at: expiresTs,
          is_renewal: Boolean(payload.isEarlyRenewal),
          payment_verified_at: admin.firestore.FieldValue.serverTimestamp(),
          created_at: admin.firestore.FieldValue.serverTimestamp()
        });
        await batch.commit();
        createdPaymentIds.push(payload.razorpayPaymentId);
      }
    };

    const rzpApi = {
      createOrder: async params => ({ id: `order_emul_${++seq}`, amount: params.amount, currency: params.currency }),
      fetchPayment: async () => mockRzpPayment
    };
    const cfg = { razorpayMode: "live", razorpayKeyId: LIVE_KEY_ID, razorpayKeySecret: TEST_KEY_SECRET, firebaseProjectId: PROJECT_ID };
    const headers = new Headers({ "x-firebase-token": "emul-owner-a" });
    const verifyOwnerA = async () => ({ uid: shopAId, email: "ownera@fastprint.test" });

    // 2. Expired renewal -> Weekly ₹49 (7 days)
    const wOrder = await razorpayMod.handleRazorpayRequest({
      method: "POST",
      pathname: "/razorpay-payment/create-subscription-order",
      headers,
      bodyJson: { plan: "weekly" },
      nowMs,
      config: cfg,
      firestore: emulFirestore,
      razorpayApi: rzpApi,
      verifyFirebaseToken: verifyOwnerA
    });
    assert.strictEqual(wOrder.body.amount, 4900);
    const wPayId = `pay_emul_weekly_${nowMs}`;
    const wSig = await razorpayMod.computeHmacSha256Hex(TEST_KEY_SECRET, `${wOrder.body.razorpayOrderId}|${wPayId}`);

    // Failed & mismatched tests reject before activation
    mockRzpPayment = { id: wPayId, order_id: wOrder.body.razorpayOrderId, currency: "INR", amount: 4900, status: "failed" };
    await assert.rejects(
      razorpayMod.handleRazorpayRequest({
        method: "POST",
        pathname: "/razorpay-payment/verify-subscription-payment",
        headers,
        bodyJson: { plan: "weekly", razorpay_order_id: wOrder.body.razorpayOrderId, razorpay_payment_id: wPayId, razorpay_signature: wSig },
        nowMs,
        config: cfg,
        firestore: emulFirestore,
        razorpayApi: rzpApi,
        verifyFirebaseToken: verifyOwnerA
      }),
      err => err.status === 400 && err.code === "payment_not_captured"
    );

    mockRzpPayment = { id: wPayId, order_id: wOrder.body.razorpayOrderId, currency: "INR", amount: 4900, status: "captured" };
    const wVerify = await razorpayMod.handleRazorpayRequest({
      method: "POST",
      pathname: "/razorpay-payment/verify-subscription-payment",
      headers,
      bodyJson: { plan: "weekly", razorpay_order_id: wOrder.body.razorpayOrderId, razorpay_payment_id: wPayId, razorpay_signature: wSig },
      nowMs,
      config: cfg,
      firestore: emulFirestore,
      razorpayApi: rzpApi,
      verifyFirebaseToken: verifyOwnerA
    });
    assert.strictEqual(wVerify.body.remainingDays, 7);

    // 3. Cancelled checkout leaves active weekly subscription untouched
    const cancelOrder = await razorpayMod.handleRazorpayRequest({
      method: "POST",
      pathname: "/razorpay-payment/create-subscription-order",
      headers,
      bodyJson: { plan: "yearly" },
      nowMs,
      config: cfg,
      firestore: emulFirestore,
      razorpayApi: rzpApi,
      verifyFirebaseToken: verifyOwnerA
    });
    assert.strictEqual(cancelOrder.body.amount, 99900);
    let shopAfterW = (await adminDb.collection("shops").doc(shopAId).get()).data();
    assert.strictEqual(shopAfterW.plan, "weekly");
    assert.strictEqual(shopAfterW.plan_expires_at.toMillis(), nowMs + 7 * DAY);

    // 4. Early renewal -> Monthly ₹149 (+28 days onto existing +7d = +35d)
    const mOrder = await razorpayMod.handleRazorpayRequest({
      method: "POST",
      pathname: "/razorpay-payment/create-subscription-order",
      headers,
      bodyJson: { plan: "monthly" },
      nowMs,
      config: cfg,
      firestore: emulFirestore,
      razorpayApi: rzpApi,
      verifyFirebaseToken: verifyOwnerA
    });
    assert.strictEqual(mOrder.body.amount, 14900);
    const mPayId = `pay_emul_monthly_${nowMs}`;
    const mSig = await razorpayMod.computeHmacSha256Hex(TEST_KEY_SECRET, `${mOrder.body.razorpayOrderId}|${mPayId}`);
    mockRzpPayment = { id: mPayId, order_id: mOrder.body.razorpayOrderId, currency: "INR", amount: 14900, status: "captured" };
    const mVerify = await razorpayMod.handleRazorpayRequest({
      method: "POST",
      pathname: "/razorpay-payment/verify-subscription-payment",
      headers,
      bodyJson: { plan: "monthly", razorpay_order_id: mOrder.body.razorpayOrderId, razorpay_payment_id: mPayId, razorpay_signature: mSig },
      nowMs,
      config: cfg,
      firestore: emulFirestore,
      razorpayApi: rzpApi,
      verifyFirebaseToken: verifyOwnerA
    });
    assert.strictEqual(mVerify.body.isRenewal, true);
    assert.strictEqual(mVerify.body.remainingDays, 35);

    const shopAfterM = (await adminDb.collection("shops").doc(shopAId).get()).data();
    const pubAfterM = (await adminDb.collection("public_shops").doc(shopAId).get()).data();
    assert.strictEqual(shopAfterM.plan, "monthly");
    assert.strictEqual(shopAfterM.payment_amount, 149);
    assert.strictEqual(shopAfterM.payment_method, "razorpay");
    assert.strictEqual(shopAfterM.razorpay_payment_id, mPayId);
    assert.strictEqual(shopAfterM.plan_expires_at.toMillis(), nowMs + 35 * DAY);
    assert.strictEqual(pubAfterM.plan_expires_at.toMillis(), nowMs + 35 * DAY);

    // 5. Duplicate verification does NOT double-extend expiry
    const dupRes = await razorpayMod.handleRazorpayRequest({
      method: "POST",
      pathname: "/razorpay-payment/verify-subscription-payment",
      headers,
      bodyJson: { plan: "monthly", razorpay_order_id: mOrder.body.razorpayOrderId, razorpay_payment_id: mPayId, razorpay_signature: mSig },
      nowMs,
      config: cfg,
      firestore: emulFirestore,
      razorpayApi: rzpApi,
      verifyFirebaseToken: verifyOwnerA
    });
    assert.strictEqual(dupRes.body.alreadyActivated, true);
    assert.strictEqual((await adminDb.collection("shops").doc(shopAId).get()).data().plan_expires_at.toMillis(), nowMs + 35 * DAY);

    // 6. Owner A can STILL update allowed shop settings after trusted subscription fields are present on shops/{shopAId}
    await assertSucceeds(updateDoc(doc(ownerADb, "shops", shopAId), {
      allow_cash_auto_print: false,
      updated_at: serverTimestamp()
    }));

    // 7. Payment history read isolation
    const histSnap = await assertSucceeds(getDoc(doc(ownerADb, "subscription_payments", mPayId)));
    assert.strictEqual(histSnap.data().payment_amount, 149);
    await assertFails(getDoc(doc(ownerBDb, "subscription_payments", mPayId)));
    await assertFails(getDoc(doc(anonDb, "subscription_payments", mPayId)));
    await assertFails(deleteDoc(doc(ownerADb, "subscription_payments", mPayId)));

    for (const pid of createdPaymentIds) {
      await adminDb.collection("subscription_payments").doc(pid).delete();
    }
  });

  await test("14. Owner manual print and independent destination requests (payment gating, offline check, retries & duplicate guard)", async () => {
    const anonDb = testEnv.unauthenticatedContext().firestore();
    const ownerADb = testEnv.authenticatedContext(shopAId, { email: "ownera@fastprint.test" }).firestore();
    const ownerBDb = testEnv.authenticatedContext(shopBId, { email: "ownerb@fastprint.test" }).firestore();

    // Restore shopA active with auto_print=false (manual-only printing)
    const futureExp = admin.firestore.Timestamp.fromMillis(Date.now() + 30 * 86400 * 1000);
    await adminDb.collection("shops").doc(shopAId).update({
      plan: "monthly",
      plan_active: true,
      account_status: "active",
      plan_expires_at: futureExp,
      printer: "HP LaserJet Pro",
      auto_print: false,
      allow_cash_auto_print: false,
      updated_at: admin.firestore.FieldValue.serverTimestamp()
    });
    await adminDb.collection("public_shops").doc(shopAId).update({
      plan_active: true,
      account_status: "active",
      plan_expires_at: futureExp,
      updated_at: admin.firestore.FieldValue.serverTimestamp()
    });

    const pdf4 = await createSamplePdf(4);
    const manualId = crypto.randomUUID();
    const manualPath = `uploads/${shopAId}/${manualId}/0-manual.pdf`;
    await supaAgentAdapter.saveMock(manualPath, pdf4);

    // 2 billable pages (1-2 of 4), Color (10), Double (*0.85), A3, Landscape, 2 copies
    const filePrice = round2(2 * defaultRates.color * 0.85 * 2);
    await assertSucceeds(setDoc(doc(anonDb, "orders", manualId), {
      id: manualId, shop_id: shopAId, token: "6101", customer_name: "Manual Print Customer", phone: "9876501234",
      payment: "UPI", status: "Received", total: filePrice,
      files: [{
        bucket: BUCKET_NAME, name: "manual.pdf", path: manualPath, content_type: "application/pdf", size: pdf4.length,
        page_count: 4, billable_pages: 2, copies: 2, color: "Color", sides: "Double", paper: "A3",
        orientation: "Landscape", pages: "1-2", binding: "None", urgency: "Normal",
        summary: "2 copies | Color | Double-sided | A3 | Landscape | Pages 1-2",
        price: filePrice, printed: false, deleted: false
      }],
      printed: false, files_deleted: false, printed_at: null, print_error: null, retry_count: 0,
      payment_status: "pending", collected_amount: 0, paid_at: null, print_status: "pending", print_attempts: 0,
      customer_uid: null, created_at: serverTimestamp(), updated_at: serverTimestamp()
    }));

    // Synthetic emulator-only order: exercise destination request rules without invoking an Agent or printer.
    const destinationOrderId = crypto.randomUUID();
    const destinationPath = `uploads/${shopAId}/${destinationOrderId}/0-dest.pdf`;
    const destinationOrderData = (id, paymentStatus = "paid", orderStatus = "Received") => ({
      id,
      shop_id: shopAId,
      token: "6102",
      customer_name: "Destination Rules Test",
      phone: "9876501234",
      payment: "UPI",
      payment_status: paymentStatus,
      collected_amount: paymentStatus === "paid" ? filePrice : 0,
      paid_at: paymentStatus === "paid" ? admin.firestore.FieldValue.serverTimestamp() : null,
      status: orderStatus,
      total: filePrice,
      files: [{
        bucket: BUCKET_NAME, name: "dest.pdf", path: destinationPath, content_type: "application/pdf", size: 1024,
        page_count: 1, billable_pages: 1, copies: 1, color: "B&W", sides: "Single", paper: "A4",
        orientation: "Portrait", pages: "All", binding: "None", urgency: "Normal", summary: "Destination rule fixture",
        price: filePrice, printed: false, deleted: false
      }],
      printed: false,
      files_deleted: false,
      print_status: "pending",
      print_attempts: 0,
      print_lock_id: null,
      active_print_destination: null,
      created_at: admin.firestore.FieldValue.serverTimestamp(),
      updated_at: admin.firestore.FieldValue.serverTimestamp()
    });
    await adminDb.collection("orders").doc(destinationOrderId).set(destinationOrderData(destinationOrderId));

    const destinationRequest = (destination, retry = false) => {
      const requestedAt = serverTimestamp();
      const common = {
        print_status: retry ? "retry_pending" : "pending",
        print_requested_at: requestedAt,
        updated_at: serverTimestamp()
      };
      return destination === "pdf"
        ? {
            pdf_status: retry ? "retry_pending" : "pending",
            pdf_error: null,
            pdf_attempts: 0,
            pdf_requested_at: requestedAt,
            ...common
          }
        : {
            physical_print_status: retry ? "retry_pending" : "pending",
            physical_print_error: null,
            physical_print_attempts: 0,
            physical_print_printer: "HP LaserJet Pro",
            physical_print_requested_at: requestedAt,
            ...common
          };
    };

    // Queue PDF, reject duplicate and cross-shop requests, then retry after an emulator-simulated failure.
    await assertSucceeds(updateDoc(doc(ownerADb, "orders", destinationOrderId), destinationRequest("pdf")));
    await assertFails(updateDoc(doc(ownerADb, "orders", destinationOrderId), destinationRequest("pdf")));
    await assertFails(updateDoc(doc(ownerBDb, "orders", destinationOrderId), destinationRequest("pdf")));
    await adminDb.collection("orders").doc(destinationOrderId).update({
      pdf_status: "failed", pdf_error: "Simulated PDF save failure", print_status: "failed",
      print_lock_id: null, active_print_destination: null, updated_at: admin.firestore.FieldValue.serverTimestamp()
    });
    await assertSucceeds(updateDoc(doc(ownerADb, "orders", destinationOrderId), destinationRequest("pdf", true)));
    await adminDb.collection("orders").doc(destinationOrderId).update({
      pdf_status: "completed", pdf_error: null, pdf_attempts: 1, pdf_generated: true,
      print_status: "completed", print_lock_id: null, active_print_destination: null,
      updated_at: admin.firestore.FieldValue.serverTimestamp()
    });

    // Queue physical printing for the same order; it keeps a per-job printer and can be retried separately.
    await assertSucceeds(updateDoc(doc(ownerADb, "orders", destinationOrderId), destinationRequest("physical")));
    await assertFails(updateDoc(doc(ownerADb, "orders", destinationOrderId), destinationRequest("physical")));
    await adminDb.collection("orders").doc(destinationOrderId).update({
      physical_print_status: "failed", physical_print_error: "Simulated spooler failure", print_status: "failed",
      print_lock_id: null, active_print_destination: null, updated_at: admin.firestore.FieldValue.serverTimestamp()
    });
    await assertSucceeds(updateDoc(doc(ownerADb, "orders", destinationOrderId), destinationRequest("physical", true)));
    await adminDb.collection("orders").doc(destinationOrderId).update({
      physical_print_status: "completed", physical_print_error: null, physical_print_attempts: 1,
      printed: true, status: "Printing", print_status: "completed", print_lock_id: null,
      active_print_destination: null, updated_at: admin.firestore.FieldValue.serverTimestamp()
    });
    const destinationDone = (await adminDb.collection("orders").doc(destinationOrderId).get()).data();
    assert.strictEqual(destinationDone.pdf_status, "completed");
    assert.strictEqual(destinationDone.physical_print_status, "completed");
    assert.strictEqual(destinationDone.physical_print_printer, "HP LaserJet Pro");
    assert.strictEqual(destinationDone.printed, true);
    assert.strictEqual((await adminDb.collection("shops").doc(shopAId).get()).data().printer, "HP LaserJet Pro");

    for (const paymentStatus of ["pending", "failed", "refunded", "cancelled"]) {
      const blockedOrderId = crypto.randomUUID();
      await adminDb.collection("orders").doc(blockedOrderId).set(destinationOrderData(blockedOrderId, paymentStatus));
      await assertFails(updateDoc(doc(ownerADb, "orders", blockedOrderId), destinationRequest("pdf")));
      await adminDb.collection("orders").doc(blockedOrderId).delete();
    }
    const cancelledOrderId = crypto.randomUUID();
    await adminDb.collection("orders").doc(cancelledOrderId).set(destinationOrderData(cancelledOrderId, "paid", "Cancelled"));
    await assertFails(updateDoc(doc(ownerADb, "orders", cancelledOrderId), destinationRequest("physical")));

    await adminDb.collection("orders").doc(destinationOrderId).delete();
    await adminDb.collection("orders").doc(cancelledOrderId).delete();

    let printerList = ["HP LaserJet Pro"];
    let failPrintOnce = false;
    const printedDetails = [];
    const manualAgent = agentMod.createAgent({
      db: adminDb,
      storage: supaAgentAdapter,
      shopId: shopAId,
      maxRetries: 3,
      listPrintersFn: async () => printerList,
      getDefaultPrinterFn: async () => "HP LaserJet Pro",
      printerFn: async (pdfPath, printer, fileItem) => {
        if (failPrintOnce) {
          failPrintOnce = false;
          throw new Error("Simulated spooler offline failure");
        }
        const loaded = await PDFDocument.load(fs.readFileSync(pdfPath));
        printedDetails.push({ printer, pageCount: loaded.getPageCount(), fileItem: { ...fileItem } });
      }
    });

    // 1. Confirm UPI payment (Owner B blocked, Owner A succeeds), but with auto_print=false & no Print Now click -> waits pending!
    await assertFails(updateDoc(doc(ownerBDb, "orders", manualId), {
      print_status: "pending", print_requested_at: serverTimestamp(), updated_at: serverTimestamp()
    }));
    await assertSucceeds(updateDoc(doc(ownerADb, "orders", manualId), {
      payment_status: "paid", collected_amount: filePrice, paid_at: serverTimestamp(),
      payment_confirmed_by: "owner", payment_ref: "Owner confirmed UPI", updated_at: serverTimestamp()
    }));
    assert.strictEqual(await manualAgent.processOrder(manualId), false);
    assert.strictEqual(printedDetails.length, 0);

    // 2. Owner A clicks Print Now (keeps status='Received' until agent locks, even with auto_print=false)
    await assertSucceeds(updateDoc(doc(ownerADb, "orders", manualId), {
      print_status: "pending", print_requested_at: serverTimestamp(), updated_at: serverTimestamp()
    }));
    const queuedDoc = (await adminDb.collection("orders").doc(manualId).get()).data();
    assert.strictEqual(queuedDoc.status, "Received");
    assert.strictEqual(queuedDoc.printed, false);

    // 3. If printer is offline when Print Agent tries -> stays pending, NOT completed
    printerList = [];
    assert.strictEqual(await manualAgent.processOrder(manualId), false);
    const afterOff = (await adminDb.collection("orders").doc(manualId).get()).data();
    assert.strictEqual(afterOff.printed, false);
    assert.strictEqual(afterOff.print_status, "pending");

    // 4. Printer back online -> simulate one spooler failure -> Retry Print succeeds & applies customer print settings
    printerList = ["HP LaserJet Pro"];
    failPrintOnce = true;
    await assertSucceeds(updateDoc(doc(ownerADb, "orders", manualId), {
      print_status: "retry_pending", retry_count: 0, print_error: null, print_requested_at: serverTimestamp(), updated_at: serverTimestamp()
    }));
    assert.strictEqual(await manualAgent.processOrder(manualId), false);
    const afterFail = (await adminDb.collection("orders").doc(manualId).get()).data();
    assert.strictEqual(afterFail.print_status, "failed");
    assert.strictEqual(afterFail.printed, false);

    await assertSucceeds(updateDoc(doc(ownerADb, "orders", manualId), {
      print_status: "retry_pending", retry_count: 0, print_error: null, print_requested_at: serverTimestamp(), updated_at: serverTimestamp()
    }));
    assert.strictEqual(await manualAgent.processOrder(manualId), true);
    assert.strictEqual(printedDetails.length, 1);
    assert.strictEqual(printedDetails[0].printer, "HP LaserJet Pro");
    assert.strictEqual(printedDetails[0].pageCount, 2);
    assert.strictEqual(printedDetails[0].fileItem.copies, 2);
    assert.strictEqual(printedDetails[0].fileItem.color, "Color");
    assert.strictEqual(printedDetails[0].fileItem.sides, "Double");
    assert.strictEqual(printedDetails[0].fileItem.paper, "A3");
    assert.strictEqual(printedDetails[0].fileItem.orientation, "Landscape");

    const doneManual = (await adminDb.collection("orders").doc(manualId).get()).data();
    assert.strictEqual(doneManual.print_status, "completed");
    assert.strictEqual(doneManual.printed, true);
    assert.strictEqual(doneManual.files_deleted, true);
    assert.strictEqual(doneManual.file_deleted_reason, "printed");
    assert(doneManual.file_deleted_at != null);

    // 5. Duplicate print attempt blocked cleanly
    assert.strictEqual(await manualAgent.processOrder(manualId), false);
    assert.strictEqual(printedDetails.length, 1);

    manualAgent.stopTimers();
    await adminDb.collection("orders").doc(manualId).delete();
  });

  await test("15. Automatic post-print Supabase cleanup safety (partial retry preservation, Completed guard, metadata, transient retry & cross-shop block)", async () => {
    const anonDb = testEnv.unauthenticatedContext().firestore();
    const pdf1 = await createSamplePdf(1);
    const pdf2 = await createSamplePdf(1);

    const safeOrderId = crypto.randomUUID();
    const pA = `uploads/${shopAId}/${safeOrderId}/0-first.pdf`;
    const pB = `uploads/${shopAId}/${safeOrderId}/1-second.pdf`;
    await supaAgentAdapter.saveMock(pA, pdf1);
    await supaAgentAdapter.saveMock(pB, pdf2);

    const eachPrice = round2(1 * defaultRates.bw);
    await adminDb.collection("shops").doc(shopAId).update({
      auto_print: true,
      printer: "HP LaserJet Pro",
      plan_active: true,
      account_status: "active"
    });
    await assertSucceeds(setDoc(doc(anonDb, "orders", safeOrderId), {
      id: safeOrderId, shop_id: shopAId, token: "8201", customer_name: "Safe Delete", phone: "9988112233",
      payment: "Cash", status: "Received", total: round2(eachPrice * 2),
      files: [
        { bucket: BUCKET_NAME, name: "first.pdf", path: pA, content_type: "application/pdf", size: pdf1.length, page_count: 1, billable_pages: 1, copies: 1, color: "B&W", sides: "Single", paper: "A4", orientation: "Portrait", pages: "", binding: "None", urgency: "Normal", summary: "f1", price: eachPrice, printed: false, deleted: false },
        { bucket: BUCKET_NAME, name: "second.pdf", path: pB, content_type: "application/pdf", size: pdf2.length, page_count: 1, billable_pages: 1, copies: 1, color: "B&W", sides: "Single", paper: "A4", orientation: "Portrait", pages: "", binding: "None", urgency: "Normal", summary: "f2", price: eachPrice, printed: false, deleted: false }
      ],
      printed: false, files_deleted: false, printed_at: null, print_error: null, retry_count: 0,
      payment_status: "pending", collected_amount: 0, paid_at: null,
      print_status: "pending", print_attempts: 0, customer_uid: null,
      created_at: serverTimestamp(), updated_at: serverTimestamp()
    }));
    await adminDb.collection("orders").doc(safeOrderId).update({
      payment_status: "paid",
      collected_amount: round2(eachPrice * 2),
      paid_at: admin.firestore.FieldValue.serverTimestamp()
    });

    // 1. Fail on file 2 -> neither file 1 nor file 2 may be deleted before full order completion
    let callIdx = 0;
    const flakyStorage = {
      downloadToFile: (f, p) => supaAgentAdapter.downloadToFile(f, p),
      removeFile: async f => {
        if (removeShouldFail) throw new Error("Simulated Supabase storage outage");
        return supaAgentAdapter.removeFile(f);
      }
    };
    let removeShouldFail = false;
    const fail2Agent = agentMod.createAgent({
      db: adminDb,
      storage: flakyStorage,
      shopId: shopAId,
      maxRetries: 3,
      listPrintersFn: async () => ["HP LaserJet Pro"],
      printerFn: async () => {
        callIdx += 1;
        if (callIdx === 2) throw new Error("Printer paper jam on file 2");
      }
    });
    assert.strictEqual(await fail2Agent.processOrder(safeOrderId), false);
    assert.strictEqual(supaAgentAdapter.hasMock(pA), true, "File 1 must NOT be deleted when file 2 fails");
    assert.strictEqual(supaAgentAdapter.hasMock(pB), true, "File 2 must NOT be deleted when printing fails");
    let partialDoc = (await adminDb.collection("orders").doc(safeOrderId).get()).data();
    assert.strictEqual(partialDoc.files_deleted, false);
    assert.strictEqual(partialDoc.files[0].printed, true);
    assert.strictEqual(partialDoc.files[1].printed, false);

    // Calling cleanup before Completed must refuse
    assert.strictEqual(await fail2Agent.finalizePrintedFilesCleanup(adminDb.collection("orders").doc(safeOrderId)), false);

    // 2. Finish file 2 while storage deletion transiently fails -> order Completed, files preserved & queued cleanup_pending
    removeShouldFail = true;
    await adminDb.collection("orders").doc(safeOrderId).update({
      print_status: "retry_pending",
      retry_count: 0,
      print_error: null
    });
    assert.strictEqual(await fail2Agent.processOrder(safeOrderId), true);
    let pendingCleanDoc = (await adminDb.collection("orders").doc(safeOrderId).get()).data();
    assert.strictEqual(pendingCleanDoc.print_status, "completed");
    assert.strictEqual(pendingCleanDoc.printed, true);
    assert.strictEqual(pendingCleanDoc.files_deleted, false);
    assert.strictEqual(pendingCleanDoc.file_deleted_reason, "cleanup_pending");
    assert(supaAgentAdapter.hasMock(pA) && supaAgentAdapter.hasMock(pB));

    // 3. Storage recovers -> retryPendingDeletions() deletes both files idempotently and sets printed metadata while preserving order history
    removeShouldFail = false;
    await fail2Agent.retryPendingDeletions();
    assert.strictEqual(supaAgentAdapter.hasMock(pA), false);
    assert.strictEqual(supaAgentAdapter.hasMock(pB), false);
    const cleanedDoc = (await adminDb.collection("orders").doc(safeOrderId).get()).data();
    assert.strictEqual(cleanedDoc.files_deleted, true);
    assert.strictEqual(cleanedDoc.file_deleted_reason, "printed");
    assert(cleanedDoc.file_deleted_at != null);
    assert.strictEqual(cleanedDoc.customer_name, "Safe Delete");
    assert.strictEqual(cleanedDoc.collected_amount, round2(eachPrice * 2));
    assert.strictEqual(cleanedDoc.payment_status, "paid");

    // 4. Cross-shop deletion attempt blocked
    const otherShopAgent = agentMod.createAgent({
      db: adminDb, storage: supaAgentAdapter, shopId: shopBId, listPrintersFn: async () => []
    });
    await assert.rejects(
      otherShopAgent.finalizePrintedFilesCleanup(adminDb.collection("orders").doc(safeOrderId)),
      /Cross-shop/
    );

    fail2Agent.stopTimers();
    otherShopAgent.stopTimers();
    await adminDb.collection("orders").doc(safeOrderId).delete();
  });

  await test("16. Windows Print Agent telemetry, virtual exclusion, Test Print, duplex warning & rules protection", async () => {
    const ownerADb = testEnv.authenticatedContext(shopAId, { email: "ownera@fastprint.test" }).firestore();
    const anonDb = testEnv.unauthenticatedContext().firestore();
    const pdf1 = await createSamplePdf(1);

    // Reset shop printer state & ensure clean baseline
    await adminDb.collection("shops").doc(shopAId).update({
      printer: "",
      printers: [],
      available_printers: [],
      include_virtual_printers: false,
      allow_cash_auto_print: false,
      updated_at: admin.firestore.FieldValue.serverTimestamp()
    });

    let mockDetected = [
      { name: "Microsoft Print to PDF", status: "Normal", online: true, work_offline: false, paused: false, default: true, virtual: true, duplex_supported: false },
      { name: "HP LaserJet M404", status: "Normal", online: true, work_offline: false, paused: false, default: false, virtual: false, duplex_supported: false },
      { name: "Canon Offline USB", status: "Offline", online: false, work_offline: true, paused: false, default: false, virtual: false, duplex_supported: true }
    ];
    const printedTests = [];
    const diagAgent = agentMod.createAgent({
      db: adminDb,
      storage: supaAgentAdapter,
      shopId: shopAId,
      inspectPrintersFn: async () => mockDetected,
      getDefaultPrinterFn: async () => "Microsoft Print to PDF",
      printerFn: async (pdfPath, printer) => {
        printedTests.push({ file: path.basename(pdfPath), printer });
      }
    });

    await diagAgent.reportPrinters();
    let shopDoc = (await adminDb.collection("shops").doc(shopAId).get()).data();
    assert.strictEqual(shopDoc.agent_status, "connected");
    assert.strictEqual(shopDoc.shop_id, shopAId);
    assert(typeof shopDoc.computer_name === "string" && shopDoc.computer_name.length > 0);
    assert(typeof shopDoc.agent_version === "string" && shopDoc.agent_version.length > 0);
    assert(shopDoc.last_seen != null);
    assert(shopDoc.printer_last_seen != null);
    assert.strictEqual(shopDoc.agent_error, null);
    assert.strictEqual(Array.isArray(shopDoc.available_printers) && shopDoc.available_printers.length, 3);
    // Virtual printer must NOT be in selectable printers or auto-selected by default
    assert(!shopDoc.printers.includes("Microsoft Print to PDF"));
    assert(shopDoc.printers.includes("HP LaserJet M404"));
    assert.strictEqual(shopDoc.printer, "", "Virtual Windows default must not auto-select when virtual printers are excluded");

    // Security Rules: owner cannot forge telemetry or request test print without printer selected
    await assertFails(updateDoc(doc(ownerADb, "shops", shopAId), { agent_status: "spoofed_offline", updated_at: serverTimestamp() }));
    await assertFails(updateDoc(doc(ownerADb, "shops", shopAId), { agent_error: "tampered", updated_at: serverTimestamp() }));
    await assertFails(updateDoc(doc(ownerADb, "shops", shopAId), { test_print_status: "completed", updated_at: serverTimestamp() }));
    await assertFails(updateDoc(doc(ownerADb, "shops", shopAId), { test_print_requested_at: serverTimestamp(), updated_at: serverTimestamp() }));

    // Owner enables virtual printers & triggers refresh
    await assertSucceeds(updateDoc(doc(ownerADb, "shops", shopAId), {
      include_virtual_printers: true,
      printer_refresh_requested_at: serverTimestamp(),
      updated_at: serverTimestamp()
    }));
    await diagAgent.reportPrinters({ markRefreshComplete: true });
    shopDoc = (await adminDb.collection("shops").doc(shopAId).get()).data();
    assert(shopDoc.printers.includes("Microsoft Print to PDF"), "Enabling include_virtual_printers must include virtual printers");
    assert(shopDoc.printer_refresh_completed_at != null);

    // Owner selects HP LaserJet M404 & sends manual Test Print
    await assertSucceeds(updateDoc(doc(ownerADb, "shops", shopAId), {
      printer: "HP LaserJet M404",
      include_virtual_printers: false,
      test_print_requested_at: serverTimestamp(),
      updated_at: serverTimestamp()
    }));
    const tpOk = await diagAgent.runTestPrint("HP LaserJet M404");
    assert.strictEqual(tpOk.ok, true);
    assert.strictEqual(printedTests.length, 1);
    shopDoc = (await adminDb.collection("shops").doc(shopAId).get()).data();
    assert.strictEqual(shopDoc.test_print_status, "completed");
    assert.strictEqual(shopDoc.test_print_printer, "HP LaserJet M404");

    // Offline printer refuses Test Print cleanly without crashing
    const tpFail = await diagAgent.runTestPrint("Canon Offline USB");
    assert.strictEqual(tpFail.ok, false);
    assert(tpFail.error.includes("Printer offline"));
    shopDoc = (await adminDb.collection("shops").doc(shopAId).get()).data();
    assert.strictEqual(shopDoc.test_print_status, "failed");

    // Duplex-unsupported printer must warn/fail cleanly rather than silently printing single-sided
    const dupOrderId = crypto.randomUUID();
    const dupPath = `uploads/${shopAId}/${dupOrderId}/0-dup.pdf`;
    const pdf2 = await createSamplePdf(2);
    await supaAgentAdapter.saveMock(dupPath, pdf2);
    const dupPrice = round2(2 * defaultRates.bw * 0.85);
    await assertSucceeds(setDoc(doc(anonDb, "orders", dupOrderId), {
      id: dupOrderId, shop_id: shopAId, token: "3205", customer_name: "Duplex Check", phone: "9876543210", payment: "UPI",
      status: "Received", total: dupPrice,
      files: [{ bucket: BUCKET_NAME, name: "dup.pdf", path: dupPath, content_type: "application/pdf", size: pdf2.length, page_count: 2, billable_pages: 2, copies: 1, color: "B&W", sides: "Double", paper: "A4", orientation: "Portrait", pages: "", binding: "None", urgency: "Normal", summary: "1 copy", price: dupPrice, printed: false, deleted: false }],
      printed: false, files_deleted: false, printed_at: null, print_error: null, retry_count: 0,
      payment_status: "pending", collected_amount: 0, paid_at: null, print_status: "pending", print_attempts: 0,
      customer_uid: null, created_at: serverTimestamp(), updated_at: serverTimestamp()
    }));
    await adminDb.collection("orders").doc(dupOrderId).update({
      payment_status: "paid", collected_amount: dupPrice, paid_at: admin.firestore.FieldValue.serverTimestamp()
    });
    assert.strictEqual(await diagAgent.processOrder(dupOrderId), false);
    const dupDoc = (await adminDb.collection("orders").doc(dupOrderId).get()).data();
    assert.strictEqual(dupDoc.print_status, "failed");
    assert(/duplex/i.test(dupDoc.print_error || ""));
    assert.strictEqual(printedTests.length, 1, "No extra job must print when duplex is unsupported");

    diagAgent.stopTimers();
    await adminDb.collection("orders").doc(dupOrderId).delete();
  });

  await test("17. Auto printer discovery connect/disconnect, no silent switch on restart & Save as PDF background generation", async () => {
    const ownerADb = testEnv.authenticatedContext(shopAId, { email: "ownera@fastprint.test" }).firestore();
    const anonDb = testEnv.unauthenticatedContext().firestore();
    const pdf1 = await createSamplePdf(1);
    const outPdfDir = fs.mkdtempSync(path.join(os.tmpdir(), "fp-emu-pdf-"));

    try {
      // 1. Start with NO physical printer connected -> owner can still select "Save as PDF"
      let detectedList = [
        { name: "Microsoft Print to PDF", status: "Normal", online: true, work_offline: false, paused: false, default: true, virtual: true, duplex_supported: false }
      ];
      const physicalSpoolCalls = [];

      await adminDb.collection("shops").doc(shopAId).update({
        printer: "Save as PDF",
        include_virtual_printers: false,
        auto_print: true,
        updated_at: admin.firestore.FieldValue.serverTimestamp()
      });

      let modeAgent = agentMod.createAgent({
        db: adminDb,
        storage: supaAgentAdapter,
        shopId: shopAId,
        inspectPrintersFn: async () => detectedList,
        getDefaultPrinterFn: async () => "Microsoft Print to PDF",
        pdfOutputDir: outPdfDir,
        localPdfBaseUrl: "http://127.0.0.1:41975",
        pdfServerPort: 41975,
        hmacKey: agentMod.deriveLocalPdfHmacKey("emu-test"),
        printerFn: async (p, prn) => { physicalSpoolCalls.push({ p, prn }); }
      });

      await modeAgent.reportPrinters();
      let shopDoc = (await adminDb.collection("shops").doc(shopAId).get()).data();
      assert.strictEqual(shopDoc.printer, "Save as PDF");
      assert.strictEqual(shopDoc.printer_mode, "save_as_pdf");
      assert.strictEqual(shopDoc.printer_status, "online");
      assert.strictEqual(shopDoc.agent_error, null);

      // Test Print rejected safely in Save as PDF mode (physical printers only)
      const tpBlocked = await modeAgent.runTestPrint("Save as PDF");
      assert.strictEqual(tpBlocked.ok, false);
      assert(/physical printers only/i.test(tpBlocked.error));
      assert.strictEqual(physicalSpoolCalls.length, 0);

      // Security Rules: owner cannot tamper printer_mode or pdf_output_dir
      await assertFails(updateDoc(doc(ownerADb, "shops", shopAId), { printer_mode: "physical_printer", updated_at: serverTimestamp() }));
      await assertFails(updateDoc(doc(ownerADb, "shops", shopAId), { pdf_output_dir: "C:\\hacked", updated_at: serverTimestamp() }));

      // 2. Customer order processes automatically via Save as PDF (without physical printer), generates & verifies PDF on disk
      const pdfOrderId = crypto.randomUUID();
      const pdfPath = `uploads/${shopAId}/${pdfOrderId}/0-assignment.pdf`;
      await supaAgentAdapter.saveMock(pdfPath, pdf1);
      const pdfPrice = round2(1 * defaultRates.bw);
      await assertSucceeds(setDoc(doc(anonDb, "orders", pdfOrderId), {
        id: pdfOrderId, shop_id: shopAId, token: "4501", customer_name: "Save PDF User", phone: "9876543210", payment: "UPI",
        status: "Received", total: pdfPrice,
        files: [{ bucket: BUCKET_NAME, name: "assignment.pdf", path: pdfPath, content_type: "application/pdf", size: pdf1.length, page_count: 1, billable_pages: 1, copies: 1, color: "B&W", sides: "Single", paper: "A4", orientation: "Portrait", pages: "", binding: "None", urgency: "Normal", summary: "1 copy", price: pdfPrice, printed: false, deleted: false }],
        printed: false, files_deleted: false, printed_at: null, print_error: null, retry_count: 0,
        payment_status: "pending", collected_amount: 0, paid_at: null,
        print_status: "pending", print_attempts: 0,
        customer_uid: null, created_at: serverTimestamp(), updated_at: serverTimestamp()
      }));
      await adminDb.collection("orders").doc(pdfOrderId).update({
        payment_status: "paid", collected_amount: pdfPrice, paid_at: admin.firestore.FieldValue.serverTimestamp()
      });

      assert.strictEqual(await modeAgent.processOrder(pdfOrderId), true);
      assert.strictEqual(physicalSpoolCalls.length, 0, "Save as PDF must NOT send job to physical printer");
      const donePdfOrder = (await adminDb.collection("orders").doc(pdfOrderId).get()).data();
      assert.strictEqual(donePdfOrder.print_status, "completed");
      assert.strictEqual(donePdfOrder.print_mode, "save_as_pdf");
      assert.strictEqual(donePdfOrder.pdf_generated, true);
      assert.strictEqual(donePdfOrder.printed, true);
      assert(donePdfOrder.files[0].pdf_generated === true);
      assert(fs.existsSync(donePdfOrder.files[0].output_pdf_path), "Verified PDF must exist in configured output folder");
      assert(donePdfOrder.files[0].output_pdf_name.startsWith("fastprint-4501-"));
      assert.strictEqual(Buffer.compare(fs.readFileSync(donePdfOrder.files[0].output_pdf_path), pdf1), 0);

      // Duplicate job prevention
      assert.strictEqual(await modeAgent.processOrder(pdfOrderId), false);

      // 3. New physical printer plugged in -> appears automatically in printers list while Save as PDF selection stays intact!
      detectedList.push({ name: "Epson EcoTank L3250", status: "Normal", online: true, work_offline: false, paused: false, default: false, virtual: false, duplex_supported: true });
      await modeAgent.reportPrinters();
      shopDoc = (await adminDb.collection("shops").doc(shopAId).get()).data();
      assert(shopDoc.printers.includes("Epson EcoTank L3250"), "Newly connected physical printer must appear automatically");
      assert.strictEqual(shopDoc.printer, "Save as PDF", "Connecting a new printer must NOT silently switch selected printer");

      // 4. Owner selects physical printer & restarts agent -> selection persists, and disconnecting changes status to offline
      await assertSucceeds(updateDoc(doc(ownerADb, "shops", shopAId), { printer: "Epson EcoTank L3250", updated_at: serverTimestamp() }));
      modeAgent.stopTimers();

      modeAgent = agentMod.createAgent({
        db: adminDb,
        storage: supaAgentAdapter,
        shopId: shopAId,
        inspectPrintersFn: async () => detectedList,
        pdfOutputDir: outPdfDir,
        printerFn: async (p, prn) => { physicalSpoolCalls.push({ p, prn }); }
      });
      await modeAgent.reportPrinters();
      shopDoc = (await adminDb.collection("shops").doc(shopAId).get()).data();
      assert.strictEqual(shopDoc.printer, "Epson EcoTank L3250", "Selected printer must persist after agent restart");
      assert.strictEqual(shopDoc.printer_mode, "physical_printer");
      assert.strictEqual(shopDoc.printer_status, "online");

      // Disconnect physical printer -> status changes to offline cleanly
      detectedList = detectedList.filter(p => p.name !== "Epson EcoTank L3250");
      await modeAgent.reportPrinters();
      shopDoc = (await adminDb.collection("shops").doc(shopAId).get()).data();
      assert.strictEqual(shopDoc.printer_status, "offline");
      assert.strictEqual(shopDoc.printer, "Epson EcoTank L3250");

      modeAgent.stopTimers();
      await adminDb.collection("orders").doc(pdfOrderId).delete();
    } finally {
      fs.rmSync(outPdfDir, { recursive: true, force: true });
    }
  });

  await test("18. Multi-shop Print Agent (4 isolated shops, shared printer serialization, independent offline/PDF & cross-shop block)", async () => {
    const setupMod = require(path.join(rulesDir, "print-agent", "setup-agent.js"));
    const futureExp = admin.firestore.Timestamp.fromMillis(Date.now() + 30 * 86400 * 1000);
    const msShops = [
      { id: "msShop1", name: "Pannu Xerox", email: "s1@example.com", printer: "Shared HP LaserJet" },
      { id: "msShop2", name: "PAVAN", email: "s2@example.com", printer: "Shared HP LaserJet" },
      { id: "msShop3", name: "Pannu", email: "s3@example.com", printer: "Canon Color WiFi" },
      { id: "msShop4", name: "pragati", email: "s4@example.com", printer: "Save as PDF" }
    ];
    const msRootOut = fs.mkdtempSync(path.join(os.tmpdir(), "fp-emu-ms-"));
    const createdOrders = [];

    try {
      for (const s of msShops) {
        await adminDb.collection("shops").doc(s.id).set({
          id: s.id,
          owner_uid: s.id,
          owner_email: s.email,
          shop_name: s.name,
          owner_name: s.name,
          phone: "9876543210",
          address: "Shop St",
          city: "Pune",
          upi: "shop@okaxis",
          rates: defaultRates,
          auto_print: true,
          allow_cash_auto_print: false,
          include_virtual_printers: false,
          printer: s.printer,
          printers: [],
          agent_last_seen: null,
          plan: "weekly",
          plan_active: true,
          plan_expires_at: futureExp,
          plan_requested: "",
          account_status: "active",
          created_at: admin.firestore.FieldValue.serverTimestamp(),
          updated_at: admin.firestore.FieldValue.serverTimestamp()
        });
        await adminDb.collection("public_shops").doc(s.id).set({
          id: s.id,
          shop_name: s.name,
          phone: "9876543210",
          address: "Shop St",
          city: "Pune",
          upi: "shop@okaxis",
          rates: defaultRates,
          plan_active: true,
          plan_expires_at: futureExp,
          account_status: "active",
          updated_at: admin.firestore.FieldValue.serverTimestamp()
        });
      }

      // Validate configured shops exist and missing shop ID is rejected
      const validated = await agentMod.validateConfiguredShopsExist(adminDb, msShops.map(s => s.id));
      assert.strictEqual(validated.length, 4);
      await assert.rejects(
        agentMod.validateConfiguredShopsExist(adminDb, [...msShops.map(s => s.id), "nonexistentShop999"]),
        /not found in Firestore/i
      );

      let canonOnline = false;
      const sharedScan = agentMod.createSharedPrinterDiscovery(async () => ({
        printers: [
          { name: "Shared HP LaserJet", status: "Normal", online: true, work_offline: false, paused: false, default: true, virtual: false, duplex_supported: true, connection_type: "USB" },
          ...(canonOnline
            ? [{ name: "Canon Color WiFi", status: "Normal", online: true, work_offline: false, paused: false, default: false, virtual: false, duplex_supported: true, connection_type: "Wi-Fi / Network" }]
            : [{ name: "Canon Color WiFi", status: "Offline", online: false, work_offline: true, paused: false, default: false, virtual: false, duplex_supported: true, connection_type: "Wi-Fi / Network" }])
        ],
        error: ""
      }), 0);

      const withPrinterMutex = agentMod.createPrinterMutex();
      let activeSharedHp = 0;
      let maxConcurrentSharedHp = 0;
      const spoolHistory = [];
      const mockPdf = await createSamplePdf(1);

      const agents = msShops.map(s =>
        agentMod.createAgent({
          db: adminDb,
          storage: supaAgentAdapter,
          shopId: s.id,
          sharedDiscoverFn: sharedScan,
          withPrinterMutexFn: withPrinterMutex,
          pdfOutputDir: path.join(msRootOut, s.id),
          pdfSubdir: s.id,
          localPdfBaseUrl: "http://127.0.0.1:41975",
          hmacKey: agentMod.deriveLocalPdfHmacKey("ms-emu"),
          printerFn: async (_p, prn) => {
            if (prn === "Shared HP LaserJet") {
              activeSharedHp += 1;
              maxConcurrentSharedHp = Math.max(maxConcurrentSharedHp, activeSharedHp);
            }
            spoolHistory.push({ prn, start: Date.now() });
            await new Promise(r => setTimeout(r, 35));
            spoolHistory.push({ prn, end: Date.now() });
            if (prn === "Shared HP LaserJet") activeSharedHp -= 1;
          }
        })
      );

      // Independent heartbeats & statuses per shop
      await Promise.all(agents.map(a => a.reportPrinters()));
      const d1 = (await adminDb.collection("shops").doc("msShop1").get()).data();
      const d2 = (await adminDb.collection("shops").doc("msShop2").get()).data();
      const d3 = (await adminDb.collection("shops").doc("msShop3").get()).data();
      const d4 = (await adminDb.collection("shops").doc("msShop4").get()).data();
      assert.strictEqual(d1.printer_status, "online");
      assert.strictEqual(d2.printer_status, "online");
      assert.strictEqual(d3.printer_status, "offline", "Shop 3 using offline Canon must report offline independently");
      assert.strictEqual(d4.printer_status, "online");
      assert.strictEqual(d4.printer_mode, "save_as_pdf");

      // Place paid orders for all 4 shops concurrently
      const orderIds = {};
      for (let i = 0; i < msShops.length; i++) {
        const s = msShops[i];
        const oid = crypto.randomUUID();
        orderIds[s.id] = oid;
        createdOrders.push(oid);
        const fPath = `uploads/${s.id}/${oid}/0-job.pdf`;
        await supaAgentAdapter.saveMock(fPath, mockPdf);
        const price = round2(defaultRates.bw);
        await adminDb.collection("orders").doc(oid).set({
          id: oid,
          shop_id: s.id,
          token: String(5100 + i),
          customer_name: `Customer ${i + 1}`,
          phone: null,
          payment: "UPI",
          payment_status: "paid",
          collected_amount: price,
          paid_at: admin.firestore.FieldValue.serverTimestamp(),
          status: "Received",
          print_status: "pending",
          print_attempts: 0,
          total: price,
          files: [{
            bucket: BUCKET_NAME,
            name: "job.pdf",
            path: fPath,
            content_type: "application/pdf",
            size: mockPdf.length,
            page_count: 1,
            billable_pages: 1,
            copies: 1,
            color: "B&W",
            sides: "Single",
            paper: "A4",
            orientation: "Portrait",
            pages: "",
            binding: "None",
            urgency: "Normal",
            summary: "1 copy",
            price,
            printed: false,
            deleted: false
          }],
          printed: false,
          files_deleted: false,
          printed_at: null,
          print_error: null,
          retry_count: 0,
          customer_uid: null,
          created_at: admin.firestore.FieldValue.serverTimestamp(),
          updated_at: admin.firestore.FieldValue.serverTimestamp()
        });
      }

      // Cross-shop isolation: agent 1 MUST refuse order belonging to shop 2
      assert.strictEqual(await agents[0].processOrder(orderIds.msShop2), false);

      // Process all 4 shops concurrently
      const resAll = await Promise.all([
        agents[0].processOrder(orderIds.msShop1),
        agents[1].processOrder(orderIds.msShop2),
        agents[2].processOrder(orderIds.msShop3),
        agents[3].processOrder(orderIds.msShop4)
      ]);
      assert.deepStrictEqual(resAll, [true, true, false, true]);
      assert.strictEqual(maxConcurrentSharedHp, 1, "Shared HP LaserJet must serialize simultaneous jobs across shops 1 & 2");

      // Shop 3 must keep order pending and never print on Shop 1/2's Shared HP
      const o3Pending = (await adminDb.collection("orders").doc(orderIds.msShop3).get()).data();
      assert.strictEqual(o3Pending.printed, false);
      assert.strictEqual(o3Pending.print_status, "pending");

      // Shop 4 saved PDF strictly in its own msShop4 subfolder
      const o4Done = (await adminDb.collection("orders").doc(orderIds.msShop4).get()).data();
      assert.strictEqual(o4Done.printed, true);
      assert(o4Done.files[0].output_pdf_path.includes("msShop4"));
      assert(fs.existsSync(o4Done.files[0].output_pdf_path));

      // Shop 3 printer reconnects -> resumes and prints only to Canon Color WiFi
      canonOnline = true;
      await agents[2].reportPrinters({ resumeQueueOnReconnect: true });
      let o3Done = null;
      for (let waitTry = 0; waitTry < 60; waitTry++) {
        o3Done = (await adminDb.collection("orders").doc(orderIds.msShop3).get()).data();
        if (o3Done && o3Done.printed === true) break;
        await new Promise(r => setTimeout(r, 50));
      }
      assert.strictEqual(o3Done.printed, true);
      assert.strictEqual(o3Done.print_printer, "Canon Color WiFi");

      // Duplicate print guard across all 4 completed orders
      const dupReRun = await Promise.all([
        agents[0].processOrder(orderIds.msShop1),
        agents[1].processOrder(orderIds.msShop2),
        agents[2].processOrder(orderIds.msShop3),
        agents[3].processOrder(orderIds.msShop4)
      ]);
      assert.deepStrictEqual(dupReRun, [false, false, false, false]);
      assert.strictEqual(spoolHistory.filter(e => e.start).length, 3, "Exactly 3 physical prints total (shop1, shop2, shop3)");
      assert(typeof setupMod.validateServiceAccountFile === "function");

      agents.forEach(a => a.stopTimers());
    } finally {
      for (const oid of createdOrders) {
        await adminDb.collection("orders").doc(oid).delete().catch(() => {});
      }
      for (const s of msShops) {
        await adminDb.collection("shops").doc(s.id).delete().catch(() => {});
        await adminDb.collection("public_shops").doc(s.id).delete().catch(() => {});
      }
      fs.rmSync(msRootOut, { recursive: true, force: true });
    }
  });

  await test("19. SaaS Multi-Tenant Security Rules, Two-Shop Gateway Isolation, PC Restart & Hosting Bundle", async () => {
    const gatewayMod = await import(pathToFileURL(path.resolve(__dirname, "..", "supabase", "functions", "agent-gateway", "logic.mjs")).href);
    const bundleMod = require("../scripts/build-agent-bundle.js");

    // 19a. Verify Hosting emulator serves downloadable secretless Print Agent ZIP (and Setup.exe inside it) with zero raw .exe/.apk in public/
    const zipResp = await fetch(`${HOSTING_URL}/downloads/fastprint-print-agent.zip`);
    assert.strictEqual(zipResp.status, 200, "Hosting must serve /downloads/fastprint-print-agent.zip cleanly");
    const zipBuf = Buffer.from(await zipResp.arrayBuffer());
    const verifiedZipEntries = bundleMod.verifyAgentZipBuffer(zipBuf);
    assert(verifiedZipEntries.length >= 13);
    assert(verifiedZipEntries.some(e => e.name === "fastprint-print-agent/FastPrint-Print-Agent-Setup.exe"));
    assert(verifiedZipEntries.some(e => e.name === "fastprint-print-agent/README.txt"));
    assert(verifiedZipEntries.some(e => e.name === "fastprint-print-agent/advanced-cli/agent.js"));
    const homeResp = await fetch(`${HOSTING_URL}/`);
    assert.strictEqual(homeResp.status, 200);
    const homeHtml = await homeResp.text();
    assert(homeHtml.includes('id="downloadAgentBtn"') && homeHtml.includes('/downloads/fastprint-print-agent.zip'));

    // 19b. Create two independent registered shop owners in Auth + Firestore Emulators
    const saasTmp = fs.mkdtempSync(path.join(os.tmpdir(), "fp-saas-emu-"));
    const ownerACred = await createUserWithEmailAndPassword(clientAuth, `saas-owner-a-${Date.now()}@test.com`, "StrongPass123!");
    const uidA = ownerACred.user.uid;
    await signOut(clientAuth);
    const ownerBCred = await createUserWithEmailAndPassword(clientAuth, `saas-owner-b-${Date.now()}@test.com`, "StrongPass123!");
    const uidB = ownerBCred.user.uid;
    await signOut(clientAuth);

    const orderAId = crypto.randomUUID();
    const orderBId = crypto.randomUUID();
    const createdDeviceIds = [];
    const createdPairHashes = [];

    try {
      await adminDb.collection("shops").doc(uidA).set({
        id: uidA,
        owner_uid: uidA,
        shop_name: "Independent Print Shop A",
        auto_print: true,
        allow_cash_auto_print: false,
        printer: "HP LaserJet Shop A",
        rates: { bw: 2, bw_double: 3, color: 10, color_double: 15, spiral: 30, staple: 2, express: 10 },
        plan: "monthly",
        plan_active: true,
        account_status: "active",
        created_at: admin.firestore.FieldValue.serverTimestamp()
      });
      await adminDb.collection("shops").doc(uidB).set({
        id: uidB,
        owner_uid: uidB,
        shop_name: "Independent Print Shop B",
        auto_print: true,
        allow_cash_auto_print: false,
        printer: "Epson EcoTank Shop B",
        rates: { bw: 2, bw_double: 3, color: 10, color_double: 15, spiral: 30, staple: 2, express: 10 },
        plan: "trial",
        plan_active: true,
        account_status: "active",
        created_at: admin.firestore.FieldValue.serverTimestamp()
      });

      const pdfBufA = await createSamplePdf(2);
      const pdfBufB = await createSamplePdf(1);

      const normalizeEmuDoc = snap => {
        if (!snap.exists) return { exists: false };
        const raw = snap.data() || {};
        const norm = {};
        for (const [k, v] of Object.entries(raw)) {
          norm[k] = v && typeof v.toDate === "function" ? v.toDate().toISOString() : v;
        }
        return { exists: true, id: snap.id, data: norm, updateTime: "emu" };
      };

      // Firestore adapter backed by REAL Firebase Emulator Admin Firestore
      const emuFirestore = {
        getShop: async sid => normalizeEmuDoc(await adminDb.collection("shops").doc(sid).get()),
        getOrder: async oid => normalizeEmuDoc(await adminDb.collection("orders").doc(oid).get()),
        getPairCode: async codeHash => normalizeEmuDoc(await adminDb.collection("agent_pair_codes").doc(codeHash).get()),
        getDevice: async did => normalizeEmuDoc(await adminDb.collection("agent_devices").doc(did).get()),
        createPairCode: async (codeHash, data) => {
          createdPairHashes.push(codeHash);
          await adminDb.collection("agent_pair_codes").doc(codeHash).create({
            ...data,
            created_at: admin.firestore.FieldValue.serverTimestamp()
          });
        },
        listShopDevices: async sid => {
          const snap = await adminDb.collection("agent_devices").where("shop_id", "==", sid).get();
          return snap.docs.map(d => normalizeEmuDoc(d).data);
        },
        revokeDevice: async did => {
          await adminDb.collection("agent_devices").doc(did).update({
            revoked: true,
            revoked_at: admin.firestore.FieldValue.serverTimestamp(),
            updated_at: admin.firestore.FieldValue.serverTimestamp()
          });
        },
        consumePairCodeAndCreateDevice: async (codeHash, _u, { deviceId, deviceData }) => {
          createdDeviceIds.push(deviceId);
          await adminDb.runTransaction(async tx => {
            const pRef = adminDb.collection("agent_pair_codes").doc(codeHash);
            const pSnap = await tx.get(pRef);
            if (!pSnap.exists || pSnap.data()?.used === true) throw new Error("Already consumed");
            tx.update(pRef, { used: true, paired_device_id: deviceId, used_at: admin.firestore.FieldValue.serverTimestamp() });
            tx.create(adminDb.collection("agent_devices").doc(deviceId), {
              ...deviceData,
              created_at: admin.firestore.FieldValue.serverTimestamp(),
              last_seen: admin.firestore.FieldValue.serverTimestamp(),
              updated_at: admin.firestore.FieldValue.serverTimestamp()
            });
          });
        },
        touchDevice: async (did, ver) => {
          await adminDb.collection("agent_devices").doc(did).update({
            ...(ver ? { agent_version: ver } : {}),
            last_seen: admin.firestore.FieldValue.serverTimestamp(),
            updated_at: admin.firestore.FieldValue.serverTimestamp()
          });
        },
        updateShopPrinters: async (sid, patch, did) => {
          await adminDb.collection("shops").doc(sid).update({
            shop_id: patch.shop_id,
            agent_status: patch.agent_status,
            computer_name: patch.computer_name,
            agent_version: patch.agent_version,
            printer_mode: patch.printer_mode,
            printers: patch.printers,
            available_printers: patch.available_printers,
            default_printer: patch.default_printer,
            selected_printer: patch.selected_printer,
            printer_status: patch.printer_status,
            agent_error: patch.agent_error,
            last_seen: admin.firestore.FieldValue.serverTimestamp(),
            agent_last_seen: admin.firestore.FieldValue.serverTimestamp(),
            updated_at: admin.firestore.FieldValue.serverTimestamp(),
            ...(patch.printerOnlineForTimestamp ? { printer_last_seen: admin.firestore.FieldValue.serverTimestamp() } : {})
          });
          await adminDb.collection("agent_devices").doc(did).update({
            computer_name: patch.computer_name,
            last_seen: admin.firestore.FieldValue.serverTimestamp()
          });
        },
        queryPendingOrdersForShop: async sid => {
          const snap = await adminDb.collection("orders").where("shop_id", "==", sid).where("printed", "==", false).get();
          return snap.docs.map(d => ({ id: d.id, ...normalizeEmuDoc(d) }));
        },
        releaseStaleOrderLock: async oid => {
          await adminDb.collection("orders").doc(oid).update({ print_status: "retry_pending", print_lock_id: null, print_lock_until: null });
        },
        promoteFailedOrderRetry: async oid => {
          await adminDb.collection("orders").doc(oid).update({ print_status: "retry_pending" });
        },
        acquireOrderLock: async (oid, _u, lockData) => {
          await adminDb.collection("orders").doc(oid).update({
            status: lockData.status,
            print_lock_id: lockData.print_lock_id,
            print_lock_until: admin.firestore.Timestamp.fromMillis(new Date(lockData.print_lock_until).getTime()),
            print_job_id: lockData.print_job_id,
            print_status: "printing",
            print_error: null,
            print_printer: lockData.print_printer,
            print_started_at: admin.firestore.FieldValue.serverTimestamp(),
            updated_at: admin.firestore.FieldValue.serverTimestamp()
          });
        },
        updateOrderFiles: async (oid, files) => {
          await adminDb.collection("orders").doc(oid).update({ files, updated_at: admin.firestore.FieldValue.serverTimestamp() });
        },
        completeOrderJob: async (oid, payload) => {
          await adminDb.collection("orders").doc(oid).update({
            status: payload.status,
            print_status: "completed",
            printed: true,
            verified_total: payload.verifiedTotal,
            price_mismatch: payload.priceMismatch,
            print_error: null,
            print_lock_id: null,
            print_lock_until: null,
            completed_job_ids: admin.firestore.FieldValue.arrayUnion(payload.jobId),
            print_completed_at: admin.firestore.FieldValue.serverTimestamp(),
            printed_at: admin.firestore.FieldValue.serverTimestamp(),
            updated_at: admin.firestore.FieldValue.serverTimestamp()
          });
        },
        markOrderFilesDeleted: async (oid, { files, allDeleted, reason, error }) => {
          await adminDb.collection("orders").doc(oid).update({
            files,
            files_deleted: allDeleted,
            file_deleted_reason: reason,
            file_delete_error: error,
            ...(allDeleted ? { files_deleted_at: admin.firestore.FieldValue.serverTimestamp() } : {})
          });
        },
        resetOrderPendingOffline: async (oid, errMsg) => {
          await adminDb.collection("orders").doc(oid).update({
            print_status: "pending",
            print_error: errMsg,
            print_lock_id: null,
            print_lock_until: null
          });
        },
        markOrderPrintFailed: async (oid, { nextRetries, errorText }) => {
          await adminDb.collection("orders").doc(oid).update({
            print_status: "failed",
            retry_count: nextRetries,
            print_attempts: nextRetries,
            print_error: errorText,
            print_lock_id: null,
            print_lock_until: null
          });
        },
        updateTestPrintResult: async () => {},
        queryExpiredCleanupOrders: async () => [],
        addPrintLog: async (sid, entry) => {
          await adminDb.collection("print_logs").add({
            shop_id: sid,
            ...entry,
            created_at: admin.firestore.FieldValue.serverTimestamp()
          });
        }
      };

      const emuStorage = {
        createSignedDownloadUrl: async objPath => `https://signed.emu.local/${objPath}`,
        removeFiles: async paths => ({ deletedPaths: paths, errors: [] })
      };

      const gwConfig = { agentTokenSecret: "emulator-test-hmac-secret-32-chars", allowedOrigins: ["https://fast-print-shop.web.app"] };
      const emuFetch = async (url, opts = {}) => {
        if (String(url).includes(`/${uidA}/`)) {
          return { ok: true, status: 200, arrayBuffer: async () => pdfBufA };
        }
        if (String(url).includes(`/${uidB}/`)) {
          return { ok: true, status: 200, arrayBuffer: async () => pdfBufB };
        }
        const u = new URL(String(url));
        const headersMap = new Map(Object.entries(opts.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
        try {
          const out = await gatewayMod.handleAgentGatewayRequest({
            method: opts.method || "POST",
            pathname: u.pathname,
            headers: { get: k => headersMap.get(String(k).toLowerCase()) || null },
            bodyJson: opts.body ? JSON.parse(opts.body) : {},
            clientIp: "127.0.0.1",
            nowMs: Date.now(),
            config: gwConfig,
            firestore: emuFirestore,
            storage: emuStorage,
            verifyFirebaseToken: async tok => {
              if (tok === `tok-${uidA}`) return { uid: uidA, email: "owner-a@test.com" };
              if (tok === `tok-${uidB}`) return { uid: uidB, email: "owner-b@test.com" };
              throw new gatewayMod.HttpError(401, "Invalid Firebase token");
            }
          });
          return { ok: out.status >= 200 && out.status < 300, status: out.status, json: async () => out.body };
        } catch (err) {
          return { ok: false, status: err.status || 500, json: async () => ({ error: err.message, code: err.code || "error" }) };
        }
      };

      // Pair Shop A PC & Shop B PC independently
      const codeA = (await (await emuFetch("https://emu.local/agent-gateway/create-pairing-code", {
        method: "POST", headers: { "x-firebase-token": `tok-${uidA}` }, body: "{}"
      })).json()).pairingCode;
      const codeB = (await (await emuFetch("https://emu.local/agent-gateway/create-pairing-code", {
        method: "POST", headers: { "x-firebase-token": `tok-${uidB}` }, body: "{}"
      })).json()).pairingCode;

      const credFileA = path.join(saasTmp, "pc-a.device.json");
      const credFileB = path.join(saasTmp, "pc-b.device.json");
      const credsA = await agentMod.pairDeviceWithGateway({ pairingCode: codeA, gatewayUrl: "https://emu.local/agent-gateway", deviceName: "WinPC-ShopA", credPath: credFileA, fetchImpl: emuFetch });
      const credsB = await agentMod.pairDeviceWithGateway({ pairingCode: codeB, gatewayUrl: "https://emu.local/agent-gateway", deviceName: "WinPC-ShopB", credPath: credFileB, fetchImpl: emuFetch });

      // Verify Firestore security rules on agent_pair_codes and agent_devices!
      const ctxOwnerA = testEnv.authenticatedContext(uidA);
      const ctxOwnerB = testEnv.authenticatedContext(uidB);
      const codeHashA = createdPairHashes[0];
      await assertFails(getDoc(doc(ctxOwnerA.firestore(), "agent_pair_codes", codeHashA)));
      await assertFails(setDoc(doc(ctxOwnerA.firestore(), "agent_pair_codes", "tamper"), { used: false }));
      await assertSucceeds(getDoc(doc(ctxOwnerA.firestore(), "agent_devices", credsA.deviceId)));
      await assertFails(getDoc(doc(ctxOwnerA.firestore(), "agent_devices", credsB.deviceId)));
      await assertFails(updateDoc(doc(ctxOwnerA.firestore(), "agent_devices", credsA.deviceId), { revoked: false }));
      await assertFails(getDoc(doc(ctxOwnerB.firestore(), "agent_devices", credsA.deviceId)));

      // Both PCs report their local printers independently
      const printedJobsA = [];
      const printedJobsB = [];
      const createAgents = () => ({
        agentA: agentMod.createGatewayAgent({
          transport: agentMod.createGatewayTransport({ creds: agentMod.loadDeviceCredentials(credFileA), credPath: credFileA, fetchImpl: emuFetch }),
          shopId: uidA,
          inspectPrintersFn: async () => [{ name: "HP LaserJet Shop A", status: "Normal", online: true, work_offline: false, paused: false, default: true, virtual: false }],
          printerFn: async (_p, printer) => printedJobsA.push(printer),
          fetchImpl: emuFetch,
          computerName: "WinPC-ShopA"
        }),
        agentB: agentMod.createGatewayAgent({
          transport: agentMod.createGatewayTransport({ creds: agentMod.loadDeviceCredentials(credFileB), credPath: credFileB, fetchImpl: emuFetch }),
          shopId: uidB,
          inspectPrintersFn: async () => [{ name: "Epson EcoTank Shop B", status: "Normal", online: true, work_offline: false, paused: false, default: true, virtual: false }],
          printerFn: async (_p, printer) => printedJobsB.push(printer),
          fetchImpl: emuFetch,
          computerName: "WinPC-ShopB"
        })
      });

      const firstBoot = createAgents();
      await firstBoot.agentA.reportPrinters();
      await firstBoot.agentB.reportPrinters();

      const shopASnap = (await adminDb.collection("shops").doc(uidA).get()).data();
      const shopBSnap = (await adminDb.collection("shops").doc(uidB).get()).data();
      assert.deepStrictEqual(shopASnap.printers, ["HP LaserJet Shop A"]);
      assert.deepStrictEqual(shopBSnap.printers, ["Epson EcoTank Shop B"]);

      // Place one paid order in Shop A and one in Shop B
      await adminDb.collection("orders").doc(orderAId).set({
        id: orderAId, shop_id: uidA, token: "S101", customer_uid: "cust-a",
        status: "Received", print_status: "pending", printed: false, files_deleted: false,
        payment: "UPI", payment_status: "paid", total: 4,
        created_at: admin.firestore.FieldValue.serverTimestamp(),
        files: [{ name: "docA.pdf", path: `uploads/${uidA}/${orderAId}/docA.pdf`, copies: 1, color: "B&W", sides: "Single", pages: "All", printed: false, deleted: false }]
      });
      await adminDb.collection("orders").doc(orderBId).set({
        id: orderBId, shop_id: uidB, token: "S201", customer_uid: "cust-b",
        status: "Received", print_status: "pending", printed: false, files_deleted: false,
        payment: "UPI", payment_status: "paid", total: 2,
        created_at: admin.firestore.FieldValue.serverTimestamp(),
        files: [{ name: "docB.pdf", path: `uploads/${uidB}/${orderBId}/docB.pdf`, copies: 1, color: "B&W", sides: "Single", pages: "All", printed: false, deleted: false }]
      });

      // Simulated Windows PC restart (fresh agent instances reading .device.json from disk)
      const secondBoot = createAgents();
      await secondBoot.agentA.pollAndProcessOrders();
      await secondBoot.agentB.pollAndProcessOrders();

      assert.deepStrictEqual(printedJobsA, ["HP LaserJet Shop A"]);
      assert.deepStrictEqual(printedJobsB, ["Epson EcoTank Shop B"]);
      const oA = (await adminDb.collection("orders").doc(orderAId).get()).data();
      const oB = (await adminDb.collection("orders").doc(orderBId).get()).data();
      assert.strictEqual(oA.printed, true);
      assert.strictEqual(oA.print_status, "completed");
      assert.strictEqual(oB.printed, true);
      assert.strictEqual(oB.print_status, "completed");

      // Owner A revokes PC-A -> PC-A stops with fatal device_revoked
      const revOut = await emuFetch("https://emu.local/agent-gateway/revoke-device", {
        method: "POST", headers: { "x-firebase-token": `tok-${uidA}` }, body: JSON.stringify({ deviceId: credsA.deviceId })
      });
      assert.strictEqual(revOut.status, 200);
      let fatalErr = null;
      await secondBoot.agentA.pollAndProcessOrders().catch(e => { fatalErr = e; });
      assert(fatalErr && fatalErr.fatal === true && fatalErr.code === "device_revoked");
      // Shop B PC remains completely unaffected
      await secondBoot.agentB.reportPrinters();

      // 19d. Startup mode priority verification in presence of paired .device.json & old Admin env
      const prioEnv = {
        SHOP_ID: uidB,
        SUPABASE_SERVICE_ROLE_KEY: "old-svc-key",
        FIREBASE_SERVICE_ACCOUNT_JSON: "{}"
      };
      const pairedBoot = agentMod.resolveStartupMode({ argv: [], env: prioEnv, credPath: credFileA, baseDir: saasTmp });
      assert.strictEqual(pairedBoot.mode, "gateway");
      assert.strictEqual(pairedBoot.creds.shopId, uidA);
      const forcedAdminBoot = agentMod.resolveStartupMode({ argv: ["--admin"], env: prioEnv, credPath: credFileA, baseDir: saasTmp });
      assert.strictEqual(forcedAdminBoot.mode, "admin");
      assert.strictEqual(forcedAdminBoot.explicitAdmin, true);

      // 19c. Customer UPI Confirmation Status Sync (Pending -> Paid & Pending -> Failed, zero client rule relaxation)
      const orderUpiLiveId = crypto.randomUUID();
      const orderUpiFailId = crypto.randomUUID();
      await adminDb.collection("orders").doc(orderUpiLiveId).set({
        id: orderUpiLiveId, shop_id: uidA, token: "6101", customer_uid: null,
        status: "Received", print_status: "pending", printed: false, files_deleted: false,
        payment: "UPI", payment_status: "pending", collected_amount: 0, paid_at: null, total: 4,
        created_at: admin.firestore.FieldValue.serverTimestamp(),
        updated_at: admin.firestore.FieldValue.serverTimestamp(),
        files: [{ name: "upi-doc.pdf", path: `uploads/${uidA}/${orderUpiLiveId}/0-upi.pdf`, copies: 1, color: "B&W", sides: "Single", pages: "All", printed: false, deleted: false }]
      });
      await adminDb.collection("orders").doc(orderUpiFailId).set({
        id: orderUpiFailId, shop_id: uidA, token: "6102", customer_uid: null,
        status: "Received", print_status: "pending", printed: false, files_deleted: false,
        payment: "UPI", payment_status: "pending", collected_amount: 0, paid_at: null, total: 4,
        created_at: admin.firestore.FieldValue.serverTimestamp(),
        updated_at: admin.firestore.FieldValue.serverTimestamp(),
        files: [{ name: "upi-fail.pdf", path: `uploads/${uidA}/${orderUpiFailId}/0-fail.pdf`, copies: 1, color: "B&W", sides: "Single", pages: "All", printed: false, deleted: false }]
      });

      try {
        // Customer still cannot directly read or tamper with orders/{id} in Firestore
        const unauthCtx = testEnv.unauthenticatedContext();
        await assertFails(getDoc(doc(unauthCtx.firestore(), "orders", orderUpiLiveId)));
        await assertFails(updateDoc(doc(unauthCtx.firestore(), "orders", orderUpiLiveId), { payment_status: "paid" }));

        // Gateway status initially pending
        const initSt = await (await emuFetch("https://emu.local/agent-gateway/customer-order-status", {
          method: "POST", body: JSON.stringify({ orderId: orderUpiLiveId, shopId: uidA, token: "6101" })
        })).json();
        assert.strictEqual(initSt.paymentStatus, "pending");

        // Shop Owner A confirms payment via allowed Firestore rules transition
        await assertSucceeds(updateDoc(doc(ctxOwnerA.firestore(), "orders", orderUpiLiveId), {
          payment_status: "paid",
          collected_amount: 4,
          paid_at: serverTimestamp(),
          payment_confirmed_by: "owner",
          payment_ref: "Owner-confirmed UPI",
          updated_at: serverTimestamp()
        }));
        const paidSt = await (await emuFetch("https://emu.local/agent-gateway/customer-order-status", {
          method: "POST", body: JSON.stringify({ orderId: orderUpiLiveId, shopId: uidA, token: "6101" })
        })).json();
        assert.strictEqual(paidSt.paymentStatus, "paid");
        assert.strictEqual(paidSt.paymentConfirmedBy, "owner");

        // Shop Owner A marks second order failed via allowed Firestore rules transition
        await assertSucceeds(updateDoc(doc(ctxOwnerA.firestore(), "orders", orderUpiFailId), {
          payment_status: "failed",
          collected_amount: 0,
          paid_at: null,
          updated_at: serverTimestamp()
        }));
        const failSt = await (await emuFetch("https://emu.local/agent-gateway/customer-order-status", {
          method: "POST", body: JSON.stringify({ orderId: orderUpiFailId, shopId: uidA, token: "6102" })
        })).json();
        assert.strictEqual(failSt.paymentStatus, "failed");

        // Cross-shop tracking check blocked
        const crossStRes = await emuFetch("https://emu.local/agent-gateway/customer-order-status", {
          method: "POST", body: JSON.stringify({ orderId: orderUpiLiveId, shopId: uidB, token: "6101" })
        });
        assert.strictEqual(crossStRes.status, 403);
      } finally {
        await adminDb.collection("orders").doc(orderUpiLiveId).delete().catch(() => {});
        await adminDb.collection("orders").doc(orderUpiFailId).delete().catch(() => {});
      }
    } finally {
      await adminDb.collection("orders").doc(orderAId).delete().catch(() => {});
      await adminDb.collection("orders").doc(orderBId).delete().catch(() => {});
      await adminDb.collection("shops").doc(uidA).delete().catch(() => {});
      await adminDb.collection("shops").doc(uidB).delete().catch(() => {});
      for (const did of createdDeviceIds) {
        await adminDb.collection("agent_devices").doc(did).delete().catch(() => {});
      }
      for (const h of createdPairHashes) {
        await adminDb.collection("agent_pair_codes").doc(h).delete().catch(() => {});
      }
      fs.rmSync(saasTmp, { recursive: true, force: true });
    }
  });

  await test("20. Live Owner Dashboard onSnapshot updates, card calculations, date filters, printer/subscription state & shop isolation", async () => {
    const analyticsMod = await import(pathToFileURL(path.join(__dirname, "..", "public", "analytics.js")).href);
    const credDashA = await createUserWithEmailAndPassword(clientAuth, "pannudash@fastprint.test", "secret123");
    const uidDashA = credDashA.user.uid;
    await createShopPair(clientDb, uidDashA, "pannudash@fastprint.test", "Pannu", "Pannu Owner", "9811111111", "pannu@okicici", defaultRates);

    const credDashB = await createUserWithEmailAndPassword(clientAuth, "pragatidash@fastprint.test", "secret123");
    const uidDashB = credDashB.user.uid;
    await createShopPair(clientDb, uidDashB, "pragatidash@fastprint.test", "pragati", "Pragati Owner", "9822222222", "pragati@okicici", defaultRates);

    // Sign back into Owner A on the Firebase Web SDK clientDb (exact browser runtime flow)
    await signInWithEmailAndPassword(clientAuth, "pannudash@fastprint.test", "secret123");

    const createdOrderIds = [];
    let unsubDashShopA = null;
    let unsubDashOrdersA = null;
    let unsubDashActiveA = null;
    let unsubDashPaidYearA = null;
    let unsubDashOrdersB = null;

    let liveShopA = null;
    let liveRecentA = [];
    let liveActiveA = [];
    let livePaidYearA = [];
    let liveRecentB = [];

    const waitUntil = async (fn, msg, timeoutMs = 8000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (fn()) return;
        await new Promise(r => setTimeout(r, 40));
      }
      throw new Error(`Timed out waiting for: ${msg}`);
    };

    const getStatsA = (filter = "today", customStart = "", customEnd = "") => {
      const merged = analyticsMod.deduplicateOrders(
        [...livePaidYearA, ...liveActiveA, ...liveRecentA].filter(o => o.shop_id === uidDashA)
      );
      return analyticsMod.computeDashboardAnalytics(merged, { filter, customStart, customEnd, now: new Date() });
    };

    try {
      const now = new Date();
      const istYear = analyticsMod.toIstParts(now).year;
      const yearBounds = analyticsMod.istDateKeyToBounds(`${istYear}-01-01`);

      unsubDashShopA = onSnapshot(doc(clientDb, "shops", uidDashA), s => {
        if (s.exists()) liveShopA = { id: s.id, ...s.data() };
      });
      unsubDashOrdersA = onSnapshot(
        query(collection(clientDb, "orders"), where("shop_id", "==", uidDashA), orderBy("created_at", "desc"), limit(25)),
        snap => { liveRecentA = snap.docs.map(d => ({ id: d.id, ...d.data() })); }
      );
      unsubDashActiveA = onSnapshot(
        query(collection(clientDb, "orders"), where("shop_id", "==", uidDashA), where("printed", "==", false), orderBy("created_at", "asc"), limit(250)),
        snap => { liveActiveA = snap.docs.map(d => ({ id: d.id, ...d.data() })); }
      );
      unsubDashPaidYearA = onSnapshot(
        query(
          collection(clientDb, "orders"),
          where("shop_id", "==", uidDashA),
          where("payment_status", "==", "paid"),
          where("paid_at", ">=", Timestamp.fromMillis(yearBounds.startMs)),
          orderBy("paid_at", "desc"),
          limit(1000)
        ),
        snap => { livePaidYearA = snap.docs.map(d => ({ id: d.id, ...d.data() })); }
      );

      await waitUntil(() => liveShopA && liveShopA.id === uidDashA, "initial shop A snapshot");

      // Owner A cannot query Owner B's shop or orders even using live clientDb
      await assertFails(getDoc(doc(clientDb, "shops", uidDashB)));
      await assertFails(getDocs(query(collection(clientDb, "orders"), where("shop_id", "==", uidDashB))));

      // 1. Create Shop A UPI order (unpaid) + Shop B Cash order (paid ₹100) -> Shop A isolates Shop B completely
      const oA1 = crypto.randomUUID();
      const oB1 = crypto.randomUUID();
      createdOrderIds.push(oA1, oB1);
      await adminDb.collection("orders").doc(oA1).set({
        id: oA1, shop_id: uidDashA, token: "9001", customer_name: "Simran Kaur", phone: "9876543210",
        payment: "UPI", payment_status: "pending", collected_amount: 0, paid_at: null,
        status: "Received", print_status: "pending", printed: false, files_deleted: false, total: 24,
        created_at: admin.firestore.FieldValue.serverTimestamp(), updated_at: admin.firestore.FieldValue.serverTimestamp(),
        files: [{ name: "a1.pdf", billable_pages: 12, copies: 1, color: "B&W", sides: "Single", printed: false, deleted: false, price: 24 }]
      });
      await adminDb.collection("orders").doc(oB1).set({
        id: oB1, shop_id: uidDashB, token: "9501", customer_name: "Pragati User", phone: null,
        payment: "Cash", payment_status: "paid", collected_amount: 100, paid_at: admin.firestore.FieldValue.serverTimestamp(),
        status: "Ready", print_status: "completed", printed: true, physical_print_status: "completed", files_deleted: false, total: 100,
        created_at: admin.firestore.FieldValue.serverTimestamp(), updated_at: admin.firestore.FieldValue.serverTimestamp(),
        files: [{ name: "b1.pdf", billable_pages: 10, copies: 1, color: "Color", sides: "Single", printed: true, deleted: false, price: 100 }]
      });

      await waitUntil(() => getStatsA("today").totalOrders === 1, "Shop A initial order snapshot");
      let st = getStatsA("today");
      assert.strictEqual(st.totalOrders, 1);
      assert.strictEqual(st.paidOrdersInRange, 0);
      assert.strictEqual(st.eligiblePendingJobs, 0);
      assert.strictEqual(st.unpaidOrdersCount, 1);
      assert.strictEqual(st.totalCollectedIncome, 0);

      // 2. Owner A confirms UPI payment via clientDb -> Today's Orders paid=1, Pending Print Jobs=1, Income=24 once
      await updateDoc(doc(clientDb, "orders", oA1), {
        payment_status: "paid",
        collected_amount: 24,
        paid_at: serverTimestamp(),
        payment_confirmed_by: "owner",
        updated_at: serverTimestamp()
      });
      await waitUntil(() => getStatsA("today").totalCollectedIncome === 24, "UPI paid income snapshot");
      st = getStatsA("today");
      assert.strictEqual(st.paidOrdersInRange, 1);
      assert.strictEqual(st.upiCollected, 24);
      assert.strictEqual(st.eligiblePendingJobs, 1);

      // 3. Create & collect Cash order on Shop A -> Cash income 30, Total 54
      const oA2 = crypto.randomUUID();
      createdOrderIds.push(oA2);
      await adminDb.collection("orders").doc(oA2).set({
        id: oA2, shop_id: uidDashA, token: "9002", customer_name: "Arjun Mehta", phone: null,
        payment: "Cash", payment_status: "paid", collected_amount: 30, paid_at: admin.firestore.FieldValue.serverTimestamp(),
        status: "Received", print_status: "pending", printed: false, files_deleted: false, total: 30,
        created_at: admin.firestore.FieldValue.serverTimestamp(), updated_at: admin.firestore.FieldValue.serverTimestamp(),
        files: [{ name: "a2.pdf", billable_pages: 3, copies: 1, color: "Color", sides: "Single", printed: false, deleted: false, price: 30 }]
      });
      await waitUntil(() => getStatsA("today").totalCollectedIncome === 54, "Cash income snapshot");
      st = getStatsA("today");
      assert.strictEqual(st.totalOrders, 2);
      assert.strictEqual(st.cashCollected, 30);
      assert.strictEqual(st.upiCollected, 24);
      assert.strictEqual(st.eligiblePendingJobs, 2);

      // 4. Queue PDF and Physical print separately on oA1 -> PDF=1 + Physical=1 + oA2=1 -> 3 eligible pending
      await updateDoc(doc(clientDb, "orders", oA1), {
        pdf_status: "pending",
        pdf_error: null,
        pdf_attempts: 0,
        pdf_requested_at: serverTimestamp(),
        print_status: "pending",
        print_requested_at: serverTimestamp(),
        updated_at: serverTimestamp()
      });
      await updateDoc(doc(clientDb, "orders", oA1), {
        physical_print_status: "pending",
        physical_print_error: null,
        physical_print_attempts: 0,
        physical_print_printer: "HP LaserJet",
        physical_print_requested_at: serverTimestamp(),
        print_status: "pending",
        print_requested_at: serverTimestamp(),
        updated_at: serverTimestamp()
      });
      await waitUntil(() => getStatsA("today").eligiblePendingJobs === 3, "dual destination pending jobs");

      // 5. Complete PDF-only on oA1 -> Completed Prints (physical) must still be 0!
      await adminDb.collection("orders").doc(oA1).update({
        pdf_status: "completed",
        pdf_generated: true,
        updated_at: admin.firestore.FieldValue.serverTimestamp()
      });
      await waitUntil(() => getStatsA("today").eligiblePendingJobs === 2, "PDF completed while physical pending");
      st = getStatsA("today");
      assert.strictEqual(st.physicalCompletedOrders, 0, "PDF-only job must not count as completed physical print");

      // 6. Complete physical print on oA1 -> Completed Prints becomes 1 with 12 completed pages!
      await adminDb.collection("orders").doc(oA1).update({
        physical_print_status: "completed",
        printed: true,
        print_status: "completed",
        status: "Ready",
        updated_at: admin.firestore.FieldValue.serverTimestamp()
      });
      await waitUntil(() => getStatsA("today").physicalCompletedOrders === 1, "physical completion snapshot");
      st = getStatsA("today");
      assert.strictEqual(st.physicalTotalPages, 12);
      assert.strictEqual(st.physicalBwPages, 12);
      assert.strictEqual(st.eligiblePendingJobs, 1); // only oA2 remains pending

      // 7. Refund oA2 -> excluded from income & excluded from pending jobs!
      await updateDoc(doc(clientDb, "orders", oA2), {
        payment_status: "refunded",
        refunded_amount: 30,
        refunded_at: serverTimestamp(),
        updated_at: serverTimestamp()
      });
      await waitUntil(
        () => getStatsA("today").totalCollectedIncome === 24
          && getStatsA("today").eligiblePendingJobs === 0
          && getStatsA("today").refundedTotal === 30,
        "refund updates income, pending & refundedTotal"
      );
      st = getStatsA("today");
      assert.strictEqual(st.refundedTotal, 30);

      // 8. Historical yesterday order -> verifies Yesterday/Week/Month/Year/Custom filter recalculations
      const oAYest = crypto.randomUUID();
      createdOrderIds.push(oAYest);
      const yestDateKey = analyticsMod.getFilterDateRange("yesterday", { now }).startDateKey;
      const yestMidBounds = analyticsMod.istDateKeyToBounds(yestDateKey);
      const yestTs = admin.firestore.Timestamp.fromMillis(yestMidBounds.startMs + 12 * 3600 * 1000);
      await adminDb.collection("orders").doc(oAYest).set({
        id: oAYest, shop_id: uidDashA, token: "9000", customer_name: "Yesterday User", phone: null,
        payment: "UPI", payment_status: "paid", collected_amount: 50, paid_at: yestTs,
        status: "Collected", print_status: "completed", printed: true, physical_print_status: "completed", files_deleted: true, total: 50,
        created_at: yestTs, updated_at: admin.firestore.FieldValue.serverTimestamp(),
        files: [{ name: "y.pdf", billable_pages: 5, copies: 1, color: "Color", sides: "Single", printed: true, deleted: true, price: 50 }]
      });
      await waitUntil(() => getStatsA("year").totalCollectedIncome === 74, "year paid snapshot includes yesterday");
      assert.strictEqual(getStatsA("today").totalCollectedIncome, 24);
      assert.strictEqual(getStatsA("yesterday").totalCollectedIncome, 50);
      assert.strictEqual(getStatsA("custom", yestDateKey, analyticsMod.toIstParts(now).dateKey).totalCollectedIncome, 74);

      // 9. Printer status & Subscription expiry updates reflect automatically on shops/{uid} snapshot
      await adminDb.collection("shops").doc(uidDashA).update({
        printer: "HP LaserJet",
        printer_status: "online",
        agent_status: "connected",
        last_seen: admin.firestore.FieldValue.serverTimestamp()
      });
      await waitUntil(() => liveShopA.printer === "HP LaserJet" && liveShopA.agent_status === "connected", "printer connected update");
      const seenLive = analyticsMod.toDate(liveShopA.last_seen);
      assert(seenLive && (Date.now() - seenLive.getTime() < 75000) && liveShopA.agent_status !== "offline");

      // Simulate stale heartbeat (Agent disconnected > 75s) -> no longer connected
      await adminDb.collection("shops").doc(uidDashA).update({
        last_seen: admin.firestore.Timestamp.fromMillis(Date.now() - 120 * 1000)
      });
      await waitUntil(() => Date.now() - analyticsMod.toDate(liveShopA.last_seen).getTime() >= 75000, "agent disconnect heartbeat stale");

      // Subscription update (extension to +60 days on Monthly plan) reflects live
      const extExpiry = admin.firestore.Timestamp.fromMillis(Date.now() + 60 * 86400 * 1000);
      await adminDb.collection("shops").doc(uidDashA).update({
        plan: "monthly",
        plan_active: true,
        plan_expires_at: extExpiry
      });
      await waitUntil(() => liveShopA.plan === "monthly", "subscription live update");
      const remDays = Math.ceil((analyticsMod.toDate(liveShopA.plan_expires_at).getTime() - Date.now()) / 86400000);
      assert(remDays >= 59 && remDays <= 61);

      // 10. Switch clientAuth to Owner B and verify strict isolation (sees only oB1 ₹100, never Shop A orders)
      if (unsubDashShopA) { unsubDashShopA(); unsubDashShopA = null; }
      if (unsubDashOrdersA) { unsubDashOrdersA(); unsubDashOrdersA = null; }
      if (unsubDashActiveA) { unsubDashActiveA(); unsubDashActiveA = null; }
      if (unsubDashPaidYearA) { unsubDashPaidYearA(); unsubDashPaidYearA = null; }

      await signInWithEmailAndPassword(clientAuth, "pragatidash@fastprint.test", "secret123");
      unsubDashOrdersB = onSnapshot(
        query(collection(clientDb, "orders"), where("shop_id", "==", uidDashB), orderBy("created_at", "desc"), limit(25)),
        snap => { liveRecentB = snap.docs.map(d => ({ id: d.id, ...d.data() })); }
      );
      await waitUntil(() => liveRecentB.length === 1 && liveRecentB[0].shop_id === uidDashB, "Shop B isolated snapshot");
      assert.strictEqual(analyticsMod.computeDashboardAnalytics(liveRecentB, { filter: "today", now }).totalCollectedIncome, 100);
      await assertFails(getDoc(doc(clientDb, "shops", uidDashA)));
    } finally {
      if (unsubDashShopA) unsubDashShopA();
      if (unsubDashOrdersA) unsubDashOrdersA();
      if (unsubDashActiveA) unsubDashActiveA();
      if (unsubDashPaidYearA) unsubDashPaidYearA();
      if (unsubDashOrdersB) unsubDashOrdersB();
      await signOut(clientAuth).catch(() => {});
      for (const oid of createdOrderIds) {
        await adminDb.collection("orders").doc(oid).delete().catch(() => {});
      }
      await adminDb.collection("shops").doc(uidDashA).delete().catch(() => {});
      await adminDb.collection("public_shops").doc(uidDashA).delete().catch(() => {});
      await adminDb.collection("shops").doc(uidDashB).delete().catch(() => {});
      await adminDb.collection("public_shops").doc(uidDashB).delete().catch(() => {});
    }
  });

  await deleteApp(clientApp);
  await testEnv.cleanup();

  console.log("\n=== SUMMARY ===");
  const passed = results.filter(r => r.ok).length;
  const failed = results.filter(r => !r.ok);
  console.log(`${passed}/${results.length} test suites passed`);
  if (failed.length) process.exit(1);
}

run().catch(err => {
  console.error("Test runner crashed:", err);
  process.exit(1);
});
