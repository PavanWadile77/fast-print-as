import { initializeApp } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js";
import {
  getAuth,
  setPersistence,
  browserLocalPersistence,
  onAuthStateChanged,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  sendPasswordResetEmail,
  updateProfile,
  connectAuthEmulator
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js";
import {
  initializeFirestore,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  setDoc,
  updateDoc,
  writeBatch,
  collection,
  query,
  where,
  orderBy,
  limit,
  onSnapshot,
  serverTimestamp,
  Timestamp,
  connectFirestoreEmulator
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";

import {
  DEFAULT_RATES,
  CUSTOMER_NAME_ERROR_MESSAGE,
  MOBILE_ERROR_MESSAGE,
  round2,
  validateUpi,
  validatePhone,
  validateCustomerName,
  normalizeIndianMobile,
  hasExplicitDoubleRates,
  parsePageRangeStrict,
  calculateFilePricing,
  describeFilePricing,
  buildUpiPaymentUri,
  buildShopQrUrl
} from "/pricing.js";

import {
  toDate,
  toIstParts,
  istDateKeyToBounds,
  formatIstDateTime,
  getEffectivePrintStatus,
  getEffectivePaymentMethod,
  getEffectivePaymentStatus,
  getOrderDueAmount,
  deduplicateOrders,
  computeDashboardAnalytics,
  computeBusinessIntelligence,
  buildChartSeries,
  buildReportData,
  generateReportCsv,
  canSafelyDeleteOrderFiles
} from "/analytics.js";

import {
  renderBarChartSvg,
  DEMO_SHOP,
  buildDemoSnapshot
} from "/demo.js";

const PLANS = {
  weekly: { id: "weekly", price: 49, label: "Weekly", days: 7 },
  monthly: { id: "monthly", price: 149, label: "Monthly", days: 28 },
  yearly: { id: "yearly", price: 999, label: "Yearly", days: 365 }
};
const NEXT_STATUS = { Received: "Ready", Printing: "Ready", Ready: "Collected" };
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_FILES = 3;
const AGENT_ONLINE_TTL_MS = 75 * 1000;
const SAVE_AS_PDF_PRINTER = "Save as PDF";
const MIME_BY_EXT = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png"
};

const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const isLocalHost = ["localhost", "127.0.0.1"].includes(location.hostname);
const params = new URLSearchParams(location.search);
const shopParam = (params.get("shop") || "").trim();
const demoParam = params.get("demo") === "1";
const useEmulator = isLocalHost && (params.get("emulator") === "1" || localStorage.getItem("fp_emulator") === "1");

let auth = null;
let db = null;
let me = null;
let myShop = null;
let cart = [];
let cartShop = null;
let allOrders = [];
let activeQueueOrders = [];
let yearPaidOrders = [];
let yearPaidFetched = false;
let yearPaidFetching = false;
let ordersById = {};
let unsubShop = null;
let unsubOrders = null;
let unsubActiveQueue = null;
let unsubYearPaid = null;
let unsubSubPayments = null;
let unsubAgentDevices = null;
let agentFreshnessTimer = null;
let lastUiFreshKey = "";
let agentDevices = [];
let subPayments = [];
let subPlansExpanded = false;
let isSubCheckoutBusy = false;
let isPlacingOrder = false;
let cNameTouched = false;
let cPhoneTouched = false;
const pendingPrintNowIds = new Set();
const pendingPrintDestinationIds = new Set();
const selectedPrintPrintersByOrder = new Map();
let fileSeq = 0;
let pendingSignupShop = null;
let activeView = "loadingView";
let ownerTab = "dashboard";
let orderSearchText = "";
let orderPrintFilter = "all";
let orderPaymentFilter = "all";
let orderMethodFilter = "all";
let lastUpiPayment = null;
let trackedCustomerOrder = null;
let customerOrderPollTimer = null;
let customerOrderPollBusy = false;
let ordersPageLimit = 25;
let finFilter = "today";
let finCustomFrom = "";
let finCustomTo = "";
let finSearchText = "";
let isPlatformAdmin = false;
let demoTab = "customer";
let demoConfig = { pages: 8, copies: 1, color: "B&W", sides: "Double", binding: "None", payMethod: "UPI", filter: "week", simStatus: "pending" };

function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.add("show");
  setTimeout(() => t.classList.remove("show"), 2600);
}

function showView(id) {
  activeView = id;
  if (id !== "customer") stopCustomerOrderPolling();
  document.querySelectorAll(".view").forEach(el => el.classList.toggle("hidden", el.id !== id));
}

function setOwnerTab(tabKey) {
  const valid = ["dashboard", "orders", "print-settings", "subscription", "shop-settings"];
  ownerTab = valid.includes(tabKey) ? tabKey : "dashboard";
  document.querySelectorAll("#ownerNav .nav-tab").forEach(btn => {
    const active = btn.dataset.ownerTab === ownerTab;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  });
  document.querySelectorAll("#owner [data-owner-panel]").forEach(panel => {
    panel.classList.toggle("hidden", panel.dataset.ownerPanel !== ownerTab);
  });
}

function authTab(tab) {
  const isLogin = tab === "login";
  $("loginForm").classList.toggle("hidden", !isLogin);
  $("signupForm").classList.toggle("hidden", isLogin);
  $("tLogin").classList.toggle("ghost", !isLogin);
  $("tSignup").classList.toggle("ghost", isLogin);
  $("authErr").textContent = "";
}

function isShopActive(shop) {
  if (!shop || !shop.plan_active || shop.account_status !== "active") return false;
  const exp = toDate(shop.plan_expires_at);
  return Boolean(exp && exp > new Date());
}

function authErrorMessage(err) {
  const code = err?.code || "";
  if (code === "auth/invalid-credential" || code === "auth/wrong-password" || code === "auth/user-not-found") {
    return "Wrong email or password.";
  }
  if (code === "auth/email-already-in-use") return "An account with this email already exists.";
  if (code === "auth/weak-password") return "Password must be at least 6 characters.";
  if (code === "auth/invalid-email") return "Enter a valid email address.";
  if (code === "auth/too-many-requests") return "Too many attempts. Please try again later.";
  if (code === "auth/operation-not-allowed") return "Email/Password sign-in is not enabled yet for this Firebase project.";
  if (code === "auth/network-request-failed") return "Firebase Authentication is unreachable right now. Check your connection and try again.";
  if (code === "auth/internal-error") return "Firebase Authentication service is temporarily unavailable.";
  return serviceErrorMessage(err, "Authentication");
}

function serviceErrorMessage(err, context = "Backend service") {
  const code = err?.code || "";
  const msg = String(err?.message || "");
  if (
    code.startsWith("storage/") ||
    code === "storage_sign_failed" ||
    code === "bucket_unavailable" ||
    code === "bucket_not_private" ||
    code === "storage_delete_failed"
  ) {
    return "Document storage service (Supabase Storage) is currently unavailable or not configured yet. Please try again later.";
  }
  if (code === "rate_limited") return "Too many requests. Please wait a minute and try again.";
  if (code === "file_too_large" || code === "unsupported_file_type" || code === "invalid_mime_type" || code === "shop_inactive" || code === "shop_expired") {
    return msg;
  }
  if (/currently building|requires an index/i.test(msg)) {
    return "Cloud Firestore query index is still initializing. Please try again in a minute.";
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return "No internet connection detected. Check your network and try again.";
  }
  if (
    code === "unavailable" ||
    code === "failed-precondition" ||
    /has not been used|is disabled|offline|timed out|Failed to get document/i.test(msg)
  ) {
    return "Cloud Firestore database is temporarily unreachable.";
  }
  if (code === "permission-denied") {
    return "Database access denied or insufficient permissions.";
  }
  return msg || `${context} is currently unavailable.`;
}

function getSupabaseConfig() {
  const cfg = window.FASTPRINT_SUPABASE_CONFIG || {};
  const overrideProxy = isLocalHost ? (params.get("storageProxy") || localStorage.getItem("fp_storage_proxy") || "") : "";
  const overrideRazorpay = isLocalHost ? (params.get("razorpayProxy") || localStorage.getItem("fp_razorpay_proxy") || "") : "";
  const overrideGateway = isLocalHost ? (params.get("agentGateway") || localStorage.getItem("fp_agent_gateway") || "") : "";
  const storageFunctionUrl = overrideProxy || cfg.storageFunctionUrl || (cfg.url ? `${cfg.url.replace(/\/+$/, "")}/functions/v1/storage-proxy` : "");
  const razorpayFunctionUrl = overrideRazorpay || cfg.razorpayFunctionUrl || (cfg.url ? `${cfg.url.replace(/\/+$/, "")}/functions/v1/razorpay-payment` : "");
  const agentGatewayUrl = overrideGateway || cfg.agentGatewayUrl || (cfg.url ? `${cfg.url.replace(/\/+$/, "")}/functions/v1/agent-gateway` : "");
  if (!storageFunctionUrl) return null;
  return {
    projectRef: cfg.projectRef || "",
    url: cfg.url || "",
    bucket: cfg.bucket || "print-files",
    storageFunctionUrl,
    razorpayFunctionUrl,
    agentGatewayUrl,
    anonKey: cfg.anonKey || ""
  };
}

async function postJsonEdgeFunction({ baseUrl, routePath, payload, idToken, anonKey, timeoutMsg, netMsg, netErrCode, fallbackCode, failLabel }) {
  const headers = { "Content-Type": "application/json" };
  if (idToken) headers["x-firebase-token"] = idToken;
  if (anonKey) headers.apikey = anonKey;

  let res;
  try {
    res = await withTimeout(
      fetch(`${baseUrl.replace(/\/+$/, "")}${routePath}`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload)
      }),
      20000,
      timeoutMsg
    );
  } catch (netErr) {
    const err = new Error(netMsg);
    err.code = netErrCode;
    err.cause = netErr;
    throw err;
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error || `${failLabel} (${res.status}).`);
    err.code = data?.code || fallbackCode;
    err.status = res.status;
    throw err;
  }
  return data;
}

async function callRazorpayProxy(routePath, payload, idToken) {
  const supa = getSupabaseConfig();
  if (!supa?.razorpayFunctionUrl) {
    const err = new Error("Razorpay payment service URL is missing. Check public/supabase-config.js.");
    err.code = "razorpay_not_configured";
    throw err;
  }
  return postJsonEdgeFunction({
    baseUrl: supa.razorpayFunctionUrl,
    routePath,
    payload,
    idToken,
    anonKey: supa.anonKey,
    timeoutMsg: "Payment verification timed out. Please check your connection and try again.",
    netMsg: "Could not reach Razorpay payment service. Check your connection.",
    netErrCode: "razorpay/network",
    fallbackCode: "razorpay/error",
    failLabel: "Payment service failed"
  });
}

async function callAgentGateway(routePath, payload, idToken) {
  const supa = getSupabaseConfig();
  if (!supa?.agentGatewayUrl) {
    const err = new Error("Print Agent gateway URL is missing. Check public/supabase-config.js.");
    err.code = "agent_gateway_not_configured";
    throw err;
  }
  return postJsonEdgeFunction({
    baseUrl: supa.agentGatewayUrl,
    routePath,
    payload,
    idToken,
    anonKey: supa.anonKey,
    timeoutMsg: "Print Agent gateway timed out. Please check your connection and try again.",
    netMsg: "Could not reach Print Agent gateway service. Check your connection.",
    netErrCode: "agent_gateway/network",
    fallbackCode: "agent_gateway/error",
    failLabel: "Print Agent gateway failed"
  });
}

async function callStorageProxy(payload, idToken = "") {
  const supa = getSupabaseConfig();
  if (!supa) {
    const err = new Error("Supabase Storage configuration is missing. Check public/supabase-config.js.");
    err.code = "bucket_unavailable";
    throw err;
  }
  const headers = { "Content-Type": "application/json" };
  if (supa.anonKey) headers.apikey = supa.anonKey;
  if (idToken) headers["x-firebase-token"] = idToken;

  let res;
  try {
    res = await withTimeout(
      fetch(supa.storageFunctionUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(payload)
      }),
      20000,
      "Document storage proxy timed out."
    );
  } catch (netErr) {
    const err = new Error("Document storage service (Supabase Storage) is currently unreachable.");
    err.code = "storage/network";
    err.cause = netErr;
    throw err;
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error || `Storage authorization failed (${res.status}).`);
    err.code = data?.code || "storage/error";
    err.status = res.status;
    throw err;
  }
  return data;
}

function buildUniqueUploadFileName(originalName, index) {
  const ext = getExtension(originalName);
  const rawStem = ext ? String(originalName || "").slice(0, -(ext.length + 1)) : String(originalName || "");
  const cleanStem = rawStem.replace(/[^A-Za-z0-9._-]/g, "_").replace(/\.+/g, ".").slice(0, 110) || "document";
  const rand = crypto.randomUUID().slice(0, 8);
  return `${index}-${rand}-${cleanStem}.${ext}`;
}

async function uploadFileToSignedUrl(signedUrl, file, contentType) {
  const typedBlob = file.type === contentType ? file : new Blob([file], { type: contentType });
  const body = new FormData();
  body.append("cacheControl", "3600");
  body.append("", typedBlob, file.name);

  let res;
  try {
    res = await fetch(signedUrl, {
      method: "PUT",
      headers: { "x-upsert": "false" },
      body
    });
  } catch (netErr) {
    const err = new Error("Could not upload document to Supabase Storage.");
    err.code = "storage/upload-network";
    err.cause = netErr;
    throw err;
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const err = new Error(`Upload failed (${res.status}): ${text.slice(0, 160) || res.statusText}`);
    err.code = res.status === 413 ? "file_too_large" : "storage/upload-failed";
    throw err;
  }
}

function withTimeout(promise, ms, timeoutMessage) {
  let timerId = null;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => reject(new Error(timeoutMessage)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timerId !== null) clearTimeout(timerId);
  });
}

function renderQrSvg(el, text, cellSize = 6, margin = 4) {
  if (!el) return;
  el.dataset.qrText = String(text || "");
  if (typeof qrcode !== "function") {
    el.textContent = "QR preview unavailable";
    return;
  }
  const q = qrcode(0, "M");
  q.addData(text);
  q.make();
  const rawSvg = q.createSvgTag(cellSize, margin);
  el.innerHTML = rawSvg;
}

function downloadQrImage(textOrEl, baseFilename) {
  const text = typeof textOrEl === "string"
    ? textOrEl
    : (textOrEl?.dataset?.qrText || "");
  if (!text || typeof qrcode !== "function") {
    toast("QR image not ready yet.");
    return;
  }
  try {
    const q = qrcode(0, "M");
    q.addData(text);
    q.make();
    const count = q.getModuleCount();
    const size = 600;
    const quietModules = 4;
    const scale = Math.max(2, Math.floor(size / (count + quietModules * 2)));
    const qrPx = count * scale;
    const offset = Math.floor((size - qrPx) / 2);

    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, size, size);
    ctx.fillStyle = "#000000";
    for (let r = 0; r < count; r++) {
      for (let c = 0; c < count; c++) {
        if (q.isDark(r, c)) {
          ctx.fillRect(offset + c * scale, offset + r * scale, scale, scale);
        }
      }
    }
    canvas.toBlob(pngBlob => {
      if (!pngBlob) {
        toast("Could not generate QR PNG.");
        return;
      }
      triggerDownloadBlob(pngBlob, `${baseFilename}.png`);
    }, "image/png");
  } catch {
    toast("Could not generate QR PNG.");
  }
}

function triggerDownloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function loadFirebaseConfig() {
  if (useEmulator) {
    return {
      apiKey: "demo-fastprint-emulator",
      authDomain: "fastprint-app-2026.firebaseapp.com",
      projectId: "fastprint-app-2026",
      storageBucket: "fastprint-app-2026.firebasestorage.app",
      appId: "1:000000000000:web:fastprintemulator"
    };
  }
  if (window.FASTPRINT_FIREBASE_CONFIG && window.FASTPRINT_FIREBASE_CONFIG.apiKey && window.FASTPRINT_FIREBASE_CONFIG.projectId) {
    return window.FASTPRINT_FIREBASE_CONFIG;
  }
  try {
    const res = await fetch("/__/firebase/init.json", { cache: "no-store" });
    if (res.ok) {
      const cfg = await res.json();
      if (cfg && cfg.apiKey && cfg.projectId) return cfg;
    }
  } catch {
    // Ignore when not running on Firebase Hosting
  }
  return null;
}

async function initFirebase() {
  const config = await loadFirebaseConfig();
  if (!config) {
    $("loadingStatus").innerHTML = "Firebase Web App configuration is missing. Check <code>public/firebase-config.js</code>.";
    return;
  }

  try {
    const app = initializeApp(config);
    auth = getAuth(app);
    db = initializeFirestore(app, {
      experimentalAutoDetectLongPolling: true
    });

    if (useEmulator) {
      connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
      connectFirestoreEmulator(db, "127.0.0.1", 8080);
    }

    try {
      await setPersistence(auth, browserLocalPersistence);
    } catch {
      // Fallback to default persistence if storage blocked
    }

    onAuthStateChanged(
      auth,
      async user => {
        me = user || null;
        isPlatformAdmin = false;
        if (me && !me.isAnonymous) {
          const tokenRes = await me.getIdTokenResult().catch(() => null);
          isPlatformAdmin = tokenRes?.claims?.admin === true;
        }
        if (me && pendingSignupShop && pendingSignupShop.uid === me.uid) {
          return;
        }
        if (me && shopParam && activeView === "customer" && cartShop?.id === shopParam) {
          updateHeader();
          return;
        }
        try {
          updateHeader();
          await renderRoute();
        } catch (err) {
          $("loadingStatus").textContent = serviceErrorMessage(err, "Application");
          showView("loadingView");
        }
      },
      err => {
        $("loadingStatus").textContent = authErrorMessage(err);
        showView("loadingView");
      }
    );
  } catch (err) {
    $("loadingStatus").textContent = serviceErrorMessage(err, "Firebase initialization");
    showView("loadingView");
  }
}

function updateHeader() {
  const hr = $("headerRight");
  if (!me || me.isAnonymous) {
    if (shopParam) {
      hr.innerHTML = "";
      return;
    }
    hr.innerHTML = `
      <button class="btn hdr-btn hdr-teal" id="hdrDemoBtn" type="button">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="5 3 19 12 5 21 5 3"/></svg>
        <span>Demo Sandbox</span>
      </button>
      <button class="btn hdr-btn hdr-purple" id="hdrLoginBtn" type="button">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
        <span>Owner Login</span>
      </button>
    `;
    $("hdrDemoBtn").addEventListener("click", () => openDemoMode("customer"));
    $("hdrLoginBtn").addEventListener("click", () => {
      showView("auth");
      authTab("login");
    });
    return;
  }
  hr.innerHTML = `
    <button class="btn hdr-btn hdr-teal" id="hdrDashBtn" type="button">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/></svg>
      <span>Owner Dashboard</span>
    </button>
    ${isPlatformAdmin ? `<button class="btn hdr-btn hdr-purple" id="hdrAdminBtn" type="button">Platform Admin</button>` : ""}
    <button class="btn hdr-btn hdr-red" id="hdrLogoutBtn" type="button">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
      <span>Log out</span>
    </button>
  `;
  $("hdrDashBtn").addEventListener("click", () => showOwner());
  if ($("hdrAdminBtn")) $("hdrAdminBtn").addEventListener("click", () => openAdminView());
  $("hdrLogoutBtn").addEventListener("click", () => handleLogout());
}

async function renderRoute() {
  if (shopParam) {
    await openCustomer(shopParam);
    return;
  }
  if (demoParam) {
    openDemoMode("customer");
    return;
  }
  if (me && !me.isAnonymous) {
    await showOwner();
    return;
  }
  stopOwnerListeners();
  showView("auth");
}

function stopOwnerListeners() {
  if (unsubShop) { unsubShop(); unsubShop = null; }
  if (unsubOrders) { unsubOrders(); unsubOrders = null; }
  if (unsubActiveQueue) { unsubActiveQueue(); unsubActiveQueue = null; }
  if (unsubYearPaid) { unsubYearPaid(); unsubYearPaid = null; }
  if (unsubSubPayments) { unsubSubPayments(); unsubSubPayments = null; }
  if (unsubAgentDevices) { unsubAgentDevices(); unsubAgentDevices = null; }
  if (agentFreshnessTimer) { clearInterval(agentFreshnessTimer); agentFreshnessTimer = null; }
  myShop = null;
  allOrders = [];
  activeQueueOrders = [];
  yearPaidOrders = [];
  yearPaidFetched = false;
  yearPaidFetching = false;
  ordersById = {};
  subPayments = [];
  agentDevices = [];
  lastUiFreshKey = "";
  if ($("pairCodeDisplay")) $("pairCodeDisplay").classList.add("hidden");
  if ($("pairCodeErr")) { $("pairCodeErr").textContent = ""; $("pairCodeErr").classList.add("hidden"); }
  subPlansExpanded = false;
  ordersPageLimit = 25;
  ownerTab = "dashboard";
}

