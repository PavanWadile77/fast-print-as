#!/usr/bin/env node
"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const { PDFDocument } = require("pdf-lib");
const { createClient } = require("../print-agent/node_modules/@supabase/supabase-js");
const agentMod = require("../print-agent/agent.js");

function createInMemorySupabaseStorage() {
  const objects = new Map();
  const buckets = new Map([
    [
      "print-files",
      {
        id: "print-files",
        name: "print-files",
        public: false,
        file_size_limit: 20 * 1024 * 1024
      }
    ]
  ]);
  return {
    objects,
    buckets,
    client: {
      async getBucket(id) {
        const b = buckets.get(id);
        return b ? { data: b, error: null } : { data: null, error: { message: "Bucket not found" } };
      },
      async createBucket(id, opts) {
        buckets.set(id, { id, name: id, public: Boolean(opts?.public), file_size_limit: opts?.fileSizeLimit });
        return { data: { name: id }, error: null };
      },
      from(bucketId) {
        return {
          async createSignedUploadUrl(objPath) {
            return {
              data: {
                signedUrl: `https://loxtnccfwlwmfjujrhiq.supabase.co/storage/v1/object/upload/sign/${bucketId}/${objPath}?token=test-upload-token`,
                token: "test-upload-token",
                path: objPath
              },
              error: null
            };
          },
          async createSignedUrl(objPath, expiresIn) {
            if (!objects.has(`${bucketId}/${objPath}`)) {
              return { data: null, error: { message: "Object not found" } };
            }
            return {
              data: { signedUrl: `https://loxtnccfwlwmfjujrhiq.supabase.co/storage/v1/object/sign/${bucketId}/${objPath}?token=test-dl&exp=${expiresIn}` },
              error: null
            };
          },
          async remove(paths) {
            for (const p of paths) objects.delete(`${bucketId}/${p}`);
            return { data: paths, error: null };
          }
        };
      }
    }
  };
}

