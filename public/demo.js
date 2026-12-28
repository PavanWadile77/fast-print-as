import { calculateFilePricing, buildUpiPaymentUri, buildShopQrUrl } from "./pricing.js";
import { computeDashboardAnalytics, computeBusinessIntelligence, buildChartSeries, formatIstDateTime } from "./analytics.js";

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/**
 * Shared lightweight inline SVG bar chart for FinTech financial reporting and demo mode.
 */
export function renderBarChartSvg(items, { valueKey = "total", labelKey = "label", emptyLabel = "No verified data yet", color = "#2563EB" } = {}) {
  const list = Array.isArray(items) ? items : [];
  const maxVal = Math.max(1, ...list.map(it => Number(it?.[valueKey] || 0)));
  if (!list.length || list.every(it => Number(it?.[valueKey] || 0) === 0)) {
    return `<div class="empty-state" style="padding:16px">${esc(emptyLabel)}</div>`;
  }
  const w = 620;
  const h = 156;
  const padL = 10;
  const padR = 10;
  const padT = 18;
  const padB = 28;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const step = plotW / list.length;
  const barW = Math.max(8, Math.min(34, step * 0.58));

  const bars = list.map((it, idx) => {
    const val = Number(it?.[valueKey] || 0);
    const barH = val > 0 ? Math.max(4, Math.round((val / maxVal) * plotH)) : 0;
    const x = Math.round(padL + idx * step + (step - barW) / 2);
    const y = padT + plotH - barH;
    const lbl = String(it?.[labelKey] || "").slice(0, 7);
    const showVal = val > 0 && (list.length <= 10 || idx % 2 === 0 || val === maxVal);
    return `
      <g>
        <title>${esc(String(it?.[labelKey] || ""))}: ₹${val.toFixed(2)}</title>
        <rect x="${x}" y="${y}" width="${barW}" height="${barH}" rx="3" fill="${val > 0 ? color : "#E5E7EB"}"/>
        ${showVal ? `<text x="${x + barW / 2}" y="${Math.max(11, y - 4)}" text-anchor="middle" font-size="9" font-weight="600" fill="#0F172A">₹${Math.round(val)}</text>` : ""}
        <text x="${x + barW / 2}" y="${h - 8}" text-anchor="middle" font-size="9" fill="#6B7280">${esc(lbl)}</text>
      </g>`;
  }).join("");

  return `<svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}" role="img" aria-label="Revenue trend chart" style="display:block;max-height:170px">
    <line x1="${padL}" y1="${padT + plotH}" x2="${w - padR}" y2="${padT + plotH}" stroke="#E5E7EB" stroke-width="1"/>
    ${bars}
  </svg>`;
}

export const DEMO_SHOP = Object.freeze({
  id: "demo-campus-print-01",
  shop_name: "Campus Hub Print Studio (Demo)",
  address: "Block B, Student Center",
  city: "Pune",
  phone: "9800000000",
  upi: "demoprinter@okicici",
  printer: "HP LaserJet Pro M404dn (Demo)",
  printer_status: "online",
  rates: {
    bw: 2,
    bw_double: 3,
    color: 10,
    color_double: 15,
    spiral: 30,
    staple: 2,
    express: 10
  }
});

/**
 * Generates deterministic, explicitly synthetic competition demo orders relative to `nowMs`.
 * Never touches live Firestore data or real Razorpay APIs.
 */