async function createShopDocuments(user, details) {
  const trialExpiry = Timestamp.fromMillis(Date.now() + 30 * 86400 * 1000);
  const batch = writeBatch(db);

  batch.set(doc(db, "shops", user.uid), {
    id: user.uid,
    owner_uid: user.uid,
    owner_email: user.email || details.email || "",
    shop_name: details.shopName,
    owner_name: details.ownerName,
    phone: details.phone,
    address: details.address,
    city: details.city,
    upi: details.upi,
    rates: { ...DEFAULT_RATES },
    auto_print: true,
    allow_cash_auto_print: false,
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

  batch.set(doc(db, "public_shops", user.uid), {
    id: user.uid,
    shop_name: details.shopName,
    phone: details.phone,
    address: details.address,
    city: details.city,
    upi: details.upi,
    rates: { ...DEFAULT_RATES },
    plan_active: true,
    plan_expires_at: trialExpiry,
    account_status: "active",
    updated_at: serverTimestamp()
  });

  await batch.commit();
}

// ---------- Auth ----------
async function handleSignup(e) {
  e.preventDefault();
  const form = e.target;
  const f = Object.fromEntries(new FormData(form));
  $("authErr").textContent = "";

  const shopName = (f.shop_name || "").trim();
  const ownerName = (f.owner_name || "").trim();
  const email = (f.email || "").trim();
  const phone = (f.phone || "").trim();
  const address = (f.address || "").trim();
  const city = (f.city || "").trim();
  const upi = (f.upi || "").trim();
  const password = f.password || "";

  if (!shopName || !ownerName || !address || !city) {
    $("authErr").textContent = "Fill in all required shop details.";
    return;
  }
  if (!validatePhone(phone)) {
    $("authErr").textContent = "Enter a valid 10-digit phone number.";
    return;
  }
  if (!validateUpi(upi)) {
    $("authErr").textContent = "Enter a valid UPI ID (e.g. name@okicici).";
    return;
  }
  if (password.length < 6) {
    $("authErr").textContent = "Password must be at least 6 characters.";
    return;
  }

  $("signupBtn").disabled = true;
  let createdUser = null;
  try {
    pendingSignupShop = { uid: "__pending__" };
    const cred = await createUserWithEmailAndPassword(auth, email, password);
    const user = cred.user;
    createdUser = user;
    pendingSignupShop.uid = user.uid;

    try {
      await updateProfile(user, { displayName: ownerName });
    } catch {
      // Non-fatal
    }

    await createShopDocuments(user, { shopName, ownerName, email, phone, address, city, upi });

    createdUser = null;
    pendingSignupShop = null;
    me = user;
    form.reset();
    toast("Shop registered. Your 30-day free trial has started.");
    updateHeader();
    await renderRoute();
  } catch (err) {
    if (createdUser) {
      try { await createdUser.delete(); } catch {}
    }
    pendingSignupShop = null;
    $("authErr").textContent = authErrorMessage(err);
  } finally {
    $("signupBtn").disabled = false;
  }
}

async function handleCompleteShop(e) {
  e.preventDefault();
  if (!me) return;
  const form = e.target;
  const f = Object.fromEntries(new FormData(form));
  $("completeShopErr").textContent = "";

  const shopName = (f.shop_name || "").trim();
  const ownerName = (f.owner_name || "").trim();
  const phone = (f.phone || "").trim();
  const address = (f.address || "").trim();
  const city = (f.city || "").trim();
  const upi = (f.upi || "").trim();

  if (!shopName || !ownerName || !address || !city) {
    $("completeShopErr").textContent = "Fill in all required shop details.";
    return;
  }
  if (!validatePhone(phone)) {
    $("completeShopErr").textContent = "Enter a valid 10-digit phone number.";
    return;
  }
  if (!validateUpi(upi)) {
    $("completeShopErr").textContent = "Enter a valid UPI ID (e.g. name@okicici).";
    return;
  }

  $("completeShopBtn").disabled = true;
  try {
    await createShopDocuments(me, { shopName, ownerName, email: me.email || "", phone, address, city, upi });
    form.reset();
    toast("Shop profile activated with a 30-day free trial.");
    await showOwner();
  } catch (err) {
    $("completeShopErr").textContent = serviceErrorMessage(err, "Shop profile creation");
  } finally {
    $("completeShopBtn").disabled = false;
  }
}

async function handleLogin(e) {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  $("authErr").textContent = "";
  $("loginBtn").disabled = true;
  try {
    await signInWithEmailAndPassword(auth, (f.email || "").trim(), f.password || "");
    e.target.reset();
  } catch (err) {
    $("authErr").textContent = authErrorMessage(err);
  } finally {
    $("loginBtn").disabled = false;
  }
}

async function handleForgotPassword() {
  const email = $("loginForm").querySelector('input[name="email"]').value.trim();
  $("authErr").textContent = "";
  if (!email) {
    $("authErr").textContent = "Enter your email address above first, then click Reset password.";
    return;
  }
  try {
    await sendPasswordResetEmail(auth, email);
    toast("Password reset link sent to " + email);
  } catch (err) {
    $("authErr").textContent = authErrorMessage(err);
  }
}

async function handleLogout() {
  stopOwnerListeners();
  try {
    await signOut(auth);
    toast("Logged out");
  } catch (err) {
    toast(authErrorMessage(err));
  }
}

// ---------- Owner Dashboard & Income Aggregation ----------
async function maybeFetchYearPaidOrders(force = false) {
  if (!me || !db || yearPaidFetching) return;
  if (!force && (yearPaidFetched || allOrders.length < ordersPageLimit)) return;
  yearPaidFetching = true;
  const ownerUid = me.uid;
  try {
    const nowParts = toIstParts(new Date());
    const bounds = istDateKeyToBounds(`${nowParts.year}-01-01`);
    const q = query(
      collection(db, "orders"),
      where("shop_id", "==", ownerUid),
      where("payment_status", "==", "paid"),
      where("paid_at", ">=", Timestamp.fromMillis(bounds.startMs)),
      orderBy("paid_at", "desc"),
      limit(1000)
    );
    const snap = await getDocs(q);
    if (!me || me.uid !== ownerUid) return;
    yearPaidOrders = snap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .filter(o => o.shop_id === ownerUid);
    yearPaidFetched = true;
    syncDashboardAndQueue();
  } catch (err) {
    console.warn("Yearly income lookup skipped:", err?.message || err);
  } finally {
    yearPaidFetching = false;
  }
}

function getAnalyticsSourceOrders(list = allOrders) {
  const ownerShopId = String(me?.uid || myShop?.id || "").trim();
  const live = Array.isArray(list) ? list : [];
  const merged = [...yearPaidOrders, ...activeQueueOrders, ...live]
    .filter(o => o && o.id && (!ownerShopId || !o.shop_id || o.shop_id === ownerShopId));
  return deduplicateOrders(merged);
}

function syncDashboardAndQueue() {
  const merged = getAnalyticsSourceOrders(allOrders);
  ordersById = Object.fromEntries(merged.map(o => [o.id, o]));
  renderPrintQueue(merged);
  renderAnalyticsDashboard(allOrders);
}

function subscribeOwnerOrders() {
  if (!me || !db) return;
  if (unsubOrders) { unsubOrders(); unsubOrders = null; }
  const ownerUid = me.uid;
  const ordersQuery = query(
    collection(db, "orders"),
    where("shop_id", "==", ownerUid),
    orderBy("created_at", "desc"),
    limit(ordersPageLimit)
  );
  unsubOrders = onSnapshot(ordersQuery, snap => {
    if (!me || me.uid !== ownerUid) return;
    const list = snap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .filter(o => o.shop_id === ownerUid);
    renderOrders(list);
  }, err => {
    $("ordersQueue").innerHTML = `<p class="err">${esc(serviceErrorMessage(err, "Orders"))}</p>`;
  });
}

function subscribeActiveQueueOrders() {
  if (!me || !db) return;
  if (unsubActiveQueue) { unsubActiveQueue(); unsubActiveQueue = null; }
  const ownerUid = me.uid;
  const activeQuery = query(
    collection(db, "orders"),
    where("shop_id", "==", ownerUid),
    where("printed", "==", false),
    orderBy("created_at", "asc"),
    limit(250)
  );
  unsubActiveQueue = onSnapshot(activeQuery, snap => {
    if (!me || me.uid !== ownerUid) return;
    activeQueueOrders = snap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .filter(o => o.shop_id === ownerUid);
    syncDashboardAndQueue();
  }, err => {
    console.warn("Active print queue stream skipped:", err?.message || err);
  });
}

function subscribeYearPaidOrders() {
  if (!me || !db) return;
  if (unsubYearPaid) { unsubYearPaid(); unsubYearPaid = null; }
  const ownerUid = me.uid;
  const nowParts = toIstParts(new Date());
  const bounds = istDateKeyToBounds(`${nowParts.year}-01-01`);
  const paidYearQuery = query(
    collection(db, "orders"),
    where("shop_id", "==", ownerUid),
    where("payment_status", "==", "paid"),
    where("paid_at", ">=", Timestamp.fromMillis(bounds.startMs)),
    orderBy("paid_at", "desc"),
    limit(1000)
  );
  unsubYearPaid = onSnapshot(paidYearQuery, snap => {
    if (!me || me.uid !== ownerUid) return;
    yearPaidOrders = snap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .filter(o => o.shop_id === ownerUid);
    yearPaidFetched = true;
    syncDashboardAndQueue();
  }, err => {
    console.warn("Yearly paid orders stream skipped:", err?.message || err);
  });
}

function startAgentFreshnessTicker() {
  if (agentFreshnessTimer) {
    clearInterval(agentFreshnessTimer);
    agentFreshnessTimer = null;
  }
  agentFreshnessTimer = setInterval(() => {
    if (!myShop || activeView !== "owner") return;
    const conn = getAgentConnectionState(myShop);
    const istDay = toIstParts(new Date())?.dateKey || "";
    const freshKey = `${conn.connected}|${conn.printerStatus}|${conn.label}|${istDay}|${isShopActive(myShop)}`;
    if (freshKey !== lastUiFreshKey) {
      lastUiFreshKey = freshKey;
      fillOwner(myShop);
    }
  }, 15000);
}

async function refreshOwnerDashboardNow() {
  if (!me || !db) return;
  const refreshBtn = $("refreshTotalsBtn");
  if (refreshBtn) refreshBtn.disabled = true;
  try {
    const ownerUid = me.uid;
    const shopRef = doc(db, "shops", ownerUid);
    const [shopSnap] = await Promise.all([
      getDocFromServer(shopRef).catch(() => getDoc(shopRef)),
      maybeFetchYearPaidOrders(true)
    ]);
    if (!me || me.uid !== ownerUid) return;
    if (shopSnap && shopSnap.exists()) {
      myShop = { id: shopSnap.id, ...shopSnap.data() };
      fillOwner(myShop);
    } else {
      syncDashboardAndQueue();
    }
    renderFilteredOrders();
    toast("Dashboard totals & statuses refreshed");
  } catch (err) {
    toast("Could not refresh dashboard: " + serviceErrorMessage(err, "Refresh"));
  } finally {
    if (refreshBtn) refreshBtn.disabled = false;
  }
}

async function showOwner() {
  if (!me || me.isAnonymous) {
    showView("auth");
    return;
  }
  showView("owner");
  setOwnerTab(ownerTab);
  if (unsubShop) return;

  const ownerUid = me.uid;
  const shopRef = doc(db, "shops", ownerUid);
  unsubShop = onSnapshot(shopRef, snap => {
    if (!me || me.uid !== ownerUid) return;
    if (!snap.exists()) {
      stopOwnerListeners();
      showView("completeShop");
      return;
    }
    showView("owner");
    myShop = { id: snap.id, ...snap.data() };
    fillOwner(myShop);
  }, err => {
    const msg = serviceErrorMessage(err, "Shop loading");
    if (!myShop) {
      $("oShopName").textContent = "Dashboard unavailable";
      $("oSub").textContent = msg;
      $("oBadges").innerHTML = `<span class="pill err">Database Unavailable</span>`;
      if ($("subSummaryNote")) $("subSummaryNote").textContent = msg;
    }
    toast(msg);
  });

  subscribeOwnerOrders();
  subscribeActiveQueueOrders();
  subscribeYearPaidOrders();
  startAgentFreshnessTicker();

  const subPayQuery = query(
    collection(db, "subscription_payments"),
    where("shop_id", "==", ownerUid),
    limit(25)
  );
  unsubSubPayments = onSnapshot(subPayQuery, snap => {
    if (!me || me.uid !== ownerUid) return;
    subPayments = snap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .filter(p => !p.shop_id || p.shop_id === ownerUid)
      .sort((a, b) => {
        const ta = toDate(a.payment_verified_at || a.created_at)?.getTime() || 0;
        const tb = toDate(b.payment_verified_at || b.created_at)?.getTime() || 0;
        return tb - ta;
      });
    renderSubscriptionHistory(subPayments);
    if (myShop) {
      renderSubscriptionSection(myShop);
      renderAnalyticsDashboard(allOrders);
    }
  }, err => {
    $("subHistoryWrap").innerHTML = `<p class="err">${esc(serviceErrorMessage(err, "Subscription payment history"))}</p>`;
  });

  const devQuery = query(
    collection(db, "agent_devices"),
    where("shop_id", "==", ownerUid),
    limit(20)
  );
  unsubAgentDevices = onSnapshot(devQuery, snap => {
    if (!me || me.uid !== ownerUid) return;
    agentDevices = snap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .filter(d => !d.shop_id || d.shop_id === ownerUid)
      .sort((a, b) => {
        const ta = toDate(a.last_seen || a.created_at)?.getTime() || 0;
        const tb = toDate(b.last_seen || b.created_at)?.getTime() || 0;
        return tb - ta;
      });
    renderAgentDevicesList(agentDevices);
    if (myShop) fillOwner(myShop);
  }, () => {
    renderAgentDevicesList([]);
  });
}

function renderAgentDevicesList(devices) {
  const host = $("agentDevicesList");
  if (!host) return;
  if (!Array.isArray(devices) || !devices.length) {
    host.innerHTML = `<span class="muted small">No Windows computers paired yet. Download the Print Agent above to connect your shop PC.</span>`;
    return;
  }
  host.innerHTML = devices.map(d => {
    const rev = d.revoked === true;
    const seenDt = toDate(d.last_seen || d.created_at);
    const seenLabel = seenDt ? seenDt.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" }) : "Just paired";
    const statusPill = rev
      ? `<span class="pill err">Revoked</span>`
      : `<span class="pill ok">Authorized</span>`;
    const btnHtml = rev
      ? ""
      : `<button class="btn sm ghost" type="button" data-action="revoke-device" data-device-id="${esc(d.id)}">Revoke</button>`;
    return `
      <div class="row" style="padding:8px 10px;border:1px solid var(--border);border-radius:8px;margin-bottom:6px;align-items:center">
        <div>
          <strong>${esc(d.device_name || "Windows PC")}</strong> ${statusPill}
          <div class="muted small mono">${esc(d.id)} · v${esc(d.agent_version || "2.0.0")} · Last active: ${esc(seenLabel)}</div>
        </div>
        <div>${btnHtml}</div>
      </div>`;
  }).join("");
}

async function generatePairingCode() {
  if (!me || me.isAnonymous || !myShop) {
    toast("Sign in as shop owner first");
    return;
  }
  const btn = $("generatePairCodeBtn");
  const errBox = $("pairCodeErr");
  const disp = $("pairCodeDisplay");
  if (errBox) { errBox.textContent = ""; errBox.classList.add("hidden"); }
  if (btn) btn.disabled = true;
  try {
    const token = await me.getIdToken(true);
    const res = await callAgentGateway("/create-pairing-code", {}, token);
    if ($("pairCodeValue")) $("pairCodeValue").textContent = res.pairingCode || "";
    if ($("pairCodeExpiry")) {
      const expDt = res.expiresAt ? new Date(res.expiresAt) : null;
      $("pairCodeExpiry").textContent = expDt && !Number.isNaN(expDt.getTime())
        ? `(until ${expDt.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" })})`
        : "";
    }
    if (disp) disp.classList.remove("hidden");
    toast("1-time pairing code generated (valid 10 minutes)");
  } catch (err) {
    const msg = err?.message || "Failed to generate pairing code.";
    if (errBox) { errBox.textContent = msg; errBox.classList.remove("hidden"); }
    toast(msg);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function revokeAgentDevice(deviceId) {
  if (!me || me.isAnonymous || !deviceId) return;
  try {
    const token = await me.getIdToken(true);
    await callAgentGateway("/revoke-device", { deviceId }, token);
    toast("Windows computer access revoked");
  } catch (err) {
    toast(err?.message || "Failed to revoke device.");
  }
}

function updateRatesPreview() {
  const previewEl = $("ratesCalcPreview");
  if (!previewEl) return;
  const bw = Number($("rBW").value || 0);
  const bwDoubleRaw = $("rBWDouble").value.trim();
  const colorDoubleRaw = $("rColorDouble").value.trim();
  const previewRates = {
    bw,
    color: Number($("rColor").value || 0),
    spiral: Number($("rSpiral").value || 0),
    staple: Number($("rStaple").value || 0),
    express: Number($("rExpress").value || 0),
    ...(bwDoubleRaw !== "" && colorDoubleRaw !== ""
      ? { bw_double: Number(bwDoubleRaw), color_double: Number(colorDoubleRaw) }
      : {})
  };
  const ex4 = calculateFilePricing({ billablePages: 4, color: "B&W", sides: "Double", copies: 1 }, previewRates);
  const ex5 = calculateFilePricing({ billablePages: 5, color: "B&W", sides: "Double", copies: 1 }, previewRates);
  previewEl.textContent =
    `Live Example (B&W Double-sided): 4 pages = ₹${ex4.total.toFixed(2)} (${ex4.physicalSheetsPerCopy} sheets) · ` +
    `5 pages = ₹${ex5.total.toFixed(2)} (${ex5.physicalSheetsPerCopy} sheets).`;
}

function getNormalizedAvailablePrinters(shop) {
  const rawAvail = Array.isArray(shop?.available_printers) ? shop.available_printers : [];
  if (rawAvail.length) {
    return rawAvail
      .filter(p => p && p.name)
      .map(p => ({
        name: String(p.name),
        status: String(p.status || (p.online === false ? "Offline" : "Normal")),
        online: p.online !== false && !p.work_offline && !p.paused,
        work_offline: Boolean(p.work_offline),
        paused: Boolean(p.paused),
        default: Boolean(p.default || (shop?.default_printer && p.name === shop.default_printer)),
        virtual: Boolean(p.virtual),
        driver_name: String(p.driver_name || ""),
        port_name: String(p.port_name || ""),
        spooler_available: p.spooler_available === true,
        duplex_supported: typeof p.duplex_supported === "boolean" ? p.duplex_supported : null,
        connection_type: p.connection_type ? String(p.connection_type) : "",
        job_count: Math.max(0, Number(p.job_count || 0)),
        detected_error: String(p.detected_error || "")
      }));
  }
  const names = Array.isArray(shop?.printers) ? shop.printers : [];
  const defaultName = String(shop?.default_printer || "");
  return names.filter(Boolean).map(name => ({
    name: String(name),
    status: "Normal",
    online: true,
    work_offline: false,
    paused: false,
    default: Boolean(defaultName && name === defaultName),
    // Legacy shop records may contain only printer names. Do not infer that
    // AnyDesk-named devices are virtual; the Agent reports driver/port data.
    virtual: /microsoft print to pdf|onenote|xps document writer|fax/i.test(String(name)),
    driver_name: "",
    port_name: "",
    spooler_available: false,
    duplex_supported: null
  }));
}

function getAgentConnectionState(shop) {
  const connected = isPrintAgentConnected(shop);
  const selected = String(shop?.printer || "").trim();
  const isPdfMode = selected === SAVE_AS_PDF_PRINTER;
  const avail = getNormalizedAvailablePrinters(shop);
  const selectedEntry = selected && !isPdfMode ? avail.find(p => p.name === selected) : null;
  const pStatus = isPdfMode
    ? (connected ? "online" : "agent_offline")
    : String(shop?.printer_status || (selectedEntry ? (selectedEntry.online ? "online" : "offline") : "unknown"));
  const hasPriorHeartbeatOrDevice = Boolean(
    shop?.last_seen ||
    shop?.printer_last_seen ||
    shop?.agent_last_seen ||
    (Array.isArray(agentDevices) && agentDevices.some(d => d && !d.revoked))
  );

  if (!connected) {
    return {
      connected: false,
      printerStatus: "agent_offline",
      isPdfMode,
      pillClass: "warn",
      label: hasPriorHeartbeatOrDevice ? "Agent Offline" : "Not Connected",
      notice: isPdfMode
        ? "Print Agent is offline. Open FastPrint Print Agent on your shop computer to generate PDFs automatically."
        : hasPriorHeartbeatOrDevice
          ? "Print Agent is offline (no recent heartbeat). Open FastPrint Print Agent on your shop computer."
          : "No Print Agent connected yet. Download the Print Agent ZIP in Print Settings, or select Save as PDF."
    };
  }
  if (isPdfMode) {
    return {
      connected: true,
      printerStatus: "online",
      isPdfMode: true,
      pillClass: "ok",
      label: "Save as PDF mode",
      notice: shop?.pdf_output_dir
        ? `Save as PDF active (no physical printer needed). Verified PDFs save to: ${shop.pdf_output_dir}`
        : "Save as PDF active — orders convert to verified PDFs in your output folder."
    };
  }
  if (!selected) {
    return {
      connected: true,
      printerStatus: "offline",
      isPdfMode: false,
      pillClass: "warn",
      label: "Printer Offline",
      notice: "Select a physical printer or Save as PDF and click Save Selected Printer."
    };
  }
  if (pStatus !== "online" || (selectedEntry && !selectedEntry.online)) {
    return {
      connected: true,
      printerStatus: pStatus,
      isPdfMode: false,
      pillClass: "err",
      label: "Printer Offline",
      notice: `Printer offline – connect printer to continue. (${selected}: ${selectedEntry?.status || pStatus})`
    };
  }
  if (selectedEntry && selectedEntry.duplex_supported === false) {
    return {
      connected: true,
      printerStatus: "online",
      isPdfMode: false,
      pillClass: "ok",
      label: "Connected",
      notice: `Warning: "${selected}" reports no automatic double-sided (duplex) support. Double-sided jobs will pause with an error rather than printing single-sided.`
    };
  }
  return {
    connected: true,
    printerStatus: "online",
    isPdfMode: false,
    pillClass: "ok",
    label: "Connected",
    notice: ""
  };
}

function fillOwner(s) {
  $("oShopName").textContent = s.shop_name || "FastPrint Shop";
  const locationText = [s.address, s.city].filter(Boolean).join(", ");
  const ownerEmail = me?.email || s.owner_email || "";
  $("oSub").innerHTML = [
    s.owner_name ? `<span class="profile-meta-item"><span>Owner:</span> <strong>${esc(s.owner_name)}</strong></span>` : "",
    locationText ? `<span class="profile-meta-item"><span>Location:</span> <strong>${esc(locationText)}</strong></span>` : "",
    s.upi ? `<span class="profile-meta-item"><span>UPI ID:</span> <strong class="mono">${esc(s.upi)}</strong></span>` : "",
    ownerEmail ? `<span class="profile-meta-item"><span>Email:</span> <strong>${esc(ownerEmail)}</strong></span>` : ""
  ].filter(Boolean).join("");

  const badges = [];
  if (s.account_status === "active") {
    badges.push(`<span class="pill ok">Account Active</span>`);
  } else {
    badges.push(`<span class="pill err">Account Inactive</span>`);
  }
  const agentOnline = isPrintAgentConnected(s);
  badges.push(agentOnline
    ? `<span class="pill ok">Print Agent Online</span>`
    : `<span class="pill warn">Print Agent Offline</span>`);
  $("oBadges").innerHTML = badges.join("");

  $("sName").value = s.shop_name || "";
  $("sOwner").value = s.owner_name || "";
  $("sPhone").value = s.phone || "";
  $("sAddress").value = s.address || "";
  $("sCity").value = s.city || "";
  $("sUpi").value = s.upi || "";
  $("sAuto").value = s.auto_print ? "on" : "off";
  $("sAllowCashAuto").value = s.allow_cash_auto_print ? "on" : "off";
  if ($("sRetention")) $("sRetention").value = "immediate";

  const rates = s.rates || {};
  $("rBW").value = rates.bw ?? 2;
  $("rColor").value = rates.color ?? 10;
  $("rSpiral").value = rates.spiral ?? 30;
  $("rStaple").value = rates.staple ?? 2;
  $("rExpress").value = rates.express ?? 10;
  const hasDouble = hasExplicitDoubleRates(rates);
  $("rBWDouble").value = hasDouble ? rates.bw_double : "";
  $("rColorDouble").value = hasDouble ? rates.color_double : "";
  $("legacyRatesNote").classList.toggle("hidden", hasDouble);
  updateRatesPreview();

  const connState = getAgentConnectionState(s);
  const allDetected = getNormalizedAvailablePrinters(s);
  const includeVirtual = Boolean(s.include_virtual_printers);
  const selectableEntries = allDetected.filter(p => includeVirtual || !p.virtual || (p.name === s.printer && s.printer !== SAVE_AS_PDF_PRINTER));
  const defaultPrinter = s.default_printer || allDetected.find(p => p.default)?.name || "";
  const lastSeenText = formatIstDateTime(s.last_seen || s.printer_last_seen || s.agent_last_seen);

  $("pStatusName").textContent = s.printer === SAVE_AS_PDF_PRINTER
    ? "Save as PDF (No physical printer required)"
    : (s.printer || (defaultPrinter ? `${defaultPrinter} (Default)` : "Not selected"));
  $("pDefaultName").textContent = defaultPrinter || "Not detected";
  $("pLastSeen").textContent = lastSeenText;

  const pBadge = $("pStatusBadge");
  pBadge.className = "pill " + connState.pillClass;
  pBadge.textContent = connState.label;

  if (connState.notice) {
    $("pOfflineNote").textContent = connState.notice;
  } else {
    $("pOfflineNote").textContent = s.allow_cash_auto_print
      ? "Cash auto-print before payment is ON (cash orders remain unpaid until confirmed)."
      : "UPI and Cash orders require owner payment confirmation before auto-printing.";
  }

  if ($("psAgentStatusBadge")) {
    $("psAgentStatusBadge").className = "pill " + connState.pillClass;
    $("psAgentStatusBadge").textContent = connState.label;
  }
  if ($("psAgentMeta")) {
    const bits = [];
    if (s.computer_name) bits.push(s.computer_name);
    if (s.agent_version) bits.push(`v${s.agent_version}`);
    $("psAgentMeta").textContent = connState.connected
      ? (bits.length ? `Connected on ${bits.join(" · ")}` : "Agent running")
      : "No recent heartbeat";
  }
  if ($("psDefaultPrinter")) $("psDefaultPrinter").textContent = defaultPrinter || "Not detected";
  if ($("psLastConnected")) $("psLastConnected").textContent = lastSeenText;
  if ($("psPdfFolderRow") && $("psPdfFolderPath")) {
    const showPdfDir = Boolean(s.printer === SAVE_AS_PDF_PRINTER || s.pdf_output_dir);
    $("psPdfFolderRow").classList.toggle("hidden", !showPdfDir);
    $("psPdfFolderPath").textContent = s.pdf_output_dir || "print-agent/saved-pdfs (default when Print Agent runs)";
  }
  if ($("psDetectedPrinters")) {
    if (allDetected.length) {
      $("psDetectedPrinters").textContent = allDetected.map(p => {
        const flags = [];
        if (p.default || (defaultPrinter && p.name === defaultPrinter)) flags.push("Default");
        if (p.connection_type && !p.virtual) flags.push(p.connection_type);
        if (p.virtual) flags.push("Virtual");
        flags.push(p.online ? "Online" : (p.paused ? "Paused" : (p.detected_error || "Offline")));
        if (p.job_count > 0) flags.push(`${p.job_count} queued`);
        return `${p.name} [${flags.join(" · ")}]`;
      }).join(", ");
    } else {
      $("psDetectedPrinters").textContent = connState.connected
        ? "None reported by Windows Print Agent."
        : "No printers reported yet — Print Agent is not running.";
    }
  }
  const agentConnError = connState.isPdfMode
    ? String(s.agent_error || (!connState.connected ? "Agent connection error: Open FastPrint Print Agent (or run FastPrint-Print-Agent-Setup.exe) so Save as PDF jobs process automatically into your local output folder." : "")).trim()
    : (String(s.agent_error || "").trim() ||
      (!connState.connected
        ? "Agent connection error: No heartbeat received from Windows Print Agent. Open FastPrint Print Agent (or run FastPrint-Print-Agent-Setup.exe), or switch Printer Output to Save as PDF."
        : connState.printerStatus === "offline" || connState.printerStatus === "paused"
          ? connState.notice
          : (allDetected.length && !selectableEntries.length
            ? `Only virtual printers detected (${allDetected.map(p => p.name).join(", ")}). Connect a physical printer or select Save as PDF.`
            : "")));
  if ($("psAgentError")) {
    $("psAgentError").textContent = agentConnError;
    $("psAgentError").classList.toggle("hidden", !agentConnError);
  }
  if ($("psAgentNotice")) {
    $("psAgentNotice").textContent = connState.notice;
    $("psAgentNotice").classList.toggle("hidden", !connState.notice || connState.notice === agentConnError);
  }
  if ($("sIncludeVirtual")) $("sIncludeVirtual").checked = includeVirtual;

  const formatPrinterOptionLabel = entry => {
    const tags = [];
    if (entry.default || (defaultPrinter && entry.name === defaultPrinter)) tags.push("Windows Default");
    if (entry.connection_type && !entry.virtual) tags.push(entry.connection_type);
    if (entry.virtual) tags.push("Virtual");
    tags.push(entry.online ? "Online" : (entry.paused ? "Paused" : (entry.detected_error || "Offline")));
    if (entry.duplex_supported === false) tags.push("No Auto-Duplex");
    return tags.length ? `${entry.name} (${tags.join(" · ")})` : entry.name;
  };

  const missingSelected = Boolean(
    s.printer &&
    s.printer !== SAVE_AS_PDF_PRINTER &&
    !selectableEntries.some(p => p.name === s.printer)
  );
  const emptyPrompt = "Select Printer Output";

  const savePdfOptionHtml =
    `<option value="${SAVE_AS_PDF_PRINTER}" ${s.printer === SAVE_AS_PDF_PRINTER ? "selected" : ""}>Save as PDF</option>`;

  const printerOptionsHtml = `<option value="">${esc(emptyPrompt)}</option>` +
    selectableEntries.map(entry =>
      `<option value="${esc(entry.name)}" ${entry.name === s.printer ? "selected" : ""}>${esc(formatPrinterOptionLabel(entry))}</option>`
    ).join("") +
    (missingSelected ? `<option value="${esc(s.printer)}" selected>${esc(s.printer)} (offline)</option>` : "") +
    savePdfOptionHtml;
  $("sPrinter").innerHTML = printerOptionsHtml;
  if ($("dashPrinterSelect")) $("dashPrinterSelect").innerHTML = printerOptionsHtml;

  const hiddenVirtualCount = allDetected.filter(p => p.virtual && !includeVirtual).length;
  const noPhysicalDetected = !selectableEntries.length;
  $("printerHint").textContent = s.printer === SAVE_AS_PDF_PRINTER
    ? `Selected: Save as PDF · Output folder: ${s.pdf_output_dir || "print-agent/saved-pdfs"}${noPhysicalDetected ? " · No physical printers detected." : ""}`
    : !noPhysicalDetected
      ? `Selected: ${s.printer || "none"} (${connState.label}) · ${selectableEntries.length} printer(s) shown${hiddenVirtualCount ? `, ${hiddenVirtualCount} virtual hidden` : ""}`
      : "No physical printers detected — Save as PDF is always available in Printer Output.";

  if ($("testPrintBtn")) {
    const selectedOnline = Boolean(
      connState.connected &&
      s.printer &&
      s.printer !== SAVE_AS_PDF_PRINTER &&
      connState.printerStatus === "online"
    );
    $("testPrintBtn").disabled = !selectedOnline;
    $("testPrintBtn").title = s.printer === SAVE_AS_PDF_PRINTER
      ? "Test Print is for physical printers only."
      : selectedOnline
        ? `Send a 1-page test print to ${s.printer}`
        : (connState.notice || "Connect Print Agent and select an online physical printer first.");
  }

  if ($("testPrintStatusMsg")) {
    if (s.test_print_status === "completed") {
      $("testPrintStatusMsg").textContent =
        `Last Test Print passed on ${s.test_print_printer || s.printer || "printer"} (${formatIstDateTime(s.test_print_completed_at)}).`;
    } else if (s.test_print_status === "failed" && s.test_print_error) {
      $("testPrintStatusMsg").textContent = `Last Test Print failed: ${s.test_print_error}`;
    } else {
      $("testPrintStatusMsg").textContent = "";
    }
  }

  const shopIdForQr = String(s.id || s.owner_uid || me?.uid || "").trim();
  const shopUrl = buildShopQrUrl(shopIdForQr);
  $("qrLink").value = shopUrl;
  if ($("qrOpenLink")) $("qrOpenLink").href = shopUrl;
  renderQrSvg($("qrBox"), shopUrl, 6, 4);

  const istDay = toIstParts(new Date())?.dateKey || "";
  lastUiFreshKey = `${connState.connected}|${connState.printerStatus}|${connState.label}|${istDay}|${isShopActive(s)}`;
  renderSubscriptionSection(s);
  syncDashboardAndQueue();
  if (allOrders.length) {
    renderFilteredOrders();
  }
}

async function saveDashPrinterSelection(nextPrinter) {
  if (!me || !myShop) return;
  let offlineWarning = "";
  if (nextPrinter && nextPrinter !== SAVE_AS_PDF_PRINTER && isPrintAgentConnected(myShop)) {
    const avail = getNormalizedAvailablePrinters(myShop);
    if (avail.length) {
      const found = avail.find(p => p.name === nextPrinter);
      if (!found) {
        toast(`Printer "${nextPrinter}" is not installed on this computer.`);
        if ($("dashPrinterSelect")) $("dashPrinterSelect").value = myShop.printer || "";
        return;
      }
      if (!found.online) {
        offlineWarning = `Selected printer "${nextPrinter}" saved (currently ${found.status || "offline"} — connect printer to print)`;
      }
    }
  }
  try {
    await updateDoc(doc(db, "shops", me.uid), {
      printer: nextPrinter,
      updated_at: serverTimestamp()
    });
    $("sPrinter").value = nextPrinter;
    toast(offlineWarning || (nextPrinter ? `Active printer set to ${nextPrinter}` : "Printer selection cleared"));
  } catch (err) {
    toast("Could not update printer: " + serviceErrorMessage(err, "Printer settings"));
    if ($("dashPrinterSelect")) $("dashPrinterSelect").value = myShop.printer || "";
  }
}

async function toggleIncludeVirtualPrinters(checked) {
  if (!me || !myShop) return;
  try {
    await updateDoc(doc(db, "shops", me.uid), {
      include_virtual_printers: Boolean(checked),
      printer_refresh_requested_at: serverTimestamp(),
      updated_at: serverTimestamp()
    });
    toast(checked ? "Virtual printers enabled in dropdown" : "Virtual printers hidden (showing physical printers only)");
  } catch (err) {
    toast("Could not update virtual printer filter: " + serviceErrorMessage(err, "Print settings"));
    if ($("sIncludeVirtual")) $("sIncludeVirtual").checked = Boolean(myShop.include_virtual_printers);
  }
}

async function refreshShopPrinters() {
  if (!me || !myShop) return;
  if ($("printSettingsErr")) $("printSettingsErr").textContent = "";
  if ($("printSettingsMsg")) $("printSettingsMsg").textContent = "";
  if ($("refreshPrintersBtn")) $("refreshPrintersBtn").disabled = true;
  try {
    const shopRef = doc(db, "shops", me.uid);
    const snap = await getDoc(shopRef);
    if (snap.exists()) {
      myShop = { id: snap.id, ...snap.data() };
      fillOwner(myShop);
    }
    await updateDoc(shopRef, {
      printer_refresh_requested_at: serverTimestamp(),
      updated_at: serverTimestamp()
    });
    if (isPrintAgentConnected(myShop)) {
      if ($("printSettingsMsg")) $("printSettingsMsg").textContent = "Refresh requested — syncing Windows printers from Print Agent…";
      toast("Refreshing Windows printers…");
    } else {
      const offlineMsg = "Refresh request saved, but Windows Print Agent has not sent a heartbeat yet. Verify print-agent/.env and run start-agent.bat.";
      if ($("printSettingsErr")) $("printSettingsErr").textContent = offlineMsg;
      toast("Print Agent offline — check agent setup on the shop PC.");
    }
  } catch (err) {
    if ($("printSettingsErr")) $("printSettingsErr").textContent = serviceErrorMessage(err, "Refresh printers");
  } finally {
    setTimeout(() => {
      if ($("refreshPrintersBtn")) $("refreshPrintersBtn").disabled = false;
    }, 1500);
  }
}

async function triggerTestPrint() {
  if (!me || !myShop) return;
  if ($("printSettingsErr")) $("printSettingsErr").textContent = "";
  if ($("printSettingsMsg")) $("printSettingsMsg").textContent = "";
  const chosenPrinter = $("sPrinter")?.value || myShop.printer || "";
  if (chosenPrinter === SAVE_AS_PDF_PRINTER) {
    if ($("printSettingsErr")) $("printSettingsErr").textContent = "Test Print is for physical printers only — select a physical printer first.";
    return;
  }
  if (!isPrintAgentConnected(myShop)) {
    if ($("printSettingsErr")) $("printSettingsErr").textContent = "Start FastPrint Print Agent on your shop computer.";
    return;
  }
  if (!chosenPrinter) {
    if ($("printSettingsErr")) $("printSettingsErr").textContent = "Select an Active Windows Printer and save first.";
    return;
  }
  const avail = getNormalizedAvailablePrinters(myShop);
  const match = avail.find(p => p.name === chosenPrinter);
  if (avail.length && (!match || !match.online)) {
    if ($("printSettingsErr")) $("printSettingsErr").textContent = `Printer "${chosenPrinter}" is offline or unavailable.`;
    return;
  }
  if ($("testPrintBtn")) $("testPrintBtn").disabled = true;
  if ($("testPrintStatusMsg")) $("testPrintStatusMsg").textContent = `Sending FastPrint test page to ${chosenPrinter}…`;
  try {
    await updateDoc(doc(db, "shops", me.uid), {
      printer: chosenPrinter,
      test_print_requested_at: serverTimestamp(),
      updated_at: serverTimestamp()
    });
    toast(`Test print sent to ${chosenPrinter}`);
  } catch (err) {
    if ($("printSettingsErr")) $("printSettingsErr").textContent = serviceErrorMessage(err, "Test print");
    if ($("testPrintStatusMsg")) $("testPrintStatusMsg").textContent = "";
    if ($("testPrintBtn")) $("testPrintBtn").disabled = false;
  }
}

async function savePrintSettings(msgElId = "printSettingsMsg", btnId = "savePrintSettingsBtn") {
  if (!me || !myShop) return;
  if ($("printSettingsMsg")) $("printSettingsMsg").textContent = "";
  if ($("printSettingsErr")) $("printSettingsErr").textContent = "";
  if ($("printPricingMsg")) $("printPricingMsg").textContent = "";

  const chosenPrinter = $("sPrinter").value;
  let savedOfflineWarning = "";
  if (btnId === "savePrintSettingsBtn" && chosenPrinter && chosenPrinter !== SAVE_AS_PDF_PRINTER) {
    if (isPrintAgentConnected(myShop)) {
      const avail = getNormalizedAvailablePrinters(myShop);
      const match = avail.find(p => p.name === chosenPrinter);
      if (avail.length && !match) {
        if ($("printSettingsErr")) {
          $("printSettingsErr").textContent =
            `Selected printer "${chosenPrinter}" is not installed on this computer. Connect it and click Refresh Printers.`;
        }
        toast(`Selected printer "${chosenPrinter}" is not installed.`);
        return;
      }
      if (match && !match.online) {
        savedOfflineWarning = `Saved "${chosenPrinter}", but it is currently ${match.status || "offline"} — jobs will stay pending until the printer is online.`;
      }
    }
  }

  const bw = Number($("rBW").value);
  const color = Number($("rColor").value);
  const spiral = Number($("rSpiral").value);
  const staple = Number($("rStaple").value);
  const express = Number($("rExpress").value);
  const bwDoubleStr = $("rBWDouble").value.trim();
  const colorDoubleStr = $("rColorDouble").value.trim();

  const validateNum = (val, label) => {
    if (!Number.isFinite(val) || val < 0 || val > 10000) {
      toast(`Invalid ${label} rate (must be 0 to 10000)`);
      return false;
    }
    return true;
  };
  if (!validateNum(bw, "B&W single-sided") || !validateNum(color, "Color single-sided") || !validateNum(spiral, "Spiral") || !validateNum(staple, "Staple") || !validateNum(express, "Express")) {
    return;
  }

  let nextRates = { bw, color, spiral, staple, express };
  if (bwDoubleStr !== "" || colorDoubleStr !== "") {
    if (bwDoubleStr === "" || colorDoubleStr === "") {
      return toast("Enter both B&W and Color double-sided sheet prices (or leave both blank for legacy pricing).");
    }
    const bwDouble = Number(bwDoubleStr);
    const colorDouble = Number(colorDoubleStr);
    if (!validateNum(bwDouble, "B&W double-sided sheet") || !validateNum(colorDouble, "Color double-sided sheet")) {
      return;
    }
    nextRates = { bw, bw_double: bwDouble, color, color_double: colorDouble, spiral, staple, express };
  }

  const targetBtn = $(btnId);
  if (targetBtn) targetBtn.disabled = true;
  try {
    const batch = writeBatch(db);
    const shopPatch = {
      printer: btnId === "savePrintSettingsBtn" ? chosenPrinter : (myShop.printer || chosenPrinter),
      auto_print: $("sAuto").value === "on",
      allow_cash_auto_print: $("sAllowCashAuto").value === "on",
      file_retention: "immediate",
      include_virtual_printers: Boolean($("sIncludeVirtual")?.checked),
      rates: nextRates,
      updated_at: serverTimestamp()
    };
    batch.update(doc(db, "shops", me.uid), shopPatch);
    batch.update(doc(db, "public_shops", me.uid), {
      rates: nextRates,
      updated_at: serverTimestamp()
    });
    await batch.commit();
    const msgEl = $(msgElId);
    if (msgEl) msgEl.textContent = btnId === "savePricingBtn"
      ? "Print pricing saved."
      : (savedOfflineWarning || "Print queue settings saved.");
    toast(savedOfflineWarning || "Settings saved");
  } catch (err) {
    toast("Could not save settings: " + serviceErrorMessage(err, "Print settings"));
  } finally {
    if (targetBtn) targetBtn.disabled = false;
  }
}

async function saveSettings() {
  if (!me || !myShop) return;
  $("shopSettingsMsg").textContent = "";
  const shopName = $("sName").value.trim();
  const ownerName = $("sOwner").value.trim();
  const phone = $("sPhone").value.trim();
  const address = $("sAddress").value.trim();
  const city = $("sCity").value.trim();
  const upi = $("sUpi").value.trim();

  if (!shopName || !ownerName || !address || !city) return toast("Fill in all shop profile fields");
  if (!validatePhone(phone)) return toast("Phone must be 10 digits");
  if (!validateUpi(upi)) return toast("Enter a valid UPI ID (e.g. name@okicici)");

  $("saveSettingsBtn").disabled = true;
  try {
    const batch = writeBatch(db);
    batch.update(doc(db, "shops", me.uid), {
      shop_name: shopName,
      owner_name: ownerName,
      phone,
      address,
      city,
      upi,
      updated_at: serverTimestamp()
    });
    batch.update(doc(db, "public_shops", me.uid), {
      shop_name: shopName,
      phone,
      address,
      city,
      upi,
      updated_at: serverTimestamp()
    });
    await batch.commit();
    $("shopSettingsMsg").textContent = "Shop profile & UPI ID saved.";
    toast("Shop settings saved");
  } catch (err) {
    toast("Could not save shop settings: " + serviceErrorMessage(err, "Shop settings"));
  } finally {
    $("saveSettingsBtn").disabled = false;
  }
}

function renderSubscriptionSection(s) {
  if (!s || typeof s !== "object") return;
  try {
    const active = isShopActive(s);
    const expDate = toDate(s.plan_expires_at);
    const startDate = toDate(s.subscription_started_at || s.created_at);
    const daysLeft = active && expDate ? Math.max(0, Math.ceil((expDate.getTime() - Date.now()) / 86400000)) : 0;
    const planSpec = PLANS[s.plan] || null;

    let planName = "No Plan";
    let priceText = "—";
    let validityText = "—";
    if (s.plan === "trial") {
      planName = "Free Trial";
      priceText = "₹0";
      const spanDays = startDate && expDate ? Math.max(1, Math.round((expDate.getTime() - startDate.getTime()) / 86400000)) : 30;
      validityText = `${spanDays} days`;
    } else if (planSpec) {
      planName = planSpec.label;
      const paidAmt = s.payment_amount != null ? Number(s.payment_amount) : planSpec.price;
      priceText = `₹${Number.isFinite(paidAmt) ? paidAmt : planSpec.price}`;
      validityText = `${planSpec.days} days`;
    } else if (startDate && expDate) {
      const spanDays = Math.max(1, Math.round((expDate.getTime() - startDate.getTime()) / 86400000));
      validityText = `${spanDays} days`;
    }

    let statusText = "Expired";
    let statusPill = `<span class="pill err">Expired</span>`;
    if (s.account_status === "suspended") {
      statusText = "Suspended";
      statusPill = `<span class="pill err">Suspended</span>`;
    } else if (active && s.plan === "trial") {
      statusText = "Trial Active";
      statusPill = `<span class="pill ok">Trial Active</span>`;
    } else if (active) {
      statusText = "Active";
      statusPill = `<span class="pill ok">Active</span>`;
    }

    const setText = (id, val) => { if ($(id)) $(id).textContent = val; };
    const setHtml = (id, val) => { if ($(id)) $(id).innerHTML = val; };

    setHtml("subStatusBadge", statusPill);
    setText("subPlanName", planName);
    setText("subPlanPrice", priceText);
    setText("subPlanValidity", validityText);
    setText("subExpiryDate", formatIstDateTime(expDate));
    setText("subDaysLeft", active ? `${daysLeft} day${daysLeft === 1 ? "" : "s"}` : "0 days");
    setText("subStatusText", statusText);

    const paidAmountText = Number.isFinite(Number(s.payment_amount)) && Number(s.payment_amount) > 0
      ? ` · Paid ₹${Number(s.payment_amount).toFixed(2)}`
      : "";
    setText(
      "subSummaryNote",
      active
        ? (s.razorpay_payment_id ? `Verified payment ref: ${s.razorpay_payment_id}${paidAmountText}` : "Current plan and validity details.")
        : "Subscription inactive. Choose a plan below to renew."
    );

    const showPlans = subPlansExpanded || !active;
    if ($("subPlansSection")) $("subPlansSection").classList.toggle("hidden", !showPlans);
    setText("togglePlansBtn", showPlans ? "Hide Plans" : "View Plans / Upgrade Plan");

    const badgeByPlan = {
      weekly: $("planBadgeWeekly"),
      monthly: $("planBadgeMonthly"),
      yearly: $("planBadgeYearly")
    };
    const btnByPlan = {
      weekly: $("reqWeeklyBtn"),
      monthly: $("reqMonthlyBtn"),
      yearly: $("reqYearlyBtn")
    };
    document.querySelectorAll("#subPlanCards .plan-card").forEach(card => {
      const pKey = card.dataset.plan;
      const isCurrentActive = active && s.plan === pKey;
      card.classList.toggle("active-plan", isCurrentActive);
      if (badgeByPlan[pKey]) {
        badgeByPlan[pKey].innerHTML = isCurrentActive ? `<span class="pill ok">Active Plan</span>` : "";
      }
      const btn = btnByPlan[pKey];
      const p = PLANS[pKey];
      if (btn && p && !isSubCheckoutBusy) {
        btn.textContent = isCurrentActive ? `Renew (+${p.days}d)` : active ? `Upgrade (+${p.days}d)` : "Purchase";
        btn.disabled = s.account_status === "suspended";
      }
    });
  } catch (err) {
    console.warn("Subscription summary render error:", err);
  }
}

function renderSubscriptionHistory(items) {
  const wrap = $("subHistoryWrap");
  if (!wrap) return;
  try {
    if (!Array.isArray(items) || !items.length) {
      wrap.innerHTML = `<p class="muted small" style="margin:4px 0 0">No payments yet.</p>`;
      return;
    }
    wrap.innerHTML = `<div class="table-wrap"><table>
      <thead><tr>
        <th>Date (IST)</th><th>Plan</th><th>Validity</th><th>Amount</th><th>Transaction Ref</th><th>Status</th>
      </tr></thead>
      <tbody>${items.map(p => {
        if (!p || typeof p !== "object") return "";
        const pSpec = PLANS[p.plan] || { label: p.plan_label || p.plan || "—", days: p.validity_days || "—" };
        const daysLabel = p.validity_days || pSpec.days;
        return `<tr>
          <td>${esc(formatIstDateTime(p.payment_verified_at || p.created_at))}</td>
          <td><strong>${esc(p.plan_label || pSpec.label)}</strong>${p.is_renewal ? ` <span class="pill">Renewal</span>` : ""}</td>
          <td>${esc(daysLabel !== undefined && daysLabel !== null ? `${daysLabel} days` : "—")}</td>
          <td><strong>₹${Number(p.payment_amount || 0).toFixed(2)}</strong></td>
          <td><span class="mono">${esc(p.razorpay_payment_id || p.id || "—")}</span></td>
          <td><span class="pill ok">${esc(p.payment_status === "paid" ? "Paid" : p.payment_status || "Paid")}</span></td>
        </tr>`;
      }).join("")}</tbody>
    </table></div>`;
  } catch (err) {
    console.warn("Subscription history render error:", err);
    wrap.innerHTML = `<p class="muted small" style="margin:4px 0 0">Payment history unavailable.</p>`;
  }
}

function setSubscriptionButtonsBusy(busy, activePlan = "") {
  isSubCheckoutBusy = busy;
  const map = { weekly: $("reqWeeklyBtn"), monthly: $("reqMonthlyBtn"), yearly: $("reqYearlyBtn") };
  for (const [key, btn] of Object.entries(map)) {
    if (!btn) continue;
    btn.disabled = busy;
    if (busy && key === activePlan) {
      btn.textContent = "Opening checkout…";
    }
  }
  if ($("togglePlansBtn")) $("togglePlansBtn").disabled = busy;
  if (!busy && myShop) renderSubscriptionSection(myShop);
}

async function purchaseSubscriptionPlan(plan) {
  const planSpec = PLANS[plan];
  if (!planSpec || isSubCheckoutBusy) return;
  if (!me) {
    toast("Please sign in as the shop owner before purchasing a subscription.");
    return;
  }
  if (typeof window.Razorpay !== "function") {
    $("subPayErr").textContent = "Razorpay Checkout script failed to load. Refresh the page and try again.";
    return;
  }

  $("subPayErr").textContent = "";
  $("subPayStatus").innerHTML = `<span class="pill warn">Preparing ${esc(planSpec.label)} (₹${planSpec.price}) checkout…</span>`;
  setSubscriptionButtonsBusy(true, plan);

  try {
    const idToken = await me.getIdToken(true);
    const orderRes = await callRazorpayProxy("/create-subscription-order", { plan }, idToken);

    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = fn => val => {
        if (settled) return;
        settled = true;
        fn(val);
      };

      const rzp = new window.Razorpay({
        key: orderRes.keyId,
        amount: orderRes.amount,
        currency: orderRes.currency || "INR",
        name: "FastPrint",
        description: `${planSpec.label} Subscription (${planSpec.days} days) - ${myShop?.shop_name || "Shop"}`,
        order_id: orderRes.razorpayOrderId,
        prefill: {
          name: myShop?.owner_name || me.displayName || undefined,
          email: orderRes.ownerEmail || me.email || undefined,
          contact: orderRes.ownerPhone || myShop?.phone || undefined
        },
        notes: {
          shop_id: me.uid,
          plan
        },
        config: {
          display: {
            preferences: {
              show_default_blocks: true
            }
          }
        },
        retry: { enabled: true, max_count: 3 },
        theme: { color: "#2563EB" },
        handler: async response => {
          try {
            $("subPayStatus").innerHTML = `<span class="pill">Verifying payment…</span>`;
            const freshToken = await me.getIdToken(true);
            const verifyRes = await callRazorpayProxy(
              "/verify-subscription-payment",
              {
                plan,
                razorpay_payment_id: response.razorpay_payment_id,
                razorpay_order_id: response.razorpay_order_id,
                razorpay_signature: response.razorpay_signature
              },
              freshToken
            );
            if (!verifyRes?.ok || verifyRes.paymentStatus !== "paid") {
              throw new Error("Server payment verification did not confirm subscription payment.");
            }
            subPlansExpanded = false;
            const refSuffix = verifyRes.razorpayPaymentId ? ` (Ref: ${esc(verifyRes.razorpayPaymentId)})` : "";
            if ($("subPayStatus")) {
              $("subPayStatus").innerHTML = `<span class="pill ok">${esc(planSpec.label)} plan activated${refSuffix}</span>`;
            }
            if (myShop) renderSubscriptionSection(myShop);
            toast(`${planSpec.label} subscription activated`);
            finish(resolve)(verifyRes);
          } catch (vErr) {
            finish(reject)(vErr);
          }
        },
        modal: {
          ondismiss: () => {
            if (!settled) {
              $("subPayStatus").innerHTML = "";
              $("subPayErr").textContent = "Checkout cancelled — subscription unchanged.";
              finish(resolve)(null);
            }
          }
        }
      });

      rzp.on("payment.failed", failResp => {
        const rawDesc = failResp?.error?.description || "Payment failed in Razorpay Checkout.";
        const desc = /website does not match registered website/i.test(rawDesc)
          ? `${rawDesc} Register "${location.origin}" under Razorpay Dashboard -> Account & Settings -> Website and App Settings.`
          : `${rawDesc} Please try again or use another payment method.`;
        $("subPayStatus").innerHTML = "";
        $("subPayErr").textContent = desc;
        finish(resolve)(null);
      });

      $("subPayStatus").innerHTML = `<span class="pill">Complete payment in Razorpay Checkout…</span>`;
      rzp.open();
    });
  } catch (err) {
    $("subPayStatus").innerHTML = "";
    $("subPayErr").textContent = err?.message || "Could not process subscription payment. Please try again.";
  } finally {
    setSubscriptionButtonsBusy(false);
  }
}

async function purgeFiles(order) {
  const files = Array.isArray(order.files) ? order.files : [];
  const paths = files.filter(f => f.path && !f.deleted).map(f => f.path);
  if (paths.length && me) {
    try {
      const idToken = await me.getIdToken();
      await callStorageProxy({ action: "owner-delete-files", orderId: order.id, paths }, idToken);
    } catch (err) {
      if (err?.code === "order_forbidden" || err?.code === "invalid_firebase_token") {
        throw err;
      }
      console.warn("Storage delete failed for order", order.id, err.message);
    }
  }
  const updatedFiles = files.map(f => ({ ...f, path: "", deleted: true }));
  await updateDoc(doc(db, "orders", order.id), {
    files: updatedFiles,
    files_deleted: true,
    updated_at: serverTimestamp()
  });
}

function isPrintAgentConnected(shop) {
  if (!shop || shop.agent_status === "offline") return false;
  const seen = toDate(shop.last_seen || shop.printer_last_seen || shop.agent_last_seen);
  return Boolean(seen && (Date.now() - seen.getTime() < AGENT_ONLINE_TTL_MS));
}

function getShopPrinterAvailability(shop) {
  if (!shop) return { ready: false, reason: "Shop profile is not loaded yet." };
  if (!isPrintAgentConnected(shop)) {
    return { ready: false, reason: "Print Agent is offline or disconnected." };
  }
  if (!shop.printer) {
    return { ready: false, reason: "No printer is selected in Print Settings." };
  }
  if (shop.printer_status !== "online") {
    return { ready: false, reason: `Selected printer "${shop.printer}" is offline.` };
  }
  return { ready: true, reason: "" };
}

async function dispatchManualPrint(orderId) {
  return dispatchDestinationPrint(orderId, "physical");
}

function isAvailablePhysicalPrinterForOwner(printer) {
  if (!printer || printer.virtual || printer.spooler_available !== true) return false;
  if (!printer.online || printer.work_offline || printer.paused || printer.detected_error) return false;
  if (!String(printer.driver_name || "").trim() || !String(printer.port_name || "").trim()) return false;
  if (/offline|error|unavailable|not available|pending deletion|jam|paper out|door open|no toner|intervention/i.test(String(printer.status || ""))) return false;
  if (/^(portprompt:|nul:|shrfax:|file:|foxit|pdf)/i.test(String(printer.port_name || "").trim())) return false;
  return true;
}

function getPhysicalPrintChoices(shop = myShop) {
  return getNormalizedAvailablePrinters(shop).filter(isAvailablePhysicalPrinterForOwner);
}

function getSelectedPhysicalPrinter(order) {
  const choices = getPhysicalPrintChoices();
  const remembered = selectedPrintPrintersByOrder.get(order.id);
  const existing = String(order.physical_print_printer || "");
  const selected = [remembered, existing, choices.find(p => p.default)?.name, choices[0]?.name]
    .find(name => name && choices.some(p => p.name === name));
  return selected || "";
}

function destinationState(order, destination) {
  const field = destination === "pdf" ? "pdf_status" : "physical_print_status";
  const state = String(order[field] || "");
  if (state) return state;
  if (destination === "physical" && order.printed === true) return "completed";
  if (destination === "pdf" && order.print_mode === "save_as_pdf") return getEffectivePrintStatus(order);
  if (destination === "physical" && order.print_mode === "physical_printer") return getEffectivePrintStatus(order);
  return "";
}

function isDestinationJobBusy(order) {
  return Boolean(order.active_print_destination || order.print_lock_id)
    || order.pdf_status === "printing"
    || order.physical_print_status === "printing"
    || (!order.pdf_status && !order.physical_print_status && getEffectivePrintStatus(order) === "printing");
}

async function dispatchDestinationPrint(orderId, destination) {
  const pendingKey = `${orderId}:${destination}`;
  if (pendingPrintDestinationIds.has(pendingKey)) return;
  const order = ordersById[orderId];
  if (!order) return;
  if (!me) return toast("Please log in as the shop owner first.");
  if (order.shop_id !== me.uid || myShop?.id !== me.uid) return toast("You do not have permission to print this order.");
  if (order.files_deleted) return toast("Files already deleted; cannot process this order.");
  if (getEffectivePaymentStatus(order) !== "paid") return toast("Only server-confirmed paid orders can be queued.");
  const statusEligible = destination === "pdf"
    ? ["Received", "Printing", "Ready"].includes(order.status)
    : ["Received", "Printing"].includes(order.status) && order.printed !== true;
  if (!statusEligible) return toast("This order is no longer eligible for that destination.");
  if (isDestinationJobBusy(order)) return toast(`Order #${order.token} already has a print job in progress.`);
  const currentState = destinationState(order, destination);
  if (currentState === "completed") return toast(destination === "pdf" ? "PDF is already saved for this order." : "This order has already been printed.");
  if (["pending", "retry_pending", "printing"].includes(currentState)) return toast(`${destination === "pdf" ? "PDF" : "Physical print"} is already queued.`);

  let selectedPrinter = "";
  if (destination === "physical") {
    const choices = getPhysicalPrintChoices();
    selectedPrinter = getSelectedPhysicalPrinter(order);
    if (!choices.length) return toast("No available physical printer is reported by the paired Windows Agent. Print is unavailable.");
    if (!selectedPrinter) return toast("Select an available physical printer for this order.");
  }
  const printableFiles = (Array.isArray(order.files) ? order.files : []).filter(f => f && !f.deleted && f.path);
  if (!printableFiles.length) return toast("No printable files remain in Supabase Storage.");

  pendingPrintDestinationIds.add(pendingKey);
  renderPrintQueue(allOrders);
  renderFilteredOrders();
  try {
    const freshSnap = await getDoc(doc(db, "orders", orderId));
    if (!freshSnap.exists()) throw new Error("Order no longer exists.");
    const fresh = freshSnap.data();
    if (fresh.shop_id !== me.uid) throw new Error("This order belongs to another shop.");
    if (fresh.payment_status !== "paid") throw new Error("Payment is not currently confirmed on the server.");
    const freshStatusEligible = destination === "pdf"
      ? ["Received", "Printing", "Ready"].includes(fresh.status)
      : ["Received", "Printing"].includes(fresh.status) && fresh.printed !== true;
    if (!freshStatusEligible) throw new Error("This order is no longer eligible for that destination.");
    if (fresh.files_deleted || !(Array.isArray(fresh.files) && fresh.files.some(f => f && !f.deleted && f.path))) {
      throw new Error("No printable files remain in Supabase Storage.");
    }
    if (fresh.active_print_destination || fresh.print_lock_id || fresh.pdf_status === "printing" || fresh.physical_print_status === "printing") {
      throw new Error("Another destination job is already running for this order.");
    }
    const latestState = String(fresh[destination === "pdf" ? "pdf_status" : "physical_print_status"] || "");
    if (latestState === "completed" || ["pending", "retry_pending", "printing"].includes(latestState)) {
      throw new Error(latestState === "completed" ? "This destination already completed." : "This destination is already queued.");
    }
    if (destination === "physical") {
      if (!getPhysicalPrintChoices().some(p => p.name === selectedPrinter)) {
        throw new Error("The selected printer is no longer reported as available by the Windows Agent.");
      }
    }

    const retry = latestState === "failed";
    const requestedAt = serverTimestamp();
    const patch = destination === "pdf"
      ? {
          pdf_status: retry ? "retry_pending" : "pending",
          pdf_error: null,
          pdf_attempts: 0,
          pdf_requested_at: requestedAt,
          print_status: retry ? "retry_pending" : "pending",
          print_requested_at: requestedAt,
          updated_at: serverTimestamp()
        }
      : {
          physical_print_status: retry ? "retry_pending" : "pending",
          physical_print_error: null,
          physical_print_attempts: 0,
          physical_print_printer: selectedPrinter,
          physical_print_requested_at: requestedAt,
          print_status: retry ? "retry_pending" : "pending",
          print_requested_at: requestedAt,
          updated_at: serverTimestamp()
        };
    await updateDoc(doc(db, "orders", orderId), patch);
    const agentOnline = isPrintAgentConnected(myShop);
    toast(destination === "pdf"
      ? `PDF save queued for order #${order.token}${agentOnline ? "." : "; it will run when the Print Agent reconnects."}`
      : `Physical print queued for ${selectedPrinter} on order #${order.token}${agentOnline ? "." : "; it will print when the Agent reconnects."}`);
  } catch (err) {
    toast("Could not queue destination: " + serviceErrorMessage(err, "Print request"));
  } finally {
    pendingPrintDestinationIds.delete(pendingKey);
    renderPrintQueue(allOrders);
    renderFilteredOrders();
  }
}

function retryOrderPrint(orderId, destination) {
  return dispatchDestinationPrint(orderId, destination);
}

function printOrderNow(orderId, destination) {
  return dispatchDestinationPrint(orderId, destination);
}

async function cancelOrderPrint(orderId) {
  const order = ordersById[orderId];
  if (!order || order.printed) return;
  if (!window.confirm(`Cancel print job for order #${order.token}?`)) return;
  const payStatus = getEffectivePaymentStatus(order);
  const patch = {
    print_status: "cancelled",
    print_cancelled_at: serverTimestamp(),
    updated_at: serverTimestamp()
  };
  if (payStatus === "pending" || payStatus === "failed") {
    patch.payment_status = "cancelled";
    patch.cancelled_at = serverTimestamp();
    patch.collected_amount = 0;
    patch.paid_at = null;
  }
  try {
    await updateDoc(doc(db, "orders", orderId), patch);
    toast(`Print cancelled for order #${order.token}`);
  } catch (err) {
    toast("Could not cancel print: " + serviceErrorMessage(err, "Cancel Print"));
  }
}

async function confirmOrderPayment(orderId) {
  const order = ordersById[orderId];
  if (!order) return;
  if (order.payment === "Razorpay" || order.payment_method === "razorpay") {
    return toast("Razorpay orders are verified automatically by the Razorpay backend.");
  }
  const payStatus = getEffectivePaymentStatus(order);
  if (payStatus === "paid") return toast("Payment is already confirmed.");
  if (payStatus === "refunded" || payStatus === "cancelled") {
    return toast("Cannot confirm payment on a refunded or cancelled order.");
  }
  const due = getOrderDueAmount(order);
  const label = order.payment === "UPI" ? "Owner-confirmed UPI" : "Owner-confirmed Cash";
  if (!window.confirm(`Confirm ${label} payment of ₹${due.toFixed(2)} for order #${order.token}?`)) return;
  try {
    await updateDoc(doc(db, "orders", orderId), {
      payment_status: "paid",
      collected_amount: due,
      paid_at: serverTimestamp(),
      payment_confirmed_by: "owner",
      payment_ref: label,
      updated_at: serverTimestamp()
    });
    toast(`Payment ₹${due.toFixed(2)} confirmed for #${order.token}`);
  } catch (err) {
    toast("Could not confirm payment: " + serviceErrorMessage(err, "Payment confirmation"));
  }
}

async function failOrderPayment(orderId) {
  const order = ordersById[orderId];
  if (!order) return;
  if (order.payment === "Razorpay" || order.payment_method === "razorpay") {
    return toast("Razorpay payments are verified exclusively by the Razorpay backend.");
  }
  const payStatus = getEffectivePaymentStatus(order);
  if (payStatus === "paid") return toast("Cannot mark an already paid order as failed.");
  if (payStatus === "refunded" || payStatus === "cancelled") {
    return toast("Order is already refunded or cancelled.");
  }
  if (!window.confirm(`Mark ${order.payment || "UPI"} payment for order #${order.token} as Payment Failed?`)) return;
  try {
    await updateDoc(doc(db, "orders", orderId), {
      payment_status: "failed",
      collected_amount: 0,
      paid_at: null,
      updated_at: serverTimestamp()
    });
    toast(`Payment marked failed for #${order.token}`);
  } catch (err) {
    toast("Could not update payment status: " + serviceErrorMessage(err, "Payment status"));
  }
}

async function refundOrderPayment(orderId) {
  const order = ordersById[orderId];
  if (!order || !me) return;
  if (getEffectivePaymentStatus(order) !== "paid") return toast("Only paid orders can be refunded.");
  const collected = Number(order.collected_amount || 0);
  const isRzp = order.payment === "Razorpay" || order.payment_method === "razorpay";

  if (isRzp) {
    if (!window.confirm(`Issue a REAL Razorpay Live refund of ₹${collected.toFixed(2)} for order #${order.token}?`)) return;
    try {
      const idToken = await me.getIdToken(true);
      const res = await callRazorpayProxy("/refund-payment", { orderId }, idToken);
      toast(`Razorpay refund processed (${res.razorpayRefundId})`);
    } catch (err) {
      toast("Razorpay refund failed: " + serviceErrorMessage(err, "Refund"));
    }
    return;
  }

  if (!window.confirm(`Mark ${order.payment} order #${order.token} (₹${collected.toFixed(2)}) as Refunded? This removes it from collected income.`)) return;
  try {
    await updateDoc(doc(db, "orders", orderId), {
      payment_status: "refunded",
      refunded_at: serverTimestamp(),
      refunded_amount: collected,
      updated_at: serverTimestamp()
    });
    toast(`Order #${order.token} marked refunded`);
  } catch (err) {
    toast("Could not refund order: " + serviceErrorMessage(err, "Refund"));
  }
}

async function advanceOrder(orderId) {
  const order = ordersById[orderId];
  if (!order) return;
  const next = NEXT_STATUS[order.status];
  if (!next) return;
  try {
    if (next === "Ready" && !order.files_deleted && canSafelyDeleteOrderFiles(order)) {
      await purgeFiles(order);
    }
    const patch = { status: next, updated_at: serverTimestamp() };
    await updateDoc(doc(db, "orders", orderId), patch);
    toast(`Order #${order.token} marked ${next}`);
  } catch (err) {
    toast("Could not update order: " + serviceErrorMessage(err, "Order update"));
  }
}

async function viewOrderFile(orderId, path) {
  if (!path) return toast("File already deleted");
  if (!me || !orderId) return toast("Sign in as the shop owner to view files");
  try {
    const idToken = await me.getIdToken();
    const { signedUrl } = await callStorageProxy({ action: "owner-download-url", orderId, path }, idToken);
    if (!signedUrl) throw new Error("Missing signed download URL.");
    window.open(signedUrl, "_blank", "noopener");
  } catch (err) {
    toast(err?.code === "file_not_found" ? "Could not open file (may have been deleted)" : serviceErrorMessage(err, "Storage"));
  }
}

function getPaymentStatusDisplay(o) {
  const payStatus = String(o?.paymentStatus || "").trim() || getEffectivePaymentStatus(o);
  const payType = o?.payment || "UPI";
  const isRzp = o?.paymentMethod === "razorpay" || o?.payment_method === "razorpay" || payType === "Razorpay";
  if (payStatus === "paid") {
    if (isRzp) {
      return { payStatus, text: "Razorpay — Verified Paid", pillClass: "ok", ownerTitle: "Razorpay server-verified payment" };
    }
    if (payType === "UPI") {
      return {
        payStatus,
        text: "UPI — Payment Confirmed (Paid)",
        pillClass: "ok",
        ownerTitle: o?.paymentConfirmedBy === "razorpay_server" || o?.payment_confirmed_by === "razorpay_server"
          ? "Razorpay verified"
          : "UPI — Owner confirmed"
      };
    }
    return { payStatus, text: "Cash — Collected", pillClass: "ok", ownerTitle: "Cash collected at counter" };
  }
  const name = isRzp ? "Razorpay" : (payType || "UPI");
  if (payStatus === "refunded") return { payStatus, text: `${name} — Refunded`, pillClass: "err", ownerTitle: "" };
  if (payStatus === "cancelled") return { payStatus, text: `${name} — Cancelled`, pillClass: "warn", ownerTitle: "" };
  if (payStatus === "failed") return { payStatus, text: `${name} — Payment Failed`, pillClass: "err", ownerTitle: "" };
  if (isRzp) return { payStatus, text: "Razorpay — Awaiting payment", pillClass: "warn", ownerTitle: "" };
  if (payType === "Cash") return { payStatus, text: "Cash — Pending collection", pillClass: "warn", ownerTitle: "" };
  return { payStatus, text: "UPI — Awaiting confirmation", pillClass: "warn", ownerTitle: "" };
}

function renderPaymentPill(o) {
  const disp = getPaymentStatusDisplay(o);
  const titleAttr = disp.ownerTitle ? ` title="${esc(disp.ownerTitle)}"` : "";
  return `<span class="pill ${disp.pillClass}"${titleAttr}>${esc(disp.text)}</span>`;
}

async function openOrderGeneratedPdf(orderId, fileIdx) {
  const order = ordersById[orderId];
  if (!order || !me) return;
  const files = Array.isArray(order.files) ? order.files : [];
  const f = files[Number(fileIdx)] || files.find(x => x && x.pdf_generated);
  if (!f) return toast("Generated PDF metadata not found.");

  const outName = f.output_pdf_name || `fastprint-${order.token || order.id}.pdf`;
  const triggerDownload = blob => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = outName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.open(url, "_blank", "noopener");
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  };

  if (f.output_pdf_url) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 2500);
      const res = await fetch(f.output_pdf_url, { signal: ctrl.signal });
      clearTimeout(timer);
      if (res.ok) {
        const blob = await res.blob();
        if (blob.size > 0) {
          triggerDownload(blob);
          toast(`Opened & saved ${outName}`);
          return;
        }
      }
    } catch {
      // Fall back to storage signed URL or local path info
    }
  }

  if (f.path && !f.deleted) {
    try {
      const idToken = await me.getIdToken();
      const { signedUrl } = await callStorageProxy({ action: "owner-download-url", orderId: order.id, path: f.path }, idToken);
      if (signedUrl) {
        const fileRes = await fetch(signedUrl);
        if (fileRes.ok) {
          const buf = new Uint8Array(await fileRes.arrayBuffer());
          const header = String.fromCharCode(...buf.subarray(0, 5));
          if (header === "%PDF-") {
            triggerDownload(new Blob([buf], { type: "application/pdf" }));
            toast(`Saved ${outName}`);
            return;
          }
          if (window.PDFLib && /\.(jpg|jpeg|png)$/i.test(f.name || "")) {
            const pdfDoc = await window.PDFLib.PDFDocument.create();
            const isPng = buf[0] === 0x89 && buf[1] === 0x50;
            const img = isPng ? await pdfDoc.embedPng(buf) : await pdfDoc.embedJpg(buf);
            const page = pdfDoc.addPage([595.28, 841.89]);
            const scale = Math.min((595.28 - 48) / img.width, (841.89 - 48) / img.height);
            page.drawImage(img, {
              x: (595.28 - img.width * scale) / 2,
              y: (841.89 - img.height * scale) / 2,
              width: img.width * scale,
              height: img.height * scale
            });
            const bytes = await pdfDoc.save();
            triggerDownload(new Blob([bytes], { type: "application/pdf" }));
            toast(`Converted & saved ${outName}`);
            return;
          }
        }
      }
    } catch {
      // Fall through cleanly
    }
  }

  toast(f.output_pdf_path
    ? `PDF saved on shop PC: ${f.output_pdf_path} (start local Print Agent to open in browser)`
    : "Generated PDF is stored on the shop PC output folder.");
}