async function main() {
  const root = path.resolve(__dirname, "..");

  // 1. Verify hybrid Supabase Storage files exist, Firebase Storage runtime code removed, and no service_role key in public/
  const agentPkg = JSON.parse(fs.readFileSync(path.join(root, "print-agent", "package.json"), "utf8"));
  const supaVer = agentPkg.dependencies?.["@supabase/supabase-js"] || "";
  assert(/^\d+\.\d+\.\d+$/.test(supaVer), `@supabase/supabase-js must be pinned cleanly, got: ${supaVer}`);

  const appJsText = fs.readFileSync(path.join(root, "public", "app.js"), "utf8");
  const agentJsText = fs.readFileSync(path.join(root, "print-agent", "agent.js"), "utf8");
  assert(!/firebase-storage\.js/.test(appJsText), "public/app.js must not import firebase-storage.js");
  assert(!/admin\.storage\s*\(/.test(agentJsText), "print-agent/agent.js must not call admin.storage()");

  for (const rel of ["public/index.html", "public/app.js", "public/firebase-config.js", "public/supabase-config.js", "public/404.html"]) {
    const text = fs.readFileSync(path.join(root, rel), "utf8");
    assert(!/service_role|eyJhbGci/i.test(text), `${rel} must never expose Supabase keys/tokens`);
  }
  for (const reqFile of [
    "package.json",
    "print-agent/.env.example",
    "public/supabase-config.js",
    "supabase/config.toml",
    "supabase/migrations/202612170001_print_files_storage.sql",
    "supabase/functions/storage-proxy/index.ts",
    "supabase/functions/storage-proxy/logic.mjs"
  ]) {
    assert(fs.existsSync(path.join(root, reqFile)), `${reqFile} missing`);
  }
  console.log("PASS  1. Hybrid Supabase Storage structure, pinned SDK, and zero leaked secrets check");

  // 2. Verify Print Agent Windows printer detection (fallback works even in restricted sandbox)
  const printers = await agentMod.listPrinters();
  assert(Array.isArray(printers) && printers.length > 0, "Expected installed printers on Windows");
  assert(printers.some(p => /Microsoft Print to PDF/i.test(p)), "Expected Microsoft Print to PDF");
  console.log(`PASS  2. Printer detection (${printers.join(", ")})`);

  // 3. Verify image magic-byte detection & image-to-PDF conversion
  const samplePng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==",
    "base64"
  );
  assert.strictEqual(agentMod.detectImageFormat(samplePng), "png");
  assert.strictEqual(agentMod.detectImageFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "jpeg");
  assert.strictEqual(agentMod.detectImageFormat(Buffer.from("INVALID")), null);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fp-unit-"));
  try {
    // Test misnamed .jpg containing PNG bytes
    const imgPath = path.join(tmpDir, "photo.jpg");
    const pdfFromImg = path.join(tmpDir, "photo.pdf");
    fs.writeFileSync(imgPath, samplePng);
    await agentMod.convertImageToPdf(imgPath, pdfFromImg, "Legal", "Landscape");
    const imgPdfDoc = await PDFDocument.load(fs.readFileSync(pdfFromImg));
    assert.strictEqual(imgPdfDoc.getPageCount(), 1);
    const { width, height } = imgPdfDoc.getPage(0).getSize();
    assert(width > height, "Landscape Legal PDF must be wider than tall");

    // 4. Verify PDF page range parsing & PDF slicing
    const pdf5 = await PDFDocument.create();
    for (let i = 0; i < 5; i++) pdf5.addPage([595, 842]);
    const pdf5Path = path.join(tmpDir, "doc5.pdf");
    fs.writeFileSync(pdf5Path, await pdf5.save());

    assert.deepStrictEqual(agentMod.parsePageRange("1-2, 4, 2", 5), [1, 2, 4]);
    assert.strictEqual(agentMod.parsePageRange("", 5), null);
    const sliced = await agentMod.preparePdfForPrinting(pdf5Path, "1-2, 4", tmpDir, 0);
    assert.strictEqual(sliced.totalPages, 5);
    const slicedDoc = await PDFDocument.load(fs.readFileSync(sliced.printPath));
    assert.strictEqual(slicedDoc.getPageCount(), 3);
    console.log("PASS  3. Magic-byte image-to-PDF conversion & PDF page-range slicing");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 5. Verify Windows print option mapping & price calculation (legacy + 7-key sheet rates)
  const pricingMod = await import(pathToFileURL(path.join(__dirname, "..", "public", "pricing.js")).href);
  const rzpPricingMod = await import(pathToFileURL(path.join(__dirname, "..", "supabase", "functions", "razorpay-payment", "logic.mjs")).href);

  const rates = { bw: 2, color: 10, spiral: 30, staple: 2, express: 10 };
  const verified = agentMod.calculateVerifiedPrice(
    { pages: "1-3, 5", color: "Color", sides: "Double", copies: 2, binding: "Spiral", urgency: "Express" },
    5,
    rates
  );
  assert.strictEqual(verified.billablePages, 4);
  assert.strictEqual(verified.price, Math.round((4 * 10 * 0.85 * 2 + 30 * 2 + 10) * 100) / 100);

  const sheetRates = { bw: 2, bw_double: 3, color: 10, color_double: 15, spiral: 30, staple: 2, express: 10 };
  // Even pages (4 B&W double-sided = 2 sheets * 3 = 6) + Odd pages (5 B&W double-sided = 2 * 3 + 1 * 2 = 8)
  for (const caseSpec of [
    { pages: 4, billablePages: 4, pageStr: "", color: "B&W", sides: "Double", copies: 1, binding: "None", urgency: "Normal", expected: 6, sheets: 2 },
    { pages: 5, billablePages: 5, pageStr: "", color: "B&W", sides: "Double", copies: 1, binding: "None", urgency: "Normal", expected: 8, sheets: 3 },
    { pages: 1, billablePages: 1, pageStr: "", color: "B&W", sides: "Double", copies: 1, binding: "None", urgency: "Normal", expected: 2, sheets: 1 },
    { pages: 5, billablePages: 3, pageStr: "1-2, 5", color: "Color", sides: "Double", copies: 2, binding: "Spiral", urgency: "Express", expected: (15 + 10 + 30) * 2 + 10, sheets: 2 },
    { pages: 4, billablePages: 4, pageStr: "", color: "Color", sides: "Double", copies: 1, binding: "Staple", urgency: "Normal", expected: 32, sheets: 2 },
    { pages: 3, billablePages: 3, pageStr: "", color: "B&W", sides: "Single", copies: 3, binding: "None", urgency: "Normal", expected: 18, sheets: 3 }
  ]) {
    const uiBd = pricingMod.calculateFilePricing(
      { billablePages: caseSpec.billablePages, color: caseSpec.color, sides: caseSpec.sides, copies: caseSpec.copies, binding: caseSpec.binding, urgency: caseSpec.urgency },
      sheetRates
    );
    const agentBd = agentMod.calculateVerifiedPrice(
      { pages: caseSpec.pageStr, color: caseSpec.color, sides: caseSpec.sides, copies: caseSpec.copies, binding: caseSpec.binding, urgency: caseSpec.urgency },
      caseSpec.pages,
      sheetRates
    );
    const serverPrice = rzpPricingMod.calculateOrderItemTotalInr(
      { page_count: caseSpec.pages, billable_pages: caseSpec.billablePages, pages: caseSpec.pageStr, color: caseSpec.color, sides: caseSpec.sides, copies: caseSpec.copies, binding: caseSpec.binding, urgency: caseSpec.urgency },
      sheetRates
    );
    assert.strictEqual(uiBd.total, caseSpec.expected, `UI price mismatch for ${JSON.stringify(caseSpec)}`);
    assert.strictEqual(uiBd.physicalSheetsPerCopy, caseSpec.sheets);
    assert.strictEqual(agentBd.price, caseSpec.expected, `Agent price mismatch for ${JSON.stringify(caseSpec)}`);
    assert.strictEqual(serverPrice, caseSpec.expected, `Backend price mismatch for ${JSON.stringify(caseSpec)}`);
  }

  assert.deepStrictEqual(
    agentMod.buildWindowsPrintOptions("Printer A", {
      copies: 4, color: "B&W", sides: "Double", paper: "Letter", orientation: "Landscape"
    }),
    {
      printer: "Printer A",
      copies: 4,
      paperSize: "letter",
      orientation: "landscape",
      monochrome: true,
      side: "duplexlong",
      scale: "fit",
      silent: true
    }
  );
  assert.deepStrictEqual(
    agentMod.buildWindowsPrintOptions("Printer B", {
      copies: 1, color: "Color", sides: "Single", paper: "A3", orientation: "Portrait"
    }),
    {
      printer: "Printer B",
      copies: 1,
      paperSize: "A3",
      orientation: "portrait",
      monochrome: false,
      side: "simplex",
      scale: "fit",
      silent: true
    }
  );
  console.log("PASS  4. Windows print option mapping & verified pricing math");

  // 6. Verify frontend HTML/JS contracts
  const html = fs.readFileSync(path.join(root, "public", "index.html"), "utf8");
  const appJs = fs.readFileSync(path.join(root, "public", "app.js"), "utf8");
  for (const id of ["cRates", "completeShop", "completeShopForm", "cShopName", "ordersQueue", "qrBox", "printerStatusCard", "printQueueList", "analyticsSection", "exportCsvBtn", "printReportBtn", "sAllowCashAuto"]) {
    assert(html.includes(`id="${id}"`), `public/index.html missing id="${id}"`);
  }
  assert(html.includes("/supabase-config.js"), "public/index.html must load /supabase-config.js");
  assert(appJs.includes('doc(db, "public_shops", shopId)'), "Customer view must query public_shops");
  assert(appJs.includes("parsePageRangeStrict"), "Customer view must validate page ranges strictly");
  assert(appJs.includes("retryOrderPrint"), "Owner dashboard must support retryOrderPrint");
  assert(appJs.includes("cleanup-failed-order"), "Frontend must clean up failed orders in Supabase");
  assert(appJs.includes("owner-download-url"), "Frontend must download owner files via signed URL");
  console.log("PASS  5. Frontend contracts, Supabase config & public_shops integration verified");

  // 7. Verify storage-proxy Edge Function logic & Print Agent createSupabaseStorageAdapter
  const proxyMod = await import(pathToFileURL(path.join(root, "supabase", "functions", "storage-proxy", "logic.mjs")).href);
  const mem = createInMemorySupabaseStorage();
  const activeShopDoc = {
    fields: {
      plan_active: { booleanValue: true },
      account_status: { stringValue: "active" },
      plan_expires_at: { timestampValue: new Date(Date.now() + 86400000).toISOString() }
    }
  };
  const ownerOrderId = "11111111-1111-4111-8111-111111111111";
  const mockFetch = async url => {
    if (String(url).includes("/public_shops/shopOwner123")) {
      return new Response(JSON.stringify(activeShopDoc), { status: 200 });
    }
    if (String(url).includes(`/orders/${ownerOrderId}`)) {
      return new Response(JSON.stringify({
        fields: {
          shop_id: { stringValue: "shopOwner123" },
          files: {
            arrayValue: {
              values: [{ mapValue: { fields: { path: { stringValue: `uploads/shopOwner123/${ownerOrderId}/0-abcd1234-doc.pdf` }, deleted: { booleanValue: false } } } }]
            }
          }
        }
      }), { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  };

  const proxyCfg = {
    bucket: "print-files",
    firestoreBaseUrl: "https://firestore.example/documents",
    hmacSecret: "unit-test-hmac-secret"
  };

  const health = await proxyMod.handleStorageProxyRequest({
    method: "GET",
    headers: new Headers(),
    config: proxyCfg,
    storageClient: mem.client
  });
  assert.strictEqual(health.body.bucketPrivate, true);
  assert.strictEqual(health.body.maxFileBytes, 20 * 1024 * 1024);

  const prep = await proxyMod.handleStorageProxyRequest({
    method: "POST",
    headers: new Headers(),
    bodyJson: {
      action: "prepare-upload",
      shopId: "shopOwner123",
      orderId: ownerOrderId,
      files: [{ index: 0, fileName: "0-abcd1234-doc.pdf", contentType: "application/pdf", size: 1024 }]
    },
    config: proxyCfg,
    storageClient: mem.client,
    verifyFirebaseToken: async () => ({ uid: "shopOwner123" }),
    fetchImpl: mockFetch,
    rateLimiter: proxyMod.createRateLimiter({ max: 10 })
  });
  assert.strictEqual(prep.status, 200);
  assert.strictEqual(prep.body.uploads[0].bucket, "print-files");

  // Put object into simulated bucket & test Print Agent Supabase adapter with custom fetch
  const samplePdfBuf = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF");
  mem.objects.set(`print-files/${prep.body.uploads[0].path}`, samplePdfBuf);

  const supaSdk = createClient("https://loxtnccfwlwmfjujrhiq.supabase.co", "test-service-key", {
    global: {
      fetch: async (input, init) => {
        const u = new URL(typeof input === "string" ? input : input.url);
        const m = (init?.method || "GET").toUpperCase();
        if (m === "POST" && u.pathname.startsWith("/storage/v1/object/sign/print-files/")) {
          const objPath = decodeURIComponent(u.pathname.replace("/storage/v1/object/sign/print-files/", ""));
          if (!mem.objects.has(`print-files/${objPath}`)) {
            return new Response(JSON.stringify({ error: "Object not found" }), { status: 404 });
          }
          return new Response(JSON.stringify({ signedURL: `/object/sign/print-files/${objPath}?token=unit-signed` }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        if (m === "GET" && u.pathname.startsWith("/storage/v1/object/sign/print-files/")) {
          const objPath = decodeURIComponent(u.pathname.replace("/storage/v1/object/sign/print-files/", ""));
          const val = mem.objects.get(`print-files/${objPath}`);
          return val ? new Response(val, { status: 200, headers: { "Content-Type": "application/pdf" } }) : new Response("Not Found", { status: 404 });
        }
        if (m === "DELETE" && u.pathname === "/storage/v1/object/print-files") {
          const body = JSON.parse(init.body);
          for (const p of body.prefixes || []) mem.objects.delete(`print-files/${p}`);
          return new Response(JSON.stringify([]), { status: 200 });
        }
        return new Response("Unhandled", { status: 500 });
      }
    }
  });
  const adapter = agentMod.createSupabaseStorageAdapter(supaSdk, "print-files");
  const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), "fp-supa-unit-"));
  try {
    const dest = path.join(dlDir, "downloaded.pdf");
    await adapter.downloadToFile({ bucket: "print-files", path: prep.body.uploads[0].path }, dest);
    assert(fs.readFileSync(dest).equals(samplePdfBuf), "Print Agent downloaded bytes mismatch");
    await adapter.removeFile({ bucket: "print-files", path: prep.body.uploads[0].path });
    assert.strictEqual(mem.objects.has(`print-files/${prep.body.uploads[0].path}`), false);
    await assert.rejects(
      () => adapter.downloadToFile({ bucket: "print-files", path: prep.body.uploads[0].path }, dest),
      /Object not found|Supabase download failed/i
    );
  } finally {
    fs.rmSync(dlDir, { recursive: true, force: true });
  }
  console.log("PASS  6. Supabase storage-proxy Edge Function & Print Agent signed URL adapter verified");

  // 8. Verify default printer detection and payment-gated print eligibility
  const defPrinter = await agentMod.getDefaultPrinter();
  assert.strictEqual(typeof defPrinter, "string");

  const baseShop = { account_status: "active", plan_active: true, printer: "Printer A", auto_print: true, allow_cash_auto_print: false };
  const baseFiles = [{ path: "uploads/s/o/0-a.pdf", deleted: false, printed: false }];

  assert.strictEqual(
    agentMod.isOrderEligibleForPrint({ payment: "UPI", payment_status: "pending", status: "Received", files: baseFiles }, baseShop).ok,
    false
  );
  assert.strictEqual(
    agentMod.isOrderEligibleForPrint({ payment: "UPI", payment_status: "paid", status: "Received", files: baseFiles }, baseShop).ok,
    true
  );
  assert.strictEqual(
    agentMod.isOrderEligibleForPrint({ payment: "Cash", payment_status: "pending", status: "Received", files: baseFiles }, baseShop).ok,
    false
  );
  assert.strictEqual(
    agentMod.isOrderEligibleForPrint({ payment: "Cash", payment_status: "pending", status: "Received", files: baseFiles }, { ...baseShop, allow_cash_auto_print: true }).ok,
    false
  );
  assert.strictEqual(
    agentMod.isOrderEligibleForPrint({ payment: "UPI", payment_status: "refunded", status: "Received", files: baseFiles }, baseShop).ok,
    false
  );
  assert.strictEqual(
    agentMod.isOrderEligibleForPrint({ payment: "UPI", payment_status: "paid", status: "Cancelled", files: baseFiles }, baseShop).ok,
    false
  );
  assert.strictEqual(
    agentMod.isOrderEligibleForPrint({ payment: "UPI", payment_status: "paid", print_status: "cancelled", status: "Received", files: baseFiles }, baseShop).ok,
    false
  );
  assert.strictEqual(
    agentMod.isOrderEligibleForPrint({ payment: "UPI", payment_status: "paid", print_attempts: 3, print_status: "failed", status: "Received", files: baseFiles }, baseShop, 3).ok,
    false
  );
  console.log("PASS  7. Default printer API & UPI/Cash payment-gated print eligibility verified");

  // 9. Verify Asia/Kolkata analytics, income accuracy, deduplication, charts & CSV export
  const analyticsMod = await import(pathToFileURL(path.join(root, "public", "analytics.js")).href);
  const nowIst = new Date("2026-12-17T15:00:00+05:30");
  const sampleOrders = [
    // Today IST (2026-12-16T18:31Z = 2026-12-17 00:01 IST) - UPI Paid & Printed
    {
      id: "ord-1", token: "1001", customer_name: "=CMD|calc", phone: "9876543210",
      payment: "UPI", payment_status: "paid", collected_amount: 40,
      paid_at: new Date("2026-12-16T18:31:00.000Z"),
      status: "Ready", print_status: "completed", printed: true, total: 40,
      created_at: new Date("2026-12-16T18:31:00.000Z"),
      files: [
        { color: "B&W", billable_pages: 5, copies: 2, printed: true },
        { color: "Color", billable_pages: 2, copies: 1, printed: true }
      ]
    },
    // Duplicate copy of ord-1 in input array -> must NOT double-count
    {
      id: "ord-1", token: "1001", customer_name: "=CMD|calc", phone: "9876543210",
      payment: "UPI", payment_status: "paid", collected_amount: 40,
      paid_at: new Date("2026-12-16T18:31:00.000Z"),
      status: "Ready", print_status: "completed", printed: true, total: 40,
      created_at: new Date("2026-12-16T18:31:00.000Z"),
      files: [
        { color: "B&W", billable_pages: 5, copies: 2, printed: true },
        { color: "Color", billable_pages: 2, copies: 1, printed: true }
      ]
    },
    // Yesterday IST (2026-12-16T18:29Z = 2026-12-16 23:59 IST) - Cash Paid
    {
      id: "ord-2", token: "1002", customer_name: "Priya, Pune",
      payment: "Cash", payment_status: "paid", collected_amount: 25,
      paid_at: new Date("2026-12-16T18:29:00.000Z"),
      status: "Collected", print_status: "completed", printed: true, total: 25,
      created_at: new Date("2026-12-16T18:29:00.000Z"),
      files: [{ color: "B&W", billable_pages: 5, copies: 1, printed: true }]
    },
    // Today IST - Cash printed via allow_cash_auto_print, STILL UNPAID -> 0 income, 30 pending!
    {
      id: "ord-3", token: "1003", customer_name: "Unpaid Cash",
      payment: "Cash", payment_status: "pending", collected_amount: 0,
      paid_at: null, status: "Printing", print_status: "completed", printed: true, total: 30,
      created_at: new Date("2026-12-17T06:00:00.000Z"),
      files: [{ color: "Color", billable_pages: 3, copies: 1, printed: true }]
    },
    // Today IST - Refunded UPI -> 0 income!
    {
      id: "ord-4", token: "1004", customer_name: "Refunded",
      payment: "UPI", payment_status: "refunded", collected_amount: 50, refunded_amount: 50,
      paid_at: new Date("2026-12-17T05:00:00.000Z"), refunded_at: new Date("2026-12-17T05:30:00.000Z"),
      status: "Received", print_status: "cancelled", printed: false, total: 50,
      created_at: new Date("2026-12-17T05:00:00.000Z"),
      files: [{ color: "B&W", billable_pages: 10, copies: 1, printed: false }]
    },
    // Today IST - Failed print & pending payment
    {
      id: "ord-5", token: "1005", customer_name: "Failed Print",
      payment: "UPI", payment_status: "pending", collected_amount: 0,
      status: "Received", print_status: "failed", printed: false, total: 15,
      created_at: new Date("2026-12-17T07:00:00.000Z"),
      files: [{ color: "B&W", billable_pages: 5, copies: 1, printed: false }]
    }
  ];

  const todayStats = analyticsMod.computeDashboardAnalytics(sampleOrders, { filter: "today", now: nowIst });
  assert.strictEqual(todayStats.totalOrders, 4); // ord-1 (deduped), ord-3, ord-4, ord-5
  assert.strictEqual(todayStats.completedOrders, 2); // ord-1, ord-3
  assert.strictEqual(todayStats.failedOrders, 1); // ord-5
  assert.strictEqual(todayStats.cancelledOrders, 1); // ord-4
  assert.strictEqual(todayStats.bwPages, 10); // ord-1: 5*2
  assert.strictEqual(todayStats.colorPages, 5); // ord-1: 2 + ord-3: 3
  assert.strictEqual(todayStats.totalPrintedPages, 15);
  assert.strictEqual(todayStats.upiCollected, 40);
  assert.strictEqual(todayStats.cashCollected, 0);
  assert.strictEqual(todayStats.totalCollectedIncome, 40);
  assert.strictEqual(todayStats.pendingPayments, 45); // ord-3 (30) + ord-5 (15)
  assert.strictEqual(todayStats.refundedTotal, 50);

  const yestStats = analyticsMod.computeDashboardAnalytics(sampleOrders, { filter: "yesterday", now: nowIst });
  assert.strictEqual(yestStats.totalOrders, 1);
  assert.strictEqual(yestStats.cashCollected, 25);
  assert.strictEqual(yestStats.totalCollectedIncome, 25);

  const weekStats = analyticsMod.computeDashboardAnalytics(sampleOrders, { filter: "week", now: nowIst });
  assert.strictEqual(weekStats.totalCollectedIncome, 65);
  assert.strictEqual(weekStats.upiCollected, 40);
  assert.strictEqual(weekStats.cashCollected, 25);

  const customStats = analyticsMod.computeDashboardAnalytics(sampleOrders, {
    filter: "custom",
    customStart: "2026-12-16",
    customEnd: "2026-12-17",
    now: nowIst
  });
  assert.strictEqual(customStats.totalCollectedIncome, 65);

  const charts = analyticsMod.buildChartSeries(sampleOrders, { filter: "month", now: nowIst });
  assert.strictEqual(charts.dailyIncome.length, 14);
  assert.strictEqual(charts.weeklyIncome.length, 8);
  assert.strictEqual(charts.monthlyIncome.length, 12);
  assert(charts.yearlyIncome.some(y => y.key === "2026" && y.total === 65));
  assert.strictEqual(charts.pageComparison.bwPages, 15); // week/month includes ord-2 (5 B&W)
  assert.strictEqual(charts.pageComparison.colorPages, 5);

  const report = analyticsMod.buildReportData(sampleOrders, { period: "daily", now: nowIst });
  const csv = analyticsMod.generateReportCsv(report, 'Alpha "Print", Shop');
  assert(csv.startsWith("\uFEFF"));
  assert(csv.includes("'=CMD|calc"), "CSV must neutralize spreadsheet formula injection");
  assert(csv.includes('"Alpha ""Print"", Shop"'));
  assert(csv.includes("40.00"));
  console.log("PASS  8. IST analytics, income accuracy, deduplication, charts & CSV export verified");

  // 9. Razorpay Live Mode Checkout backend logic, HMAC verification & analytics
  const razorpayLogic = await import("../supabase/functions/razorpay-payment/logic.mjs");
  const LIVE_KEY_ID = "rzp_live_unit_key123";
  const TEST_KEY_SECRET = "unit_secret_only_for_tests";

  assert.throws(
    () => razorpayLogic.assertLiveModeCredentials(LIVE_KEY_ID, TEST_KEY_SECRET, ""),
    err => err instanceof razorpayLogic.HttpError && err.status === 500 && err.code === "razorpay_mode_invalid"
  );
  assert.throws(
    () => razorpayLogic.assertLiveModeCredentials(LIVE_KEY_ID, TEST_KEY_SECRET, "test"),
    err => err instanceof razorpayLogic.HttpError && err.status === 500 && err.code === "test_mode_blocked"
  );
  assert.throws(
    () => razorpayLogic.assertLiveModeCredentials("rzp_test_blocked", TEST_KEY_SECRET, "live"),
    err => err instanceof razorpayLogic.HttpError && err.status === 500 && err.code === "test_mode_blocked"
  );
  assert.throws(
    () => razorpayLogic.assertLiveModeCredentials("invalid_key_123", TEST_KEY_SECRET, "live"),
    err => err instanceof razorpayLogic.HttpError && err.status === 500 && err.code === "invalid_razorpay_key"
  );
  assert.throws(
    () => razorpayLogic.assertLiveModeCredentials(LIVE_KEY_ID, "rzp_live_swapped_secret", "live"),
    err => err instanceof razorpayLogic.HttpError && err.status === 500 && err.code === "razorpay_key_mismatch"
  );
  razorpayLogic.assertLiveModeCredentials(LIVE_KEY_ID, TEST_KEY_SECRET, "live");

  const testOrderId = "11111111-2222-4333-8444-555555555555";
  const rzpOrderId = "order_TestUnit001";
  const rzpPayId = "pay_TestUnit001";

  const orderState = {
    exists: true,
    updateTime: "2026-12-17T12:00:00Z",
    data: {
      id: testOrderId,
      shop_id: "shop-rzp-1",
      customer_uid: "cust-uid-1",
      payment: "Razorpay",
      payment_status: "pending",
      total: 10,
      verified_total: 42.5,
      collected_amount: 0
    }
  };
  const shopState = {
    exists: true,
    updateTime: "2026-12-17T10:00:00Z",
    data: {
      id: "shop-rzp-1",
      shop_name: "Campus Print",
      plan_active: true,
      account_status: "active",
      plan_expires_at: new Date(Date.now() + 10 * 86400000).toISOString()
    }
  };

  let markPaidCalls = 0;
  let lastSavedOrderDetails = null;
  let mockFetchedPayment = null;

  const mockFirestore = {
    getOrder: async id => (id === testOrderId ? orderState : { exists: false, data: null }),
    getPublicShop: async id => (id === "shop-rzp-1" ? shopState : { exists: false, data: null }),
    setOrderRazorpayDetails: async (_id, _ut, details) => {
      lastSavedOrderDetails = details;
      orderState.data.razorpay_order_id = details.razorpayOrderId;
      orderState.data.razorpay_amount_paise = details.amountPaise;
    },
    markOrderPaid: async (_id, _ut, payload) => {
      markPaidCalls += 1;
      orderState.data.payment_method = payload.paymentMethod;
      orderState.data.payment_status = "paid";
      orderState.data.collected_amount = payload.collectedAmount;
      orderState.data.payment_ref = payload.paymentRef;
      orderState.data.razorpay_order_id = payload.razorpayOrderId;
      orderState.data.razorpay_payment_id = payload.razorpayPaymentId;
    }
  };

  let createdRzpPayload = null;
  let verifyConnCalls = 0;
  const mockRzpApi = {
    verifyConnection: async () => {
      verifyConnCalls += 1;
      return { connected: true, entity: "collection" };
    },
    createOrder: async params => {
      createdRzpPayload = params;
      return { id: rzpOrderId, amount: params.amount, currency: params.currency };
    },
    fetchPayment: async () => mockFetchedPayment
  };

  const authHeaders = new Headers({ Authorization: "Bearer valid-fb-token" });
  const emptyHeaders = new Headers();
  const baseCfg = {
    razorpayMode: "live",
    razorpayKeyId: LIVE_KEY_ID,
    razorpayKeySecret: TEST_KEY_SECRET,
    firebaseProjectId: "fastprint-app-2026"
  };

  // Safe /verify-config route checks Firebase Auth + Live Mode + Razorpay connectivity without leaking keys
  await assert.rejects(
    razorpayLogic.handleRazorpayRequest({
      method: "POST",
      pathname: "/razorpay-payment/verify-config",
      headers: emptyHeaders,
      bodyJson: {},
      config: baseCfg,
      firestore: mockFirestore,
      razorpayApi: mockRzpApi,
      verifyFirebaseToken: async () => ({ uid: "cust-uid-1" })
    }),
    err => err.status === 401 && err.code === "unauthenticated"
  );
  const cfgCheckRes = await razorpayLogic.handleRazorpayRequest({
    method: "POST",
    pathname: "/razorpay-payment/verify-config",
    headers: authHeaders,
    bodyJson: {},
    config: baseCfg,
    firestore: mockFirestore,
    razorpayApi: mockRzpApi,
    verifyFirebaseToken: async () => ({ uid: "cust-uid-1" })
  });
  assert.strictEqual(cfgCheckRes.status, 200);
  assert.strictEqual(cfgCheckRes.body.mode, "live");
  assert.strictEqual(cfgCheckRes.body.keyMode, "rzp_live");
  assert.strictEqual(cfgCheckRes.body.razorpayConnected, true);
  assert.strictEqual(cfgCheckRes.body.keyId, undefined);
  assert.strictEqual(verifyConnCalls, 1);

  // Unauthenticated request rejected (401)
  await assert.rejects(
    razorpayLogic.handleRazorpayRequest({
      method: "POST",
      pathname: "/razorpay-payment/create-order",
      headers: emptyHeaders,
      bodyJson: { orderId: testOrderId },
      config: baseCfg,
      firestore: mockFirestore,
      razorpayApi: mockRzpApi,
      verifyFirebaseToken: async () => ({ uid: "cust-uid-1" })
    }),
    err => err.status === 401 && err.code === "unauthenticated"
  );

  // Wrong customer UID rejected (403)
  await assert.rejects(
    razorpayLogic.handleRazorpayRequest({
      method: "POST",
      pathname: "/razorpay-payment/create-order",
      headers: authHeaders,
      bodyJson: { orderId: testOrderId },
      config: baseCfg,
      firestore: mockFirestore,
      razorpayApi: mockRzpApi,
      verifyFirebaseToken: async () => ({ uid: "cust-uid-OTHER" })
    }),
    err => err.status === 403 && err.code === "order_forbidden"
  );

  // Sub-100 paise rejected (400)
  const tinyOrderId = "11111111-2222-4333-8444-666666666666";
  await assert.rejects(
    razorpayLogic.handleRazorpayRequest({
      method: "POST",
      pathname: "/razorpay-payment/create-order",
      headers: authHeaders,
      bodyJson: { orderId: tinyOrderId },
      config: baseCfg,
      firestore: {
        ...mockFirestore,
        getOrder: async () => ({
          exists: true,
          data: { id: tinyOrderId, shop_id: "shop-rzp-1", customer_uid: "cust-uid-1", total: 0.5, payment_status: "pending" }
        })
      },
      razorpayApi: mockRzpApi,
      verifyFirebaseToken: async () => ({ uid: "cust-uid-1" })
    }),
    err => err.status === 400 && err.code === "amount_below_minimum"
  );

  // Create order uses authoritative Firestore verified_total (4250 paise), ignoring client amount
  const createRes = await razorpayLogic.handleRazorpayRequest({
    method: "POST",
    pathname: "/razorpay-payment/create-order",
    headers: authHeaders,
    bodyJson: { orderId: testOrderId, amount: 1 },
    config: baseCfg,
    firestore: mockFirestore,
    razorpayApi: mockRzpApi,
    verifyFirebaseToken: async () => ({ uid: "cust-uid-1" })
  });
  assert.strictEqual(createRes.status, 200);
  assert.strictEqual(createdRzpPayload.amount, 4250);
  assert.strictEqual(createdRzpPayload.currency, "INR");
  assert.strictEqual(createRes.body.razorpayOrderId, rzpOrderId);
  assert.strictEqual(createRes.body.amount, 4250);
  assert.strictEqual(lastSavedOrderDetails.amountPaise, 4250);

  const validSig = await razorpayLogic.computeHmacSha256Hex(TEST_KEY_SECRET, `${rzpOrderId}|${rzpPayId}`);
  assert.strictEqual(
    await razorpayLogic.verifyRazorpaySignature({ orderId: rzpOrderId, paymentId: rzpPayId, signature: validSig, keySecret: TEST_KEY_SECRET }),
    true
  );

  // Invalid signature rejected (400)
  await assert.rejects(
    razorpayLogic.handleRazorpayRequest({
      method: "POST",
      pathname: "/razorpay-payment/verify-payment",
      headers: authHeaders,
      bodyJson: { orderId: testOrderId, razorpay_order_id: rzpOrderId, razorpay_payment_id: rzpPayId, razorpay_signature: "0".repeat(64) },
      config: baseCfg,
      firestore: mockFirestore,
      razorpayApi: mockRzpApi,
      verifyFirebaseToken: async () => ({ uid: "cust-uid-1" })
    }),
    err => err.status === 400 && err.code === "invalid_signature"
  );

  // Amount mismatch rejected (400)
  mockFetchedPayment = { id: rzpPayId, order_id: rzpOrderId, currency: "INR", amount: 100, status: "captured" };
  await assert.rejects(
    razorpayLogic.handleRazorpayRequest({
      method: "POST",
      pathname: "/razorpay-payment/verify-payment",
      headers: authHeaders,
      bodyJson: { orderId: testOrderId, razorpay_order_id: rzpOrderId, razorpay_payment_id: rzpPayId, razorpay_signature: validSig },
      config: baseCfg,
      firestore: mockFirestore,
      razorpayApi: mockRzpApi,
      verifyFirebaseToken: async () => ({ uid: "cust-uid-1" })
    }),
    err => err.status === 400 && err.code === "amount_mismatch"
  );

  // Payment/order mismatch rejected (400)
  mockFetchedPayment = { id: rzpPayId, order_id: "order_Wrong", currency: "INR", amount: 4250, status: "captured" };
  await assert.rejects(
    razorpayLogic.handleRazorpayRequest({
      method: "POST",
      pathname: "/razorpay-payment/verify-payment",
      headers: authHeaders,
      bodyJson: { orderId: testOrderId, razorpay_order_id: rzpOrderId, razorpay_payment_id: rzpPayId, razorpay_signature: validSig },
      config: baseCfg,
      firestore: mockFirestore,
      razorpayApi: mockRzpApi,
      verifyFirebaseToken: async () => ({ uid: "cust-uid-1" })
    }),
    err => err.status === 400 && err.code === "payment_order_mismatch"
  );

  // Uncaptured / failed payment rejected (400)
  mockFetchedPayment = { id: rzpPayId, order_id: rzpOrderId, currency: "INR", amount: 4250, status: "failed" };
  await assert.rejects(
    razorpayLogic.handleRazorpayRequest({
      method: "POST",
      pathname: "/razorpay-payment/verify-payment",
      headers: authHeaders,
      bodyJson: { orderId: testOrderId, razorpay_order_id: rzpOrderId, razorpay_payment_id: rzpPayId, razorpay_signature: validSig },
      config: baseCfg,
      firestore: mockFirestore,
      razorpayApi: mockRzpApi,
      verifyFirebaseToken: async () => ({ uid: "cust-uid-1" })
    }),
    err => err.status === 400 && err.code === "payment_not_captured"
  );
  assert.strictEqual(markPaidCalls, 0);

  // Captured payment marks order paid once
  mockFetchedPayment = { id: rzpPayId, order_id: rzpOrderId, currency: "INR", amount: 4250, status: "captured" };
  const verifyRes = await razorpayLogic.handleRazorpayRequest({
    method: "POST",
    pathname: "/razorpay-payment/verify-payment",
    headers: authHeaders,
    bodyJson: { orderId: testOrderId, razorpay_order_id: rzpOrderId, razorpay_payment_id: rzpPayId, razorpay_signature: validSig },
    config: baseCfg,
    firestore: mockFirestore,
    razorpayApi: mockRzpApi,
    verifyFirebaseToken: async () => ({ uid: "cust-uid-1" })
  });
  assert.strictEqual(verifyRes.status, 200);
  assert.strictEqual(verifyRes.body.alreadyPaid, false);
  assert.strictEqual(verifyRes.body.collectedAmount, 42.5);
  assert.strictEqual(markPaidCalls, 1);

  // Duplicate verification with same payment ID is idempotent (no duplicate Firestore write)
  const dupRes = await razorpayLogic.handleRazorpayRequest({
    method: "POST",
    pathname: "/razorpay-payment/verify-payment",
    headers: authHeaders,
    bodyJson: { orderId: testOrderId, razorpay_order_id: rzpOrderId, razorpay_payment_id: rzpPayId, razorpay_signature: validSig },
    config: baseCfg,
    firestore: mockFirestore,
    razorpayApi: mockRzpApi,
    verifyFirebaseToken: async () => ({ uid: "cust-uid-1" })
  });
  assert.strictEqual(dupRes.status, 200);
  assert.strictEqual(dupRes.body.alreadyPaid, true);
  assert.strictEqual(markPaidCalls, 1);

  // Different payment ID on already-paid order returns 409 conflict
  await assert.rejects(
    razorpayLogic.handleRazorpayRequest({
      method: "POST",
      pathname: "/razorpay-payment/verify-payment",
      headers: authHeaders,
      bodyJson: { orderId: testOrderId, razorpay_order_id: rzpOrderId, razorpay_payment_id: "pay_Second999", razorpay_signature: validSig },
      config: baseCfg,
      firestore: mockFirestore,
      razorpayApi: mockRzpApi,
      verifyFirebaseToken: async () => ({ uid: "cust-uid-1" })
    }),
    err => err.status === 409 && err.code === "already_paid"
  );

  // Tampered client order total rejected by backend price recalculation
  const pricedShop = {
    exists: true,
    updateTime: "t-price",
    data: {
      id: "shop-rzp-1",
      shop_name: "Campus Print",
      plan_active: true,
      account_status: "active",
      plan_expires_at: new Date(Date.now() + 10 * 86400000).toISOString(),
      rates: { bw: 2, bw_double: 3, color: 10, color_double: 15, spiral: 30, staple: 2, express: 10 }
    }
  };
  const tamperedOrderId = "11111111-2222-4333-8444-777777777777";
  const tamperedOrder = {
    exists: true,
    updateTime: "t-tamper",
    data: {
      id: tamperedOrderId,
      shop_id: "shop-rzp-1",
      customer_uid: "cust-uid-1",
      payment: "Razorpay",
      payment_status: "pending",
      total: 1,
      files: [{ page_count: 5, billable_pages: 5, pages: "", copies: 1, color: "B&W", sides: "Double", binding: "None", urgency: "Normal" }]
    }
  };
  await assert.rejects(
    razorpayLogic.handleRazorpayRequest({
      method: "POST",
      pathname: "/razorpay-payment/create-order",
      headers: authHeaders,
      bodyJson: { orderId: tamperedOrderId },
      config: baseCfg,
      firestore: { ...mockFirestore, getOrder: async () => tamperedOrder, getPublicShop: async () => pricedShop },
      razorpayApi: mockRzpApi,
      verifyFirebaseToken: async () => ({ uid: "cust-uid-1" })
    }),
    err => err.status === 400 && err.code === "price_mismatch"
  );

  // Trusted Razorpay Refund endpoint (/refund-payment) verifies owner, calls Razorpay API, and guards duplicate refunds
  let markRefundCalls = 0;
  const refundOrderState = {
    exists: true,
    updateTime: "t-ref-1",
    data: {
      id: testOrderId,
      shop_id: "shop-rzp-1",
      customer_uid: "cust-uid-1",
      payment: "Razorpay",
      payment_method: "razorpay",
      payment_status: "paid",
      collected_amount: 42.5,
      razorpay_payment_id: rzpPayId
    }
  };
  const refundFirestore = {
    ...mockFirestore,
    getOrder: async () => refundOrderState,
    markOrderRefunded: async (_id, _ut, payload) => {
      markRefundCalls += 1;
      refundOrderState.data.payment_status = "refunded";
      refundOrderState.data.refunded_amount = payload.refundedAmount;
      refundOrderState.data.razorpay_refund_id = payload.razorpayRefundId;
    }
  };
  const refundRzpApi = {
    ...mockRzpApi,
    refundPayment: async (pid, amtPaise) => ({ id: "rfnd_unit_1", payment_id: pid, amount: amtPaise })
  };
  await assert.rejects(
    razorpayLogic.handleRazorpayRequest({
      method: "POST",
      pathname: "/razorpay-payment/refund-payment",
      headers: authHeaders,
      bodyJson: { orderId: testOrderId },
      config: baseCfg,
      firestore: refundFirestore,
      razorpayApi: refundRzpApi,
      verifyFirebaseToken: async () => ({ uid: "cust-uid-1" })
    }),
    err => err.status === 403 && err.code === "order_forbidden"
  );
  const refundRes = await razorpayLogic.handleRazorpayRequest({
    method: "POST",
    pathname: "/razorpay-payment/refund-payment",
    headers: authHeaders,
    bodyJson: { orderId: testOrderId },
    config: baseCfg,
    firestore: refundFirestore,
    razorpayApi: refundRzpApi,
    verifyFirebaseToken: async () => ({ uid: "shop-rzp-1" })
  });
  assert.strictEqual(refundRes.status, 200);
  assert.strictEqual(refundRes.body.paymentStatus, "refunded");
  assert.strictEqual(refundRes.body.refundedAmount, 42.5);
  assert.strictEqual(markRefundCalls, 1);
  await assert.rejects(
    razorpayLogic.handleRazorpayRequest({
      method: "POST",
      pathname: "/razorpay-payment/refund-payment",
      headers: authHeaders,
      bodyJson: { orderId: testOrderId },
      config: baseCfg,
      firestore: refundFirestore,
      razorpayApi: refundRzpApi,
      verifyFirebaseToken: async () => ({ uid: "shop-rzp-1" })
    }),
    err => err.status === 409 && err.code === "already_refunded"
  );

  // Verified Webhook (/webhook) rejects missing/bad signatures & marks payment idempotently
  const webhookPayloadObj = { event: "payment.captured", payload: { payment: { entity: { id: "pay_wh_1", order_id: rzpOrderId } } } };
  const webhookRaw = JSON.stringify(webhookPayloadObj);
  await assert.rejects(
    razorpayLogic.handleRazorpayRequest({
      method: "POST",
      pathname: "/razorpay-payment/webhook",
      headers: new Headers(),
      bodyJson: webhookPayloadObj,
      rawBody: webhookRaw,
      config: baseCfg,
      firestore: mockFirestore,
      razorpayApi: mockRzpApi,
      verifyFirebaseToken: async () => ({ uid: "cust-uid-1" })
    }),
    err => err.status === 500 && err.code === "webhook_not_configured"
  );
  await assert.rejects(
    razorpayLogic.handleRazorpayRequest({
      method: "POST",
      pathname: "/razorpay-payment/webhook",
      headers: new Headers({ "x-razorpay-signature": "0".repeat(64) }),
      bodyJson: webhookPayloadObj,
      rawBody: webhookRaw,
      config: { ...baseCfg, razorpayWebhookSecret: "wh_secret_123" },
      firestore: mockFirestore,
      razorpayApi: mockRzpApi,
      verifyFirebaseToken: async () => ({ uid: "cust-uid-1" })
    }),
    err => err.status === 400 && err.code === "invalid_signature"
  );
  const whOrderDoc = {
    exists: true,
    updateTime: "t-wh-1",
    data: { id: testOrderId, shop_id: "shop-rzp-1", customer_uid: "cust-uid-1", payment: "Razorpay", payment_status: "pending", total: 42.5, verified_total: 42.5, razorpay_order_id: rzpOrderId }
  };
  let whPaidCalls = 0;
  const whFirestore = {
    ...mockFirestore,
    getOrder: async () => whOrderDoc,
    markOrderPaid: async () => {
      whPaidCalls += 1;
      whOrderDoc.data.payment_status = "paid";
    }
  };
  const whSig = await razorpayLogic.computeHmacSha256Hex("wh_secret_123", webhookRaw);
  const whRes = await razorpayLogic.handleRazorpayRequest({
    method: "POST",
    pathname: "/razorpay-payment/webhook",
    headers: new Headers({ "x-razorpay-signature": whSig }),
    bodyJson: webhookPayloadObj,
    rawBody: webhookRaw,
    config: { ...baseCfg, razorpayWebhookSecret: "wh_secret_123" },
    firestore: whFirestore,
    razorpayApi: { ...mockRzpApi, fetchPayment: async () => ({ id: "pay_wh_1", order_id: rzpOrderId, currency: "INR", amount: 4250, status: "captured", notes: { fastprint_order_id: testOrderId } }) },
    verifyFirebaseToken: async () => ({ uid: "cust-uid-1" })
  });
  assert.strictEqual(whRes.status, 200);
  assert.strictEqual(whRes.body.alreadyPaid, false);
  assert.strictEqual(whPaidCalls, 1);

  // Analytics counts verified Razorpay separately from UPI & Cash and prevents duplicate counting
  const rzpOrderPaid = {
    id: testOrderId,
    token: "2001",
    customer_name: "Rzp Customer",
    payment: "Razorpay",
    payment_method: "razorpay",
    payment_status: "paid",
    collected_amount: 42.5,
    paid_at: new Date("2026-12-17T08:30:00.000Z"),
    status: "Ready",
    print_status: "completed",
    printed: true,
    total: 42.5,
    created_at: new Date("2026-12-17T08:29:00.000Z"),
    files: [{ color: "B&W", billable_pages: 5, copies: 1, printed: true }]
  };
  const rzpStats = analyticsMod.computeDashboardAnalytics([rzpOrderPaid, rzpOrderPaid, ...sampleOrders], {
    filter: "today",
    now: nowIst
  });
  assert.strictEqual(rzpStats.razorpayCollected, 42.5);
  assert.strictEqual(rzpStats.upiCollected, 40);
  assert.strictEqual(rzpStats.totalCollectedIncome, 82.5);
  console.log("PASS  9. Razorpay backend logic, HMAC verification, duplicate guard & analytics integration verified");

  // 10. Razorpay Subscription Checkout, validity windows, renewals & security contracts
  assert.deepStrictEqual(
    {
      w: razorpayLogic.SUBSCRIPTION_PLANS.weekly,
      m: razorpayLogic.SUBSCRIPTION_PLANS.monthly,
      y: razorpayLogic.SUBSCRIPTION_PLANS.yearly
    },
    {
      w: { id: "weekly", label: "Weekly", amountInr: 49, amountPaise: 4900, days: 7 },
      m: { id: "monthly", label: "Monthly", amountInr: 149, amountPaise: 14900, days: 28 },
      y: { id: "yearly", label: "Yearly", amountInr: 999, amountPaise: 99900, days: 365 }
    }
  );

  const nowSubMs = Date.UTC(2026, 11, 17, 18, 0, 0);
  const DAY = razorpayLogic.DAY_MS;

  // Validity math: expired starts from nowMs; early renewal extends existing expiry
  const expWindow = razorpayLogic.calculateSubscriptionWindow({
    existingExpiresAt: new Date(nowSubMs - 3 * DAY).toISOString(),
    existingStartedAt: new Date(nowSubMs - 40 * DAY).toISOString(),
    planDays: 7,
    nowMs: nowSubMs
  });
  assert.strictEqual(expWindow.isEarlyRenewal, false);
  assert.strictEqual(expWindow.startedAtMs, nowSubMs);
  assert.strictEqual(expWindow.expiresAtMs, nowSubMs + 7 * DAY);
  assert.strictEqual(expWindow.remainingDays, 7);

  const earlyWindow = razorpayLogic.calculateSubscriptionWindow({
    existingExpiresAt: new Date(nowSubMs + 5 * DAY).toISOString(),
    existingStartedAt: new Date(nowSubMs - 10 * DAY).toISOString(),
    planDays: 28,
    nowMs: nowSubMs
  });
  assert.strictEqual(earlyWindow.isEarlyRenewal, true);
  assert.strictEqual(earlyWindow.startedAtMs, nowSubMs - 10 * DAY);
  assert.strictEqual(earlyWindow.expiresAtMs, nowSubMs + 33 * DAY);
  assert.strictEqual(earlyWindow.remainingDays, 33);

  const subShopUid = "owner-shop-sub-1";
  let subShopData = {
    id: subShopUid,
    owner_uid: subShopUid,
    owner_email: "owner@fastprint.test",
    shop_name: "Sub Print Shop",
    phone: "9876543210",
    account_status: "active",
    plan: "trial",
    plan_active: true,
    plan_expires_at: new Date(nowSubMs - 2 * DAY).toISOString(), // expired 2 days ago
    created_at: new Date(nowSubMs - 32 * DAY).toISOString()
  };
  const subPaymentStore = new Map();
  let subActivateCount = 0;
  let subOrderSeq = 0;
  let mockSubPaymentResp = null;

  const subFirestore = {
    ...mockFirestore,
    getShop: async uid => (uid === subShopUid ? { exists: true, updateTime: "t1", data: { ...subShopData } } : { exists: false, data: null }),
    getSubscriptionPayment: async payId =>
      subPaymentStore.has(payId)
        ? { exists: true, data: { ...subPaymentStore.get(payId) } }
        : { exists: false, data: null },
    setShopSubscriptionOrder: async (uid, _ut, { plan, razorpayOrderId }) => {
      assert.strictEqual(uid, subShopUid);
      subShopData.pending_subscription_plan = plan;
      subShopData.pending_subscription_order_id = razorpayOrderId;
    },
    activateShopSubscription: async (uid, _ut, payload) => {
      subActivateCount += 1;
      subShopData = {
        ...subShopData,
        plan: payload.plan,
        subscription_status: "active",
        subscription_started_at: payload.subscriptionStartedAtIso,
        plan_expires_at: payload.planExpiresAtIso,
        plan_active: true,
        payment_status: "paid",
        payment_amount: payload.amountInr,
        payment_method: "razorpay",
        razorpay_order_id: payload.razorpayOrderId,
        razorpay_payment_id: payload.razorpayPaymentId,
        pending_subscription_plan: "",
        pending_subscription_order_id: ""
      };
      subPaymentStore.set(payload.razorpayPaymentId, {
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
        subscription_started_at: payload.subscriptionStartedAtIso,
        plan_expires_at: payload.planExpiresAtIso
      });
    }
  };
  let lastCreatedSubRzp = null;
  const subRzpApi = {
    createOrder: async params => {
      subOrderSeq += 1;
      lastCreatedSubRzp = params;
      return { id: `order_sub_${subOrderSeq}`, amount: params.amount, currency: params.currency };
    },
    fetchPayment: async () => mockSubPaymentResp
  };
  const ownerAuthToken = async () => ({ uid: subShopUid, email: "owner@fastprint.test" });

  // Unauthenticated & invalid plan rejected
  await assert.rejects(
    razorpayLogic.handleRazorpayRequest({
      method: "POST",
      pathname: "/razorpay-payment/create-subscription-order",
      headers: emptyHeaders,
      bodyJson: { plan: "monthly" },
      nowMs: nowSubMs,
      config: baseCfg,
      firestore: subFirestore,
      razorpayApi: subRzpApi,
      verifyFirebaseToken: ownerAuthToken
    }),
    err => err.status === 401 && err.code === "unauthenticated"
  );
  await assert.rejects(
    razorpayLogic.handleRazorpayRequest({
      method: "POST",
      pathname: "/razorpay-payment/create-subscription-order",
      headers: authHeaders,
      bodyJson: { plan: "enterprise" },
      nowMs: nowSubMs,
      config: baseCfg,
      firestore: subFirestore,
      razorpayApi: subRzpApi,
      verifyFirebaseToken: ownerAuthToken
    }),
    err => err.status === 400 && err.code === "invalid_plan"
  );

  // Weekly plan (₹49 / 7 days) on expired shop -> starts from nowMs
  const wOrder = await razorpayLogic.handleRazorpayRequest({
    method: "POST",
    pathname: "/razorpay-payment/create-subscription-order",
    headers: authHeaders,
    bodyJson: { plan: "weekly", amount: 1 },
    nowMs: nowSubMs,
    config: baseCfg,
    firestore: subFirestore,
    razorpayApi: subRzpApi,
    verifyFirebaseToken: ownerAuthToken
  });
  assert.strictEqual(wOrder.status, 200);
  assert.strictEqual(lastCreatedSubRzp.amount, 4900);
  assert.strictEqual(wOrder.body.amount, 4900);
  assert.strictEqual(wOrder.body.days, 7);
  // Creating order alone (or cancelling checkout) must NOT activate plan
  assert.strictEqual(subActivateCount, 0);
  assert.strictEqual(subShopData.plan, "trial");

  const wOrderId = wOrder.body.razorpayOrderId;
  const wPayId = "pay_sub_weekly_1";
  const wSig = await razorpayLogic.computeHmacSha256Hex(TEST_KEY_SECRET, `${wOrderId}|${wPayId}`);

  // Invalid signature rejected
  await assert.rejects(
    razorpayLogic.handleRazorpayRequest({
      method: "POST",
      pathname: "/razorpay-payment/verify-subscription-payment",
      headers: authHeaders,
      bodyJson: { plan: "weekly", razorpay_order_id: wOrderId, razorpay_payment_id: wPayId, razorpay_signature: "f".repeat(64) },
      nowMs: nowSubMs,
      config: baseCfg,
      firestore: subFirestore,
      razorpayApi: subRzpApi,
      verifyFirebaseToken: ownerAuthToken
    }),
    err => err.status === 400 && err.code === "invalid_signature"
  );

  // Failed payment rejected
  mockSubPaymentResp = { id: wPayId, order_id: wOrderId, currency: "INR", amount: 4900, status: "failed" };
  await assert.rejects(
    razorpayLogic.handleRazorpayRequest({
      method: "POST",
      pathname: "/razorpay-payment/verify-subscription-payment",
      headers: authHeaders,
      bodyJson: { plan: "weekly", razorpay_order_id: wOrderId, razorpay_payment_id: wPayId, razorpay_signature: wSig },
      nowMs: nowSubMs,
      config: baseCfg,
      firestore: subFirestore,
      razorpayApi: subRzpApi,
      verifyFirebaseToken: ownerAuthToken
    }),
    err => err.status === 400 && err.code === "payment_not_captured"
  );
  assert.strictEqual(subActivateCount, 0);

  // Successful Weekly verification (₹49 -> +7 days from nowSubMs)
  mockSubPaymentResp = { id: wPayId, order_id: wOrderId, currency: "INR", amount: 4900, status: "captured" };
  const wVerify = await razorpayLogic.handleRazorpayRequest({
    method: "POST",
    pathname: "/razorpay-payment/verify-subscription-payment",
    headers: authHeaders,
    bodyJson: { plan: "weekly", razorpay_order_id: wOrderId, razorpay_payment_id: wPayId, razorpay_signature: wSig },
    nowMs: nowSubMs,
    config: baseCfg,
    firestore: subFirestore,
    razorpayApi: subRzpApi,
    verifyFirebaseToken: ownerAuthToken
  });
  assert.strictEqual(wVerify.status, 200);
  assert.strictEqual(wVerify.body.alreadyActivated, false);
  assert.strictEqual(wVerify.body.plan, "weekly");
  assert.strictEqual(wVerify.body.paymentAmount, 49);
  assert.strictEqual(wVerify.body.remainingDays, 7);
  assert.strictEqual(subActivateCount, 1);

  // Duplicate callback blocked cleanly (idempotent 200 without double extension)
  const wDup = await razorpayLogic.handleRazorpayRequest({
    method: "POST",
    pathname: "/razorpay-payment/verify-subscription-payment",
    headers: authHeaders,
    bodyJson: { plan: "weekly", razorpay_order_id: wOrderId, razorpay_payment_id: wPayId, razorpay_signature: wSig },
    nowMs: nowSubMs,
    config: baseCfg,
    firestore: subFirestore,
    razorpayApi: subRzpApi,
    verifyFirebaseToken: ownerAuthToken
  });
  assert.strictEqual(wDup.status, 200);
  assert.strictEqual(wDup.body.alreadyActivated, true);
  assert.strictEqual(subActivateCount, 1);

  // Early renewal 2 days later -> Monthly (₹149 / +28 days onto remaining 5 days = 33 days)
  const twoDaysLaterMs = nowSubMs + 2 * DAY;
  const mOrder = await razorpayLogic.handleRazorpayRequest({
    method: "POST",
    pathname: "/razorpay-payment/create-subscription-order",
    headers: authHeaders,
    bodyJson: { plan: "monthly" },
    nowMs: twoDaysLaterMs,
    config: baseCfg,
    firestore: subFirestore,
    razorpayApi: subRzpApi,
    verifyFirebaseToken: ownerAuthToken
  });
  assert.strictEqual(mOrder.body.amount, 14900);
  assert.strictEqual(mOrder.body.days, 28);
  const mPayId = "pay_sub_monthly_2";
  const mSig = await razorpayLogic.computeHmacSha256Hex(TEST_KEY_SECRET, `${mOrder.body.razorpayOrderId}|${mPayId}`);
  mockSubPaymentResp = { id: mPayId, order_id: mOrder.body.razorpayOrderId, currency: "INR", amount: 14900, status: "captured" };
  const mVerify = await razorpayLogic.handleRazorpayRequest({
    method: "POST",
    pathname: "/razorpay-payment/verify-subscription-payment",
    headers: authHeaders,
    bodyJson: { plan: "monthly", razorpay_order_id: mOrder.body.razorpayOrderId, razorpay_payment_id: mPayId, razorpay_signature: mSig },
    nowMs: twoDaysLaterMs,
    config: baseCfg,
    firestore: subFirestore,
    razorpayApi: subRzpApi,
    verifyFirebaseToken: ownerAuthToken
  });
  assert.strictEqual(mVerify.body.isRenewal, true);
  assert.strictEqual(mVerify.body.paymentAmount, 149);
  assert.strictEqual(mVerify.body.remainingDays, 33);

  // Yearly early renewal (+365 days onto 33 remaining days = 398 days)
  const yOrder = await razorpayLogic.handleRazorpayRequest({
    method: "POST",
    pathname: "/razorpay-payment/create-subscription-order",
    headers: authHeaders,
    bodyJson: { plan: "yearly" },
    nowMs: twoDaysLaterMs,
    config: baseCfg,
    firestore: subFirestore,
    razorpayApi: subRzpApi,
    verifyFirebaseToken: ownerAuthToken
  });
  assert.strictEqual(yOrder.body.amount, 99900);
  assert.strictEqual(yOrder.body.days, 365);
  const yPayId = "pay_sub_yearly_3";
  const ySig = await razorpayLogic.computeHmacSha256Hex(TEST_KEY_SECRET, `${yOrder.body.razorpayOrderId}|${yPayId}`);
  mockSubPaymentResp = { id: yPayId, order_id: yOrder.body.razorpayOrderId, currency: "INR", amount: 99900, status: "captured" };
  const yVerify = await razorpayLogic.handleRazorpayRequest({
    method: "POST",
    pathname: "/razorpay-payment/verify-subscription-payment",
    headers: authHeaders,
    bodyJson: { plan: "yearly", razorpay_order_id: yOrder.body.razorpayOrderId, razorpay_payment_id: yPayId, razorpay_signature: ySig },
    nowMs: twoDaysLaterMs,
    config: baseCfg,
    firestore: subFirestore,
    razorpayApi: subRzpApi,
    verifyFirebaseToken: ownerAuthToken
  });
  assert.strictEqual(yVerify.body.paymentAmount, 999);
  assert.strictEqual(yVerify.body.remainingDays, 398);

  // Frontend contracts verify real Razorpay subscription checkout & zero manual fake QR fallback
  const repoRoot = path.resolve(__dirname, "..");
  const subIndexHtml = fs.readFileSync(path.join(repoRoot, "public", "index.html"), "utf8");
  const subAppJs = fs.readFileSync(path.join(repoRoot, "public", "app.js"), "utf8");
  assert(subIndexHtml.includes('id="reqWeeklyBtn"') && subIndexHtml.includes('id="reqMonthlyBtn"') && subIndexHtml.includes('id="reqYearlyBtn"'));
  assert(subIndexHtml.includes("₹49") && subIndexHtml.includes("₹149") && subIndexHtml.includes("₹999"));
  assert(subIndexHtml.includes("7 days") && subIndexHtml.includes("28 days") && subIndexHtml.includes("365 days"));
  assert(subAppJs.includes("/create-subscription-order") && subAppJs.includes("/verify-subscription-payment"));
  assert(!subAppJs.includes("renderPlanPaymentNote"));
  console.log("PASS 10. Razorpay Subscription checkout (Weekly ₹49, Monthly ₹149, Yearly ₹999), renewals, duplicates & UI verified");

  // 11. Manual Print Now contracts, button states, auto_print=false support & print option mapping
  const baseManualShop = {
    account_status: "active",
    plan_active: true,
    printer: "HP LaserJet Pro",
    auto_print: false,
    allow_cash_auto_print: false
  };
  const samplePrintableFile = [{ path: "uploads/s/o/0-test.pdf", deleted: false, printed: false }];

  // With auto_print=false, paid UPI/Razorpay wait until a manual physical job is requested.
  assert.strictEqual(
    agentMod.isOrderEligibleForPrint(
      { status: "Received", payment: "UPI", payment_status: "paid", printed: false, files_deleted: false, files: samplePrintableFile },
      baseManualShop
    ).reason,
    "auto_print_disabled"
  );
  assert.strictEqual(
    agentMod.isOrderEligibleForPrint(
      { status: "Received", payment: "UPI", payment_status: "paid", printed: false, files_deleted: false, print_requested_at: { seconds: 1 }, files: samplePrintableFile },
      baseManualShop
    ).ok,
    true
  );
  assert.strictEqual(
    agentMod.isOrderEligibleForPrint(
      { status: "Received", payment: "Razorpay", payment_method: "razorpay", payment_status: "paid", printed: false, files_deleted: false, print_requested_at: { seconds: 1 }, files: samplePrintableFile },
      baseManualShop
    ).ok,
    true
  );
  assert.strictEqual(
    agentMod.isOrderEligibleForPrint(
      { status: "Received", payment: "Cash", payment_status: "pending", printed: false, files_deleted: false, print_requested_at: { seconds: 1 }, files: samplePrintableFile },
      baseManualShop
    ).ok,
    false
  );
  // Payment rules still block unpaid UPI & Razorpay even when print_requested_at is set
  assert.strictEqual(
    agentMod.isOrderEligibleForPrint(
      { status: "Received", payment: "UPI", payment_status: "pending", printed: false, files_deleted: false, print_requested_at: { seconds: 1 }, files: samplePrintableFile },
      baseManualShop
    ).ok,
    false
  );
  assert.strictEqual(
    agentMod.isOrderEligibleForPrint(
      { status: "Received", payment: "Razorpay", payment_method: "razorpay", payment_status: "pending", printed: false, files_deleted: false, print_requested_at: { seconds: 1 }, files: samplePrintableFile },
      baseManualShop
    ).ok,
    false
  );

  // Selected customer print settings map cleanly to Windows printer options
  const winOpts = agentMod.buildWindowsPrintOptions("HP LaserJet Pro", {
    copies: 3,
    color: "Color",
    sides: "Double",
    paper: "A3",
    orientation: "Landscape"
  });
  assert.deepStrictEqual(winOpts, {
    printer: "HP LaserJet Pro",
    copies: 3,
    paperSize: "A3",
    orientation: "landscape",
    monochrome: false,
    side: "duplexlong",
    scale: "fit",
    silent: true
  });

  // Frontend Order Card & independent destination state machine contracts
  assert(subAppJs.includes("Copies:") && subAppJs.includes("Paper:") && subAppJs.includes("Orientation:") && subAppJs.includes("Pages:"));
  assert(subAppJs.includes("View File") && subAppJs.includes("Queue PDF") && subAppJs.includes(': "Print";') && subAppJs.includes("Saving PDF...") && subAppJs.includes("Retry PDF") && subAppJs.includes("Retry Print"));
  assert(subAppJs.includes("pendingPrintDestinationIds") && subAppJs.includes("getPhysicalPrintChoices") && subAppJs.includes("owner-download-url"));
  const manualDispatchSource = subAppJs.slice(
    subAppJs.indexOf("async function dispatchDestinationPrint"),
    subAppJs.indexOf("\nfunction retryOrderPrint")
  );
  assert(manualDispatchSource.includes("getDoc(doc(db, \"orders\", orderId))"), "Manual request must recheck current server order status");
  assert(manualDispatchSource.includes("pdf_status: retry ? \"retry_pending\" : \"pending\"") && manualDispatchSource.includes("physical_print_status: retry ? \"retry_pending\" : \"pending\""));
  assert(manualDispatchSource.includes("physical_print_printer: selectedPrinter"), "Physical destination must persist the selected per-job printer");
  assert(!/(?:^|\n)\s+printer:\s*(?:selectedPrinter|SAVE_AS_PDF_PRINTER)/.test(manualDispatchSource), "Per-job requests must not mutate the shop default printer");
  assert(subAppJs.includes("No available physical printer is reported by the paired Windows Agent") && subAppJs.includes("Print Agent offline; queued jobs will wait safely"));
  assert(subAppJs.includes("Confirm Payment to Print") && subAppJs.includes("PDF: ") && subAppJs.includes("Physical print: "));
  assert(!/virtual:\s*\/[^/]*anydesk/i.test(subAppJs), "AnyDesk printer names must not be treated as virtual in the legacy fallback");
  console.log("PASS 11. Independent PDF/physical UI states, server payment recheck, per-job printer mapping & duplicate guard verified");

  // 12. Professional UI, 5-tab Owner Nav, Double-Sided Pricing UI, UPI QR Encoding & Real QR Scanning Validation
  assert(/UPI .{1,3} Awaiting confirmation/.test(subAppJs) && /UPI .{1,3} Owner confirmed/.test(subAppJs));
  assert(/Razorpay .{1,3} Verified Paid/.test(subAppJs));
  assert(/Cash .{1,3} Pending collection/.test(subAppJs) && /Cash .{1,3} Collected/.test(subAppJs));
  assert(subAppJs.includes("Confirm Cash Received") && subAppJs.includes("/refund-payment"));
  assert(subAppJs.includes("buildUpiPaymentUri") && pricingMod.buildUpiPaymentUri && subAppJs.includes("Weekly Income") && subAppJs.includes("Yearly Income"));
  assert(subAppJs.includes("File deleted after successful printing"));
  assert(subAppJs.includes("ordersPageLimit") && subAppJs.includes("limit(ordersPageLimit)"));
  assert(subIndexHtml.includes("Business Summary") && subIndexHtml.includes('id="ownerNav"') && subIndexHtml.includes('id="rBWDouble"') && subIndexHtml.includes('id="rColorDouble"'));
  assert(subIndexHtml.includes('id="copyCustUpiBtn"') && subIndexHtml.includes('id="dlCustUpiQrBtn"') && subIndexHtml.includes('id="upiAppLink"'));
  assert(subIndexHtml.includes('id="loadMoreOrdersBtn"') && subIndexHtml.includes('id="cancelTokenBtn"'));
  for (const tabName of ["dashboard", "orders", "print-settings", "subscription", "shop-settings"]) {
    assert(subIndexHtml.includes(`data-owner-tab="${tabName}"`), `Missing owner tab ${tabName}`);
  }

  // Real UPI URI & Scannable QR Pixel Decoding Validation
  const upiUri = pricingMod.buildUpiPaymentUri({
    upiId: "fastprint@okicici",
    shopName: "Alpha Print Hub",
    amount: 8.5,
    token: "6123",
    orderId: "11111111-2222-4333-8444-555555555555"
  });
  assert.strictEqual(
    upiUri,
    "upi://pay?pa=fastprint%40okicici&pn=Alpha%20Print%20Hub&am=8.50&cu=INR&tn=FP-6123-11111111"
  );
  const parsedUpiUrl = new URL(upiUri);
  assert.strictEqual(parsedUpiUrl.protocol, "upi:");
  assert.strictEqual(parsedUpiUrl.searchParams.get("pa"), "fastprint@okicici");
  assert.strictEqual(parsedUpiUrl.searchParams.get("pn"), "Alpha Print Hub");
  assert.strictEqual(parsedUpiUrl.searchParams.get("am"), "8.50");
  assert.strictEqual(parsedUpiUrl.searchParams.get("cu"), "INR");
  assert.strictEqual(parsedUpiUrl.searchParams.get("tn"), "FP-6123-11111111");

  const qrcodeGen = require("./node_modules/qrcode-generator");
  const jsQR = require("./node_modules/jsqr");
  const qrModel = qrcodeGen(0, "M");
  qrModel.addData(upiUri);
  qrModel.make();
  const modCount = qrModel.getModuleCount();
  const cell = 6;
  const margin = 4;
  const dim = (modCount + margin * 2) * cell;
  const rgba = new Uint8ClampedArray(dim * dim * 4).fill(255);
  for (let r = 0; r < modCount; r++) {
    for (let c = 0; c < modCount; c++) {
      if (!qrModel.isDark(r, c)) continue;
      for (let dy = 0; dy < cell; dy++) {
        for (let dx = 0; dx < cell; dx++) {
          const px = (c + margin) * cell + dx;
          const py = (r + margin) * cell + dy;
          const idx = (py * dim + px) * 4;
          rgba[idx] = 0;
          rgba[idx + 1] = 0;
          rgba[idx + 2] = 0;
          rgba[idx + 3] = 255;
        }
      }
    }
  }
  const decodedQr = jsQR(rgba, dim, dim);
  assert(decodedQr && decodedQr.data === upiUri, `QR decoder must extract exact UPI URI, got: ${decodedQr?.data}`);

  // Canonical customer QR URL & multi-site CORS checks
  assert.strictEqual(
    pricingMod.buildShopQrUrl("shop123", "https://fast-print-shop.web.app"),
    "https://fast-print-shop.web.app/?shop=shop123"
  );
  assert.strictEqual(
    pricingMod.buildShopQrUrl("shop123", "https://fastprint-app-2026.web.app"),
    "https://fast-print-shop.web.app/?shop=shop123"
  );
  assert.strictEqual(
    pricingMod.buildShopQrUrl("shop123", ""),
    "https://fast-print-shop.web.app/?shop=shop123"
  );
  assert.strictEqual(
    pricingMod.buildShopQrUrl("shop123", "http://127.0.0.1:5000"),
    "https://fast-print-shop.web.app/?shop=shop123"
  );
  assert.strictEqual(
    pricingMod.buildShopQrUrl("shop123", "https://fastprint-app-2026--pr12.web.app"),
    "https://fast-print-shop.web.app/?shop=shop123"
  );
  assert.strictEqual(
    pricingMod.buildShopQrUrl("shop123", "https://fastprint-app-2026.firebaseapp.com"),
    "https://fast-print-shop.web.app/?shop=shop123"
  );
  const corsAllowed = [
    "https://fast-print-shop.web.app",
    "https://fast-print-shop.firebaseapp.com",
    "https://fastprint-app-2026.web.app",
    "https://fastprint-app-2026.firebaseapp.com"
  ];
  assert.strictEqual(
    razorpayLogic.buildCorsHeaders("https://fast-print-shop.web.app", corsAllowed)["Access-Control-Allow-Origin"],
    "https://fast-print-shop.web.app"
  );
  assert.strictEqual(
    razorpayLogic.buildCorsHeaders("https://fastprint-app-2026.web.app", corsAllowed)["Access-Control-Allow-Origin"],
    "https://fastprint-app-2026.web.app"
  );
  const untrustedCors = razorpayLogic.buildCorsHeaders("https://evil.example", corsAllowed)["Access-Control-Allow-Origin"];
  assert(untrustedCors !== "*" && untrustedCors !== "https://evil.example", "CORS must not use wildcard or echo untrusted origin");

  // Minimal UI refinement contracts (clean design system, compact subscription, dashboard printer access, Shop Settings pricing)
  assert(subIndexHtml.includes("--bg: #FFFFFF;") && subIndexHtml.includes("--accent: #2563EB;") && subIndexHtml.includes("--border: #E5E7EB;") && subIndexHtml.includes("--text: #0F172A;"));
  assert(!subIndexHtml.includes("linear-gradient"), "Minimal UI should avoid gradients");
  assert(subIndexHtml.includes('id="togglePlansBtn"') && subIndexHtml.includes("View Plans / Upgrade Plan"));
  assert(subIndexHtml.includes('id="subPlanPrice"') && subIndexHtml.includes('id="subPlanValidity"'));
  assert(!subIndexHtml.includes("subReceiptCard") && !subAppJs.includes("subReceiptCard"), "Repeated subscription receipt panel should be removed");
  assert(subIndexHtml.includes('id="dashPrinterSelect"') && subIndexHtml.includes('id="tokenTrackSteps"'));
  assert(!subIndexHtml.includes("checkoutPayOnlineBtn") && !subAppJs.includes("checkoutPayOnlineBtn"), "Customer checkout should have a single submit button");
  const shopSettingsSlice = subIndexHtml.slice(subIndexHtml.indexOf('data-owner-panel="shop-settings"'));
  assert(shopSettingsSlice.includes('id="printPricingCard"') && shopSettingsSlice.includes('id="rBWDouble"') && shopSettingsSlice.includes('id="rColorDouble"'));

  // Customer checkout has only UPI QR Payment and Cash at Counter (owner Razorpay subscriptions preserved)
  const customerSlice = subIndexHtml.slice(subIndexHtml.indexOf('id="customer"'), subIndexHtml.indexOf('id="auth"'));
  assert(customerSlice.includes('value="UPI"') && customerSlice.includes("UPI QR Payment"));
  assert(customerSlice.includes('value="Cash"') && customerSlice.includes("Cash at Counter"));
  assert(!customerSlice.includes('value="Razorpay"') && !customerSlice.includes("Pay Online Now") && !customerSlice.includes("Instant server-verified payment") && !customerSlice.includes("customerAuthCard"));
  assert(!subAppJs.includes("startRazorpayCheckout") && !subAppJs.includes("ensureCustomerAuthenticated"));
  assert(!subAppJs.includes("latestSubReceipt"), "Stale undeclared latestSubReceipt reference must not exist in app.js");
  assert(subAppJs.includes("purchaseSubscriptionPlan") && subAppJs.includes("/create-subscription-order") && subAppJs.includes("/verify-subscription-payment"));

  // Every static $("id") lookup in app.js must exist in index.html (prevent runtime null/ReferenceErrors)
  const dynamicDomIds = new Set([
    "hdrDemoBtn", "hdrLoginBtn", "hdrDashBtn", "hdrAdminBtn", "hdrLogoutBtn", "demoQrBox",
    // Device pairing helpers are optional on builds that do not render device management controls.
    "agentDevicesList", "copyPairCodeBtn", "generatePairCodeBtn", "pairCodeDisplay", "pairCodeErr", "pairCodeExpiry", "pairCodeValue"
  ]);
  const appDomIds = [...new Set([...subAppJs.matchAll(/\$\("([A-Za-z0-9_-]+)"\)/g)].map(m => m[1]))];
  for (const domId of appDomIds) {
    if (!dynamicDomIds.has(domId)) {
      assert(subIndexHtml.includes(`id="${domId}"`), `app.js references missing HTML id="${domId}"`);
    }
  }

  // 13. Multi-shop QR pixel decoding, Business Intelligence, Interactive Demo sandbox & Admin gating
  for (const sid of ["shopAlpha01", "shopBeta99"]) {
    const encodedUrl = pricingMod.buildShopQrUrl(sid);
    assert.strictEqual(encodedUrl, `https://fast-print-shop.web.app/?shop=${sid}`);
    const qm = qrcodeGen(0, "M");
    qm.addData(encodedUrl);
    qm.make();
    const n = qm.getModuleCount();
    const sz = 600;
    const sc = Math.max(2, Math.floor(sz / (n + 8)));
    const off = Math.floor((sz - n * sc) / 2);
    const px = new Uint8ClampedArray(sz * sz * 4).fill(255);
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (!qm.isDark(r, c)) continue;
        for (let dy = 0; dy < sc; dy++) {
          for (let dx = 0; dx < sc; dx++) {
            const i = ((off + r * sc + dy) * sz + (off + c * sc + dx)) * 4;
            px[i] = 0; px[i + 1] = 0; px[i + 2] = 0; px[i + 3] = 255;
          }
        }
      }
    }
    const dec = jsQR(px, sz, sz);
    assert(dec && dec.data === encodedUrl, `Multi-shop canvas QR decode failed for ${sid}`);
  }

  const biStats = analyticsMod.computeDashboardAnalytics([rzpOrderPaid, ...sampleOrders], { filter: "today", now: nowIst });
  const biMetrics = analyticsMod.computeBusinessIntelligence([rzpOrderPaid, ...sampleOrders], biStats);
  assert.strictEqual(biMetrics.successfulPaymentsCount, 2);
  assert.strictEqual(biMetrics.averageOrderValue, 41.25);
  assert(biMetrics.mostOrderedType.includes("B&W"));

  const demoMod = await import(pathToFileURL(path.join(repoRoot, "public", "demo.js")).href);
  const demoUpi = demoMod.buildDemoSnapshot({ pages: 8, copies: 1, color: "B&W", sides: "Double", payMethod: "UPI" });
  assert.strictEqual(demoUpi.pricing.total, 12);
  assert(demoUpi.upiUri.startsWith("upi://pay?pa="), "Demo UPI mode must build UPI URI");
  const demoCash = demoMod.buildDemoSnapshot({ payMethod: "Cash" });
  assert.strictEqual(demoCash.upiUri, "", "Demo Cash mode must suppress UPI URI");
  assert(demoMod.renderBarChartSvg(demoUpi.series.dailyIncome).includes("<svg"));
  assert(subIndexHtml.includes('id="demoView"') && subIndexHtml.includes('id="adminView"') && subIndexHtml.includes('id="biRevenueChart"'));
  assert(subAppJs.includes("tokenRes?.claims?.admin === true") && subAppJs.includes("if (!isPlatformAdmin)"));
  console.log("PASS 13. Multi-shop QR canvas decoding, Business Intelligence, Demo sandbox & Admin gating verified");

  const agentSrc = fs.readFileSync(path.join(repoRoot, "print-agent", "agent.js"), "utf8");
  assert(agentSrc.includes('file_deleted_reason: "printed"') && agentSrc.includes("finalizePrintedFilesCleanup") && agentSrc.includes("retryPendingDeletions"));
  console.log("PASS 12. Redesigned UI, sheet pricing parity, Razorpay refunds/webhooks & QR scan decoding verified");

  // 14. Windows Get-Printer JSON discovery parser, virtual filter, duplex flags & Test Print PDF
  const samplePsArray = JSON.stringify([
    { Name: "Microsoft Print to PDF", PrinterStatusText: "Normal", PrinterStatus: 0, WorkOffline: false, Default: true, DriverName: "Microsoft Print To PDF", PortName: "PORTPROMPT:", CanDuplex: false },
    { Name: "OneNote (Desktop)", PrinterStatusText: "Normal", PrinterStatus: 0, WorkOffline: false, Default: false, DriverName: "Send to Microsoft OneNote 16 Driver", PortName: "nul:", CanDuplex: null },
    { Name: "HP LaserJet Pro M404dn", PrinterStatusText: "Normal", PrinterStatus: 0, WorkOffline: false, Default: false, DriverName: "HP Universal Printing PCL 6", PortName: "USB001", CanDuplex: true },
    { Name: "Canon LBP2900", PrinterStatusText: "Normal", PrinterStatus: 0, WorkOffline: true, Default: false, DriverName: "Canon LBP2900", PortName: "USB002", CanDuplex: false },
    { Name: "Epson EcoTank L3250", PrinterStatusText: "Paused", PrinterStatus: 1, WorkOffline: false, Default: false, DriverName: "EPSON L3250 Series", PortName: "WSD-123", CanDuplex: false }
  ]);
  const parsedMulti = agentMod.parseWindowsGetPrinterJson(samplePsArray);
  assert.strictEqual(parsedMulti.length, 5);
  assert.strictEqual(parsedMulti.find(p => p.name === "Microsoft Print to PDF").virtual, true);
  assert.strictEqual(parsedMulti.find(p => p.name === "OneNote (Desktop)").virtual, true);
  const hp = parsedMulti.find(p => p.name === "HP LaserJet Pro M404dn");
  assert.strictEqual(hp.virtual, false);
  assert.strictEqual(hp.online, true);
  assert.strictEqual(hp.duplex_supported, true);
  const canon = parsedMulti.find(p => p.name === "Canon LBP2900");
  assert.strictEqual(canon.online, false);
  assert.strictEqual(canon.work_offline, true);
  const epson = parsedMulti.find(p => p.name === "Epson EcoTank L3250");
  assert.strictEqual(epson.online, false);
  assert.strictEqual(epson.paused, true);

  // Single-object PowerShell ConvertTo-Json normalization
  const singlePsObj = JSON.stringify({ Name: "Brother HL-L2321D", PrinterStatus: 8, WorkOffline: false, Default: true, DriverName: "Brother", PortName: "USB001", CanDuplex: true });
  const parsedSingle = agentMod.parseWindowsGetPrinterJson(singlePsObj);
  assert.strictEqual(parsedSingle.length, 1);
  assert.strictEqual(parsedSingle[0].online, false);
  assert.strictEqual(parsedSingle[0].status, "Offline");

  const testPdfBuf = await agentMod.buildTestPagePdf({ id: "shopA", shop_name: "Demo Campus Print" }, "HP LaserJet Pro M404dn");
  assert(testPdfBuf.subarray(0, 5).toString("utf8") === "%PDF-", "Test Print must generate a valid PDF document");
  const testPdfParsed = await PDFDocument.load(testPdfBuf);
  assert.strictEqual(testPdfParsed.getPageCount(), 1);

  assert(subIndexHtml.includes('id="psAgentStatusBadge"') && subIndexHtml.includes('id="refreshPrintersBtn"') && subIndexHtml.includes('id="testPrintBtn"'));
  assert(subIndexHtml.includes('id="psDetectedPrinters"') && subIndexHtml.includes('id="psAgentError"') && subIndexHtml.includes("Last Heartbeat"));
  assert(agentSrc.includes("Win32_Printer") && agentSrc.includes("agent_error"));
  assert(subIndexHtml.includes('id="sIncludeVirtual"') && subIndexHtml.includes('id="psQPending"') && subIndexHtml.includes("Save Selected Printer"));
  assert(fs.existsSync(path.join(repoRoot, "print-agent", "start-agent.bat")) && fs.existsSync(path.join(repoRoot, "print-agent", "install-autostart.ps1")));
  console.log("PASS 14. Windows Get-Printer discovery parser, virtual exclusion, duplex check, Test Print PDF & startup files verified");

  // 15. Save as PDF output generation, original PDF preservation, image-to-PDF, corrupt file rejection & loopback auth
  const pdfTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fp-savepdf-unit-"));
  try {
    const outFolder = path.join(pdfTmpRoot, "saved-pdfs");
    const scratchDir = path.join(pdfTmpRoot, "scratch");
    fs.mkdirSync(scratchDir, { recursive: true });

    const origPdf = await PDFDocument.create();
    const p1 = origPdf.addPage([595.28, 841.89]);
    p1.drawText("FastPrint Original Preservation Check");
    const p2 = origPdf.addPage([595.28, 841.89]);
    p2.drawText("Page 2");
    const origBytes = Buffer.from(await origPdf.save());
    const origPath = path.join(scratchDir, "orig.pdf");
    fs.writeFileSync(origPath, origBytes);

    const hmacKey = agentMod.deriveLocalPdfHmacKey("unit-seed");
    const resOrig = await agentMod.generateAndVerifyOutputPdf({
      localPath: origPath,
      fileItem: { name: "Lecture Notes.pdf", pages: "", paper: "A4", orientation: "Portrait" },
      order: { id: "ord-1", token: "7412" },
      fileIndex: 0,
      outputDir: outFolder,
      tempDir: scratchDir,
      localPdfBaseUrl: "http://127.0.0.1:41975",
      hmacKey
    });
    assert.strictEqual(resOrig.preservedOriginal, true, "Existing PDF with full range must be preserved untouched");
    assert(resOrig.outputPdfName.startsWith("fastprint-7412-"), "Unique output filename must include order token");
    assert(resOrig.outputPdfName.endsWith(".pdf"));
    assert.strictEqual(Buffer.compare(fs.readFileSync(resOrig.outputPdfPath), origBytes), 0, "Preserved PDF bytes must match source");
    assert.strictEqual(resOrig.verifiedPages, 2);
    assert(resOrig.outputPdfUrl.includes("sig="));

    // Page range slice generates subset PDF cleanly
    const resSlice = await agentMod.generateAndVerifyOutputPdf({
      localPath: origPath,
      fileItem: { name: "Lecture Notes.pdf", pages: "2", paper: "A4", orientation: "Portrait" },
      order: { id: "ord-1", token: "7412" },
      fileIndex: 1,
      outputDir: outFolder,
      tempDir: scratchDir
    });
    assert.strictEqual(resSlice.preservedOriginal, false);
    assert.strictEqual(resSlice.verifiedPages, 1);

    // Image converts into valid verified PDF
    const pngPath = path.join(scratchDir, "scan.png");
    fs.writeFileSync(pngPath, samplePng);
    const resImg = await agentMod.generateAndVerifyOutputPdf({
      localPath: pngPath,
      fileItem: { name: "id-card.png", pages: "", paper: "A4", orientation: "Landscape" },
      order: { id: "ord-1", token: "7412" },
      fileIndex: 2,
      outputDir: outFolder,
      tempDir: scratchDir
    });
    assert.strictEqual(resImg.verifiedPages, 1);
    assert(fs.readFileSync(resImg.outputPdfPath).subarray(0, 5).toString("utf8") === "%PDF-");

    // Corrupt non-PDF fails verification & never writes output file
    const badPath = path.join(scratchDir, "corrupt.pdf");
    fs.writeFileSync(badPath, Buffer.from("NOT_A_PDF"));
    await assert.rejects(
      agentMod.generateAndVerifyOutputPdf({
        localPath: badPath,
        fileItem: { name: "corrupt.pdf", pages: "" },
        order: { id: "ord-bad", token: "9999" },
        fileIndex: 0,
        outputDir: outFolder,
        tempDir: scratchDir
      }),
      /not a valid PDF/i
    );

    // Loopback PDF HTTP server checks valid signature & blocks bad signature/traversal
    const srv = await agentMod.startLocalPdfServer({ outputDir: outFolder, port: 0, hmacKey });
    assert(srv && srv.baseUrl);
    try {
      const okUrl = `${srv.baseUrl}/pdf?file=${encodeURIComponent(resOrig.outputPdfName)}&sig=${encodeURIComponent(agentMod.signLocalPdfFileName(resOrig.outputPdfName, hmacKey))}`;
      const okResp = await fetch(okUrl);
      assert.strictEqual(okResp.status, 200);
      assert.strictEqual(Buffer.compare(Buffer.from(await okResp.arrayBuffer()), origBytes), 0);

      const badSigResp = await fetch(`${srv.baseUrl}/pdf?file=${encodeURIComponent(resOrig.outputPdfName)}&sig=0000`);
      assert.strictEqual(badSigResp.status, 403);
    } finally {
      await new Promise(r => srv.server.close(r));
    }

    assert(subIndexHtml.includes('<option value="Save as PDF">Save as PDF</option>') && subIndexHtml.includes("Printer Output"));
    assert(subIndexHtml.includes('id="dashPrinterSelect"') && subIndexHtml.includes('src="/app.js?v='));
    assert(subIndexHtml.includes('id="psPdfFolderRow"') && subAppJs.includes("openOrderGeneratedPdf") && subAppJs.includes("PDF Generated"));
    const fbCfg = JSON.parse(fs.readFileSync(path.join(repoRoot, "firebase.json"), "utf8"));
    const fpsSite = (fbCfg.hosting || []).find(h => h.target === "fast-print-shop");
    const fpsJsHdr = fpsSite?.headers?.find(h => h.source === "**/*.@(js|css)")?.headers?.[0]?.value || "";
    assert(fpsJsHdr.includes("no-cache"), "fast-print-shop must disable stale JS caching");
    const setupMod = require(path.join(repoRoot, "print-agent", "setup-agent.js"));
    assert.strictEqual(setupMod.validateServiceAccountFile("", "fastprint-app-2026").valid, false);
    assert.strictEqual(setupMod.normalizePrivateKey("a\\nb"), "a\nb");
    const certRevokedCheck = await setupMod.verifyServiceAccountWithGoogle(
      path.join(pdfTmpRoot, "fake-sa.json"),
      async () => ({ ok: true, json: async () => ({ otherKid: "cert" }) })
    );
    assert.strictEqual(certRevokedCheck.checked, false);
    assert(fs.existsSync(path.join(repoRoot, "print-agent", "setup-agent.ps1")));
  } finally {
    fs.rmSync(pdfTmpRoot, { recursive: true, force: true });
  }
  console.log("PASS 15. Save as PDF preservation, conversion, disk verification, loopback auth & UI controls verified");

  // 16. Production repair regression checks (Firestore polling, Razorpay domain guidance, Print Agent exit codes, Android Capacitor security)
  {
    const appJs = fs.readFileSync(path.join(repoRoot, "public", "app.js"), "utf8");
    const agentJs = fs.readFileSync(path.join(repoRoot, "print-agent", "agent.js"), "utf8");
    const startBat = fs.readFileSync(path.join(repoRoot, "print-agent", "start-agent.bat"), "utf8");
    const capCfg = JSON.parse(fs.readFileSync(path.join(repoRoot, "capacitor.config.json"), "utf8"));
    const androidManifest = fs.readFileSync(path.join(repoRoot, "android", "app", "src", "main", "AndroidManifest.xml"), "utf8");

    assert(appJs.includes("initializeFirestore") && appJs.includes("experimentalAutoDetectLongPolling: true"), "app.js must enable Firestore auto-detect long polling");
    assert(appJs.includes("fetchPublicShopDoc") && appJs.includes("getDocFromServer"), "app.js must retry shop lookup from server on transient failures");
    assert(appJs.includes("website does not match registered website"), "app.js must surface Razorpay domain registration guidance");
    assert(!/env from \.env\.example\r?\n/.test(startBat) && startBat.includes("Created print-agent\\.env from .env.example."), "start-agent.bat must not contain broken wrapped .env echo line");
    assert(startBat.includes('EXIT_CODE%"=="2"') && agentJs.includes("process.exit(2)"), "agent.js and start-agent.bat must exit 2 cleanly on fatal credential errors");
    assert.strictEqual(capCfg.appId, "com.company.FastPrint");
    assert.strictEqual(capCfg.server?.androidScheme, "https");
    assert.strictEqual(capCfg.android?.allowMixedContent, false);
    assert.strictEqual(capCfg.android?.adjustMarginsForEdgeToEdge, "auto");
    assert(androidManifest.includes('android:usesCleartextTraffic="false"'), "AndroidManifest must enforce HTTPS-only traffic");

    const appGradle = fs.readFileSync(path.join(repoRoot, "android", "app", "build.gradle"), "utf8");
    const mainActivity = fs.readFileSync(path.join(repoRoot, "android", "app", "src", "main", "java", "com", "company", "FastPrint", "MainActivity.java"), "utf8");
    const indexHtml = fs.readFileSync(path.join(repoRoot, "public", "index.html"), "utf8");
    const mobileBridge = fs.readFileSync(path.join(repoRoot, "public", "mobile-bridge.js"), "utf8");
    const uploadScript = fs.readFileSync(path.join(repoRoot, "scripts", "upload-android-apk.js"), "utf8");
    const gitignore = fs.readFileSync(path.join(repoRoot, ".gitignore"), "utf8");

    assert(appGradle.includes('applicationId "com.company.FastPrint"'), "Android Gradle must target com.company.FastPrint");
    assert(appGradle.includes('versionCode 3') && appGradle.includes('versionName "2.2.0"'), "Android release version must be 2.2.0 (code 3)");
    assert(appGradle.includes('signingConfigs') && appGradle.includes('keystore.properties'), "Android Gradle must support gitignored release signing");
    assert(!/storePassword\s+['"][^'"]+['"]/.test(appGradle), "Never hardcode keystore password in build.gradle");
    assert(gitignore.includes("android/keystore.properties") && gitignore.includes("*.jks") && gitignore.includes("secrets/"), "Gitignore must exclude signing keys and properties");
    assert(mainActivity.includes("BridgeWebViewClient") && mainActivity.includes("isForMainFrame") && mainActivity.includes("FastPrintNative"), "MainActivity must provide offline main-frame error recovery and native download bridge");
    assert(
      indexHtml.includes('id="downloadAndroidBtn"') &&
      indexHtml.includes('href="https://loxtnccfwlwmfjujrhiq.supabase.co/storage/v1/object/public/app-downloads/FastPrint.apk?download=FastPrint.apk"') &&
      indexHtml.includes('download="FastPrint.apk"') &&
      !indexHtml.includes("/downloads/fastprint-android.apk") &&
      !/Debug Build/i.test(indexHtml),
      "Download Android App button must point to Supabase public app-downloads APK URL without debug labels"
    );
    assert(mobileBridge.includes("downloadAndroidBtn") && mobileBridge.includes("File might be harmful"), "mobile-bridge.js must show Android install guidance when Download Android App is clicked");
    assert(uploadScript.includes("SUPABASE_SERVICE_ROLE_KEY") && !/eyJ[A-Za-z0-9_-]{20,}/.test(uploadScript), "upload-android-apk.js must use env var without embedded secrets");
  }
  console.log("PASS 16. Production repair regression checks (Firestore, Razorpay, Agent & Android Capacitor) verified");

  // 17. Windows USB/Wi-Fi/Network connection classification, DetectedErrorState & Print Spooler pre-checks
  {
    assert.strictEqual(agentMod.classifyPrinterConnection("HP LaserJet", "HP PCL6", "USB001", false), "USB");
    assert.strictEqual(agentMod.classifyPrinterConnection("Canon Wi-Fi", "Canon", "WSD-1234", false), "Wi-Fi / Network");
    assert.strictEqual(agentMod.classifyPrinterConnection("\\\\192.168.1.50\\Epson", "Epson", "192.168.1.50", true), "Wi-Fi / Network");
    assert.strictEqual(agentMod.classifyPrinterConnection("Microsoft Print to PDF", "Microsoft Print To PDF", "PORTPROMPT:", false), "Virtual");
    assert.strictEqual(agentMod.isVirtualPrinter("AnyDesk Printer", "AnyDesk Printer Driver", "AnyDeskPort:"), false);
    assert.strictEqual(agentMod.classifyPrinterConnection("AnyDesk Printer", "AnyDesk Printer Driver", "AnyDeskPort:", false), "Local");
    assert.strictEqual(agentMod.isVirtualPrinter("Microsoft Print to PDF", "Microsoft Print To PDF", "PORTPROMPT:"), true);

    assert.strictEqual(agentMod.isInteractivePortPrinter("Microsoft Print to PDF", "PORTPROMPT:"), true);
    assert.strictEqual(agentMod.isInteractivePortPrinter("HP LaserJet", "USB001"), false);

    const paperOut = agentMod.normalizeWindowsPrinterStatus(0, "Normal", false, 4, 2);
    assert.strictEqual(paperOut.online, false);
    assert.strictEqual(paperOut.status, "Paper Out");
    assert.strictEqual(paperOut.detected_error, "Paper Out");

    const parsedNetAndUsb = agentMod.parseWindowsGetPrinterJson(JSON.stringify([
      { Name: "Brother HL-L2350DW", PrinterStatusText: "Normal", PrinterStatus: 0, WorkOffline: false, DetectedErrorState: 8, ExtendedPrinterStatus: 1, Default: false, DriverName: "Brother", PortName: "WSD-99", Network: true, JobCount: 2, CanDuplex: true },
      { Name: "Epson L3210", PrinterStatusText: "Normal", PrinterStatus: 0, WorkOffline: false, DetectedErrorState: 0, ExtendedPrinterStatus: 2, Default: true, DriverName: "EPSON", PortName: "USB001", Network: false, JobCount: 0, CanDuplex: false },
      { Name: "AnyDesk Printer", PrinterStatusText: "Normal", PrinterStatus: 0, WorkOffline: false, DetectedErrorState: 0, ExtendedPrinterStatus: 2, Default: false, DriverName: "AnyDesk Printer Driver", PortName: "AnyDeskPort:", Network: false, JobCount: 0, CanDuplex: false },
      { Name: "Microsoft Print to PDF", PrinterStatusText: "Normal", PrinterStatus: 0, WorkOffline: false, DetectedErrorState: 0, ExtendedPrinterStatus: 2, Default: false, DriverName: "Microsoft Print To PDF", PortName: "PORTPROMPT:", Network: false, JobCount: 0, CanDuplex: false }
    ]));
    const brother = parsedNetAndUsb.find(p => p.name === "Brother HL-L2350DW");
    const epsonUsb = parsedNetAndUsb.find(p => p.name === "Epson L3210");
    const anydesk = parsedNetAndUsb.find(p => p.name === "AnyDesk Printer");
    const pdfVirtual = parsedNetAndUsb.find(p => p.name === "Microsoft Print to PDF");
    assert.strictEqual(brother.connection_type, "Wi-Fi / Network");
    assert.strictEqual(brother.online, false);
    assert.strictEqual(brother.status, "Paper Jam");
    assert.strictEqual(brother.job_count, 2);
    assert.strictEqual(epsonUsb.connection_type, "USB");
    assert.strictEqual(epsonUsb.online, true);
    assert.strictEqual(anydesk.virtual, false);
    assert.strictEqual(anydesk.online, true);
    assert.strictEqual(anydesk.driver_name, "AnyDesk Printer Driver");
    assert.strictEqual(anydesk.port_name, "AnyDeskPort:");
    assert.strictEqual(pdfVirtual.virtual, true);
    assert.strictEqual(pdfVirtual.online, true);

    if (process.platform === "win32") {
      const dummySpoolPdf = path.join(os.tmpdir(), `fp-spool-unit-${process.pid}.pdf`);
      fs.writeFileSync(dummySpoolPdf, "%PDF-1.4\n%%EOF\n");
      try {
        await assert.rejects(
          agentMod.printPdf(dummySpoolPdf, "HP LaserJet", {}, null, async () => ({
            spoolerRunning: false, exists: true, name: "HP LaserJet", portName: "USB001", norm: { online: true, status: "Normal", paused: false }, jobs: []
          })),
          /Spooler service is not running/i
        );
        await assert.rejects(
          agentMod.printPdf(dummySpoolPdf, "Microsoft Print to PDF", {}, null, async () => ({
            spoolerRunning: true, exists: true, name: "Microsoft Print to PDF", portName: "PORTPROMPT:", norm: { online: true, status: "Normal", paused: false }, jobs: []
          })),
          /interactive save dialog/i
        );
        await assert.rejects(
          agentMod.printPdf(dummySpoolPdf, "Canon G3010", {}, null, async () => ({
            spoolerRunning: true, exists: true, name: "Canon G3010", portName: "USB002", norm: { online: false, status: "Paper Out", paused: false }, jobs: []
          })),
          /Paper Out/i
        );
      } finally {
        fs.rmSync(dummySpoolPdf, { force: true });
      }
    }
    const appSrc = fs.readFileSync(path.join(repoRoot, "public", "app.js"), "utf8");
    assert(appSrc.includes("jobs will stay pending until the printer is online"), "Owner can save installed printer with offline warning");
  }
  console.log("PASS 17. Windows USB/Wi-Fi classification, DetectedErrorState & Print Spooler pre-checks verified");

  // 18. Multi-shop Print Agent isolation, shared printer mutex, discovery coalescing & shop-subdir PDF serving
  {
    const parsedSingleId = agentMod.parseConfiguredShopIds({ SHOP_ID: "Kpf5AMNIOGfW2Q2DkyNGY1mLhqr1" });
    assert.deepStrictEqual(parsedSingleId, { shopIds: ["Kpf5AMNIOGfW2Q2DkyNGY1mLhqr1"], invalid: [] });

    const parsedMultiIds = agentMod.parseConfiguredShopIds({
      SHOP_ID: "Kpf5AMNIOGfW2Q2DkyNGY1mLhqr1",
      SHOP_IDS: "Kpf5AMNIOGfW2Q2DkyNGY1mLhqr1, O7AUkB0ZFOeDoXaZrmPUmSjUwFE2;vgOcJoQuoCWyH3Ll2nWhLYU47I32\nKxHOZdx1yFhlWCyMXfA6Ao5d6Y63"
    });
    assert.deepStrictEqual(parsedMultiIds, {
      shopIds: [
        "Kpf5AMNIOGfW2Q2DkyNGY1mLhqr1",
        "O7AUkB0ZFOeDoXaZrmPUmSjUwFE2",
        "vgOcJoQuoCWyH3Ll2nWhLYU47I32",
        "KxHOZdx1yFhlWCyMXfA6Ao5d6Y63"
      ],
      invalid: []
    });

    const parsedInvalid = agentMod.parseConfiguredShopIds({ SHOP_IDS: "Kpf5AMNIOGfW2Q2DkyNGY1mLhqr1, bad/id" });
    assert.strictEqual(parsedInvalid.shopIds.length, 1);
    assert.deepStrictEqual(parsedInvalid.invalid, ["bad/id"]);

    assert.strictEqual(
      agentMod.isOrderEligibleForPrint(
        { shop_id: "shopB", payment: "UPI", payment_status: "paid", status: "Received", files: [{ path: "uploads/shopB/o/0.pdf" }] },
        { id: "shopA", account_status: "active", plan_active: true, auto_print: true, printer: "HP LaserJet" }
      ).reason,
      "shop_id_mismatch"
    );

    // Per-printer mutex serializes concurrent jobs on the same printer cleanly without blocking Save as PDF
    const withLock = agentMod.createPrinterMutex();
    let activeOnHp = 0;
    let maxOverlapHp = 0;
    const timeline = [];
    await Promise.all([
      withLock("HP LaserJet", async () => {
        activeOnHp += 1;
        maxOverlapHp = Math.max(maxOverlapHp, activeOnHp);
        timeline.push("hp1-start");
        await new Promise(r => setTimeout(r, 40));
        timeline.push("hp1-end");
        activeOnHp -= 1;
      }),
      withLock("HP LaserJet", async () => {
        activeOnHp += 1;
        maxOverlapHp = Math.max(maxOverlapHp, activeOnHp);
        timeline.push("hp2-start");
        await new Promise(r => setTimeout(r, 20));
        timeline.push("hp2-end");
        activeOnHp -= 1;
      }),
      withLock(agentMod.SAVE_AS_PDF_PRINTER, async () => {
        timeline.push("pdf-nonblocking");
      })
    ]);
    assert.strictEqual(maxOverlapHp, 1, "Same physical printer must never process overlapping jobs");
    assert(timeline.indexOf("hp1-end") < timeline.indexOf("hp2-start"), "Job 2 on HP must start only after Job 1 ends");
    assert(timeline.indexOf("pdf-nonblocking") < timeline.indexOf("hp2-end"));

    // Rejected task inside mutex must propagate only to its caller without triggering UnhandledRejection and must allow later jobs
    await assert.rejects(
      withLock("HP LaserJet", async () => { throw new Error("Simulated jam inside mutex"); }),
      /Simulated jam inside mutex/
    );
    assert.strictEqual(await withLock("HP LaserJet", async () => "recovered-ok"), "recovered-ok");

    let scanCalls = 0;
    const sharedScan = agentMod.createSharedPrinterDiscovery(async () => {
      scanCalls += 1;
      await new Promise(r => setTimeout(r, 25));
      return { printers: [{ name: "Shared HP", online: true }], error: "" };
    }, 2000);
    const scans = await Promise.all([sharedScan(), sharedScan(), sharedScan(), sharedScan()]);
    assert.strictEqual(scanCalls, 1, "Concurrent multi-shop discovery must coalesce into 1 Windows PowerShell scan");
    assert.strictEqual(scans.every(s => s.printers.length === 1), true);

    // Shop-namespaced Save as PDF subdirs + loopback server isolation
    const msTmp = fs.mkdtempSync(path.join(os.tmpdir(), "fp-multishop-pdf-"));
    try {
      const baseOut = path.join(msTmp, "saved-pdfs");
      const srcDir = path.join(msTmp, "src");
      fs.mkdirSync(srcDir, { recursive: true });
      const pdfDoc1 = await PDFDocument.create();
      pdfDoc1.addPage([595, 842]).drawText("Shop 1 PDF");
      const bytes1 = Buffer.from(await pdfDoc1.save());
      const path1 = path.join(srcDir, "s1.pdf");
      fs.writeFileSync(path1, bytes1);

      const pdfDoc2 = await PDFDocument.create();
      pdfDoc2.addPage([595, 842]).drawText("Shop 2 PDF");
      const bytes2 = Buffer.from(await pdfDoc2.save());
      const path2 = path.join(srcDir, "s2.pdf");
      fs.writeFileSync(path2, bytes2);

      const key = agentMod.deriveLocalPdfHmacKey("multi-test");
      const srv = await agentMod.startLocalPdfServer({ outputDir: baseOut, port: 0, hmacKey: key });
      try {
        const g1 = await agentMod.generateAndVerifyOutputPdf({
          localPath: path1,
          fileItem: { name: "doc.pdf", pages: "" },
          order: { id: "o1", token: "1001" },
          fileIndex: 0,
          outputDir: path.join(baseOut, "shopOneUid"),
          tempDir: srcDir,
          localPdfBaseUrl: srv.baseUrl,
          hmacKey: key,
          pdfSubdir: "shopOneUid"
        });
        const g2 = await agentMod.generateAndVerifyOutputPdf({
          localPath: path2,
          fileItem: { name: "doc.pdf", pages: "" },
          order: { id: "o2", token: "1002" },
          fileIndex: 0,
          outputDir: path.join(baseOut, "shopTwoUid"),
          tempDir: srcDir,
          localPdfBaseUrl: srv.baseUrl,
          hmacKey: key,
          pdfSubdir: "shopTwoUid"
        });
        assert(g1.outputPdfPath.includes("shopOneUid") && g2.outputPdfPath.includes("shopTwoUid"));
        const r1 = await fetch(g1.outputPdfUrl);
        const r2 = await fetch(g2.outputPdfUrl);
        assert.strictEqual(r1.status, 200);
        assert.strictEqual(r2.status, 200);
        assert.strictEqual(Buffer.compare(Buffer.from(await r1.arrayBuffer()), bytes1), 0);
        assert.strictEqual(Buffer.compare(Buffer.from(await r2.arrayBuffer()), bytes2), 0);
        const traversalResp = await fetch(`${srv.baseUrl}/pdf?file=${encodeURIComponent("../secret.pdf")}&sig=0000`);
        assert.strictEqual(traversalResp.status, 400);
      } finally {
        await new Promise(r => srv.server.close(r));
      }
    } finally {
      fs.rmSync(msTmp, { recursive: true, force: true });
    }
  }
  console.log("PASS 18. Multi-shop SHOP_IDS, shared printer mutex, discovery coalescing & PDF isolation verified");

  // 19. SaaS Multi-Tenant Gateway, Device Pairing, Revocation, Cross-Shop Isolation & Agent ZIP Hygiene
  {
    const gatewayMod = await import(pathToFileURL(path.resolve(__dirname, "..", "supabase", "functions", "agent-gateway", "logic.mjs")).href);
    const bundleMod = require("../scripts/build-agent-bundle.js");

    // 19a. Agent bundle ZIP exists, rebuilds cleanly, and contains ZERO secrets
    const bundleRes = bundleMod.buildAgentBundle();
    assert(fs.existsSync(bundleRes.outPath), "Downloadable agent zip must exist in public/downloads/");
    const zipEntries = bundleMod.verifyAgentZipBuffer(fs.readFileSync(bundleRes.outPath));
    const hasSetupTop = zipEntries.some(e => e.name === "fastprint-print-agent/FastPrint-Print-Agent-Setup.exe");
    const expectedPrefix = hasSetupTop ? "fastprint-print-agent/advanced-cli/" : "fastprint-print-agent/";
    assert(zipEntries.some(e => e.name === `${expectedPrefix}install-agent.bat`));
    assert(zipEntries.some(e => e.name === `${expectedPrefix}agent.js`));
    if (hasSetupTop) {
      const topFiles = zipEntries.filter(e => !e.name.slice("fastprint-print-agent/".length).includes("/")).map(e => e.name);
      assert.deepStrictEqual(topFiles.sort(), ["fastprint-print-agent/FastPrint-Print-Agent-Setup.exe", "fastprint-print-agent/README.txt"]);
    }

    // 19b. Startup mode & CLI arg resolution preserves Admin Direct Mode and adds SaaS Device Mode
    const saasTmp = fs.mkdtempSync(path.join(os.tmpdir(), "fp-saas-unit-"));
    try {
      const cliPair = agentMod.parseAgentCliArgs(["--pair", "fp-ab12-cd34", "--pair-only", "--name", "ShopPC-1"]);
      assert.strictEqual(cliPair.hasPairFlag, true);
      assert.strictEqual(cliPair.pairCode, "fp-ab12-cd34");
      assert.strictEqual(cliPair.pairOnly, true);
      assert.strictEqual(cliPair.adminMode, false);
      assert.strictEqual(cliPair.deviceName, "ShopPC-1");
      assert.strictEqual(agentMod.parseAgentCliArgs(["--admin"]).adminMode, true);

      const credFile = path.join(saasTmp, ".device.json");
      assert.strictEqual(
        agentMod.resolveStartupMode({ argv: [], env: {}, credPath: credFile, baseDir: saasTmp }).mode,
        "unconfigured"
      );

      // Pair mode when --pair flag passed
      assert.strictEqual(
        agentMod.resolveStartupMode({ argv: ["--pair", "FP-1234-5678"], env: {}, credPath: credFile, baseDir: saasTmp }).mode,
        "pair"
      );

      // Legacy Admin Direct Mode activates automatically when NO .device.json exists
      const fakeSa = path.join(saasTmp, "service-account.json");
      fs.writeFileSync(fakeSa, "{}");
      const legacyAdminStartup = agentMod.resolveStartupMode({
        argv: [],
        env: { SHOP_ID: "shop_legacy", SUPABASE_SERVICE_ROLE_KEY: "dummy-svc-key", GOOGLE_APPLICATION_CREDENTIALS: fakeSa },
        credPath: credFile,
        baseDir: saasTmp
      });
      assert.strictEqual(legacyAdminStartup.mode, "admin");
      assert.strictEqual(legacyAdminStartup.explicitAdmin, false);
      assert.deepStrictEqual(legacyAdminStartup.shopIds, ["shop_legacy"]);

      // Valid .device.json takes STRICT priority over old Admin credentials and SHOP_ID
      agentMod.saveDeviceCredentials({
        gatewayUrl: "https://mock-gateway.local/functions/v1/agent-gateway",
        shopId: "shop_alpha_1",
        shopName: "Alpha Xerox",
        deviceId: "dev_alpha_pc1",
        deviceSecret: "sec_alpha_123",
        accessToken: "jwt_temp",
        expiresAt: new Date(Date.now() + 3600 * 1000).toISOString()
      }, credFile);
      const gwStartup = agentMod.resolveStartupMode({ argv: [], env: {}, credPath: credFile, baseDir: saasTmp });
      assert.strictEqual(gwStartup.mode, "gateway");
      assert.strictEqual(gwStartup.creds.shopId, "shop_alpha_1");

      const gwOverAdminStartup = agentMod.resolveStartupMode({
        argv: [],
        env: { SHOP_ID: "shop_legacy", SUPABASE_SERVICE_ROLE_KEY: "dummy-svc-key", FIREBASE_SERVICE_ACCOUNT_PATH: fakeSa },
        credPath: credFile,
        baseDir: saasTmp
      });
      assert.strictEqual(gwOverAdminStartup.mode, "gateway", "Paired .device.json must take priority over old Admin credentials");
      assert.strictEqual(gwOverAdminStartup.creds.shopId, "shop_alpha_1");

      // Explicit --admin forces Direct Admin Mode even when .device.json is present
      const explicitAdminStartup = agentMod.resolveStartupMode({
        argv: ["--admin"],
        env: { SHOP_ID: "shop_legacy", SUPABASE_SERVICE_ROLE_KEY: "dummy-svc-key", FIREBASE_SERVICE_ACCOUNT_PATH: fakeSa },
        credPath: credFile,
        baseDir: saasTmp
      });
      assert.strictEqual(explicitAdminStartup.mode, "admin");
      assert.strictEqual(explicitAdminStartup.explicitAdmin, true);
      assert.deepStrictEqual(explicitAdminStartup.shopIds, ["shop_legacy"]);

      // Parent ../.env isolation: paired SaaS device or --pair must never load parent ../.env
      const isoParentDir = path.join(saasTmp, "iso-parent");
      const isoSubDir = path.join(isoParentDir, "fastprint-print-agent");
      fs.mkdirSync(isoSubDir, { recursive: true });
      fs.mkdirSync(path.join(isoParentDir, "secrets"), { recursive: true });
      fs.writeFileSync(path.join(isoParentDir, "secrets", "service-account.json"), "{}");
      fs.writeFileSync(
        path.join(isoParentDir, ".env"),
        "SHOP_ID=shop_parent_old\nSUPABASE_SERVICE_ROLE_KEY=parent_key\nAGENT_GATEWAY_URL=https://wrong-parent.local\nPDF_OUTPUT_DIR=C:\\wrong-parent\n"
      );
      const isoCredPath = path.join(isoSubDir, ".device.json");
      agentMod.saveDeviceCredentials({
        gatewayUrl: "https://mock-gateway.local/functions/v1/agent-gateway",
        shopId: "shop_paired_sub",
        shopName: "Paired Sub Shop",
        deviceId: "dev_sub_1",
        deviceSecret: "sec_sub_123",
        accessToken: "jwt_sub"
      }, isoCredPath);
      const pairedEnvObj = {};
      const pairedLoadRes = agentMod.loadRuntimeEnvFiles({ argv: [], baseDir: isoSubDir, env: pairedEnvObj });
      assert.strictEqual(pairedLoadRes.hasPairedDevice, true);
      assert.strictEqual(pairedLoadRes.loadedParentEnv, false, "Paired SaaS device must ignore parent ../.env");
      assert.strictEqual(pairedEnvObj.SHOP_ID, undefined);
      assert.strictEqual(pairedEnvObj.AGENT_GATEWAY_URL, undefined);
      const pairedStartupResolved = agentMod.resolveStartupMode({ argv: [], env: pairedEnvObj, baseDir: isoSubDir });
      assert.strictEqual(pairedStartupResolved.mode, "gateway");
      assert.strictEqual(pairedStartupResolved.creds.shopId, "shop_paired_sub");

      const pairFlagEnvObj = {};
      const pairFlagLoadRes = agentMod.loadRuntimeEnvFiles({ argv: ["--pair", "FP-1234-5678"], baseDir: isoSubDir, env: pairFlagEnvObj });
      assert.strictEqual(pairFlagLoadRes.loadedParentEnv, false, "--pair must ignore parent ../.env");
      assert.strictEqual(pairFlagEnvObj.AGENT_GATEWAY_URL, undefined);

      const adminFlagEnvObj = {};
      const adminFlagLoadRes = agentMod.loadRuntimeEnvFiles({ argv: ["--admin"], baseDir: isoSubDir, env: adminFlagEnvObj });
      assert.strictEqual(adminFlagLoadRes.loadedParentEnv, true, "--admin must load parent ../.env for legacy Admin Mode");
      assert.strictEqual(adminFlagEnvObj.SHOP_ID, "shop_parent_old");
      assert.strictEqual(agentMod.resolveStartupMode({ argv: ["--admin"], env: adminFlagEnvObj, baseDir: isoSubDir }).mode, "admin");

      // Batch script guard: start-agent.bat prioritizes .device.json before .env+setup-agent.js and forwards --admin on /admin
      const startBatText = fs.readFileSync(path.join(__dirname, "..", "print-agent", "start-agent.bat"), "utf8");
      const idxAdminFlag = startBatText.indexOf('"/admin"');
      const idxDeviceFirst = startBatText.indexOf('if exist ".device.json" goto start_device_mode');
      const idxSetupAdmin = startBatText.indexOf('if exist ".env" if exist "setup-agent.js" goto check_admin_mode');
      assert(idxAdminFlag > 0 && idxDeviceFirst > idxAdminFlag && idxSetupAdmin > idxDeviceFirst, "start-agent.bat must check /admin, then .device.json, then legacy setup-agent");
      assert(startBatText.includes('set "AGENT_ARGS=--admin"') && startBatText.includes("node agent.js %AGENT_ARGS%"), "start-agent.bat /admin must pass --admin to node agent.js");

      // 19c. Multi-tenant agent-gateway state machine + transport + 2-shop isolation
      const shopsMap = new Map([
        ["shop_alpha_1", { id: "shop_alpha_1", owner_uid: "shop_alpha_1", shop_name: "Alpha Xerox", auto_print: true, printer: "HP LaserJet Alpha", rates: { bw: 2, bw_double: 3, color: 10, color_double: 15 } }],
        ["shop_beta_2", { id: "shop_beta_2", owner_uid: "shop_beta_2", shop_name: "Beta Prints", auto_print: true, printer: "Canon G3010 Beta", rates: { bw: 2, bw_double: 3, color: 10, color_double: 15 } }]
      ]);
      const pairCodesMap = new Map();
      const devicesMap = new Map();
      const orderAlphaId = "11111111-1111-4111-8111-111111111111";
      const orderBetaId = "22222222-2222-4222-8222-222222222222";
      const ordersMap = new Map([
        [orderAlphaId, {
          id: orderAlphaId,
          shop_id: "shop_alpha_1",
          token: "ALP01",
          status: "Received",
          print_status: "pending",
          printed: false,
          files_deleted: false,
          payment: "UPI",
          payment_status: "paid",
          total: 4,
          created_at: "2026-12-19T00:00:00.000Z",
          files: [{ name: "alpha.pdf", path: `uploads/shop_alpha_1/${orderAlphaId}/alpha.pdf`, copies: 1, color: "B&W", sides: "Single", pages: "All", printed: false, deleted: false }]
        }],
        [orderBetaId, {
          id: orderBetaId,
          shop_id: "shop_beta_2",
          token: "BET01",
          status: "Received",
          print_status: "pending",
          printed: false,
          files_deleted: false,
          payment: "Cash",
          payment_status: "paid",
          total: 6,
          created_at: "2026-12-19T00:01:00.000Z",
          files: [{ name: "beta.pdf", path: `uploads/shop_beta_2/${orderBetaId}/beta.pdf`, copies: 1, color: "B&W", sides: "Single", pages: "All", printed: false, deleted: false }]
        }]
      ]);
      const printLogs = [];
      const deletedStoragePaths = [];

      const doc = await PDFDocument.create();
      doc.addPage();
      doc.addPage();
      const samplePdfBytes = Buffer.from(await doc.save());

      const mockFirestore = {
        getShop: async sid => shopsMap.has(sid) ? { exists: true, data: { ...shopsMap.get(sid) }, updateTime: "t1" } : { exists: false },
        createPairCode: async (codeHash, data) => { pairCodesMap.set(codeHash, { ...data, used: false }); },
        getPairCode: async codeHash => pairCodesMap.has(codeHash) ? { exists: true, data: { ...pairCodesMap.get(codeHash) }, updateTime: "p1" } : { exists: false },
        consumePairCodeAndCreateDevice: async (codeHash, _upd, { deviceId, deviceData }) => {
          const cur = pairCodesMap.get(codeHash);
          if (!cur || cur.used) throw new Error("Already used");
          cur.used = true;
          devicesMap.set(deviceId, { ...deviceData, created_at: new Date().toISOString(), last_seen: new Date().toISOString() });
        },
        listShopDevices: async sid => Array.from(devicesMap.values()).filter(d => d.shop_id === sid),
        getDevice: async did => devicesMap.has(did) ? { exists: true, data: { ...devicesMap.get(did) }, updateTime: "d1" } : { exists: false },
        touchDevice: async (did, ver) => {
          const d = devicesMap.get(did);
          if (d) { d.agent_version = ver || d.agent_version; d.last_seen = new Date().toISOString(); }
        },
        revokeDevice: async did => { const d = devicesMap.get(did); if (d) d.revoked = true; },
        updateShopPrinters: async (sid, patch, did) => {
          const s = shopsMap.get(sid);
          if (s) Object.assign(s, patch, { agent_last_seen: new Date().toISOString() });
          const d = devicesMap.get(did);
          if (d) d.last_seen = new Date().toISOString();
        },
        queryPendingOrdersForShop: async sid => Array.from(ordersMap.entries())
          .filter(([, o]) => o.shop_id === sid && o.printed === false)
          .map(([id, o]) => ({ id, data: { ...o }, updateTime: "o1" })),
        queryPendingDestinationOrdersForShop: async (sid, field) => Array.from(ordersMap.entries())
          .filter(([, o]) => o.shop_id === sid && ["pending", "retry_pending", "printing"].includes(o[field]))
          .map(([id, o]) => ({ id, data: { ...o }, updateTime: "o1" })),
        releaseStaleOrderLock: async oid => { const o = ordersMap.get(oid); if (o) { o.print_status = "retry_pending"; o.print_lock_id = null; } },
        promoteFailedOrderRetry: async oid => { const o = ordersMap.get(oid); if (o) o.print_status = "retry_pending"; },
        getOrder: async oid => ordersMap.has(oid) ? { exists: true, data: { ...ordersMap.get(oid) }, updateTime: "o1" } : { exists: false },
        acquireOrderLock: async (oid, _upd, lockData) => {
          const o = ordersMap.get(oid);
          if (o) Object.assign(o, {
            status: lockData.status,
            print_lock_id: lockData.print_lock_id,
            print_lock_until: lockData.print_lock_until,
            print_job_id: lockData.print_job_id,
            active_print_destination: lockData.destination,
            print_printer: lockData.printer,
            print_status: "printing",
            print_error: null,
            ...(lockData.destination === "pdf" ? { pdf_status: "printing", pdf_error: null } : {}),
            ...(lockData.destination === "physical" ? { physical_print_status: "printing", physical_print_error: null } : {})
          });
        },
        updateOrderFiles: async (oid, files) => { const o = ordersMap.get(oid); if (o) o.files = files; },
        completeOrderJob: async (oid, payload) => {
          const o = ordersMap.get(oid);
          if (o) {
            if (payload.destination !== "pdf") o.status = payload.status;
            o.print_status = payload.nextPrintStatus || "completed";
            if (payload.destination === "pdf") {
              o.pdf_status = "completed";
              o.pdf_generated = true;
              o.print_mode = "save_as_pdf";
              o.print_printer = null;
              o.printed = payload.printed === true;
            } else if (payload.destination === "physical") {
              o.physical_print_status = "completed";
              o.print_mode = "physical_printer";
              o.print_printer = payload.printer;
              o.printed = true;
            } else {
              o.printed = true;
            }
            o.verified_total = payload.verifiedTotal;
            o.print_lock_id = null;
            o.print_lock_until = null;
            o.active_print_destination = null;
            o.completed_job_ids = [...(o.completed_job_ids || []), payload.jobId];
          }
        },
        markOrderFilesDeleted: async (oid, { files, allDeleted }) => {
          const o = ordersMap.get(oid);
          if (o) { o.files = files; o.files_deleted = allDeleted; }
        },
        resetOrderPendingOffline: async (oid, err) => { const o = ordersMap.get(oid); if (o) { o.print_status = "pending"; o.print_error = err; o.print_lock_id = null; } },
        resetDestinationPendingOffline: async (oid, destination, err) => {
          const o = ordersMap.get(oid);
          if (o) {
            o[destination === "pdf" ? "pdf_status" : "physical_print_status"] = "pending";
            o[destination === "pdf" ? "pdf_error" : "physical_print_error"] = err;
            o.print_status = "pending";
            o.print_lock_id = null;
            o.print_lock_until = null;
            o.active_print_destination = null;
          }
        },
        markOrderPrintFailed: async (oid, { nextRetries, errorText }) => {
          const o = ordersMap.get(oid);
          if (o) {
            o.print_status = "failed";
            o.retry_count = nextRetries;
            o.print_attempts = nextRetries;
            o.print_error = errorText;
            o.print_lock_id = null;
            o.print_lock_until = null;
            o.active_print_destination = null;
          }
        },
        markDestinationPrintFailed: async (oid, destination, { nextRetries, errorText, nextPrintStatus }) => {
          const o = ordersMap.get(oid);
          if (o) {
            o[destination === "pdf" ? "pdf_status" : "physical_print_status"] = "failed";
            o[destination === "pdf" ? "pdf_attempts" : "physical_print_attempts"] = nextRetries;
            o[destination === "pdf" ? "pdf_error" : "physical_print_error"] = errorText;
            o.print_status = nextPrintStatus;
            o.print_error = errorText;
            o.print_lock_id = null;
            o.print_lock_until = null;
            o.active_print_destination = null;
          }
        },
        updateTestPrintResult: async () => {},
        queryExpiredCleanupOrders: async () => [],
        addPrintLog: async (sid, entry) => { printLogs.push({ shop_id: sid, ...entry }); }
      };

      const mockStorage = {
        createSignedDownloadUrl: async objPath => `https://signed.mock.local/${objPath}`,
        removeFiles: async paths => {
          deletedStoragePaths.push(...paths);
          return { deletedPaths: paths, errors: [] };
        }
      };

      let gatewayNowMs = Date.now();
      const gatewayConfig = {
        agentTokenSecret: "unit-test-hmac-secret-32-chars-ok",
        allowedOrigins: ["https://fast-print-shop.web.app"]
      };
      let downloadFail = false;
      const gatewayFetch = async (url, opts = {}) => {
        if (String(url).startsWith("https://signed.mock.local/")) {
          if (downloadFail) return { ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) };
          return { ok: true, status: 200, arrayBuffer: async () => samplePdfBytes };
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
            nowMs: gatewayNowMs,
            config: gatewayConfig,
            firestore: mockFirestore,
            storage: mockStorage,
            verifyFirebaseToken: async tok => {
              if (tok === "owner-alpha-tok") return { uid: "shop_alpha_1", email: "alpha@example.com" };
              if (tok === "owner-beta-tok") return { uid: "shop_beta_2", email: "beta@example.com" };
              throw new gatewayMod.HttpError(401, "Unauthorized");
            }
          });
          return { ok: out.status >= 200 && out.status < 300, status: out.status, json: async () => out.body };
        } catch (err) {
          return {
            ok: false,
            status: err.status || 500,
            json: async () => ({ error: err.message, code: err.code || "error" })
          };
        }
      };

      // Owner Alpha creates a 1-time pairing code
      const codeRes = await gatewayFetch("https://mock.local/agent-gateway/create-pairing-code", {
        method: "POST",
        headers: { "x-firebase-token": "owner-alpha-tok" },
        body: "{}"
      });
      const codeJson = await codeRes.json();
      assert.strictEqual(codeRes.status, 200);
      assert(/^FP-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(codeJson.pairingCode));

      // PC-Alpha pairs using print-agent pairDeviceWithGateway
      const alphaCredPath = path.join(saasTmp, "alpha-device.json");
      const alphaCreds = await agentMod.pairDeviceWithGateway({
        pairingCode: codeJson.pairingCode,
        gatewayUrl: "https://mock.local/agent-gateway",
        deviceName: "Alpha-Counter-PC",
        credPath: alphaCredPath,
        fetchImpl: gatewayFetch
      });
      assert.strictEqual(alphaCreds.shopId, "shop_alpha_1");
      assert.strictEqual(alphaCreds.pairHttpStatus, 200);
      assert.strictEqual(alphaCreds.refreshHttpStatus, 200);
      assert(alphaCreds.deviceId.startsWith("dev_"));
      assert(alphaCreds.deviceSecret.length > 20);
      assert(!JSON.stringify(alphaCreds).includes("BEGIN PRIVATE KEY"));

      // Single-use pairing code cannot be reused
      let reuseErr = null;
      await agentMod.pairDeviceWithGateway({
        pairingCode: codeJson.pairingCode,
        gatewayUrl: "https://mock.local/agent-gateway",
        credPath: path.join(saasTmp, "unused.json"),
        fetchImpl: gatewayFetch
      }).catch(e => { reuseErr = e; });
      assert(reuseErr && reuseErr.status === 409 && reuseErr.code === "pairing_code_used", "Pairing code must be single-use");

      // Owner Beta pairs PC-Beta separately
      const betaCodeJson = await (await gatewayFetch("https://mock.local/agent-gateway/create-pairing-code", {
        method: "POST",
        headers: { "x-firebase-token": "owner-beta-tok" },
        body: "{}"
      })).json();
      const betaCredPath = path.join(saasTmp, "beta-device.json");
      const betaCreds = await agentMod.pairDeviceWithGateway({
        pairingCode: betaCodeJson.pairingCode,
        gatewayUrl: "https://mock.local/agent-gateway",
        deviceName: "Beta-Counter-PC",
        credPath: betaCredPath,
        fetchImpl: gatewayFetch
      });
      assert.strictEqual(betaCreds.shopId, "shop_beta_2");

      // Create transports & gateway agents on 2 separate simulated Windows PCs
      const printedOnAlpha = [];
      const printedOnBeta = [];
      const transportA = agentMod.createGatewayTransport({ creds: agentMod.loadDeviceCredentials(alphaCredPath), credPath: alphaCredPath, fetchImpl: gatewayFetch });
      const transportB = agentMod.createGatewayTransport({ creds: agentMod.loadDeviceCredentials(betaCredPath), credPath: betaCredPath, fetchImpl: gatewayFetch });

      const agentA = agentMod.createGatewayAgent({
        transport: transportA,
        shopId: "shop_alpha_1",
        inspectPrintersFn: async () => [{ name: "HP LaserJet Alpha", status: "Normal", online: true, work_offline: false, paused: false, default: true, virtual: false }],
        printerFn: async (_p, printer) => { printedOnAlpha.push(printer); },
        pdfOutputDir: path.join(saasTmp, "pdf-alpha"),
        fetchImpl: gatewayFetch,
        computerName: "Alpha-Counter-PC"
      });
      const agentB = agentMod.createGatewayAgent({
        transport: transportB,
        shopId: "shop_beta_2",
        inspectPrintersFn: async () => [{ name: "Canon G3010 Beta", status: "Normal", online: true, work_offline: false, paused: false, default: true, virtual: false }],
        printerFn: async (_p, printer) => { printedOnBeta.push(printer); },
        pdfOutputDir: path.join(saasTmp, "pdf-beta"),
        fetchImpl: gatewayFetch,
        computerName: "Beta-Counter-PC"
      });

      await agentA.reportPrinters();
      await agentB.reportPrinters();
      assert.deepStrictEqual(shopsMap.get("shop_alpha_1").printers, ["HP LaserJet Alpha"]);
      assert.deepStrictEqual(shopsMap.get("shop_beta_2").printers, ["Canon G3010 Beta"]);

      // Cross-shop isolation: PC-Alpha cannot acquire lock on Beta's order
      let crossErr = null;
      await transportA.call("/acquire-lock", { orderId: orderBetaId }).catch(e => { crossErr = e; });
      assert(crossErr && crossErr.status === 403 && crossErr.code === "order_forbidden", "Cross-shop lock must fail with 403");

      // Owner Alpha cannot revoke Beta's device
      const crossRevokeRes = await gatewayFetch("https://mock.local/agent-gateway/revoke-device", {
        method: "POST",
        headers: { "x-firebase-token": "owner-alpha-tok" },
        body: JSON.stringify({ deviceId: betaCreds.deviceId })
      });
      assert.strictEqual(crossRevokeRes.status, 403);

      // Token expiry + automatic silent refresh check (server clock advances 65 minutes while client forces refresh on 401 token_expired)
      gatewayNowMs += 65 * 60 * 1000;
      const pollCountA = await agentA.pollAndProcessOrders();
      assert.strictEqual(pollCountA, 1);
      assert.deepStrictEqual(printedOnAlpha, ["HP LaserJet Alpha"]);
      assert.strictEqual(ordersMap.get(orderAlphaId).printed, true);
      assert.strictEqual(ordersMap.get(orderBetaId).printed, false, "Beta order must remain untouched by Alpha agent");

      // Poll again on Alpha: must NOT duplicate print
      await agentA.pollAndProcessOrders();
      assert.strictEqual(printedOnAlpha.length, 1, "Duplicate job execution prevented");

      // Agent Beta prints Beta's order
      const pollCountB = await agentB.pollAndProcessOrders();
      assert.strictEqual(pollCountB, 1);
      assert.deepStrictEqual(printedOnBeta, ["Canon G3010 Beta"]);
      assert.strictEqual(ordersMap.get(orderBetaId).printed, true);

      // Owner revokes PC-Alpha -> next call immediately returns fatal device_revoked
      const revokeRes = await gatewayFetch("https://mock.local/agent-gateway/revoke-device", {
        method: "POST",
        headers: { "x-firebase-token": "owner-alpha-tok" },
        body: JSON.stringify({ deviceId: alphaCreds.deviceId })
      });
      assert.strictEqual(revokeRes.status, 200);
      let revErr = null;
      await agentA.reportPrinters().catch(e => { revErr = e; });
      assert(revErr && revErr.fatal === true && revErr.code === "device_revoked", "Revoked device must stop cleanly");

      // 19d. Strict AGENT_TOKEN_SECRET validation & config.toml verify_jwt=false guard
      await assert.rejects(
        () => gatewayMod.signAgentAccessToken({ deviceId: "dev_abc12345", shopId: "shop_alpha_1", secret: "" }),
        err => err.status === 500 && err.code === "server_misconfigured"
      );
      await assert.rejects(
        () => gatewayMod.verifyAgentAccessToken("hdr.payload.sig", "too-short"),
        err => err.status === 500 && err.code === "server_misconfigured"
      );
      await assert.rejects(
        () => gatewayMod.verifyAgentAccessToken("", gatewayConfig.agentTokenSecret),
        err => err.status === 401 && err.code === "invalid_agent_token"
      );
      const supaToml = fs.readFileSync(path.join(__dirname, "..", "supabase", "config.toml"), "utf8");
      assert(supaToml.includes("[functions.agent-gateway]") && supaToml.includes("verify_jwt = false"));
      assert(supaToml.includes("[functions.razorpay-payment]"));
      const agIdxText = fs.readFileSync(path.join(__dirname, "..", "supabase", "functions", "agent-gateway", "index.ts"), "utf8");
      assert(agIdxText.includes('Deno.env.get("AGENT_TOKEN_SECRET")') && !agIdxText.includes("|| SUPABASE_SERVICE_ROLE_KEY"), "agent-gateway must read dedicated AGENT_TOKEN_SECRET without falling back to SUPABASE_SERVICE_ROLE_KEY");

      // 19e. Frontend & Hosting static bundle markers
      const subSupaCfg = fs.readFileSync(path.join(__dirname, "..", "public", "supabase-config.js"), "utf8");
      const subHtml = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
      const subApp = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
      assert(subSupaCfg.includes("agentGatewayUrl"), "supabase-config.js must expose agentGatewayUrl");
      assert(subHtml.includes('id="downloadAgentBtn"') && subHtml.includes('id="generatePairCodeBtn"') && subHtml.includes('id="agentDevicesList"'));
      assert(subApp.includes("callAgentGateway") && subApp.includes("generatePairingCode") && subApp.includes("revokeAgentDevice"));

      // 19f. Customer authoritative UPI status endpoint & unified owner/customer labels
      const orderUpiId = "33333333-3333-4333-8333-333333333333";
      ordersMap.set(orderUpiId, {
        id: orderUpiId,
        shop_id: "shop_alpha_1",
        token: "7412",
        customer_name: "Secret Customer",
        phone: "9999999999",
        status: "Received",
        print_status: "pending",
        printed: false,
        payment: "UPI",
        payment_status: "pending",
        total: 10,
        files: [{ name: "private.pdf", path: `uploads/shop_alpha_1/${orderUpiId}/0-private.pdf` }]
      });

      const stPending = await (await gatewayFetch("https://mock.local/agent-gateway/customer-order-status", {
        method: "POST",
        body: JSON.stringify({ orderId: orderUpiId, shopId: "shop_alpha_1", token: "7412" })
      })).json();
      assert.strictEqual(stPending.ok, true);
      assert.strictEqual(stPending.paymentStatus, "pending");
      assert.strictEqual(stPending.customer_name, undefined, "Status endpoint must never leak PII");
      assert.strictEqual(stPending.phone, undefined, "Status endpoint must never leak phone");
      assert.strictEqual(stPending.files, undefined, "Status endpoint must never leak file paths");

      const stWrongShop = await gatewayFetch("https://mock.local/agent-gateway/customer-order-status", {
        method: "POST",
        body: JSON.stringify({ orderId: orderUpiId, shopId: "shop_beta_2", token: "7412" })
      });
      assert.strictEqual(stWrongShop.status, 403);

      const stWrongToken = await gatewayFetch("https://mock.local/agent-gateway/customer-order-status", {
        method: "POST",
        body: JSON.stringify({ orderId: orderUpiId, shopId: "shop_alpha_1", token: "9999" })
      });
      assert.strictEqual(stWrongToken.status, 403);

      // Owner confirms UPI payment -> endpoint reports paid
      ordersMap.get(orderUpiId).payment_status = "paid";
      ordersMap.get(orderUpiId).payment_confirmed_by = "owner";
      const stPaid = await (await gatewayFetch("https://mock.local/agent-gateway/customer-order-status", {
        method: "POST",
        body: JSON.stringify({ orderId: orderUpiId, shopId: "shop_alpha_1", token: "7412" })
      })).json();
      assert.strictEqual(stPaid.paymentStatus, "paid");
      assert.strictEqual(stPaid.paymentConfirmedBy, "owner");

      // Failed UPI payment -> endpoint reports failed
      ordersMap.get(orderUpiId).payment_status = "failed";
      const stFailed = await (await gatewayFetch("https://mock.local/agent-gateway/customer-order-status", {
        method: "POST",
        body: JSON.stringify({ orderId: orderUpiId, shopId: "shop_alpha_1", token: "7412" })
      })).json();
      assert.strictEqual(stFailed.paymentStatus, "failed");

      assert(subApp.includes("getPaymentStatusDisplay") && /UPI .{1,3} Payment Confirmed \(Paid\)/.test(subApp));
      assert(subApp.includes("Payment Failed") && subApp.includes("failOrderPayment") && subApp.includes("customer-order-status"));
      assert(subApp.includes("applyCustomerOrderStatus") && subApp.includes("startCustomerOrderPolling"));

      // 19g. Gateway recovery on invalid_agent_token (401 -> refresh-token), transient network drop & failed print never marks printed
      const codeResG = await gatewayFetch("https://mock.local/agent-gateway/create-pairing-code", {
        method: "POST",
        headers: { "x-firebase-token": "owner-beta-tok" },
        body: "{}"
      });
      const codeJsonG = await codeResG.json();
      const gammaCredPath = path.join(saasTmp, "gamma-device.json");
      const gammaCreds = await agentMod.pairDeviceWithGateway({
        pairingCode: codeJsonG.pairingCode,
        gatewayUrl: "https://mock.local/agent-gateway",
        deviceName: "Gamma-PC",
        credPath: gammaCredPath,
        fetchImpl: gatewayFetch
      });
      assert.strictEqual(gammaCreds.pairHttpStatus, 200);
      assert.strictEqual(gammaCreds.refreshHttpStatus, 200);

      // Corrupt JWT on disk -> transport recovers cleanly via /refresh-token on 401 invalid_agent_token
      const tamperedCreds = { ...gammaCreds, accessToken: "tampered.jwt.sig" };
      let networkDown = false;
      const flakyFetch = async (url, opts) => {
        if (networkDown) throw new Error("ECONNRESET simulated offline");
        return gatewayFetch(url, opts);
      };
      const transportG = agentMod.createGatewayTransport({
        creds: tamperedCreds,
        credPath: gammaCredPath,
        fetchImpl: flakyFetch
      });
      const gammaPrintersRes = await transportG.call("/report-printers", {
        availablePrinters: [{ name: "Canon G3010 Beta", status: "Normal", online: true, work_offline: false, paused: false, default: true, virtual: false }],
        defaultPrinter: "Canon G3010 Beta"
      });
      assert.strictEqual(gammaPrintersRes.ok, true);
      assert.strictEqual(agentMod.loadDeviceCredentials(gammaCredPath).accessToken === "tampered.jwt.sig", false);

      // Simulated temporary network drop -> non-fatal error, then automatic recovery when online again
      networkDown = true;
      let netErr = null;
      await transportG.call("/poll-jobs", {}).catch(e => { netErr = e; });
      assert(netErr && !netErr.fatal && /ECONNRESET/.test(netErr.message));
      networkDown = false;
      const recoveredPoll = await transportG.call("/poll-jobs", {});
      assert.strictEqual(recoveredPoll.ok, true);

      // Simulated Windows print spooler failure -> /fail-job runs, printed stays false, retry succeeds without duplicate
      const failOrderId = "44444444-4444-4444-8444-444444444444";
      ordersMap.set(failOrderId, {
        id: failOrderId,
        shop_id: "shop_beta_2",
        token: "8811",
        status: "Received",
        print_status: "pending",
        printed: false,
        files_deleted: false,
        payment: "UPI",
        payment_status: "paid",
        total: 4,
        created_at: "2026-12-19T02:00:00.000Z",
        files: [{ name: "fail.pdf", path: `uploads/shop_beta_2/${failOrderId}/fail.pdf`, copies: 1, color: "B&W", sides: "Single", pages: "All", printed: false, deleted: false }]
      });
      let failPrintOnce = true;
      const gammaPrints = [];
      const betaPhysicalPrinter = {
        name: "Canon G3010 Beta",
        status: "Normal",
        online: true,
        work_offline: false,
        paused: false,
        default: true,
        virtual: false,
        driver_name: "Canon G3010 series",
        port_name: "USB002",
        spooler_available: true
      };
      const agentG = agentMod.createGatewayAgent({
        transport: transportG,
        shopId: "shop_beta_2",
        inspectPrintersFn: async () => [{ ...betaPhysicalPrinter }],
        printerFn: async (_p, pr) => {
          if (failPrintOnce) {
            failPrintOnce = false;
            throw new Error("Spooler timeout / Paper Jam");
          }
          gammaPrints.push(pr);
        },
        pdfOutputDir: path.join(saasTmp, "pdf-gamma"),
        fetchImpl: flakyFetch
      });
      await agentG.reportPrinters();
      await agentG.pollAndProcessOrders();
      assert.strictEqual(ordersMap.get(failOrderId).printed, false, "Failed Windows print must never mark order printed");
      assert.strictEqual(ordersMap.get(failOrderId).print_status, "failed");
      assert.strictEqual(gammaPrints.length, 0);

      // Clear local retry backoff timer on retry_pending simulation via fresh poll
      ordersMap.get(failOrderId).print_status = "retry_pending";
      await agentG.pollAndProcessOrders();
      assert.strictEqual(ordersMap.get(failOrderId).printed, true, "Retry after Windows recovery completes cleanly");
      assert.strictEqual(ordersMap.get(failOrderId).print_status, "completed");
      assert.deepStrictEqual(gammaPrints, ["Canon G3010 Beta"]);

      // Destination jobs use the current Firestore payment value and are isolated from legacy printing.
      await agentG.reportPrinters();
      assert.strictEqual(gatewayMod.isAvailablePhysicalPrinter(shopsMap.get("shop_beta_2").available_printers[0]), true);
      const anyDeskNamedPrinter = {
        name: "AnyDesk Printer",
        driver_name: "AnyDesk Printer Driver",
        port_name: "AnyDeskPort:",
        status: "Normal",
        online: true,
        work_offline: false,
        paused: false,
        virtual: false,
        spooler_available: true
      };
      assert.strictEqual(agentMod.isAvailablePhysicalPrinter(anyDeskNamedPrinter), true, "AnyDesk in the printer name does not make it virtual when Windows metadata is healthy");
      for (const invalidPrinter of [
        { ...anyDeskNamedPrinter, driver_name: "" },
        { ...anyDeskNamedPrinter, port_name: "" },
        { ...anyDeskNamedPrinter, spooler_available: false },
        { ...anyDeskNamedPrinter, online: false }
      ]) {
        assert.strictEqual(agentMod.isAvailablePhysicalPrinter(invalidPrinter), false, "Physical selection requires valid driver, port, spooler, and status metadata");
      }
      const destinationEligibilityShop = {
        id: "shop_beta_2",
        account_status: "active",
        plan_active: true,
        available_printers: [anyDeskNamedPrinter]
      };
      const destinationEligibilityOrder = {
        shop_id: "shop_beta_2",
        status: "Received",
        payment: "UPI",
        payment_status: "paid",
        printed: false,
        files_deleted: false,
        print_status: "pending",
        physical_print_status: "pending",
        physical_print_printer: "AnyDesk Printer",
        files: samplePrintableFile
      };
      assert.strictEqual(gatewayMod.isDestinationOrderEligible(destinationEligibilityOrder, destinationEligibilityShop, "physical").ok, true);
      for (const rejectedOrder of [
        { ...destinationEligibilityOrder, payment_status: "pending" },
        { ...destinationEligibilityOrder, payment_status: "failed" },
        { ...destinationEligibilityOrder, payment_status: "refunded" },
        { ...destinationEligibilityOrder, status: "Cancelled" },
        { ...destinationEligibilityOrder, status: "Canceled" },
        { ...destinationEligibilityOrder, printed: true },
        { ...destinationEligibilityOrder, physical_print_printer: "Missing Printer" }
      ]) {
        assert.strictEqual(gatewayMod.isDestinationOrderEligible(rejectedOrder, destinationEligibilityShop, "physical").ok, false);
      }
      const makeDestinationOrder = (id, token, extra = {}) => {
        ordersMap.set(id, {
          id,
          shop_id: "shop_beta_2",
          token,
          status: "Received",
          print_status: "pending",
          printed: false,
          files_deleted: false,
          payment: "UPI",
          payment_status: "paid",
          total: 4,
          created_at: "2026-12-19T03:00:00.000Z",
          files: [{ name: `${token}.pdf`, path: `uploads/shop_beta_2/${id}/${token}.pdf`, copies: 1, color: "B&W", sides: "Single", pages: "All", printed: false, deleted: false }],
          ...extra
        });
      };
      const pdfOutputDir = path.join(saasTmp, "destination-pdfs");
      const physicalDestinationPrints = [];
      let holdPhysical = false;
      let releasePhysical;
      const physicalLatch = new Promise(resolve => { releasePhysical = resolve; });
      const destinationAgent = agentMod.createGatewayAgent({
        transport: transportG,
        shopId: "shop_beta_2",
        inspectPrintersFn: async () => [{ ...betaPhysicalPrinter }],
        printerFn: async (_pdf, printer) => {
          physicalDestinationPrints.push(printer);
          if (holdPhysical) await physicalLatch;
        },
        pdfOutputDir,
        fetchImpl: flakyFetch
      });
      await destinationAgent.reportPrinters();

      // Queue PDF independently. It must save a file, keep source uploads, and never call physical printing.
      const pdfOnlyOrderId = "55555555-5555-4555-8555-555555555555";
      makeDestinationOrder(pdfOnlyOrderId, "PDF01", { pdf_status: "pending" });
      assert.strictEqual(await destinationAgent.processOrder(pdfOnlyOrderId, "pdf"), true);
      const pdfOnlyOrder = ordersMap.get(pdfOnlyOrderId);
      assert.strictEqual(pdfOnlyOrder.pdf_status, "completed");
      assert.strictEqual(pdfOnlyOrder.pdf_generated, true);
      assert.strictEqual(pdfOnlyOrder.printed, false, "Saving a PDF must not mark the order physically printed");
      assert.strictEqual(pdfOnlyOrder.files_deleted, false, "A destination job must preserve uploads for the other destination");
      assert.strictEqual(physicalDestinationPrints.length, 0, "Queue PDF must not invoke the printer");
      const savedPdf = pdfOnlyOrder.files.find(f => f.output_pdf_path)?.output_pdf_path;
      assert(savedPdf && fs.existsSync(savedPdf), "PDF destination must save a local PDF output file");

      // Physical destination works on its own and keeps the shop's global default printer unchanged.
      const physicalOnlyOrderId = "66666666-6666-4666-8666-666666666666";
      makeDestinationOrder(physicalOnlyOrderId, "PHY01", {
        physical_print_status: "pending",
        physical_print_printer: "Canon G3010 Beta"
      });
      assert.strictEqual(await destinationAgent.processOrder(physicalOnlyOrderId, "physical", "Canon G3010 Beta"), true);
      assert.strictEqual(ordersMap.get(physicalOnlyOrderId).physical_print_status, "completed");
      assert.strictEqual(ordersMap.get(physicalOnlyOrderId).printed, true);
      assert.strictEqual(ordersMap.get(physicalOnlyOrderId).pdf_generated, undefined, "Physical Print must not generate a Save as PDF output");
      assert.strictEqual(shopsMap.get("shop_beta_2").printer, "Canon G3010 Beta");

      // Both destinations may complete independently for the same eligible order, in either order.
      const bothOrderId = "77777777-7777-4777-8777-777777777777";
      makeDestinationOrder(bothOrderId, "BOTH1", {
        pdf_status: "pending",
        physical_print_status: "pending",
        physical_print_printer: "Canon G3010 Beta"
      });
      assert.strictEqual(await destinationAgent.processOrder(bothOrderId, "physical", "Canon G3010 Beta"), true);
      assert.strictEqual(ordersMap.get(bothOrderId).printed, true);
      assert.strictEqual(ordersMap.get(bothOrderId).files_deleted, false, "Source files must remain while PDF destination is still pending");
      assert.strictEqual(await destinationAgent.processOrder(bothOrderId, "pdf"), true, "PDF remains eligible after physical completion");
      assert.strictEqual(ordersMap.get(bothOrderId).pdf_status, "completed");
      assert.strictEqual(ordersMap.get(bothOrderId).physical_print_status, "completed");
      assert.strictEqual(ordersMap.get(bothOrderId).printed, true, "PDF completion must preserve successful physical completion");
      assert.strictEqual(ordersMap.get(bothOrderId).files_deleted, true, "Source files delete immediately once all requested destinations complete");

      // Concurrent requests for the same physical order cannot start a second print.
      const concurrentOrderId = "88888888-8888-4888-8888-888888888888";
      makeDestinationOrder(concurrentOrderId, "LOCK1", {
        physical_print_status: "pending",
        physical_print_printer: "Canon G3010 Beta"
      });
      holdPhysical = true;
      const firstConcurrentPrint = destinationAgent.processOrder(concurrentOrderId, "physical", "Canon G3010 Beta");
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.strictEqual(await destinationAgent.processOrder(concurrentOrderId, "physical", "Canon G3010 Beta"), false);
      releasePhysical();
      assert.strictEqual(await firstConcurrentPrint, true);
      holdPhysical = false;
      assert.strictEqual(await destinationAgent.processOrder(concurrentOrderId, "physical", "Canon G3010 Beta"), false);
      assert.strictEqual(physicalDestinationPrints.filter(p => p === "Canon G3010 Beta").length, 3, "Only physical-only, both-destination, and one concurrent job should print");

      // Agent offline leaves both destination markers untouched for safe later polling.
      const offlineOrderId = "99999999-9999-4999-8999-999999999999";
      makeDestinationOrder(offlineOrderId, "OFF01", { pdf_status: "pending" });
      networkDown = true;
      await transportG.call("/poll-jobs", {}).catch(() => {});
      networkDown = false;
      assert.strictEqual(ordersMap.get(offlineOrderId).pdf_status, "pending");
      assert.strictEqual(ordersMap.get(offlineOrderId).printed, false);

      // Missing physical printer is safely rejected before lock or print submission.
      const missingPrinterOrderId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      makeDestinationOrder(missingPrinterOrderId, "MISS1", {
        physical_print_status: "pending",
        physical_print_printer: "Canon G3010 Beta"
      });
      const noPrinterAgent = agentMod.createGatewayAgent({
        transport: transportG,
        shopId: "shop_beta_2",
        inspectPrintersFn: async () => [],
        printerFn: async () => { throw new Error("No printer should be called"); },
        pdfOutputDir,
        fetchImpl: flakyFetch
      });
      assert.strictEqual(await noPrinterAgent.processOrder(missingPrinterOrderId, "physical", "Canon G3010 Beta"), false);
      assert.strictEqual(ordersMap.get(missingPrinterOrderId).physical_print_status, "pending");
      assert.strictEqual(ordersMap.get(missingPrinterOrderId).printed, false);
      await destinationAgent.reportPrinters();

      // Failed PDF and physical jobs remain uncompleted and can each be retried without a duplicate output.
      const retryPdfId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      makeDestinationOrder(retryPdfId, "RPDF1", { pdf_status: "pending" });
      downloadFail = true;
      const failingPdfAgent = agentMod.createGatewayAgent({
        transport: transportG,
        shopId: "shop_beta_2",
        inspectPrintersFn: async () => [{ ...betaPhysicalPrinter }],
        pdfOutputDir,
        fetchImpl: gatewayFetch
      });
      assert.strictEqual(await failingPdfAgent.processOrder(retryPdfId, "pdf"), false);
      assert.strictEqual(ordersMap.get(retryPdfId).pdf_status, "failed");
      assert.strictEqual(ordersMap.get(retryPdfId).printed, false);
      downloadFail = false;
      ordersMap.get(retryPdfId).pdf_status = "retry_pending";
      ordersMap.get(retryPdfId).print_status = "retry_pending";
      const retryPdfAgent = agentMod.createGatewayAgent({
        transport: transportG,
        shopId: "shop_beta_2",
        inspectPrintersFn: async () => [{ ...betaPhysicalPrinter }],
        pdfOutputDir,
        fetchImpl: gatewayFetch
      });
      assert.strictEqual(await retryPdfAgent.processOrder(retryPdfId, "pdf"), true);
      assert.strictEqual(ordersMap.get(retryPdfId).pdf_status, "completed");
      assert.strictEqual(ordersMap.get(retryPdfId).printed, false);

      const retryPhysicalId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
      makeDestinationOrder(retryPhysicalId, "RPHY1", {
        physical_print_status: "pending",
        physical_print_printer: "Canon G3010 Beta"
      });
      let failPhysicalOnce = true;
      const retryPhysicalCalls = [];
      const failingPhysicalAgent = agentMod.createGatewayAgent({
        transport: transportG,
        shopId: "shop_beta_2",
        inspectPrintersFn: async () => [{ ...betaPhysicalPrinter }],
        printerFn: async (_path, printer) => {
          if (failPhysicalOnce) { failPhysicalOnce = false; throw new Error("Simulated spooler unavailable"); }
          retryPhysicalCalls.push(printer);
        },
        pdfOutputDir,
        fetchImpl: gatewayFetch
      });
      assert.strictEqual(await failingPhysicalAgent.processOrder(retryPhysicalId, "physical", "Canon G3010 Beta"), false);
      assert.strictEqual(ordersMap.get(retryPhysicalId).physical_print_status, "failed");
      assert.strictEqual(ordersMap.get(retryPhysicalId).printed, false, "Spooler failure must not claim a completed print");
      ordersMap.get(retryPhysicalId).physical_print_status = "retry_pending";
      ordersMap.get(retryPhysicalId).physical_print_attempts = 0;
      ordersMap.get(retryPhysicalId).print_status = "retry_pending";
      const retryPhysicalAgent = agentMod.createGatewayAgent({
        transport: transportG,
        shopId: "shop_beta_2",
        inspectPrintersFn: async () => [{ ...betaPhysicalPrinter }],
        printerFn: async (_path, printer) => { retryPhysicalCalls.push(printer); },
        pdfOutputDir,
        fetchImpl: gatewayFetch
      });
      assert.strictEqual(await retryPhysicalAgent.processOrder(retryPhysicalId, "physical", "Canon G3010 Beta"), true);
      assert.strictEqual(ordersMap.get(retryPhysicalId).physical_print_status, "completed");
      assert.strictEqual(ordersMap.get(retryPhysicalId).printed, true);
      assert.strictEqual(await retryPhysicalAgent.processOrder(retryPhysicalId, "physical", "Canon G3010 Beta"), false);
      assert.deepStrictEqual(retryPhysicalCalls, ["Canon G3010 Beta"]);

      // Corrupt .device.json -> reports invalidDeviceFile rather than silently booting unrelated Admin mode
      const corruptCred = path.join(saasTmp, "corrupt.device.json");
      fs.writeFileSync(corruptCred, "{broken");
      const corruptRes = agentMod.resolveStartupMode({ argv: [], env: {}, credPath: corruptCred, baseDir: saasTmp });
      assert.strictEqual(corruptRes.mode, "unconfigured");
      assert.strictEqual(corruptRes.invalidDeviceFile, true);
    } finally {
      fs.rmSync(saasTmp, { recursive: true, force: true });
    }
  }
  console.log("PASS 19. SaaS multi-tenant gateway, pairing, token refresh, cross-shop isolation, revocation & secretless bundle verified");

  // 20. Colorful Dashboard Cards, Required Customer Name, Optional Indian Mobile, UTF-8 & Firestore Rules
  {
    // Name validation (required, trims whitespace, rejects empty/whitespace-only)
    assert.strictEqual(pricingMod.validateCustomerName("").valid, false);
    assert.strictEqual(pricingMod.validateCustomerName("   \t\n  ").valid, false);
    assert.strictEqual(pricingMod.validateCustomerName("").error, "Please enter your name.");
    assert.strictEqual(pricingMod.validateCustomerName("   ").error, "Please enter your name.");
    const okName = pricingMod.validateCustomerName("  Rahul   Sharma  ");
    assert.strictEqual(okName.valid, true);
    assert.strictEqual(okName.normalized, "Rahul Sharma");

    // Mobile validation (optional when blank; strict Indian 10-digit when provided)
    for (const emptyVal of ["", "   ", null, undefined]) {
      const optRes = pricingMod.normalizeIndianMobile(emptyVal);
      assert.strictEqual(optRes.valid, true, `Blank mobile "${String(emptyVal)}" must be accepted as optional`);
      assert.strictEqual(optRes.normalized, null);
      assert.strictEqual(optRes.error, "");
    }
    for (const badPhone of ["98765abc10", "98765@4321", "987654321", "5123456789", "1234567890", "+44 9876543210"]) {
      const badRes = pricingMod.normalizeIndianMobile(badPhone);
      assert.strictEqual(badRes.valid, false, `Invalid non-empty phone "${badPhone}" must be rejected`);
      assert.strictEqual(badRes.error, "Please enter a valid 10-digit mobile number.");
    }
    for (const [raw, expected] of [
      ["9876543210", "9876543210"],
      ["  +91 98765 43210  ", "9876543210"],
      ["91-98765-43210", "9876543210"],
      ["09876543210", "9876543210"],
      ["6123456789", "6123456789"]
    ]) {
      const r = pricingMod.normalizeIndianMobile(raw);
      assert.strictEqual(r.valid, true, `Expected valid mobile for "${raw}"`);
      assert.strictEqual(r.normalized, expected);
    }

    // Zero double-encoded UTF-8 mojibake across all public web files
    for (const rel of ["index.html", "404.html", "app.js", "pricing.js", "analytics.js", "demo.js", "mobile-bridge.js"]) {
      const rawBuf = fs.readFileSync(path.join(repoRoot, "public", rel));
      assert(!(rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf), `public/${rel} must not contain a UTF-8 BOM`);
      const text = rawBuf.toString("utf8");
      assert(!/[\u00C2-\u00C3][\u0080-\u00BF]|\u00E2[\u201A\u20AC]|[\uFFFD]/.test(text), `public/${rel} must not contain mojibake characters`);
    }

    const htmlNow = fs.readFileSync(path.join(repoRoot, "public", "index.html"), "utf8");
    const appNow = fs.readFileSync(path.join(repoRoot, "public", "app.js"), "utf8");
    const rulesNow = fs.readFileSync(path.join(repoRoot, "firestore.rules"), "utf8");

    // Customer form UI contracts
    assert(htmlNow.includes('meta charset="UTF-8"'));
    assert(htmlNow.includes("1. Print Settings") && htmlNow.includes("2. Price Summary &amp; Payment") && htmlNow.includes("3. Customer Details"));
    assert(htmlNow.includes("Customer Name") && htmlNow.includes('id="cName"') && htmlNow.includes('placeholder="Enter your full name"'));
    assert(htmlNow.includes('id="cName" maxlength="80" autocomplete="name" placeholder="Enter your full name" required aria-required="true"'));
    assert(htmlNow.includes('id="cNameErr"'));
    assert(htmlNow.includes("Mobile Number") && htmlNow.includes("(Optional)") && htmlNow.includes('placeholder="Enter your 10-digit mobile number"'));
    const cPhoneTag = htmlNow.match(/<input id="cPhone"[^>]*>/)?.[0] || "";
    assert(cPhoneTag && !/\brequired\b/.test(cPhoneTag) && !/aria-required="true"/.test(cPhoneTag), "#cPhone must not have required attribute");
    assert(htmlNow.includes('id="cPhoneErr"'));
    assert(appNow.includes("validateCustomerName") && appNow.includes("validateCustomerNameField") && appNow.includes("customer_name: finalNameCheck.normalized"));
    assert(appNow.includes("normalizeIndianMobile") && appNow.includes("validateCustomerPhoneField") && appNow.includes("phone: finalRevalidation.normalized"));
    assert(appNow.includes("No mobile provided") && appNow.includes("Trial Active") && appNow.includes("Cancel Order"));

    // Owner Dashboard 9 compact colorful KPI cards (exact accents, compact icons, responsive grid) & Shop Profile Card
    for (const toneClass of ["kpi-blue", "kpi-orange", "kpi-green", "kpi-purple"]) {
      assert(htmlNow.includes(`.${toneClass}`) && appNow.includes(`"${toneClass}"`), `Missing dashboard KPI color class ${toneClass}`);
    }
    assert(!htmlNow.includes(".kpi-icon") && !appNow.includes("kpi-icon"), "Dashboard cards must not contain oversized icon boxes");
    assert(htmlNow.includes("repeat(5, minmax(0, 1fr))") && htmlNow.includes("repeat(4, minmax(0, 1fr))") && htmlNow.includes("repeat(3, minmax(0, 1fr))") && htmlNow.includes("repeat(2, minmax(0, 1fr))"));
    for (const [title, tone] of [
      ["Today's Orders", "kpi-blue"],
      ["Pending Print Jobs", "kpi-orange"],
      ["Completed Prints", "kpi-green"],
      ["Today's Income", "kpi-green"],
      ["Weekly Income", "kpi-green"],
      ["Monthly Income", "kpi-green"],
      ["Yearly Income", "kpi-green"],
      ["Printer Status", "kpi-orange"],
      ["Subscription &amp; Expiry", "kpi-purple"]
    ]) {
      const idx = appNow.indexOf(`label: "${title}"`);
      assert(idx > -1, `Missing dashboard card "${title}"`);
      const slice = appNow.slice(Math.max(0, idx - 120), idx);
      assert(slice.includes(`tone: "${tone}"`), `Dashboard card "${title}" must use ${tone}`);
    }
    assert(appNow.includes('width="13" height="13"'), "KPI card inline SVGs must declare explicit compact dimensions");
    assert(htmlNow.includes("Business Summary &amp; Financial Ledger") && htmlNow.includes('id="oShopName"') && htmlNow.includes('id="oSub"') && htmlNow.includes('id="oBadges"'));

    // Dashboard summary calculations reconcile with analytics source
    const cardSample = [
      { id: "c1", token: "1001", customer_name: "A", payment: "UPI", payment_status: "paid", collected_amount: 40, total: 40, paid_at: nowIst, created_at: nowIst, print_status: "completed", printed: true, physical_print_status: "completed", files: [{ billable_pages: 4, copies: 1, color: "Color" }] },
      { id: "c2", token: "1002", customer_name: "B", payment: "Cash", payment_status: "pending", collected_amount: 0, total: 15, paid_at: null, created_at: nowIst, print_status: "pending", printed: false, files: [{ billable_pages: 5, copies: 1, color: "B&W" }] },
      { id: "c3", token: "1003", customer_name: "C", payment: "UPI", payment_status: "failed", collected_amount: 0, total: 20, paid_at: null, created_at: nowIst, print_status: "failed", printed: false, files: [{ billable_pages: 10, copies: 1, color: "B&W" }] },
      // Paid PDF-only completed order: must NOT count in Completed Prints (physical), must count 0 pending jobs
      { id: "c4", token: "1004", customer_name: "D", payment: "UPI", payment_status: "paid", collected_amount: 12, total: 12, paid_at: nowIst, created_at: nowIst, print_status: "completed", print_mode: "save_as_pdf", pdf_status: "completed", pdf_generated: true, printed: false, files: [{ billable_pages: 6, copies: 1, color: "B&W" }] },
      // Paid order with both PDF pending AND Physical pending -> counts 2 eligible pending jobs
      { id: "c5", token: "1005", customer_name: "E", payment: "Cash", payment_status: "paid", collected_amount: 20, total: 20, paid_at: nowIst, created_at: nowIst, print_status: "pending", pdf_status: "pending", physical_print_status: "retry_pending", printed: false, files: [{ billable_pages: 10, copies: 1, color: "B&W" }] },
      // Refunded order still marked pending -> must NEVER count as pending or income
      { id: "c6", token: "1006", customer_name: "F", payment: "UPI", payment_status: "refunded", collected_amount: 30, refunded_amount: 30, refunded_at: nowIst, paid_at: nowIst, created_at: nowIst, print_status: "pending", pdf_status: "pending", printed: false, files: [{ billable_pages: 5, copies: 1, color: "B&W" }] }
    ];
    const dashRes = analyticsMod.computeDashboardAnalytics(cardSample, { filter: "today", now: nowIst });
    assert.strictEqual(dashRes.totalOrders, 6);
    assert.strictEqual(dashRes.paidOrdersInRange, 3); // c1, c4, c5
    assert.strictEqual(dashRes.eligiblePendingJobs, 2); // c5 PDF + c5 Physical only (c2 unpaid, c6 refunded excluded)
    assert.strictEqual(dashRes.eligiblePendingPdfJobs, 1);
    assert.strictEqual(dashRes.eligiblePendingPhysicalJobs, 1);
    assert.strictEqual(dashRes.unpaidOrdersCount, 1); // c2 (c3 failed)
    assert.strictEqual(dashRes.physicalCompletedOrders, 1); // only c1 (c4 PDF-only excluded!)
    assert.strictEqual(dashRes.completedPdfOnlyOrders, 1); // c4
    assert.strictEqual(dashRes.physicalTotalPages, 4);
    assert.strictEqual(dashRes.totalCollectedIncome, 72); // c1 (40) + c4 (12) + c5 (20), c6 refunded excluded
    assert.strictEqual(dashRes.failedPayments + dashRes.refundedTotal, 50);

    // Fresher updated_at wins when deduplicating across overlapping listeners
    const stalePaid = { id: "dup-race", shop_id: "s1", payment: "UPI", payment_status: "pending", collected_amount: 0, paid_at: null, created_at: nowIst, updated_at: new Date(nowIst.getTime() - 1000) };
    const freshPaid = { id: "dup-race", shop_id: "s1", payment: "UPI", payment_status: "paid", collected_amount: 55, paid_at: nowIst, created_at: nowIst, updated_at: new Date(nowIst.getTime() + 1000) };
    const raceRes = analyticsMod.computeDashboardAnalytics([freshPaid, stalePaid], { filter: "today", now: nowIst });
    assert.strictEqual(raceRes.totalCollectedIncome, 55);

    // Real-time listeners, printer states & freshness ticker contracts in app.js
    assert(appNow.includes("subscribeActiveQueueOrders") && appNow.includes("subscribeYearPaidOrders"));
    assert(appNow.includes("startAgentFreshnessTicker") && appNow.includes("refreshOwnerDashboardNow"));
    for (const stLabel of ['"Connected"', '"Agent Offline"', '"Printer Offline"', '"Not Connected"', '"Save as PDF mode"']) {
      assert(appNow.includes(stLabel), `Missing printer state label ${stLabel}`);
    }
    assert(appNow.includes('shop.agent_status === "offline"') && appNow.includes("o.shop_id === ownerUid"));

    // Retention setting removal ("24h" gone) + safe post-completion file deletion guards
    const retentionMatch = htmlNow.match(/<select id="sRetention">[\s\S]*?<\/select>/);
    assert(retentionMatch, "Missing #sRetention dropdown");
    assert(retentionMatch[0].includes("Delete immediately after successful print (Recommended)"));
    assert(!retentionMatch[0].includes("Keep for 24 hours after print") && !retentionMatch[0].includes('"24h"'), "24-hour retention option must be completely removed from #sRetention");
    assert(!htmlNow.includes("Keep for 24 hours after print"));
    assert(!appNow.includes("24h") && !appNow.includes("Keep for 24 hours"));
    const gatewaySrc = fs.readFileSync(path.join(repoRoot, "supabase", "functions", "agent-gateway", "logic.mjs"), "utf8");
    assert(!agentSrc.includes("retained_24h") && !agentSrc.includes('retention === "24h"'));
    assert(!gatewaySrc.includes("retention_24h") && !gatewaySrc.includes('file_retention === "24h"'));
    assert(rulesNow.includes("request.resource.data.file_retention == 'immediate'"));

    // canSafelyDeleteOrderFiles blocks pending, printing, failed, cancelled, awaiting-retry & incomplete multi-destination orders
    const baseFileDone = [{ path: "uploads/s1/o1/0-a.pdf", deleted: false, printed: true, pdf_generated: true }];
    for (const unsafeOrder of [
      { id: "u1", files_deleted: false, printed: false, print_status: "pending", files: [{ path: "uploads/s1/u1/0.pdf", deleted: false, printed: false }] },
      { id: "u2", files_deleted: false, printed: false, print_status: "printing", print_lock_id: "dev1", files: [{ path: "uploads/s1/u2/0.pdf", deleted: false, printed: false }] },
      { id: "u3", files_deleted: false, printed: false, print_status: "failed", files: [{ path: "uploads/s1/u3/0.pdf", deleted: false, printed: false }] },
      { id: "u4", files_deleted: false, printed: false, print_status: "retry_pending", files: [{ path: "uploads/s1/u4/0.pdf", deleted: false, printed: false }] },
      { id: "u5", files_deleted: false, printed: false, print_status: "cancelled", files: [{ path: "uploads/s1/u5/0.pdf", deleted: false, printed: false }] },
      { id: "u6", files_deleted: false, printed: true, payment_status: "refunded", files: baseFileDone },
      { id: "u7", files_deleted: false, printed: true, pdf_status: "completed", physical_print_status: "pending", files: baseFileDone },
      { id: "u8", files_deleted: false, printed: true, pdf_status: "pending", physical_print_status: "completed", files: baseFileDone },
      { id: "u9", files_deleted: false, printed: false, pdf_status: "completed", physical_print_status: "failed", files: baseFileDone },
      { id: "u10", files_deleted: false, printed: false, pdf_status: "retry_pending", physical_print_status: "completed", files: baseFileDone }
    ]) {
      assert.strictEqual(analyticsMod.canSafelyDeleteOrderFiles(unsafeOrder), false, `Must preserve files for unsafe order ${unsafeOrder.id}`);
    }
    assert.strictEqual(analyticsMod.canSafelyDeleteOrderFiles({
      id: "safe-legacy", files_deleted: false, printed: true, print_status: "completed", payment_status: "paid", files: baseFileDone
    }), true);
    assert.strictEqual(analyticsMod.canSafelyDeleteOrderFiles({
      id: "safe-dual", files_deleted: false, printed: true, print_status: "completed", pdf_status: "completed", physical_print_status: "completed", payment_status: "paid", files: baseFileDone
    }), true);

    // Agent-gateway /cleanup-expired ignores pending/printing/failed/retry jobs and cleans completed ones
    const cleanMockDb = new Map([
      ["aaaaaaaa-0000-4000-8000-000000000001", { shop_id: "sClean", print_status: "pending", printed: false, files_deleted: false, files: [{ path: "uploads/sClean/aaaaaaaa-0000-4000-8000-000000000001/0-p.pdf", deleted: false }] }],
      ["aaaaaaaa-0000-4000-8000-000000000002", { shop_id: "sClean", print_status: "failed", printed: false, files_deleted: false, files: [{ path: "uploads/sClean/aaaaaaaa-0000-4000-8000-000000000002/0-f.pdf", deleted: false }] }],
      ["aaaaaaaa-0000-4000-8000-000000000003", { shop_id: "sClean", print_status: "retry_pending", printed: false, files_deleted: false, files: [{ path: "uploads/sClean/aaaaaaaa-0000-4000-8000-000000000003/0-r.pdf", deleted: false }] }],
      ["aaaaaaaa-0000-4000-8000-000000000004", { shop_id: "sClean", print_status: "completed", printed: true, files_deleted: false, files: [{ path: "uploads/sClean/aaaaaaaa-0000-4000-8000-000000000004/0-done.pdf", printed: true, deleted: false }] }]
    ]);
    const deletedViaGateway = [];
    const gwCleanSec = "gw-clean-unit-secret-0123456789abcdef";
    const gatewayModClean = await import(pathToFileURL(path.join(repoRoot, "supabase", "functions", "agent-gateway", "logic.mjs")).href);
    const gwCleanTok = await gatewayModClean.signAgentAccessToken({ deviceId: "dev_clean_1", shopId: "sClean", secret: gwCleanSec });
    const gwCleanRes = await gatewayModClean.handleAgentGatewayRequest({
      method: "POST",
      pathname: "/agent-gateway/cleanup-expired",
      headers: new Headers({ authorization: `Bearer ${gwCleanTok.token}` }),
      bodyJson: {},
      config: { projectId: "fastprint-app-2026", bucketName: "print-files", agentTokenSecret: gwCleanSec },
      firestore: {
        getDevice: async () => ({ exists: true, data: { shop_id: "sClean", revoked: false, device_name: "PC", agent_version: "2.0.0" } }),
        getShop: async () => ({ exists: true, data: { id: "sClean", shop_name: "Clean Shop", account_status: "active", plan_active: true } }),
        queryExpiredCleanupOrders: async () => [...cleanMockDb.entries()].map(([id, data]) => ({ id, data })),
        markOrderFilesDeleted: async (oid, upd) => {
          const cur = cleanMockDb.get(oid);
          if (cur) { cur.files = upd.files; cur.files_deleted = upd.allDeleted; }
        }
      },
      storage: { removeFiles: async paths => { deletedViaGateway.push(...paths); return { deletedPaths: paths, errors: [] }; } }
    });
    assert.strictEqual(gwCleanRes.status, 200);
    assert.strictEqual(gwCleanRes.body.cleanedOrders, 1);
    assert.deepStrictEqual(deletedViaGateway, ["uploads/sClean/aaaaaaaa-0000-4000-8000-000000000004/0-done.pdf"]);
    assert.strictEqual(cleanMockDb.get("aaaaaaaa-0000-4000-8000-000000000001").files_deleted, false);
    assert.strictEqual(cleanMockDb.get("aaaaaaaa-0000-4000-8000-000000000002").files_deleted, false);
    assert.strictEqual(cleanMockDb.get("aaaaaaaa-0000-4000-8000-000000000003").files_deleted, false);

    // Firestore Rules enforce non-whitespace customer_name and optional valid Indian mobile
    assert(rulesNow.includes("data.customer_name.matches('(?s).*\\\\S.*')"), "firestore.rules must reject whitespace-only customer_name");
    assert(rulesNow.includes("data.phone == null") && rulesNow.includes("[6-9][0-9]{9}"), "firestore.rules must allow optional phone while validating provided Indian 10-digit numbers");

    // Colored header button system & mobile responsive architecture/printer/nav rules
    assert(htmlNow.includes("--hdr-blue: #2563EB") && htmlNow.includes("--hdr-teal: #0F766E") && htmlNow.includes("--hdr-purple: #7C3AED") && htmlNow.includes("--hdr-red: #DC2626"));
    assert(htmlNow.includes('id="downloadAndroidBtn"') && htmlNow.includes("hdr-blue") && htmlNow.includes("arch-mobile-flow") && htmlNow.includes("printer-order-select"));
    assert(appNow.includes("hdrDemoBtn") && appNow.includes("hdr-teal") && appNow.includes("hdrLoginBtn") && appNow.includes("hdr-purple"));
    assert(appNow.includes("hdrDashBtn") && appNow.includes("hdrLogoutBtn") && appNow.includes("hdr-red"));
  }
  console.log("PASS 20. Colorful dashboard, required name, optional mobile, UTF-8 encoding & rules contracts verified");

  // 21. Windows Print Agent One-Click Installer (.exe), Non-Admin Node Setup, Unicode Paths, Single-Instance Lock & Error Matrix
  {
    const bundleMod = require("../scripts/build-agent-bundle.js");
    const winBuilder = require("../scripts/build-windows-installer.js");
    const instTmp = fs.mkdtempSync(path.join(os.tmpdir(), "fp-win-inst-"));
    try {
      // 21a. Name-alone virtual classification MUST NOT mark USB/Network printers as virtual
      assert.strictEqual(agentMod.isVirtualPrinter("Office PDF Printer", "HP Universal Printing PCL 6", "USB001"), false);
      assert.strictEqual(agentMod.isVirtualPrinter("Counter Fax Station", "Brother HL Driver", "WSD-4567"), false);
      assert.strictEqual(agentMod.isVirtualPrinter("AnyDesk Printer", "AnyDesk v4 Printer Driver", "AD_Port"), false);
      assert.strictEqual(agentMod.isVirtualPrinter("Custom Printer", "Microsoft Print To PDF", "PORTPROMPT:"), true);
      assert.strictEqual(agentMod.isVirtualPrinter("OneNote (Desktop)", "Send to Microsoft OneNote 16 Driver", "nul:"), true);

      // 21b. CLI flag parsing for diagnostics, test-print, replace & single-instance lock
      const cliDiag = agentMod.parseAgentCliArgs(["--inspect-printers-json", "--include-virtual", "--doctor-json", "--test-print", "--printer=Canon G3010", "--replace", "--stop", "--status-json", "--json"]);
      assert.strictEqual(cliDiag.inspectPrintersJson, true);
      assert.strictEqual(cliDiag.includeVirtual, true);
      assert.strictEqual(cliDiag.doctorJson, true);
      assert.strictEqual(cliDiag.testPrint, true);
      assert.strictEqual(cliDiag.printerName, "Canon G3010");
      assert.strictEqual(cliDiag.replaceExisting, true);
      assert.strictEqual(cliDiag.stopAgent, true);
      assert.strictEqual(cliDiag.statusJson, true);
      assert.strictEqual(cliDiag.jsonOutput, true);

      // 21c. Single-instance PID lockfile + status telemetry
      const lockDir = path.join(instTmp, "lock-state");
      const lockFile = path.join(lockDir, ".agent.pid.json");
      const statusFile = path.join(lockDir, ".agent-status.json");
      fs.mkdirSync(lockDir, { recursive: true });
      // Stale dead PID must clear automatically
      fs.writeFileSync(lockFile, JSON.stringify({ pid: 9999999, mode: "gateway" }));
      const staleAcq = await agentMod.acquireAgentProcessLock({ lockPath: lockFile, meta: { mode: "gateway", shopId: "sLock" } });
      assert.strictEqual(staleAcq.acquired, true);
      // Active live sibling process must block duplicate start unless replaceExisting=true
      const { spawn } = require("child_process");
      const blocker = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 15000);"], { stdio: "ignore" });
      try {
        fs.writeFileSync(lockFile, JSON.stringify({ pid: blocker.pid, mode: "gateway", shopId: "sLock" }));
        const dupBlocked = await agentMod.acquireAgentProcessLock({ lockPath: lockFile, replaceExisting: false, meta: { mode: "gateway" } });
        assert.strictEqual(dupBlocked.acquired, false);
        assert.strictEqual(dupBlocked.existingPid, blocker.pid);
      } finally {
        try { blocker.kill(); } catch {}
      }
      agentMod.writeAgentRuntimeStatus(statusFile, { state: "connected", shopId: "sLock", shopName: "Lock Shop", selectedPrinter: "Canon G3010" });
      const rtRead = agentMod.readAgentRuntimeStatus({ lockPath: lockFile, statusPath: statusFile });
      assert.strictEqual(rtRead.status.state, "connected");
      assert.strictEqual(rtRead.status.shopName, "Lock Shop");

      // 21d. CLI Test Print error diagnostics for stopped Spooler, offline & missing printers
      const dummyTestOrderPdf = await agentMod.buildTestPagePdf({ shop_name: "Demo Shop" }, "Canon G3010");
      assert(dummyTestOrderPdf.length > 500);
      await assert.rejects(
        agentMod.runCliTestPrint({
          printerName: "Canon G3010",
          spoolInspectFn: async () => ({ spoolerRunning: false, exists: true, name: "Canon G3010", portName: "USB001", norm: { online: true, status: "Normal", paused: false }, jobs: [] })
        }),
        /Spooler service is not running/i
      );
      await assert.rejects(
        agentMod.runCliTestPrint({
          printerName: "Save as PDF"
        }),
        /not a physical printer/i
      );

      // 21e. Invalid, expired, and network-failed pairing attempts do NOT write corrupt .device.json
      const badPairCred = path.join(instTmp, "bad-pair", ".device.json");
      await assert.rejects(
        agentMod.pairDeviceWithGateway({
          pairingCode: "FP-BAD-CODE",
          gatewayUrl: "https://mock-gw.local",
          credPath: badPairCred,
          fetchImpl: async () => new Response(JSON.stringify({ code: "invalid_code", error: "Invalid pairing code." }), { status: 400 })
        }),
        /Invalid pairing code/i
      );
      await assert.rejects(
        agentMod.pairDeviceWithGateway({
          pairingCode: "FP-OLD-CODE",
          gatewayUrl: "https://mock-gw.local",
          credPath: badPairCred,
          fetchImpl: async () => new Response(JSON.stringify({ code: "expired_code", error: "Pairing code expired." }), { status: 410 })
        }),
        /expired/i
      );
      await assert.rejects(
        agentMod.pairDeviceWithGateway({
          pairingCode: "FP-NET-DOWN",
          gatewayUrl: "https://mock-gw.local",
          credPath: badPairCred,
          fetchImpl: async () => { throw new Error("connect ECONNREFUSED"); }
        }),
        /ECONNREFUSED/i
      );
      assert.strictEqual(fs.existsSync(badPairCred), false, "Failed pairing must never leave partial .device.json");

      // 21f. Batch & PowerShell script hardening contracts (space/Unicode paths, goto loop, non-winget fallback, non-ASCII VBS removed)
      const startBatNow = fs.readFileSync(path.join(repoRoot, "print-agent", "start-agent.bat"), "utf8");
      const installBatNow = fs.readFileSync(path.join(repoRoot, "print-agent", "install-agent.bat"), "utf8");
      const resolveNodePs1 = fs.readFileSync(path.join(repoRoot, "print-agent", "resolve-node.ps1"), "utf8");
      const autostartPs1 = fs.readFileSync(path.join(repoRoot, "print-agent", "install-autostart.ps1"), "utf8");
      const pairPs1 = fs.readFileSync(path.join(repoRoot, "print-agent", "pair-agent.ps1"), "utf8");
      const htmlNow = fs.readFileSync(path.join(repoRoot, "public", "index.html"), "utf8");

      assert(startBatNow.includes("goto loop"), "start-agent.bat must loop cleanly back to :loop on reconnect");
      assert(startBatNow.includes("pushd \"%~dp0\"") && startBatNow.includes("chcp 65001"), "start-agent.bat must support space & UTF-8 paths cleanly");
      assert(startBatNow.includes("resolve-node.ps1") && startBatNow.includes("require('pdf-to-printer')"), "start-agent.bat must verify Node >= 18 and dependency integrity");
      assert(installBatNow.includes("FastPrint-Print-Agent-Setup.exe") && installBatNow.includes("resolve-node.ps1") && installBatNow.includes("pause"));
      assert(resolveNodePs1.includes("nodejs.org/dist/latest-v22.x") && resolveNodePs1.includes("SHA256"), "resolve-node.ps1 must support verified Node LTS setup without relying only on winget");
      assert(!autostartPs1.includes("-Encoding ASCII"), "install-autostart.ps1 must never write ASCII .vbs paths that corrupt Unicode folders");
      assert(autostartPs1.includes("FastPrint Print Agent.lnk") && autostartPs1.includes("-LiteralPath"), "install-autostart.ps1 must use standard-user Startup shortcut cleanly");
      assert(pairPs1.includes("-LiteralPath") && pairPs1.includes("resolve-node.ps1"));
      assert(htmlNow.includes('id="downloadAgentBtn"') && htmlNow.includes('fastprint-print-agent.zip'));
      const csSrcNow = fs.readFileSync(path.join(repoRoot, "installer", "FastPrintAgentApp.cs"), "utf8");
      assert(csSrcNow.includes("ScrubSecrets") && csSrcNow.includes("MigratePreservedConfigToAppDir") && csSrcNow.includes("TargetAppSubDir"));
      assert(csSrcNow.includes('StartMenuShortcutName = "FastPrint Print Agent.lnk"') && csSrcNow.includes("Install FastPrint"));
      assert(!csSrcNow.includes("Choose Install Location") && !csSrcNow.includes("Change installation folder"), "v2.2.0 setup must not prompt for install directory");
      assert(csSrcNow.includes("ShowAdvancedDialog") && csSrcNow.includes("ShowSafeUninstallPrompt") && csSrcNow.includes("SafeUninstall") && csSrcNow.includes("RegisterUninstallEntry"));
      assert(csSrcNow.includes("BuildMeta.BuildId") && csSrcNow.includes("BuildMeta.Version"));
      const publicFiles = [];
      (function walkPub(dir) {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const fp = path.join(dir, ent.name);
          if (ent.isDirectory()) walkPub(fp);
          else publicFiles.push(path.relative(path.join(repoRoot, "public"), fp).replace(/\\/g, "/"));
        }
      })(path.join(repoRoot, "public"));
      assert(!publicFiles.some(f => /\.(exe|apk|msi|bat|ps1)$/i.test(f)), `Firebase public/ must not contain raw executables/APKs: ${publicFiles.join(", ")}`);
      assert(fs.existsSync(path.join(repoRoot, "print-agent", "INSTALLATION.md")) && fs.existsSync(path.join(repoRoot, "print-agent", "TROUBLESHOOTING.md")) && fs.existsSync(path.join(repoRoot, "print-agent", "VERSION.json")));

      // 21g. Compile/verify FastPrint-Print-Agent-Setup.exe (v2.2.0 + BuildId), clean top-level ZIP layout, Marathi/Space paths, zero Downloads pollution & safe uninstall (Windows)
      if (process.platform === "win32") {
        const { execFileSync } = require("child_process");
        const stageExe = path.join(instTmp, "FastPrint-Print-Agent-Setup.exe");
        const stageZip = path.join(instTmp, "fastprint-print-agent.zip");
        const built = winBuilder.buildWindowsInstaller({ outExePath: stageExe });
        assert(fs.existsSync(built.outExePath) && built.exeBytes > 50000);
        const packed = bundleMod.buildAgentBundle({ outPath: stageZip, setupExePath: built.outExePath, includeSetupExe: true });
        const packedEntries = bundleMod.verifyAgentZipBuffer(fs.readFileSync(packed.outPath));
        const topLevelOnly = packedEntries.filter(e => !e.name.slice("fastprint-print-agent/".length).includes("/")).map(e => e.name).sort();
        assert.deepStrictEqual(
          topLevelOnly,
          ["fastprint-print-agent/FastPrint-Print-Agent-Setup.exe", "fastprint-print-agent/README.txt"],
          "Top-level extracted ZIP must expose only Setup.exe + README.txt, keeping CLI/technical files inside advanced-cli/"
        );
        assert(packedEntries.some(e => e.name === "fastprint-print-agent/advanced-cli/agent.js"));
        assert(packedEntries.some(e => e.name === "fastprint-print-agent/advanced-cli/INSTALLATION.md"));
        assert(packedEntries.some(e => e.name === "fastprint-print-agent/advanced-cli/TROUBLESHOOTING.md"));

        const scJson = JSON.parse(execFileSync(built.outExePath, ["--self-check"], { encoding: "utf8", windowsHide: true }).trim());
        assert.strictEqual(scJson.ok, true);
        assert.strictEqual(scJson.embeddedPayload, true);
        assert.strictEqual(scJson.version, "2.2.0");
        assert(typeof scJson.buildId === "string" && scJson.buildId.length >= 6, `Self-check must expose stamped buildId: ${JSON.stringify(scJson)}`);

        // 21h. Install from clean MockDownloads into Marathi + spaces directory with legacy root .device.json -> migrates inside app\ and leaves MockDownloads clean
        const mockDownloads = path.join(instTmp, "MockDownloads");
        fs.mkdirSync(mockDownloads, { recursive: true });
        const downloadedExe = path.join(mockDownloads, "FastPrint-Print-Agent-Setup.exe");
        fs.copyFileSync(built.outExePath, downloadedExe);

        const legacySourceDir = path.join(instTmp, "Legacy Paired Source");
        fs.mkdirSync(legacySourceDir, { recursive: true });
        const preExistingDevice = JSON.stringify({
          shopId: "shop_keep",
          shopName: "Keep Me Marathi Print",
          deviceId: "dev_keep",
          deviceSecret: "sec_keep_never_expose"
        });
        fs.writeFileSync(path.join(legacySourceDir, ".device.json"), preExistingDevice, "utf8");

        const marathiInstallRoot = path.join(instTmp, "FastPrint मराठी शॉप (1)");
        execFileSync(
          downloadedExe,
          ["--install-app-dir", marathiInstallRoot, "--migrate-from", legacySourceDir],
          { cwd: mockDownloads, encoding: "utf8", windowsHide: true }
        );
        assert.deepStrictEqual(
          fs.readdirSync(mockDownloads),
          ["FastPrint-Print-Agent-Setup.exe"],
          "Running Setup.exe from Downloads must NEVER extract technical files into Downloads"
        );
        assert(fs.existsSync(path.join(marathiInstallRoot, "FastPrint-Print-Agent.exe")), "Installed manager EXE must exist at app root");
        assert(!fs.existsSync(path.join(marathiInstallRoot, "agent.js")), "Technical agent.js must stay tucked inside app/ subfolder");
        const marathiAppDir = path.join(marathiInstallRoot, "app");
        assert(fs.existsSync(path.join(marathiAppDir, "agent.js")));
        assert(fs.existsSync(path.join(marathiAppDir, "INSTALLATION.md")));
        assert(fs.existsSync(path.join(marathiAppDir, "resolve-node.ps1")));
        assert.strictEqual(
          fs.readFileSync(path.join(marathiAppDir, ".device.json"), "utf8"),
          preExistingDevice,
          "Installer migration must preserve existing paired .device.json inside app/ during upgrade"
        );

        // 21i. Reinstall/upgrade over existing paired install must keep .device.json & saved-pdfs untouched and output zero secrets in --doctor-json
        const sampleSavedPdfDir = path.join(marathiAppDir, "saved-pdfs");
        fs.mkdirSync(sampleSavedPdfDir, { recursive: true });
        const samplePdfPath = path.join(sampleSavedPdfDir, "sample.pdf");
        fs.writeFileSync(samplePdfPath, "%PDF-1.4\n%keep-saved-pdf\n", "utf8");

        execFileSync(downloadedExe, ["--install-app-dir", marathiInstallRoot], { cwd: mockDownloads, encoding: "utf8", windowsHide: true });
        assert.strictEqual(fs.readFileSync(path.join(marathiAppDir, ".device.json"), "utf8"), preExistingDevice);
        assert.strictEqual(fs.existsSync(samplePdfPath), true, "Reinstall must preserve saved-pdfs/");
        const docOut = execFileSync(
          process.execPath,
          [path.join(marathiAppDir, "agent.js"), "--doctor-json"],
          {
            cwd: marathiAppDir,
            env: { ...process.env, AGENT_DEVICE_CREDENTIALS: path.join(marathiAppDir, ".device.json"), NODE_PATH: path.join(repoRoot, "print-agent", "node_modules") },
            encoding: "utf8",
            windowsHide: true
          }
        );
        assert(!docOut.includes("sec_keep_never_expose"), "Diagnostics output MUST NEVER expose deviceSecret");
        const docParsed = JSON.parse(docOut.trim());
        assert.strictEqual(docParsed.paired, true);
        assert.strictEqual(docParsed.device.shopId, "shop_keep");

        // 21j. Safe uninstall removes runtime/binaries while preserving .device.json & saved-pdfs by default, allowing clean reinstall
        const uninstOut = JSON.parse(execFileSync(
          built.outExePath,
          ["--uninstall", "--uninstall-root", marathiInstallRoot, "--yes"],
          { encoding: "utf8", windowsHide: true }
        ).trim());
        assert.strictEqual(uninstOut.ok, true);
        assert.strictEqual(uninstOut.uninstalled, true);
        assert.strictEqual(uninstOut.preservedPairing, true);
        assert.strictEqual(uninstOut.preservedPdfs, true);
        assert.strictEqual(fs.existsSync(path.join(marathiInstallRoot, "FastPrint-Print-Agent.exe")), false, "Safe uninstall must remove installed EXE");
        assert.strictEqual(fs.existsSync(path.join(marathiAppDir, "agent.js")), false, "Safe uninstall must remove technical runtime");
        assert.strictEqual(fs.readFileSync(path.join(marathiAppDir, ".device.json"), "utf8"), preExistingDevice, "Safe uninstall must preserve .device.json by default");
        assert.strictEqual(fs.existsSync(samplePdfPath), true, "Safe uninstall must preserve saved-pdfs/ by default");

        execFileSync(downloadedExe, ["--install-app-dir", marathiInstallRoot], { cwd: mockDownloads, encoding: "utf8", windowsHide: true });
        assert.strictEqual(fs.existsSync(path.join(marathiInstallRoot, "FastPrint-Print-Agent.exe")), true, "Reinstall after safe uninstall restores EXE");
        assert.strictEqual(fs.readFileSync(path.join(marathiAppDir, ".device.json"), "utf8"), preExistingDevice, "Reinstall after safe uninstall retains preserved pairing");
        assert.strictEqual(fs.existsSync(samplePdfPath), true, "Reinstall after safe uninstall retains preserved PDFs");
      }
    } finally {
      fs.rmSync(instTmp, { recursive: true, force: true });
    }
  }
  console.log("PASS 21. Windows Print Agent Setup.exe, Node LTS fallback, Unicode paths, single-instance lock & diagnostics verified");

  console.log("\nAll 21 offline unit test groups passed.");
}

main().catch(err => {
  console.error("Unit tests failed:", err);
  process.exit(1);
});