export function createDemoOrders(nowMs = Date.now()) {
  const hr = 3600 * 1000;
  const day = 24 * hr;
  return [
    {
      id: "demo-ord-101",
      token: "4101",
      customer_name: "Demo Student A",
      payment: "UPI",
      payment_status: "paid",
      payment_confirmed_by: "owner",
      collected_amount: 34,
      total: 34,
      paid_at: new Date(nowMs - 1 * hr),
      created_at: new Date(nowMs - 1.2 * hr),
      status: "Ready",
      print_status: "completed",
      printed: true,
      files_deleted: true,
      file_deleted_reason: "printed",
      print_printer: DEMO_SHOP.printer,
      files: [{ name: "IEEE_Paper_Draft.pdf", billable_pages: 10, copies: 2, color: "B&W", sides: "Double", price: 30 }, { name: "Cover_Page.pdf", billable_pages: 2, copies: 1, color: "B&W", sides: "Single", price: 4 }]
    },
    {
      id: "demo-ord-102",
      token: "4102",
      customer_name: "Demo Student B",
      payment: "Cash",
      payment_status: "paid",
      payment_confirmed_by: "owner",
      collected_amount: 45,
      total: 45,
      paid_at: new Date(nowMs - 2 * hr),
      created_at: new Date(nowMs - 2.3 * hr),
      status: "Collected",
      print_status: "completed",
      printed: true,
      files_deleted: true,
      file_deleted_reason: "printed",
      print_printer: DEMO_SHOP.printer,
      files: [{ name: "Project_Poster.pdf", billable_pages: 5, copies: 1, color: "Color", sides: "Double", price: 40 }]
    },
    {
      id: "demo-ord-103",
      token: "4103",
      customer_name: "Demo Student C",
      payment: "UPI",
      payment_status: "pending",
      collected_amount: 0,
      total: 24,
      paid_at: null,
      created_at: new Date(nowMs - 0.3 * hr),
      status: "Received",
      print_status: "pending",
      printed: false,
      files_deleted: false,
      files: [{ name: "Lab_Manual.pdf", billable_pages: 12, copies: 1, color: "B&W", sides: "Single", price: 24 }]
    },
    {
      id: "demo-ord-104",
      token: "4104",
      customer_name: "Demo Student D",
      payment: "UPI",
      payment_status: "paid",
      payment_confirmed_by: "owner",
      collected_amount: 90,
      total: 90,
      paid_at: new Date(nowMs - 2 * day),
      created_at: new Date(nowMs - 2 * day),
      status: "Collected",
      print_status: "completed",
      printed: true,
      files_deleted: true,
      file_deleted_reason: "printed",
      print_printer: DEMO_SHOP.printer,
      files: [{ name: "Thesis_Final.pdf", billable_pages: 40, copies: 1, color: "B&W", sides: "Double", binding: "Spiral", price: 90 }]
    },
    {
      id: "demo-ord-105",
      token: "4105",
      customer_name: "Demo Student E",
      payment: "Cash",
      payment_status: "refunded",
      collected_amount: 20,
      refunded_amount: 20,
      refunded_at: new Date(nowMs - 3 * day),
      created_at: new Date(nowMs - 3 * day),
      status: "Ready",
      print_status: "failed",
      print_error: "Demo paper tray empty",
      printed: false,
      files: [{ name: "Notes.pdf", billable_pages: 10, copies: 1, color: "B&W", sides: "Single", price: 20 }]
    }
  ];
}

export function buildDemoSnapshot({ filter = "week", pages = 8, copies = 1, color = "B&W", sides = "Double", binding = "None", payMethod = "UPI" } = {}) {
  const pricing = calculateFilePricing({ billablePages: pages, copies, color, sides, binding, urgency: "Normal" }, DEMO_SHOP.rates);
  const upiUri = payMethod === "UPI"
    ? buildUpiPaymentUri({ upiId: DEMO_SHOP.upi, shopName: DEMO_SHOP.shop_name, amount: pricing.total, token: "4199", orderId: "demo4199abcd" })
    : "";
  const qrUrl = buildShopQrUrl(DEMO_SHOP.id);
  const orders = createDemoOrders();
  const analytics = computeDashboardAnalytics(orders, { filter });
  const bi = computeBusinessIntelligence(orders, analytics);
  const series = buildChartSeries(orders, { filter });
  return {
    pricing,
    upiUri,
    qrUrl,
    analytics,
    bi,
    series,
    sampleRows: orders.map(o => ({
      token: o.token,
      customer: o.customer_name,
      payment: o.payment,
      payStatus: o.payment_status,
      printStatus: o.print_status,
      amount: o.total,
      paidAt: o.paid_at ? formatIstDateTime(o.paid_at) : "—"
    }))
  };
}