function renderPrintStatusPill(o) {
  if (o.pdf_status || o.physical_print_status || o.printed === true) {
    const pill = (label, state) => {
      const cls = state === "completed" ? "ok" : state === "failed" ? "err" : ["pending", "retry_pending", "printing"].includes(state) ? "warn" : "";
      const text = state === "completed" ? "Complete" : state === "printing" ? "Printing" : state === "pending" ? "Queued" : state === "retry_pending" ? "Retry queued" : state === "failed" ? "Failed" : "Not queued";
      return '<span class="pill ' + cls + '">' + label + ': ' + text + '</span>';
    };
    return pill("PDF", destinationState(o, "pdf")) + pill("Physical", destinationState(o, "physical"));
  }
  const ps = getEffectivePrintStatus(o);
  const isPdfOrder = o.pdf_generated === true || o.print_mode === "save_as_pdf";
  if (ps === "completed") {
    return isPdfOrder
      ? `<span class="pill ok">PDF Generated</span>`
      : `<span class="pill ok">Print: Completed</span>`;
  }
  if (ps === "printing") return `<span class="pill">${isPdfOrder ? "Generating PDF…" : "Print: Printing"}</span>`;
  if (ps === "failed") return `<span class="pill err">Print: Failed</span>`;
  if (ps === "retry_pending") return `<span class="pill warn">Print: Retry Queued</span>`;
  if (ps === "cancelled") return `<span class="pill warn">Print: Cancelled</span>`;
  if (ps === "pending" && o.print_requested_at) return `<span class="pill warn">Print: Queued</span>`;
  return `<span class="pill warn">Print: Pending</span>`;
}

function renderPrintActionButton(o) {
  const ps = getEffectivePrintStatus(o);
  const payStatus = getEffectivePaymentStatus(o);
  const isPdfOrder = o.pdf_generated === true || o.print_mode === "save_as_pdf" || myShop?.printer === SAVE_AS_PDF_PRINTER;
  if (o.printed === true || ps === "completed") {
    return isPdfOrder
      ? `<button class="btn sm ok" type="button" disabled>PDF Saved</button>`
      : `<button class="btn sm ok" type="button" disabled>Printed</button>`;
  }
  if (ps === "cancelled" || payStatus === "cancelled" || payStatus === "refunded") {
    return "";
  }
  if (pendingPrintNowIds.has(o.id) || ps === "printing") {
    return isPdfOrder
      ? `<button class="btn sm" type="button" disabled>Generating...</button>`
      : `<button class="btn sm" type="button" disabled>Printing...</button>`;
  }
  if (o.files_deleted) {
    return `<button class="btn sm ghost" type="button" disabled>Files deleted</button>`;
  }

  const onlineBlocked = (o.payment === "UPI" || o.payment === "Razorpay" || o.payment_method === "razorpay") && payStatus !== "paid";
  if (onlineBlocked) {
    return `<button class="btn sm ghost" type="button" disabled title="Confirm payment before printing">Confirm Payment to Print</button>`;
  }
  if (!myShop?.printer) {
    return `<button class="btn sm warn" type="button" disabled title="Select and save a printer in Print Settings">Select Printer</button>`;
  }

  const avail = getShopPrinterAvailability(myShop);
  if (ps === "failed") {
    return `<button class="btn sm warn" type="button" data-action="retry-print" data-id="${esc(o.id)}" title="${avail.ready ? "Retry the failed print" : `Queue retry: ${esc(avail.reason)}. It will resume when online.`}">${avail.ready ? "Retry Print" : "Queue Retry"}</button>`;
  }
  if (!avail.ready) {
    return `<button class="btn sm warn" type="button" data-action="print-now" data-id="${esc(o.id)}" title="${esc(avail.reason)}. The job will stay queued until the Agent and printer are online.">${isPdfOrder ? "Queue PDF" : "Queue Print"}</button>`;
  }
  if (isPdfOrder) {
    return `<button class="btn sm" type="button" data-action="print-now" data-id="${esc(o.id)}">Generate PDF</button>`;
  }
  return `<button class="btn sm" type="button" data-action="print-now" data-id="${esc(o.id)}">Print Now</button>`;
}

function renderDestinationPrintActions(o) {
  const payEligible = getEffectivePaymentStatus(o) === "paid";
  const hasFiles = !o.files_deleted && Array.isArray(o.files) && o.files.some(f => f && !f.deleted && f.path);
  const pdfOrderEligible = hasFiles && ["Received", "Printing", "Ready"].includes(o.status);
  const physicalOrderEligible = hasFiles && o.printed !== true && ["Received", "Printing"].includes(o.status);
  const busy = isDestinationJobBusy(o);
  const pdfState = destinationState(o, "pdf");
  const physicalState = destinationState(o, "physical");
  const pdfPending = pendingPrintDestinationIds.has(o.id + ":pdf");
  const physicalPending = pendingPrintDestinationIds.has(o.id + ":physical");
  const physicalChoices = getPhysicalPrintChoices();
  const selectedPrinter = getSelectedPhysicalPrinter(o);
  const pdfBaseDisabled = !payEligible || !pdfOrderEligible || busy;
  const physicalBaseDisabled = !payEligible || !physicalOrderEligible || busy;
  const pdfDone = pdfState === "completed";
  const pdfQueued = ["pending", "retry_pending", "printing"].includes(pdfState);
  const physicalDone = physicalState === "completed";
  const physicalQueued = ["pending", "retry_pending", "printing"].includes(physicalState);
  const pdfLabel = pdfDone ? "PDF Saved" : pdfState === "failed" ? "Retry PDF" : pdfQueued ? (pdfState === "printing" ? "Saving PDF..." : "PDF Queued") : "Queue PDF";
  const physicalLabel = physicalDone ? "Printed" : physicalState === "failed" ? "Retry Print" : physicalQueued ? (physicalState === "printing" ? "Printing..." : "Print Queued") : "Print";
  const pdfAction = pdfState === "failed" ? "retry-pdf" : "queue-pdf";
  const physicalAction = physicalState === "failed" ? "retry-physical" : "queue-physical";
  const pdfDisabled = pdfBaseDisabled || pdfDone || pdfQueued || pdfPending;
  const physicalDisabled = physicalBaseDisabled || physicalDone || physicalQueued || physicalPending || !physicalChoices.length || !selectedPrinter;
  const printerControl = physicalChoices.length
    ? '<label class="muted small">Printer <select class="input printer-order-select" data-action="choose-print-printer" data-id="' + esc(o.id) + '"' + (physicalQueued || physicalDone || busy ? " disabled" : "") + '>' +
      physicalChoices.map(p => '<option value="' + esc(p.name) + '"' + (p.name === selectedPrinter ? " selected" : "") + '>' + esc(p.name) + '</option>').join("") +
      '</select></label>'
    : '<span class="notice small">No available physical printer is reported by the paired Windows Agent. Print is unavailable.</span>';
  const payTitle = payEligible ? "" : ' title="Payment must be confirmed before printing"';
  const agentNote = !isPrintAgentConnected(myShop) && physicalChoices.length
    ? '<span class="muted small">Print Agent offline; queued jobs will wait safely for reconnection.</span>'
    : "";
  return '<div class="actions" style="gap:8px;align-items:center">' + printerControl +
    '<button class="btn sm" type="button" data-action="' + pdfAction + '" data-id="' + esc(o.id) + '"' + (pdfDisabled ? " disabled" : "") + payTitle + '>' + pdfLabel + '</button>' +
    '<button class="btn sm" type="button" data-action="' + physicalAction + '" data-id="' + esc(o.id) + '"' + (physicalDisabled ? " disabled" : "") + payTitle + (!physicalChoices.length ? ' title="No available physical printer is reported by the paired Windows Agent."' : "") + '>' + physicalLabel + '</button>' +
    agentNote + '</div>';
}

function renderOrderQueueActions(o) {
  const payStatus = getEffectivePaymentStatus(o);
  const ps = getEffectivePrintStatus(o);
  const btns = [];

  if (payStatus === "pending" || payStatus === "failed") {
    if (o.payment !== "Razorpay" && o.payment_method !== "razorpay") {
      const payLabel = o.payment === "UPI" ? "Confirm UPI Paid (Owner)" : "Confirm Cash Received";
      btns.push(`<button class="btn sm ok" type="button" data-action="confirm-payment" data-id="${esc(o.id)}">${payLabel}</button>`);
      if (payStatus === "pending") {
        btns.push(`<button class="btn sm danger" type="button" data-action="fail-payment" data-id="${esc(o.id)}">Payment Failed</button>`);
      }
    }
  } else if (payStatus === "paid") {
    btns.push(`<button class="btn sm ghost" type="button" data-action="refund-payment" data-id="${esc(o.id)}">Refund</button>`);
  }

  const printBtn = renderDestinationPrintActions(o);
  if (printBtn) btns.push(printBtn);

  const hasDestinationRequest = Boolean(o.pdf_status || o.physical_print_status);
  if (!hasDestinationRequest && !o.printed && !o.files_deleted && ps !== "cancelled" && ps !== "printing" && payStatus !== "cancelled" && payStatus !== "refunded") {
    if (ps === "pending" || ps === "failed" || ps === "retry_pending") {
      btns.push(`<button class="btn sm danger" type="button" data-action="cancel-print" data-id="${esc(o.id)}">Cancel Order</button>`);
    }
  }
  return btns.join("");
}

function renderPrintQueue(list) {
  const activeStates = ['pending', 'printing', 'failed', 'retry_pending'];
  const counts = { pending: 0, printing: 0, failed: 0, retry_pending: 0 };
  const jobsByOrder = new Map();
  let completedTotal = 0;

  for (const o of list) {
    const hasDestinations = Boolean(o.pdf_status || o.physical_print_status || o.pdf_generated || o.physical_print_completed_at);
    const entries = hasDestinations
      ? ['pdf', 'physical'].map(destination => ({ destination, status: destinationState(o, destination) }))
      : (() => {
          const status = getEffectivePrintStatus(o);
          const destination = o.print_mode === 'save_as_pdf' || o.pdf_generated === true || o.print_printer === SAVE_AS_PDF_PRINTER ? 'pdf' : 'physical';
          return [{ destination, status }];
        })();

    for (const entry of entries) {
      if (entry.status === 'completed') completedTotal += 1;
      if (!activeStates.includes(entry.status)) continue;
      counts[entry.status] += 1;
      if (!jobsByOrder.has(o.id)) jobsByOrder.set(o.id, []);
      jobsByOrder.get(o.id).push(entry);
    }
  }

  const active = [...jobsByOrder.keys()]
    .map(id => list.find(o => o.id === id))
    .filter(Boolean)
    .sort((a, b) => (toDate(a.created_at)?.getTime() || 0) - (toDate(b.created_at)?.getTime() || 0));
  const activeJobCount = Object.values(counts).reduce((sum, value) => sum + value, 0);

  if ($('psQPending')) $('psQPending').textContent = String(counts.pending + counts.retry_pending);
  if ($('psQPrinting')) $('psQPrinting').textContent = String(counts.printing);
  if ($('psQCompleted')) $('psQCompleted').textContent = String(completedTotal);
  if ($('psQFailed')) $('psQFailed').textContent = String(counts.failed);

  const navBadge = $('navOrdersBadge');
  if (navBadge) {
    navBadge.textContent = String(activeJobCount);
    navBadge.classList.toggle('hidden', activeJobCount === 0);
  }

  $('queueBadges').innerHTML = [
    `<span class="pill warn">Pending: ${counts.pending}</span>`,
    `<span class="pill">Printing: ${counts.printing}</span>`,
    `<span class="pill err">Failed: ${counts.failed}</span>`,
    counts.retry_pending ? `<span class="pill warn">Retry Pending: ${counts.retry_pending}</span>` : ''
  ].join('');

  if (!active.length) {
    $('queueSummary').textContent = 'No active destination jobs.';
    $('printQueueList').innerHTML = `<div class="empty-state">No active jobs in the print queue.</div>`;
    return;
  }

  $('queueSummary').textContent = !isPrintAgentConnected(myShop)
    ? `${activeJobCount} destination job(s) queued; the Print Agent will resume them when it reconnects.`
    : `${activeJobCount} active destination job(s) across ${active.length} order(s).`;

  $('printQueueList').innerHTML = active.map(o => {
    const ps = getEffectivePrintStatus(o);
    const destinationJobs = jobsByOrder.get(o.id) || [];
    const hasFailedJob = destinationJobs.some(job => job.status === 'failed');
    const payStatus = getEffectivePaymentStatus(o);
    const files = Array.isArray(o.files) ? o.files : [];
    const due = getOrderDueAmount(o);
    const attempts = destinationJobs.map(job => {
      const attemptCount = Number(job.destination === 'pdf' ? o.pdf_attempts || 0 : o.physical_print_attempts || 0);
      return `${job.destination === 'pdf' ? 'PDF' : 'Physical'} ${attemptCount}/3`;
    }).join(' · ');
    const waitReason =
      (o.payment === 'Razorpay' || o.payment_method === 'razorpay') && payStatus !== 'paid'
        ? 'Waiting for verified Razorpay payment.'
        : o.payment === 'UPI' && payStatus !== 'paid'
          ? 'Waiting for owner UPI payment confirmation before auto-print.'
          : o.payment === 'Cash' && payStatus !== 'paid' && !myShop?.allow_cash_auto_print
            ? 'Waiting for cash confirmation (or enable Cash Auto-Print in Print Settings).'
            : '';

    return `
      <div class="file queue-item${hasFailedJob || ps === 'failed' ? ' is-failed' : ''}">
        <div class="row">
          <div>
            <span class="token" style="font-size:1.2rem">#${esc(o.token)}</span>
            <strong>${esc(o.customer_name || 'Walk-in')}</strong>
            <span class="muted small">${o.phone ? ` · Mobile: ${esc(o.phone)}` : ''} · <span class="mono">ID: ${esc(String(o.id || '').slice(0, 8))}</span> · ${esc(formatIstDateTime(o.created_at))}</span>
          </div>
          <div class="actions">
            ${renderPaymentPill(o)}
            ${renderPrintStatusPill(o)}
          </div>
        </div>
        <div class="muted small file-name-wrap" style="margin-top:6px">
          ${files.map(f => esc(f.name)).join(', ')} · ₹${due.toFixed(2)} · Physical printer: ${esc(o.physical_print_printer || o.print_printer || 'Not selected')} · ${attempts}${o.print_job_id ? ` · Job ${esc(String(o.print_job_id).slice(0, 8))}` : ''}
        </div>
        ${waitReason ? `<div class="notice">${esc(waitReason)}</div>` : ''}
        ${o.pdf_error ? `<div class="notice">PDF: ${esc(o.pdf_error)}</div>` : ''}
        ${o.physical_print_error ? `<div class="notice">Physical print: ${esc(o.physical_print_error)}</div>` : ''}
        ${!o.pdf_status && !o.physical_print_status && o.print_error ? `<div class="notice">${esc(o.print_error)}</div>` : ''}
        <div class="actions" style="margin-top:10px">
          ${renderOrderQueueActions(o)}
          ${o.pdf_status === 'printing' ? `<span class="muted small">Saving PDF…</span>` : ''}
          ${o.physical_print_status === 'printing' ? `<span class="muted small">Printing on ${esc(o.physical_print_printer || 'selected printer')}…</span>` : ''}
          ${!o.pdf_status && !o.physical_print_status && ps === 'printing' ? `<span class="muted small">${o.print_mode === 'save_as_pdf' ? 'Saving PDF' : `Printing on ${esc(o.print_printer || 'printer')}`}…</span>` : ''}
        </div>
      </div>`;
  }).join('');
}
function renderAnalyticsDashboard(list) {
  const sourceOrders = getAnalyticsSourceOrders(list);
  const now = new Date();
  const todayStats = computeDashboardAnalytics(sourceOrders, { filter: "today", now });
  const weekStats = computeDashboardAnalytics(sourceOrders, { filter: "week", now });
  const monthStats = computeDashboardAnalytics(sourceOrders, { filter: "month", now });
  const yearStats = computeDashboardAnalytics(sourceOrders, { filter: "year", now });
  const allQueueStats = computeDashboardAnalytics(sourceOrders, { filter: "all", now });
  const activeStats = computeDashboardAnalytics(sourceOrders, {
    filter: finFilter,
    customStart: finCustomFrom,
    customEnd: finCustomTo,
    now
  });
  const bi = computeBusinessIntelligence(sourceOrders, activeStats);
  const series = buildChartSeries(sourceOrders, {
    filter: finFilter,
    customStart: finCustomFrom,
    customEnd: finCustomTo,
    now
  });

  $("analyticsRangeLabel").textContent = `${activeStats.range.label} · Timezone: Asia/Kolkata (IST)`;
  $("printReportTitle").textContent = `${myShop?.shop_name || "FastPrint"} — Financial Report (${activeStats.range.label})`;
  $("printReportMeta").textContent = `Generated ${formatIstDateTime(now)} · Asia/Kolkata (IST)`;

  const fmtSplit = s => `UPI ₹${s.upiCollected.toFixed(0)} · Cash ₹${s.cashCollected.toFixed(0)}${s.razorpayCollected > 0 ? ` · Razorpay ₹${s.razorpayCollected.toFixed(0)}` : ""}`;

  const KPI_ICONS = {
    orders: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"/><line x1="3" y1="6" x2="21" y2="6"/><path d="M16 10a4 4 0 0 1-8 0"/></svg>`,
    pending: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>`,
    completed: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>`,
    rupee: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h12"/><path d="M6 8h12"/><path d="m6 13 8.5 8"/><path d="M6 13h3a4 4 0 0 0 0-8"/></svg>`,
    printer: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>`,
    sub: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/></svg>`
  };

  const renderKpiCard = ({ tone, label, value, sub, icon, statusValue = false }) => `
    <div class="kpi ${tone}">
      <div>
        <div class="kpi-title-row">
          ${icon}
          <div class="kpi-label">${label}</div>
        </div>
        <div class="kpi-val${statusValue ? " kpi-val-status" : " num"}">${value}</div>
      </div>
      <div class="kpi-sub">${sub}</div>
    </div>`;

  const todayBi = computeBusinessIntelligence(sourceOrders, todayStats);
  const connState = myShop ? getAgentConnectionState(myShop) : { connected: false, printerStatus: "agent_offline", label: "Not Connected" };
  const printerTarget = !myShop
    ? "Start Print Agent"
    : myShop.printer === SAVE_AS_PDF_PRINTER
      ? "Local saved PDFs"
      : (myShop.printer || (myShop.default_printer ? `${myShop.default_printer} (Default)` : "No printer selected"));
  const printerSub = !myShop
    ? "Loading printer telemetry…"
    : `Live · ${esc(printerTarget)}`;

  const subActive = myShop ? isShopActive(myShop) : false;
  const subExpDate = toDate(myShop?.plan_expires_at);
  const subDaysLeft = subActive && subExpDate ? Math.max(0, Math.ceil((subExpDate.getTime() - Date.now()) / 86400000)) : 0;
  const subSpec = PLANS[myShop?.plan] || null;
  const subPlanName = myShop?.plan === "trial"
    ? "Free Trial"
    : (subSpec ? `${subSpec.label} (₹${subSpec.price})` : "No Plan");
  const subStatusVal = !myShop
    ? "—"
    : subActive
      ? (myShop.plan === "trial" ? `Trial · ${subDaysLeft}d` : `Active · ${subDaysLeft}d`)
      : (myShop.account_status === "suspended" ? "Suspended" : "Expired");
  const subExpShort = subExpDate ? formatIstDateTime(subExpDate).split(",")[0] : "";
  const subSub = !myShop
    ? "Loading plan…"
    : `Live · ${esc(subPlanName)}${subExpShort ? ` · Exp ${esc(subExpShort)}` : ""}`;

  const periodFilterNote = finFilter !== "today"
    ? `${todayStats.paidOrdersInRange} paid today · Filter: ${activeStats.totalOrders}`
    : `${todayStats.paidOrdersInRange} paid · ${todayStats.totalPrintedPages} pg printed`;
  const periodIncomeNote = finFilter !== "today"
    ? `Period: ₹${activeStats.totalCollectedIncome.toFixed(2)} (${fmtSplit(activeStats)})`
    : fmtSplit(todayStats);
  const olderQueueJobs = finFilter === "today" ? Math.max(0, allQueueStats.eligiblePendingJobs - activeStats.eligiblePendingJobs) : 0;
  const pendingJobsDetail = activeStats.eligiblePendingJobs > 0
    ? `${activeStats.eligiblePendingPdfJobs} PDF · ${activeStats.eligiblePendingPhysicalJobs} Physical`
    : "0 eligible jobs";
  const pendingSub = `${pendingJobsDetail} · ${activeStats.unpaidOrdersCount} unpaid${olderQueueJobs > 0 ? ` · +${olderQueueJobs} older queued` : ""}`;
  const completedSub = `${activeStats.physicalTotalPages} pg (${activeStats.physicalBwPages} B&amp;W · ${activeStats.physicalColorPages} Color)${activeStats.completedPdfOnlyOrders ? ` · ${activeStats.completedPdfOnlyOrders} PDF-only` : ""}`;

  $("analyticsKpis").innerHTML = [
    renderKpiCard({
      tone: "kpi-blue",
      label: "Today's Orders",
      value: String(todayStats.totalOrders),
      sub: periodFilterNote,
      icon: KPI_ICONS.orders
    }),
    renderKpiCard({
      tone: "kpi-orange",
      label: "Pending Print Jobs",
      value: String(activeStats.eligiblePendingJobs),
      sub: pendingSub,
      icon: KPI_ICONS.pending
    }),
    renderKpiCard({
      tone: "kpi-green",
      label: "Completed Prints",
      value: String(activeStats.physicalCompletedOrders),
      sub: completedSub,
      icon: KPI_ICONS.completed
    }),
    renderKpiCard({
      tone: "kpi-green",
      label: "Today's Income",
      value: `₹${todayStats.totalCollectedIncome.toFixed(2)}`,
      sub: periodIncomeNote,
      icon: KPI_ICONS.rupee
    }),
    renderKpiCard({
      tone: "kpi-green",
      label: "Weekly Income",
      value: `₹${weekStats.totalCollectedIncome.toFixed(2)}`,
      sub: `${fmtSplit(weekStats)}`,
      icon: KPI_ICONS.rupee
    }),
    renderKpiCard({
      tone: "kpi-green",
      label: "Monthly Income",
      value: `₹${monthStats.totalCollectedIncome.toFixed(2)}`,
      sub: `${fmtSplit(monthStats)}`,
      icon: KPI_ICONS.rupee
    }),
    renderKpiCard({
      tone: "kpi-green",
      label: "Yearly Income",
      value: `₹${yearStats.totalCollectedIncome.toFixed(2)}`,
      sub: `Verified (${yearStats.range.label})`,
      icon: KPI_ICONS.rupee
    }),
    renderKpiCard({
      tone: "kpi-orange",
      label: "Printer Status",
      value: esc(connState.label),
      sub: printerSub,
      icon: KPI_ICONS.printer,
      statusValue: true
    }),
    renderKpiCard({
      tone: "kpi-purple",
      label: "Subscription &amp; Expiry",
      value: esc(subStatusVal),
      sub: subSub,
      icon: KPI_ICONS.sub,
      statusValue: true
    })
  ].join("");

  if ($("biRevenueChart")) {
    const chartSeries = finFilter === "year" ? series.monthlyIncome : finFilter === "month" ? series.weeklyIncome : series.dailyIncome;
    if ($("biChartLabel")) $("biChartLabel").textContent = finFilter === "year" ? "Monthly" : finFilter === "month" ? "Weekly" : "Daily";
    $("biRevenueChart").innerHTML = renderBarChartSvg(chartSeries, { emptyLabel: "No verified revenue recorded yet" });
  }

  if ($("biInsightsBox")) {
    $("biInsightsBox").innerHTML = `
      <h3 style="margin:0 0 8px">Business Intelligence</h3>
      <div class="breakdown-row"><span>Average Order Value (AOV)</span><strong class="num">₹${bi.averageOrderValue.toFixed(2)}</strong></div>
      <div class="breakdown-row"><span>Most Ordered Print Type</span><strong>${esc(bi.mostOrderedType)}${bi.mostOrderedTypeCount ? ` (${bi.mostOrderedTypePct}%)` : ""}</strong></div>
      <div class="breakdown-row"><span>Printer Utilization</span><strong class="num">${bi.printerUtilizationPct}% (${activeStats.physicalCompletedOrders}/${bi.totalTransactions})</strong></div>
      <div class="breakdown-row"><span>Unpaid &amp; Failed / Refunds</span><strong class="num">Unpaid ₹${activeStats.pendingPayments.toFixed(0)} · Failed/Ref ₹${(activeStats.failedPayments + activeStats.refundedTotal).toFixed(2)}</strong></div>
      <div style="margin-top:10px">
        <div class="row small"><span>Payment Method Split</span><span class="num">UPI ${bi.paymentMix.upiPct}% · Cash ${bi.paymentMix.cashPct}%</span></div>
        <div class="bar-track"><div class="bar-fill" style="width:${bi.paymentMix.upiPct}%"></div></div>
      </div>
      <div style="margin-top:8px">
        <div class="row small"><span>B&amp;W vs Color Pages</span><span class="num">B&amp;W ${series.pageComparison.bwPct}% (${series.pageComparison.bwPages}) · Color ${series.pageComparison.colorPct}% (${series.pageComparison.colorPages})</span></div>
        <div class="bar-track"><div class="bar-fill" style="width:${series.pageComparison.bwPct}%"></div></div>
      </div>`;
  }

  if ($("finLedgerWrap")) {
    const q = finSearchText.trim().toLowerCase();
    const ledger = activeStats.ordersInRange
      .slice()
      .sort((a, b) => (toDate(b.created_at)?.getTime() || 0) - (toDate(a.created_at)?.getTime() || 0))
      .filter(o => {
        if (!q) return true;
        const hay = `${o.id || ""} ${o.token || ""} ${o.customer_name || ""} ${o.payment_ref || ""}`.toLowerCase();
        return hay.includes(q);
      })
      .slice(0, 25);

    $("finLedgerWrap").innerHTML = ledger.length
      ? `<div class="table-wrap"><table>
          <thead><tr><th>Token / ID</th><th>Created (IST)</th><th>Customer</th><th>Method</th><th>Payment Status</th><th>Paid At</th><th>Due / Collected</th></tr></thead>
          <tbody>${ledger.map(o => {
            const st = getEffectivePaymentStatus(o);
            const col = st === "paid" ? Number(o.collected_amount || 0) : getOrderDueAmount(o);
            const meth = getEffectivePaymentMethod(o) === "razorpay" ? "Razorpay" : (o.payment || "UPI");
            return `<tr>
              <td><strong>#${esc(o.token)}</strong> <span class="mono muted">${esc(String(o.id || "").slice(0, 8))}</span></td>
              <td>${esc(formatIstDateTime(o.created_at))}</td>
              <td>${esc(o.customer_name || "Walk-in")}</td>
              <td>${esc(meth)}</td>
              <td>${renderPaymentPill(o)}</td>
              <td>${o.paid_at ? esc(formatIstDateTime(o.paid_at)) : "—"}</td>
              <td class="num"><strong>₹${col.toFixed(2)}</strong>${st === "paid" ? "" : ` <span class="muted small">(${esc(st)})</span>`}</td>
            </tr>`;
          }).join("")}</tbody>
        </table></div>`
      : `<p class="muted small" style="margin:4px 0 0">No transactions match the current period or search.</p>`;
  }
}

function exportCsvReport() {
  const periodMap = { today: "daily", yesterday: "yesterday", week: "weekly", month: "monthly", year: "yearly", custom: "custom" };
  const report = buildReportData(getAnalyticsSourceOrders(allOrders), {
    period: periodMap[finFilter] || "daily",
    customStart: finCustomFrom,
    customEnd: finCustomTo
  });
  const csv = generateReportCsv(report, myShop?.shop_name || "FastPrint Shop");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const stamp = report.analytics.range.startDateKey || toIstParts(new Date()).dateKey;
  triggerDownloadBlob(blob, `fastprint-report-${stamp}.csv`);
  toast("CSV report downloaded");
}

function openDemoMode(tab = "customer") {
  demoTab = ["customer", "owner", "security"].includes(tab) ? tab : "customer";
  showView("demoView");
  document.querySelectorAll("#demoTabs button[data-demo-tab]").forEach(btn => {
    const active = btn.dataset.demoTab === demoTab;
    btn.classList.toggle("ghost", !active);
  });
  renderDemoMode();
}

function renderDemoMode() {
  const wrap = $("demoContent");
  if (!wrap) return;
  const snap = buildDemoSnapshot(demoConfig);
  if (demoTab === "customer") {
    wrap.innerHTML = `
      <div class="grid-2" style="margin-top:0">
        <div class="card" style="margin:0">
          <div class="row">
            <div><h3 style="margin:0">${esc(DEMO_SHOP.shop_name)}</h3><p class="muted small" style="margin:2px 0 0">${esc(DEMO_SHOP.address)}, ${esc(DEMO_SHOP.city)}</p></div>
            <span class="pill ok">Demo Shop Active</span>
          </div>
          <p class="muted small" style="margin:8px 0">Generated Shop QR: <span class="mono">${esc(snap.qrUrl)}</span></p>
          <div class="grid">
            <label>Pages <input type="number" min="1" max="200" value="${demoConfig.pages}" data-demo-field="pages"></label>
            <label>Copies <input type="number" min="1" max="20" value="${demoConfig.copies}" data-demo-field="copies"></label>
            <label>Color <select data-demo-field="color"><option value="B&W" ${demoConfig.color === "B&W" ? "selected" : ""}>B&amp;W</option><option value="Color" ${demoConfig.color === "Color" ? "selected" : ""}>Color</option></select></label>
            <label>Sides <select data-demo-field="sides"><option value="Single" ${demoConfig.sides === "Single" ? "selected" : ""}>Single-sided</option><option value="Double" ${demoConfig.sides === "Double" ? "selected" : ""}>Double-sided (2 pg/sheet)</option></select></label>
            <label>Binding <select data-demo-field="binding"><option value="None" ${demoConfig.binding === "None" ? "selected" : ""}>None</option><option value="Spiral" ${demoConfig.binding === "Spiral" ? "selected" : ""}>Spiral (₹30)</option><option value="Staple" ${demoConfig.binding === "Staple" ? "selected" : ""}>Staple (₹2)</option></select></label>
            <label>Payment <select data-demo-field="payMethod"><option value="UPI" ${demoConfig.payMethod === "UPI" ? "selected" : ""}>UPI QR Payment</option><option value="Cash" ${demoConfig.payMethod === "Cash" ? "selected" : ""}>Cash at Counter</option></select></label>
          </div>
          <div class="breakdown-box" style="margin-top:12px">
            <div class="row"><span>Total Sheet Cost (${snap.pricing.physicalSheetsPerCopy} sheet/copy × ${snap.pricing.copies})</span><strong class="price num">₹${snap.pricing.total.toFixed(2)}</strong></div>
          </div>
        </div>
        <div class="card" style="margin:0">
          <h3 style="margin-top:0">${demoConfig.payMethod === "UPI" ? "Live Scannable UPI QR Demo" : "Cash at Counter Demo"}</h3>
          ${demoConfig.payMethod === "UPI"
            ? `<div style="display:flex;gap:14px;flex-wrap:wrap;align-items:center">
                <div id="demoQrBox" class="qr"></div>
                <div style="flex:1;min-width:180px">
                  <div class="kpi-label">Demo Payee UPI</div>
                  <div class="mono" style="color:var(--accent)">${esc(DEMO_SHOP.upi)}</div>
                  <div class="muted small" style="margin-top:6px">Exact amount encoded: <strong>₹${snap.pricing.total.toFixed(2)}</strong></div>
                  <div class="pill warn" style="margin-top:8px">UPI — Awaiting owner confirmation</div>
                </div>
              </div>`
            : `<p class="muted">When Cash at Counter is chosen, FastPrint intentionally hides the UPI QR code and marks payment status <strong>Cash — Pending collection</strong> until collected by the shop owner.</p>`}
        </div>
      </div>`;
    if (demoConfig.payMethod === "UPI" && $("demoQrBox")) {
      renderQrSvg($("demoQrBox"), snap.upiUri, 5, 4);
    }
    return;
  }
  if (demoTab === "owner") {
    wrap.innerHTML = `
      <div class="filter-pills" style="margin-top:0;margin-bottom:10px">
        ${[["today", "Today"], ["week", "This Week"], ["month", "This Month"]].map(([k, lbl]) =>
          `<button class="filter-pill ${demoConfig.filter === k ? "active" : ""}" type="button" data-demo-filter="${k}">${lbl}</button>`
        ).join("")}
      </div>
      <div class="kpi-grid" style="margin-top:0">
        <div class="kpi income"><div class="kpi-label">Verified Revenue (${esc(snap.analytics.range.label)})</div><div class="kpi-val num">₹${snap.analytics.totalCollectedIncome.toFixed(2)}</div><div class="kpi-sub">Excludes ₹${snap.analytics.pendingPayments.toFixed(0)} pending</div></div>
        <div class="kpi"><div class="kpi-label">Average Order Value</div><div class="kpi-val num">₹${snap.bi.averageOrderValue.toFixed(2)}</div><div class="kpi-sub">${snap.bi.successfulPaymentsCount} verified transactions</div></div>
        <div class="kpi"><div class="kpi-label">Most Ordered Type</div><div class="kpi-val" style="font-size:1rem">${esc(snap.bi.mostOrderedType)}</div><div class="kpi-sub">${snap.bi.printerUtilizationPct}% printer utilization</div></div>
        <div class="kpi"><div class="kpi-label">Print Queue Demo State</div><div class="kpi-val" style="font-size:1rem">${esc(demoConfig.simStatus.toUpperCase())}</div><div class="kpi-sub"><button class="btn sm ghost" style="margin-top:4px" type="button" id="demoCyclePrintBtn">Advance Demo Queue</button></div></div>
      </div>
      <div class="bi-box" style="margin-top:12px">
        <h3 style="margin:0 0 6px">Sample Revenue Trend (Demo Data)</h3>
        ${renderBarChartSvg(snap.series.dailyIncome)}
      </div>
      <div class="table-wrap" style="margin-top:12px"><table>
        <thead><tr><th>Token</th><th>Customer</th><th>Payment</th><th>Pay Status</th><th>Print Status</th><th>Amount</th></tr></thead>
        <tbody>${snap.sampleRows.map(r => `<tr><td><strong>#${esc(r.token)}</strong></td><td>${esc(r.customer)}</td><td>${esc(r.payment)}</td><td>${esc(r.payStatus)}</td><td>${esc(r.printStatus)}</td><td class="num">₹${r.amount.toFixed(2)}</td></tr>`).join("")}</tbody>
      </table></div>`;
    return;
  }
  wrap.innerHTML = `
    <div class="showcase-grid" style="margin-top:0">
      <div class="showcase-item"><h3>1. Server Price Validation</h3><p>Firestore Security Rules recalculate every order item using the shop's public rates before accepting an order write, blocking client price tampering.</p></div>
      <div class="showcase-item"><h3>2. Verified Payment Guarantee</h3><p>Customer UPI QR scans stay <code>pending</code> until confirmed by the shop owner. Owner Razorpay subscriptions require HMAC-SHA256 verification plus live Razorpay API status lookup (<code>captured</code>).</p></div>
      <div class="showcase-item"><h3>3. Zero Public Document Exposure</h3><p>Files upload into private Supabase bucket <code>print-files</code> (20 MB limit) via short-lived signed URLs and are deleted automatically after confirmed physical printing.</p></div>
    </div>`;
}

function openAdminView() {
  if (!isPlatformAdmin) {
    toast("Access denied: Platform Admin privileges required.");
    return;
  }
  showView("adminView");
  if ($("adminSummaryGrid")) {
    $("adminSummaryGrid").innerHTML = `
      <div class="showcase-item"><h3>Architecture Mode</h3><p>Multi-tenant UID isolation active across <code>shops/{shopId}</code>, <code>public_shops/{shopId}</code>, and <code>orders/{orderId}</code>.</p></div>
      <div class="showcase-item"><h3>SaaS Subscription Tiers</h3><p>Weekly ₹49 (7d) · Monthly ₹149 (28d) · Yearly ₹999 (365d) enforced via server Edge Function <code>razorpay-payment</code>.</p></div>
      <div class="showcase-item"><h3>Storage &amp; Free-Tier Guard</h3><p>Private Supabase bucket <code>print-files</code> with 20 MB per-file limit, signed URLs, and post-print file deletion.</p></div>
      <div class="showcase-item"><h3>Security Posture</h3><p>Owner-scoped reads/writes enforced by Firestore Rules; cross-shop reads, client subscription edits, and unverified paid flags blocked.</p></div>`;
  }
}

function renderFilteredOrders() {
  const q = orderSearchText.trim().toLowerCase();
  const filtered = allOrders.filter(o => {
    const ps = getEffectivePrintStatus(o);
    const paySt = getEffectivePaymentStatus(o);
    if (orderPrintFilter !== "all" && ps !== orderPrintFilter) return false;
    if (orderPaymentFilter !== "all" && paySt !== orderPaymentFilter) return false;
    if (orderMethodFilter !== "all" && getEffectivePaymentMethod(o) !== orderMethodFilter && o.payment !== orderMethodFilter) return false;
    if (q) {
      const filesText = (Array.isArray(o.files) ? o.files : []).map(f => f.name || "").join(" ");
      const hay = `${o.token || ""} ${o.id || ""} ${o.customer_name || ""} ${o.phone || ""} ${filesText}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  $("ordersCountLabel").textContent = allOrders.length
    ? `Showing ${filtered.length} of ${allOrders.length} loaded orders`
    : "No orders received yet";

  const hasMore = allOrders.length >= ordersPageLimit;
  $("ordersPaginationRow").classList.toggle("hidden", !allOrders.length || !hasMore);
  $("ordersLimitNote").textContent = hasMore ? `Loaded latest ${allOrders.length} orders` : "";

  if (!filtered.length) {
    $("ordersQueue").innerHTML = `<div class="empty-state">${allOrders.length ? "No orders match the current search/filters." : "No customer orders yet. Share your shop QR code to start receiving orders."}</div>`;
    return;
  }

  $("ordersQueue").innerHTML = filtered.map(o => {
    const timeStr = formatIstDateTime(o.created_at);
    const files = Array.isArray(o.files) ? o.files : [];
    const filesHtml = files.length
      ? files.map((f, fIdx) => {
          const copies = Number(f.copies || 1);
          const color = f.color === "Color" ? "Color" : "B&W";
          const sides = f.sides === "Double" ? "Double-sided" : "Single-sided";
          const paper = f.paper || "A4";
          const orientation = f.orientation || "Portrait";
          const pageRange = f.pages ? f.pages : `All (${Number(f.page_count || f.billable_pages || 1)} pg)`;
          const extras = [
            f.binding && f.binding !== "None" ? `<span class="spec-chip"><span>Binding:</span> ${esc(f.binding)}</span>` : "",
            f.urgency === "Express" ? `<span class="spec-chip"><span>Urgency:</span> Express</span>` : ""
          ].join("");
          return `
          <div class="instr">
            <div class="row" style="align-items:flex-start">
              <div style="flex:1;min-width:0">
                <strong class="file-name-wrap">${esc(f.name)}</strong> <span class="muted num">· ₹${Number(f.price || 0).toFixed(2)}</span>
                <div class="spec-grid">
                  <span class="spec-chip"><span>Copies:</span> ${copies}</span>
                  <span class="spec-chip"><span>Colour:</span> ${esc(color)}</span>
                  <span class="spec-chip"><span>Sides:</span> ${esc(sides)}</span>
                  <span class="spec-chip"><span>Paper:</span> ${esc(paper)}</span>
                  <span class="spec-chip"><span>Orientation:</span> ${esc(orientation)}</span>
                  <span class="spec-chip"><span>Pages:</span> ${esc(pageRange)}</span>
                  ${extras}
                </div>
                ${f.pdf_generated && f.output_pdf_name ? `<div class="muted small" style="margin-top:4px">PDF saved: <code>${esc(f.output_pdf_name)}</code></div>` : ""}
              </div>
              <div class="actions">
                ${f.pdf_generated
                  ? `<button class="btn sm" type="button" data-action="open-pdf" data-id="${esc(o.id)}" data-idx="${fIdx}">Open / Save PDF</button>`
                  : ""}
                ${f.path && !f.deleted
                  ? `<button class="btn sm ghost" type="button" data-action="view-file" data-id="${esc(o.id)}" data-path="${esc(f.path)}">View File</button>`
                  : `<span class="pill ${o.file_deleted_reason === "printed" || o.printed ? "ok" : ""}">${esc(o.file_deleted_reason === "printed" || o.printed ? (o.pdf_generated ? "PDF saved · Upload cleaned" : "File deleted after successful printing") : "File deleted")}</span>`}
              </div>
            </div>
          </div>`;
        }).join("")
      : `<p class="muted small">Files deleted.</p>`;

    const warnHtml = [
      o.print_error
        ? `<div class="notice row"><span>Print notice: ${esc(o.print_error)}</span></div>`
        : "",
      o.price_mismatch ? `<div class="notice">Verified print total: ₹${Number(o.verified_total || 0).toFixed(2)} (client estimated ₹${Number(o.total || 0).toFixed(2)})</div>` : ""
    ].join("");

    const due = getOrderDueAmount(o);
    const payMethodLabel = getEffectivePaymentMethod(o) === "razorpay" ? "Razorpay" : (o.payment || "UPI");
    return `
      <div class="file" data-order-card="${esc(o.id)}">
        <div class="row">
          <div class="actions">
            <span class="token" style="font-size:1.25rem">#${esc(o.token)}</span>
            <strong>${esc(o.customer_name || "Customer")}</strong>
            ${o.phone ? `<span class="pill" title="Customer Mobile Number">Mobile: ${esc(o.phone)}</span>` : `<span class="muted small">No mobile provided</span>`}
            <span class="muted small"><span class="mono">ID: ${esc(String(o.id || "").slice(0, 8))}</span> · ${esc(timeStr)}</span>
          </div>
          <div class="actions">
            <span class="pill">${esc(payMethodLabel)}</span>
            ${renderPaymentPill(o)}
            ${renderPrintStatusPill(o)}
            <span class="pill ${o.status === "Ready" || o.status === "Collected" ? "ok" : ""}">${esc(o.status)}</span>
          </div>
        </div>
        ${warnHtml}
        <div class="muted small" style="margin-top:6px">Selected printer: ${esc(o.print_printer || myShop?.printer || "Not selected")}</div>
        ${filesHtml}
        <div class="row" style="margin-top:10px;padding-top:8px;border-top:1px dashed var(--border)">
          <span class="price" style="font-size:1.12rem">Total: ₹${due.toFixed(2)}</span>
          <div class="actions">
            ${renderOrderQueueActions(o)}
            ${NEXT_STATUS[o.status]
              ? `<button class="btn sm ghost" type="button" data-action="advance" data-id="${esc(o.id)}">Mark ${esc(NEXT_STATUS[o.status])}</button>`
              : `<span class="pill ok">Collected</span>`}
          </div>
        </div>
      </div>`;
  }).join("");
}

function renderOrders(list) {
  allOrders = Array.isArray(list) ? list : [];
  for (const o of allOrders) {
    if (!pendingPrintNowIds.has(o.id)) continue;
    const ps = getEffectivePrintStatus(o);
    if (o.printed || ["printing", "completed", "failed", "cancelled"].includes(ps)) {
      pendingPrintNowIds.delete(o.id);
    }
  }

  // Privacy backup cleanup: remove unpurged files only on completed orders older than 24 hours
  allOrders
    .filter(o => !o.files_deleted && canSafelyDeleteOrderFiles(o) && Array.isArray(o.files) && o.files.some(f => f.path && !f.deleted))
    .filter(o => {
      const created = toDate(o.created_at);
      return created && Date.now() - created.getTime() > 24 * 3600 * 1000;
    })
    .forEach(o => purgeFiles(o).catch(() => {}));

  syncDashboardAndQueue();
  renderFilteredOrders();
}

function renderCustomerRates(r) {
  if (!r) { $("cRates").innerHTML = ""; return; }
  const hasDouble = hasExplicitDoubleRates(r);
  $("cRates").innerHTML = [
    `<span class="pill">B&amp;W Single ₹${Number(r.bw ?? 0)}/pg</span>`,
    hasDouble
      ? `<span class="pill">B&amp;W Double ₹${Number(r.bw_double ?? 0)}/sheet</span>`
      : `<span class="pill">B&amp;W Double 15% off/pg</span>`,
    `<span class="pill">Color Single ₹${Number(r.color ?? 0)}/pg</span>`,
    hasDouble
      ? `<span class="pill">Color Double ₹${Number(r.color_double ?? 0)}/sheet</span>`
      : `<span class="pill">Color Double 15% off/pg</span>`,
    `<span class="pill">Spiral ₹${Number(r.spiral ?? 0)}</span>`,
    `<span class="pill">Staple ₹${Number(r.staple ?? 0)}</span>`,
    `<span class="pill">Express +₹${Number(r.express ?? 0)}</span>`
  ].join("");
}

async function fetchPublicShopDoc(shopId) {
  const shopRef = doc(db, "public_shops", shopId);
  try {
    return await withTimeout(
      getDoc(shopRef),
      15000,
      "Cloud Firestore database is temporarily unreachable."
    );
  } catch (firstErr) {
    const code = firstErr?.code || "";
    const msg = String(firstErr?.message || "");
    const isTransient =
      code === "unavailable" ||
      code === "deadline-exceeded" ||
      /offline|timed out|Failed to get document|temporarily unreachable/i.test(msg);
    if (!isTransient) throw firstErr;
    return await withTimeout(
      getDocFromServer(shopRef),
      15000,
      "Cloud Firestore database is temporarily unreachable."
    );
  }
}

// ---------- Customer Ordering ----------
async function openCustomer(shopId) {
  stopOwnerListeners();
  showView("customer");
  $("fileErr").textContent = "";
  $("cErr").textContent = "";
  $("cRates").innerHTML = "";
  $("tokenCard").classList.add("hidden");
  $("cActivePill").classList.add("hidden");

  $("cShopName").textContent = "Loading shop…";
  $("cShopInfo").textContent = "Fetching shop details…";

  try {
    const snap = await fetchPublicShopDoc(shopId);
    if (!snap.exists()) {
      $("cShopName").textContent = "Shop not found";
      $("cShopInfo").textContent = "Please scan a valid FastPrint shop QR code.";
      $("uploadCard").classList.add("hidden");
      $("checkoutCard").classList.add("hidden");
      return;
    }
    const data = snap.data() || {};
    cartShop = {
      id: snap.id,
      ...data,
      rates: data.rates && typeof data.rates === "object" ? data.rates : { ...DEFAULT_RATES }
    };
    $("cShopName").textContent = cartShop.shop_name || "FastPrint Shop";

    if (!isShopActive(cartShop)) {
      $("cShopInfo").textContent = "This shop is not accepting online orders right now.";
      $("fileInput").disabled = true;
      $("uploadCard").classList.add("hidden");
      $("checkoutCard").classList.add("hidden");
      return;
    }

    $("cActivePill").classList.remove("hidden");
    const infoParts = [
      [cartShop.address, cartShop.city].filter(Boolean).join(", "),
      cartShop.phone ? `Phone: ${cartShop.phone}` : ""
    ].filter(Boolean);
    $("cShopInfo").textContent = infoParts.join(" · ") || "Upload documents below to place your print order.";
    renderCustomerRates(cartShop.rates);
    $("fileInput").disabled = false;
    $("uploadCard").classList.remove("hidden");
    renderCart();
    restoreTrackedCustomerOrder(cartShop.id);
  } catch (err) {
    $("cShopName").textContent = "Could not load shop";
    $("cShopInfo").textContent = serviceErrorMessage(err, "Firestore");
    $("uploadCard").classList.add("hidden");
    $("checkoutCard").classList.add("hidden");
  }
}

function getExtension(name) {
  const m = String(name || "").toLowerCase().match(/\.([a-z0-9]+)$/);
  return m ? m[1] : "";
}

function resolveMimeType(file) {
  const ext = getExtension(file.name);
  if (MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
  return null;
}

async function detectPageCount(file, ext) {
  if (ext === "jpg" || ext === "jpeg" || ext === "png") return { pageCount: 1, estimated: false };
  if (ext === "pdf") {
    try {
      const buf = await file.arrayBuffer();
      if (window.PDFLib && window.PDFLib.PDFDocument) {
        const pdfDoc = await window.PDFLib.PDFDocument.load(buf, { ignoreEncryption: true });
        const count = pdfDoc.getPageCount();
        if (count >= 1) return { pageCount: Math.min(count, 5000), estimated: false };
      }
      const text = new TextDecoder("latin1").decode(buf);
      const matches = text.match(/\/Type\s*\/Page\b(?!s)/g);
      if (matches && matches.length > 0) return { pageCount: Math.min(matches.length, 5000), estimated: false };
    } catch {
      // Fallback below
    }
    return { pageCount: Math.max(1, Math.min(5000, Math.round(file.size / 60000))), estimated: true };
  }
  return { pageCount: Math.max(1, Math.min(5000, Math.round(file.size / 40000))), estimated: true };
}

async function addFilesToCart(fileList) {
  $("fileErr").textContent = "";
  const incoming = [...fileList];
  for (const file of incoming) {
    if (cart.length >= MAX_FILES) {
      $("fileErr").textContent = `Maximum ${MAX_FILES} files per order.`;
      break;
    }
    const ext = getExtension(file.name);
    const mime = resolveMimeType(file);
    if (!mime) {
      $("fileErr").textContent = `${file.name}: unsupported type. Allowed: PDF, DOC, DOCX, JPG, PNG.`;
      continue;
    }
    if (file.size <= 0) {
      $("fileErr").textContent = `${file.name} is empty.`;
      continue;
    }
    if (file.size > MAX_FILE_BYTES) {
      $("fileErr").textContent = `${file.name} exceeds 20 MB limit.`;
      continue;
    }
    const { pageCount, estimated } = await detectPageCount(file, ext);
    cart.push({
      id: ++fileSeq,
      file,
      contentType: mime,
      pageCount,
      estimated,
      copies: 1,
      color: "B&W",
      sides: "Single",
      paper: "A4",
      orientation: "Portrait",
      pages: "",
      binding: "None",
      urgency: "Normal"
    });
  }
  renderCart();
}

const pageCountFor = f => parsePageRangeStrict(f.pages, f.pageCount).billablePages;

function itemBreakdownFor(f, rates) {
  const billablePages = pageCountFor(f);
  return calculateFilePricing(
    {
      billablePages,
      color: f.color,
      sides: f.sides,
      copies: f.copies,
      binding: f.binding,
      urgency: f.urgency
    },
    rates
  );
}

const summaryText = f =>
  `${f.copies} ${f.copies > 1 ? "copies" : "copy"} | ${f.color} | ${f.sides}-sided | ${f.paper} | ${f.orientation} | Pages ${f.pages.trim() || "All"}${f.binding !== "None" ? " | " + f.binding + " bind" : ""}${f.urgency === "Express" ? " | EXPRESS" : ""}`;

function updateCustomerPaymentSelectionUi(busy = false) {
  const payment = document.querySelector("input[name=pay]:checked")?.value === "Cash" ? "Cash" : "UPI";
  const hintEl = $("paySelectionHint");
  if (hintEl) {
    hintEl.textContent = payment === "UPI"
      ? "A scannable UPI QR will appear immediately after you submit your order."
      : "Pay cash at the counter when collecting your printed documents.";
  }
  if (!busy && $("submitBtn")) {
    $("submitBtn").textContent = "Submit Order";
  }
}

function validateCustomerNameField({ showEmptyError = false, applyTrimmed = false } = {}) {
  const input = $("cName");
  const errEl = $("cNameErr");
  if (!input) return { valid: false, normalized: "", error: CUSTOMER_NAME_ERROR_MESSAGE };
  const raw = String(input.value ?? "");
  const check = validateCustomerName(raw);
  const shouldShowError = !check.valid && (showEmptyError || cNameTouched);
  if (errEl) errEl.textContent = shouldShowError ? (check.error || CUSTOMER_NAME_ERROR_MESSAGE) : "";
  input.classList.toggle("input-invalid", shouldShowError);
  input.setAttribute("aria-invalid", shouldShowError ? "true" : "false");
  if (check.valid && applyTrimmed && input.value !== check.normalized) {
    input.value = check.normalized;
  }
  return check;
}

function validateCustomerPhoneField({ showEmptyError = false, applyNormalized = false } = {}) {
  const input = $("cPhone");
  const errEl = $("cPhoneErr");
  if (!input) return { valid: true, normalized: null, error: "" };
  const raw = String(input.value ?? "");
  const trimmed = raw.trim();
  const check = normalizeIndianMobile(raw);
  const shouldShowError = trimmed.length > 0 && !check.valid && (showEmptyError || cPhoneTouched);
  if (errEl) errEl.textContent = shouldShowError ? (check.error || MOBILE_ERROR_MESSAGE) : "";
  input.classList.toggle("input-invalid", shouldShowError);
  input.setAttribute("aria-invalid", shouldShowError ? "true" : "false");
  if (check.valid && check.normalized && applyNormalized && input.value !== check.normalized) {
    input.value = check.normalized;
  }
  return check;
}

function updateCustomerSubmitState() {
  const hasRangeError = cart.some(f => !parsePageRangeStrict(f.pages, f.pageCount).valid);
  validateCustomerNameField({ showEmptyError: false });
  validateCustomerPhoneField({ showEmptyError: false });
  if ($("submitBtn")) {
    $("submitBtn").disabled = isPlacingOrder || !cart.length || hasRangeError;
  }
}

function renderCart() {
  if (!cartShop) return;
  const opt = (list, sel) => list.map(v => `<option value="${esc(v)}" ${v === sel ? "selected" : ""}>${esc(v)}</option>`).join("");
  let hasRangeError = false;
  const breakdownItems = [];

  $("cartList").innerHTML = cart.map((f, i) => {
    const rangeCheck = parsePageRangeStrict(f.pages, f.pageCount);
    if (!rangeCheck.valid) hasRangeError = true;
    const bd = itemBreakdownFor(f, cartShop.rates);
    const desc = describeFilePricing(bd);
    const extraParts = [];
    if (bd.bindingTotal > 0) extraParts.push(`${f.binding} binding ₹${bd.bindingTotal.toFixed(2)}`);
    if (bd.expressTotal > 0) extraParts.push(`Express ₹${bd.expressTotal.toFixed(2)}`);
    breakdownItems.push({
      name: f.file.name,
      detail: `${desc} · ${bd.physicalSheetsPerCopy * bd.copies} physical sheet(s)${extraParts.length ? " + " + extraParts.join(" + ") : ""}`,
      total: bd.total
    });

    return `
    <div class="file" data-idx="${i}">
      <div class="row" style="align-items:flex-start">
        <strong class="file-name-wrap" style="flex:1">${esc(f.file.name)} <span class="muted">(${f.estimated ? "~" : ""}${f.pageCount} pg)</span></strong>
        <button class="btn sm ghost" type="button" data-action="remove-file" data-idx="${i}">Remove</button>
      </div>
      <div class="grid">
        <label>Copies <input type="number" min="1" max="100" value="${f.copies}" data-field="copies" data-idx="${i}"></label>
        <label>Colour <select data-field="color" data-idx="${i}">${opt(["B&W", "Color"], f.color)}</select></label>
        <label>Sides (2 pg = 1 sheet) <select data-field="sides" data-idx="${i}">${opt(["Single", "Double"], f.sides)}</select></label>
        <label>Paper <select data-field="paper" data-idx="${i}">${opt(["A4", "A3", "Letter", "Legal"], f.paper)}</select></label>
        <label>Orientation <select data-field="orientation" data-idx="${i}">${opt(["Portrait", "Landscape"], f.orientation)}</select></label>
        <label>Page range <input placeholder="e.g. 1-3, 5 (or blank for all)" maxlength="100" value="${esc(f.pages)}" data-field="pages" data-idx="${i}"></label>
        <label>Binding <select data-field="binding" data-idx="${i}">${opt(["None", "Spiral", "Staple"], f.binding)}</select></label>
        <label>Urgency <select data-field="urgency" data-idx="${i}">${opt(["Normal", "Express"], f.urgency)}</select></label>
      </div>
      ${rangeCheck.error ? `<p class="err">${esc(rangeCheck.error)}</p>` : ""}
      <div class="breakdown-box" style="margin-top:10px;padding:8px 12px">
        <div class="row">
          <span class="muted small file-name-wrap">${esc(desc)} · ${f.paper} ${f.orientation}${extraParts.length ? " · " + esc(extraParts.join(" · ")) : ""}</span>
          <strong class="price num" style="font-size:1.05rem">₹${bd.total.toFixed(2)}</strong>
        </div>
      </div>
    </div>`;
  }).join("");

  $("checkoutCard").classList.toggle("hidden", !cart.length);
  if (!cart.length) {
    cNameTouched = false;
    cPhoneTouched = false;
    if ($("cNameErr")) $("cNameErr").textContent = "";
    if ($("cName")) {
      $("cName").classList.remove("input-invalid");
      $("cName").setAttribute("aria-invalid", "false");
    }
    if ($("cPhoneErr")) $("cPhoneErr").textContent = "";
    if ($("cPhone")) {
      $("cPhone").classList.remove("input-invalid");
      $("cPhone").setAttribute("aria-invalid", "false");
    }
  }
  updateCustomerSubmitState();
  updateCustomerPaymentSelectionUi(false);

  const total = round2(breakdownItems.reduce((s, item) => s + item.total, 0));
  $("cPriceBreakdown").innerHTML = breakdownItems.map(item => `
    <div class="breakdown-row">
      <span class="file-name-wrap"><strong>${esc(item.name)}</strong> <span class="muted small">(${esc(item.detail)})</span></span>
      <strong class="num" style="white-space:nowrap">₹${item.total.toFixed(2)}</strong>
    </div>
  `).join("");
  $("cTotal").textContent = "₹" + total.toFixed(2);
}

async function placeOrder() {
  if (!cart.length || !cartShop || !db || isPlacingOrder) return;
  for (const f of cart) {
    const check = parsePageRangeStrict(f.pages, f.pageCount);
    if (!check.valid) {
      $("cErr").textContent = `${f.file.name}: ${check.error}`;
      return;
    }
  }
  cNameTouched = true;
  const nameCheck = validateCustomerNameField({ showEmptyError: true, applyTrimmed: true });
  if (!nameCheck.valid) {
    $("cErr").textContent = CUSTOMER_NAME_ERROR_MESSAGE;
    $("cName")?.focus();
    return;
  }
  cPhoneTouched = true;
  const phoneCheck = validateCustomerPhoneField({ showEmptyError: true, applyNormalized: true });
  if (!phoneCheck.valid) {
    $("cErr").textContent = MOBILE_ERROR_MESSAGE;
    $("cPhone")?.focus();
    return;
  }
  const customerName = nameCheck.normalized;
  const normalizedMobile = phoneCheck.normalized;
  const selectedPay = document.querySelector("input[name=pay]:checked")?.value;
  const payment = selectedPay === "Cash" ? "Cash" : "UPI";

  isPlacingOrder = true;
  $("cErr").textContent = "";
  $("submitBtn").disabled = true;
  $("submitBtn").textContent = "Uploading documents…";

  let prep = null;
  const uploadedPaths = [];
  let orderId = "";

  try {
    const customerUser = me;

    const freshSnap = await fetchPublicShopDoc(cartShop.id);
    if (!freshSnap.exists()) throw new Error("Shop not found.");
    cartShop = { id: freshSnap.id, ...freshSnap.data() };
    if (!isShopActive(cartShop)) {
      throw new Error("This shop is not accepting online orders right now.");
    }

    const finalPhoneCheck = normalizeIndianMobile(normalizedMobile);
    if (!finalPhoneCheck.valid) {
      throw new Error(MOBILE_ERROR_MESSAGE);
    }

    orderId = crypto.randomUUID();
    const token = String(1000 + Math.floor(Math.random() * 9000));
    const uploadSpecs = cart.map((f, i) => ({
      index: i,
      fileName: buildUniqueUploadFileName(f.file.name, i),
      contentType: f.contentType,
      size: f.file.size
    }));

    const idToken = customerUser ? await customerUser.getIdToken().catch(() => "") : "";
    prep = await callStorageProxy(
      {
        action: "prepare-upload",
        shopId: cartShop.id,
        orderId,
        files: uploadSpecs
      },
      idToken
    );

    const files = [];
    for (let i = 0; i < cart.length; i++) {
      const f = cart[i];
      const signed = prep.uploads[i];
      if (!signed?.signedUrl || !signed?.path) {
        throw new Error(`Missing signed upload URL for ${f.file.name}.`);
      }

      await uploadFileToSignedUrl(signed.signedUrl, f.file, f.contentType);
      uploadedPaths.push(signed.path);

      const billablePages = pageCountFor(f);
      const itemPrice = itemBreakdownFor(f, cartShop.rates).total;
      files.push({
        bucket: signed.bucket || prep.bucket || "print-files",
        name: f.file.name.slice(0, 200),
        path: signed.path,
        content_type: f.contentType,
        size: f.file.size,
        page_count: f.pageCount,
        billable_pages: billablePages,
        copies: f.copies,
        color: f.color,
        sides: f.sides,
        paper: f.paper,
        orientation: f.orientation,
        pages: f.pages.trim().slice(0, 100),
        binding: f.binding,
        urgency: f.urgency,
        summary: summaryText(f).slice(0, 300),
        price: itemPrice,
        printed: false,
        deleted: false
      });
    }

    const finalNameCheck = validateCustomerName($("cName")?.value || customerName);
    if (!finalNameCheck.valid) {
      throw new Error(CUSTOMER_NAME_ERROR_MESSAGE);
    }
    const finalRevalidation = normalizeIndianMobile($("cPhone")?.value ?? normalizedMobile ?? "");
    if (!finalRevalidation.valid) {
      throw new Error(MOBILE_ERROR_MESSAGE);
    }

    const total = round2(files.reduce((s, f) => s + f.price, 0));
    await withTimeout(
      setDoc(doc(db, "orders", orderId), {
        id: orderId,
        shop_id: cartShop.id,
        token,
        customer_name: finalNameCheck.normalized,
        phone: finalRevalidation.normalized,
        payment,
        status: "Received",
        total,
        files,
        printed: false,
        files_deleted: false,
        printed_at: null,
        print_error: null,
        retry_count: 0,
        payment_status: "pending",
        collected_amount: 0,
        paid_at: null,
        print_status: "pending",
        print_attempts: 0,
        customer_uid: customerUser ? customerUser.uid : null,
        created_at: serverTimestamp(),
        updated_at: serverTimestamp()
      }),
      20000,
      "Cloud Firestore database is temporarily unreachable."
    );

    showToken(orderId, token, total, payment);
    cart = [];
    if ($("cName")) $("cName").value = "";
    if ($("cPhone")) $("cPhone").value = "";
    renderCart();
  } catch (err) {
    if (uploadedPaths.length && prep?.cleanupToken && orderId && cartShop) {
      await callStorageProxy({
        action: "cleanup-failed-order",
        shopId: cartShop.id,
        orderId,
        paths: uploadedPaths,
        cleanupToken: prep.cleanupToken,
        cleanupExpiresAt: prep.cleanupExpiresAt
      }).catch(() => {});
    }
    $("cErr").textContent = "Could not place order: " + serviceErrorMessage(err, "Order submission");
  } finally {
    isPlacingOrder = false;
    updateCustomerSubmitState();
    updateCustomerPaymentSelectionUi(false);
  }
}

function getTrackedOrderStorageKey(shopId) {
  return shopId ? `fp_tracked_order_${shopId}` : "";
}

function saveTrackedCustomerOrder(info) {
  try {
    const key = getTrackedOrderStorageKey(info?.shopId);
    if (!key) return;
    sessionStorage.setItem(key, JSON.stringify(info));
  } catch {
    // Ignore storage quota errors in private mode
  }
}

function clearTrackedCustomerOrder(shopId) {
  try {
    const key = getTrackedOrderStorageKey(shopId || trackedCustomerOrder?.shopId || cartShop?.id);
    if (key) sessionStorage.removeItem(key);
  } catch {
    // Ignore storage access errors
  }
}

function stopCustomerOrderPolling() {
  if (customerOrderPollTimer) {
    clearTimeout(customerOrderPollTimer);
    customerOrderPollTimer = null;
  }
  customerOrderPollBusy = false;
}

function applyCustomerOrderStatus(state) {
  if (!state) return;
  const disp = getPaymentStatusDisplay(state);
  if ($("orderPayStatus")) {
    $("orderPayStatus").innerHTML = `<span class="pill ${disp.pillClass}">${esc(disp.text)}</span>`;
  }

  const orderSt = String(state.status || "Received");
  const printSt = String(state.printStatus || state.print_status || "pending");
  const printed = Boolean(state.printed);
  if ($("tokenTrackingPill")) {
    let trackLabel = `Order Status: ${orderSt}`;
    if (disp.payStatus === "cancelled" || printSt === "cancelled") {
      trackLabel = "Order Status: Cancelled";
    } else if (orderSt === "Received" && disp.payStatus === "pending") {
      trackLabel = "Order Status: Received (Pending)";
    } else if (orderSt === "Printing" || printSt === "printing") {
      trackLabel = "Order Status: Printing";
    } else if (printed || orderSt === "Ready") {
      trackLabel = orderSt === "Collected" ? "Order Status: Collected" : "Order Status: Ready for Pickup";
    }
    $("tokenTrackingPill").textContent = trackLabel;
  }

  const stepPay = $("stepPayment");
  const stepPrint = $("stepPrint");
  if (stepPay) {
    stepPay.classList.remove("done", "fail");
    if (disp.payStatus === "paid") {
      stepPay.textContent = "2. Payment Confirmed";
      stepPay.classList.add("done");
    } else if (disp.payStatus === "failed") {
      stepPay.textContent = "2. Payment Failed";
      stepPay.classList.add("fail");
    } else if (disp.payStatus === "refunded") {
      stepPay.textContent = "2. Payment Refunded";
      stepPay.classList.add("fail");
    } else if (disp.payStatus === "cancelled") {
      stepPay.textContent = "2. Order Cancelled";
    } else {
      stepPay.textContent = state.payment === "Cash" ? "2. Cash Pending Collection" : "2. Awaiting UPI Confirmation";
    }
  }

  if (stepPrint) {
    stepPrint.classList.remove("done", "fail");
    if (printed || orderSt === "Ready" || orderSt === "Collected") {
      stepPrint.textContent = orderSt === "Collected" ? "3. Completed (Collected)" : "3. Completed";
      stepPrint.classList.add("done");
    } else if (printSt === "printing" || orderSt === "Printing") {
      stepPrint.textContent = "3. Printing";
    } else if (printSt === "retry_pending" || (printSt === "pending" && state.printRequestedAt)) {
      stepPrint.textContent = "3. Queued";
    } else if (printSt === "failed") {
      stepPrint.textContent = "3. Failed";
      stepPrint.classList.add("fail");
    } else if (printSt === "cancelled") {
      stepPrint.textContent = "3. Cancelled";
      stepPrint.classList.add("fail");
    } else {
      stepPrint.textContent = "3. Print Pending";
    }
  }

  const totalNum = Number(state.total ?? lastUpiPayment?.amount ?? 0);
  if (state.payment === "UPI") {
    if (disp.payStatus === "paid") {
      if ($("payOut")) {
        $("payOut").textContent = `Payment Confirmed! ₹${totalNum.toFixed(2)} received — your order is ${printed ? "ready for pickup" : "in the print queue"}.`;
      }
      if ($("upiPayPanel")) $("upiPayPanel").classList.add("hidden");
    } else if (disp.payStatus === "failed") {
      if ($("payOut")) {
        $("payOut").textContent = "Payment Failed: The shop owner could not verify this UPI payment. Please retry paying or contact the counter.";
      }
    } else if (disp.payStatus === "cancelled") {
      if ($("payOut")) $("payOut").textContent = "This order has been cancelled by the shop owner.";
      if ($("upiPayPanel")) $("upiPayPanel").classList.add("hidden");
    } else if (disp.payStatus === "refunded") {
      if ($("payOut")) $("payOut").textContent = "This order payment has been marked refunded by the shop owner.";
      if ($("upiPayPanel")) $("upiPayPanel").classList.add("hidden");
    }
  } else if (disp.payStatus === "paid") {
    if ($("payOut")) {
      $("payOut").textContent = `Payment Confirmed! Cash ₹${totalNum.toFixed(2)} collected — your order is ${printed ? "ready for pickup" : "in the print queue"}.`;
    }
  } else if (disp.payStatus === "failed") {
    if ($("payOut")) $("payOut").textContent = "Payment Failed: Please confirm payment at the counter.";
  }
}

function shouldKeepPollingCustomerOrder(state) {
  if (!state || activeView !== "customer" || !trackedCustomerOrder) return false;
  if ($("tokenCard")?.classList.contains("hidden")) return false;
  const pay = String(state.paymentStatus || state.payment_status || "pending");
  const orderSt = String(state.status || "Received");
  if (pay === "cancelled" || pay === "refunded" || orderSt === "Collected") return false;
  if (pay === "paid" && Boolean(state.printed)) return false;
  return true;
}

async function pollTrackedCustomerOrder() {
  if (!trackedCustomerOrder || activeView !== "customer" || $("tokenCard")?.classList.contains("hidden")) {
    stopCustomerOrderPolling();
    return;
  }
  if (customerOrderPollBusy) return;
  customerOrderPollBusy = true;
  let latestState = trackedCustomerOrder;
  try {
    const token = me ? await me.getIdToken().catch(() => "") : "";
    const res = await callAgentGateway(
      "/customer-order-status",
      {
        orderId: trackedCustomerOrder.orderId,
        shopId: trackedCustomerOrder.shopId,
        token: trackedCustomerOrder.token
      },
      token
    );
    if (res?.ok) {
      latestState = { ...trackedCustomerOrder, ...res };
      trackedCustomerOrder = latestState;
      applyCustomerOrderStatus(latestState);
    }
  } catch (err) {
    if (err?.status === 403 || err?.status === 404) {
      clearTrackedCustomerOrder(trackedCustomerOrder.shopId);
      stopCustomerOrderPolling();
      customerOrderPollBusy = false;
      return;
    }
    // Transient network error: keep awaiting status safely and retry on next poll
  } finally {
    customerOrderPollBusy = false;
  }

  if (shouldKeepPollingCustomerOrder(latestState)) {
    customerOrderPollTimer = setTimeout(() => {
      if (!document.hidden) pollTrackedCustomerOrder();
      else {
        const resume = () => {
          document.removeEventListener("visibilitychange", resume);
          if (!document.hidden) pollTrackedCustomerOrder();
        };
        document.addEventListener("visibilitychange", resume);
      }
    }, 4000);
  } else {
    stopCustomerOrderPolling();
  }
}

function startCustomerOrderPolling(orderInfo, immediate = false) {
  stopCustomerOrderPolling();
  trackedCustomerOrder = { ...orderInfo, paymentStatus: orderInfo.paymentStatus || "pending", status: orderInfo.status || "Received" };
  saveTrackedCustomerOrder(trackedCustomerOrder);
  if (immediate) {
    pollTrackedCustomerOrder();
  } else {
    customerOrderPollTimer = setTimeout(() => pollTrackedCustomerOrder(), 4000);
  }
}

function restoreTrackedCustomerOrder(shopId) {
  try {
    const raw = sessionStorage.getItem(getTrackedOrderStorageKey(shopId));
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (saved?.orderId && saved?.shopId === shopId && saved?.token) {
      showToken(saved.orderId, saved.token, Number(saved.total || 0), saved.payment || "UPI", { scroll: false, immediatePoll: true });
    }
  } catch {
    // Ignore invalid session data
  }
}

function showToken(orderId, token, total, payment, opts = {}) {
  $("tokenOut").textContent = `#${token}`;
  $("orderIdOut").textContent = orderId;
  $("tokenTrackingPill").textContent = "Order Status: Received (Pending)";

  const upiUri = buildUpiPaymentUri({
    upiId: cartShop?.upi,
    shopName: cartShop?.shop_name,
    amount: total,
    token,
    orderId
  });
  const upiParams = upiUri.replace(/^upi:\/\/pay\?/, "");

  if (payment === "UPI") {
    if (upiUri) {
      const refText = `FP-${token}-${String(orderId || "").replace(/[^a-zA-Z0-9]/g, "").slice(0, 8).toUpperCase()}`;
      lastUpiPayment = { upiId: cartShop.upi, token, orderId, amount: total };
      $("payOut").textContent = `Scan the QR code below or pay directly via UPI to confirm your order.`;
      $("upiPayeeName").textContent = cartShop.shop_name || "FastPrint Shop";
      $("upiPayeeId").textContent = cartShop.upi;
      $("upiPayAmount").textContent = `₹${total.toFixed(2)}`;
      $("upiPayRef").textContent = refText;
      $("upiAppLink").href = upiUri;
      $("gpayLink").href = `tez://upi/pay?${upiParams}`;
      $("phonepeLink").href = `phonepe://pay?${upiParams}`;
      $("paytmLink").href = `paytmmp://pay?${upiParams}`;
      renderQrSvg($("upiQr"), upiUri, 6, 4);
      $("upiPayPanel").classList.remove("hidden");
    } else {
      lastUpiPayment = null;
      $("upiQr").innerHTML = "";
      $("payOut").textContent = "Shop UPI ID is invalid or unavailable. Please pay Cash at the counter.";
      $("upiPayPanel").classList.add("hidden");
    }
  } else {
    lastUpiPayment = null;
    $("payOut").textContent = `Cash / Pending Collection: Pay ₹${total.toFixed(2)} in cash at the counter when collecting your documents.`;
    $("upiQr").innerHTML = "";
    $("upiPayPanel").classList.add("hidden");
  }

  applyCustomerOrderStatus({
    orderId,
    shopId: cartShop?.id || "",
    token,
    payment,
    total,
    paymentStatus: "pending",
    status: "Received",
    printStatus: "pending",
    printed: false
  });
  $("tokenCard").classList.remove("hidden");
  if (opts.scroll !== false) {
    $("tokenCard").scrollIntoView({ behavior: "smooth" });
  }
  startCustomerOrderPolling(
    { orderId, shopId: cartShop?.id || "", token, total, payment },
    Boolean(opts.immediatePoll)
  );
}

function handleOrderActionClick(e) {
  const btn = e.target.closest("button[data-action]");
  if (!btn) return;
  const { action, id, path, idx } = btn.dataset;
  if (action === "view-file") viewOrderFile(id, path);
  if (action === "open-pdf") openOrderGeneratedPdf(id, idx);
  if (action === "advance") advanceOrder(id);
  if (action === "queue-pdf") printOrderNow(id, "pdf");
  if (action === "queue-physical") printOrderNow(id, "physical");
  if (action === "retry-pdf") retryOrderPrint(id, "pdf");
  if (action === "retry-physical") retryOrderPrint(id, "physical");
  if (action === "cancel-print") cancelOrderPrint(id);
  if (action === "confirm-payment") confirmOrderPayment(id);
  if (action === "fail-payment") failOrderPayment(id);
  if (action === "refund-payment") refundOrderPayment(id);
}

function handleOrderActionChange(e) {
  const select = e.target.closest('select[data-action="choose-print-printer"]');
  if (!select) return;
  selectedPrintPrintersByOrder.set(select.dataset.id, select.value);
  renderPrintQueue(allOrders);
  renderFilteredOrders();
}

// ---------- Event Wiring ----------
function bindEvents() {
  $("tLogin").addEventListener("click", () => authTab("login"));
  $("tSignup").addEventListener("click", () => authTab("signup"));
  $("loginForm").addEventListener("submit", handleLogin);
  $("signupForm").addEventListener("submit", handleSignup);
  $("completeShopForm").addEventListener("submit", handleCompleteShop);
  $("forgotBtn").addEventListener("click", handleForgotPassword);
  if ($("openDemoBtn")) $("openDemoBtn").addEventListener("click", () => openDemoMode("customer"));
  if ($("openDemoFromOverviewBtn")) $("openDemoFromOverviewBtn").addEventListener("click", () => openDemoMode("customer"));
  if ($("jumpShowcaseBtn")) {
    $("jumpShowcaseBtn").addEventListener("click", () => {
      if ($("platformOverview")) $("platformOverview").scrollIntoView({ behavior: "smooth" });
    });
  }
  if ($("exitDemoBtn")) $("exitDemoBtn").addEventListener("click", () => renderRoute());
  if ($("adminBackBtn")) $("adminBackBtn").addEventListener("click", () => showOwner());
  if ($("demoTabs")) {
    $("demoTabs").addEventListener("click", e => {
      const btn = e.target.closest("button[data-demo-tab]");
      if (btn) openDemoMode(btn.dataset.demoTab);
    });
  }
  if ($("demoContent")) {
    const updateDemoFromEvent = e => {
      const el = e.target.closest("[data-demo-field]");
      if (!el) return;
      const k = el.dataset.demoField;
      demoConfig[k] = k === "pages" || k === "copies" ? Math.max(1, parseInt(el.value, 10) || 1) : el.value;
      renderDemoMode();
    };
    $("demoContent").addEventListener("change", updateDemoFromEvent);
    $("demoContent").addEventListener("click", e => {
      const fBtn = e.target.closest("button[data-demo-filter]");
      if (fBtn) {
        demoConfig.filter = fBtn.dataset.demoFilter;
        renderDemoMode();
        return;
      }
      if (e.target.id === "demoCyclePrintBtn") {
        const states = ["pending", "printing", "completed (file auto-deleted)"];
        const nextIdx = (states.indexOf(demoConfig.simStatus) + 1) % states.length;
        demoConfig.simStatus = states[nextIdx];
        renderDemoMode();
      }
    });
  }

  if ($("finFilterBar")) {
    $("finFilterBar").addEventListener("click", e => {
      const btn = e.target.closest("button[data-fin-filter]");
      if (!btn) return;
      finFilter = btn.dataset.finFilter || "today";
      document.querySelectorAll("#finFilterBar .filter-pill").forEach(p => {
        p.classList.toggle("active", p.dataset.finFilter === finFilter);
      });
      if ($("finCustomRangeRow")) {
        $("finCustomRangeRow").classList.toggle("hidden", finFilter !== "custom");
      }
      renderAnalyticsDashboard(allOrders);
    });
  }
  if ($("finFrom")) {
    $("finFrom").addEventListener("change", e => {
      finCustomFrom = e.target.value || "";
      renderAnalyticsDashboard(allOrders);
    });
  }
  if ($("finTo")) {
    $("finTo").addEventListener("change", e => {
      finCustomTo = e.target.value || "";
      renderAnalyticsDashboard(allOrders);
    });
  }
  if ($("finSearch")) {
    $("finSearch").addEventListener("input", e => {
      finSearchText = e.target.value || "";
      renderAnalyticsDashboard(allOrders);
    });
  }

  $("ownerNav").addEventListener("click", e => {
    const tabBtn = e.target.closest("button[data-owner-tab]");
    if (!tabBtn) return;
    setOwnerTab(tabBtn.dataset.ownerTab);
  });

  $("reqWeeklyBtn").addEventListener("click", () => purchaseSubscriptionPlan("weekly"));
  $("reqMonthlyBtn").addEventListener("click", () => purchaseSubscriptionPlan("monthly"));
  $("reqYearlyBtn").addEventListener("click", () => purchaseSubscriptionPlan("yearly"));
  if ($("togglePlansBtn")) {
    $("togglePlansBtn").addEventListener("click", () => {
      subPlansExpanded = !subPlansExpanded;
      if (myShop) {
        renderSubscriptionSection(myShop);
      } else {
        $("subPlansSection").classList.toggle("hidden", !subPlansExpanded);
        $("togglePlansBtn").textContent = subPlansExpanded ? "Hide Plans" : "View Plans / Upgrade Plan";
      }
    });
  }

  if ($("dashPrinterSelect")) {
    $("dashPrinterSelect").addEventListener("change", e => {
      saveDashPrinterSelection(e.target.value);
    });
  }
  if ($("sIncludeVirtual")) {
    $("sIncludeVirtual").addEventListener("change", e => {
      toggleIncludeVirtualPrinters(e.target.checked);
    });
  }
  if ($("refreshPrintersBtn")) {
    $("refreshPrintersBtn").addEventListener("click", refreshShopPrinters);
  }
  if ($("testPrintBtn")) {
    $("testPrintBtn").addEventListener("click", triggerTestPrint);
  }
  if ($("generatePairCodeBtn")) {
    $("generatePairCodeBtn").addEventListener("click", generatePairingCode);
  }
  if ($("copyPairCodeBtn")) {
    $("copyPairCodeBtn").addEventListener("click", async () => {
      const code = $("pairCodeValue")?.textContent?.trim() || "";
      if (!code) return;
      try {
        await navigator.clipboard.writeText(code);
        toast(`Copied pairing code: ${code}`);
      } catch {
        toast(`Pairing code: ${code}`);
      }
    });
  }
  if ($("agentDevicesList")) {
    $("agentDevicesList").addEventListener("click", e => {
      const btn = e.target.closest('button[data-action="revoke-device"]');
      if (btn && btn.dataset.deviceId) {
        btn.disabled = true;
        revokeAgentDevice(btn.dataset.deviceId).finally(() => { btn.disabled = false; });
      }
    });
  }
  $("savePrintSettingsBtn").addEventListener("click", () => savePrintSettings("printSettingsMsg", "savePrintSettingsBtn"));
  if ($("savePricingBtn")) {
    $("savePricingBtn").addEventListener("click", () => savePrintSettings("printPricingMsg", "savePricingBtn"));
  }
  $("useDefaultSheetRatesBtn").addEventListener("click", () => {
    $("rBW").value = 2;
    $("rBWDouble").value = 3;
    $("rColor").value = 10;
    $("rColorDouble").value = 15;
    $("rSpiral").value = 30;
    $("rStaple").value = 2;
    $("rExpress").value = 10;
    $("legacyRatesNote").classList.add("hidden");
    updateRatesPreview();
    toast("Default rates filled — click Save Print Pricing to apply");
  });
  ["rBW", "rBWDouble", "rColor", "rColorDouble", "rSpiral", "rStaple", "rExpress"].forEach(id => {
    $(id).addEventListener("input", updateRatesPreview);
  });

  $("saveSettingsBtn").addEventListener("click", saveSettings);

  $("refreshTotalsBtn").addEventListener("click", () => {
    refreshOwnerDashboardNow();
  });
  $("exportCsvBtn").addEventListener("click", exportCsvReport);
  $("printReportBtn").addEventListener("click", () => window.print());
  $("loadMoreOrdersBtn").addEventListener("click", () => {
    ordersPageLimit += 25;
    subscribeOwnerOrders();
  });

  $("cancelTokenBtn").addEventListener("click", () => {
    stopCustomerOrderPolling();
    clearTrackedCustomerOrder(trackedCustomerOrder?.shopId || cartShop?.id);
    trackedCustomerOrder = null;
    $("tokenCard").classList.add("hidden");
    $("orderPayStatus").innerHTML = "";
    $("upiQr").innerHTML = "";
    $("upiPayPanel").classList.add("hidden");
    lastUpiPayment = null;
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  $("copyCustUpiBtn").addEventListener("click", async () => {
    const vpa = lastUpiPayment?.upiId || cartShop?.upi || "";
    if (!vpa) return;
    try {
      await navigator.clipboard.writeText(vpa);
      toast(`Copied UPI ID: ${vpa}`);
    } catch {
      toast(`UPI ID: ${vpa}`);
    }
  });
  $("dlCustUpiQrBtn").addEventListener("click", () => {
    const tok = lastUpiPayment?.token || "order";
    downloadQrImage($("upiQr"), `fastprint-pay-qr-${tok}`);
  });

  $("oSearch").addEventListener("input", e => {
    orderSearchText = e.target.value || "";
    renderFilteredOrders();
  });
  $("oFilterPrint").addEventListener("change", e => {
    orderPrintFilter = e.target.value || "all";
    renderFilteredOrders();
  });
  $("oFilterPayment").addEventListener("change", e => {
    orderPaymentFilter = e.target.value || "all";
    renderFilteredOrders();
  });
  $("oFilterMethod").addEventListener("change", e => {
    orderMethodFilter = e.target.value || "all";
    renderFilteredOrders();
  });

  $("qrLink").addEventListener("click", e => e.target.select());
  $("copyQrBtn").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("qrLink").value);
      toast("Shop link copied");
    } catch {
      $("qrLink").select();
      toast("Select and copy the link");
    }
  });
  $("dlQrBtn").addEventListener("click", () => {
    downloadQrImage($("qrBox"), `fastprint-shop-qr-${myShop?.id || "shop"}`);
  });

  $("printQueueList").addEventListener("click", handleOrderActionClick);
  $("ordersQueue").addEventListener("click", handleOrderActionClick);
  $("printQueueList").addEventListener("change", handleOrderActionChange);
  $("ordersQueue").addEventListener("change", handleOrderActionChange);

  $("fileInput").addEventListener("change", async e => {
    const files = e.target.files;
    if (files && files.length) await addFilesToCart(files);
    e.target.value = "";
  });

  const dropZone = $("dropZone");
  dropZone.addEventListener("keydown", e => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      $("fileInput").click();
    }
  });
  dropZone.addEventListener("dragover", e => { e.preventDefault(); dropZone.classList.add("dragover"); });
  dropZone.addEventListener("dragleave", () => dropZone.classList.remove("dragover"));
  dropZone.addEventListener("drop", async e => {
    e.preventDefault();
    dropZone.classList.remove("dragover");
    if (e.dataTransfer?.files?.length) await addFilesToCart(e.dataTransfer.files);
  });

  $("cartList").addEventListener("click", e => {
    const btn = e.target.closest('button[data-action="remove-file"]');
    if (!btn) return;
    cart.splice(Number(btn.dataset.idx), 1);
    renderCart();
  });

  $("cartList").addEventListener("change", e => {
    const el = e.target.closest("[data-field][data-idx]");
    if (!el) return;
    const idx = Number(el.dataset.idx);
    const field = el.dataset.field;
    if (!cart[idx]) return;
    if (field === "copies") {
      cart[idx].copies = Math.max(1, Math.min(100, parseInt(el.value, 10) || 1));
    } else {
      cart[idx][field] = el.value;
    }
    renderCart();
  });

  document.querySelectorAll('input[name="pay"]').forEach(radio => {
    radio.addEventListener("change", () => updateCustomerPaymentSelectionUi(false));
  });
  if ($("cName")) {
    $("cName").addEventListener("input", () => {
      cNameTouched = true;
      $("cErr").textContent = "";
      validateCustomerNameField({ showEmptyError: false });
    });
    $("cName").addEventListener("blur", () => {
      cNameTouched = true;
      validateCustomerNameField({ showEmptyError: true, applyTrimmed: true });
    });
  }
  if ($("cPhone")) {
    $("cPhone").addEventListener("input", () => {
      cPhoneTouched = true;
      $("cErr").textContent = "";
      validateCustomerPhoneField({ showEmptyError: false });
    });
    $("cPhone").addEventListener("blur", () => {
      cPhoneTouched = true;
      validateCustomerPhoneField({ showEmptyError: true, applyNormalized: true });
    });
  }
  $("submitBtn").addEventListener("click", () => placeOrder());
}

bindEvents();
initFirebase();
