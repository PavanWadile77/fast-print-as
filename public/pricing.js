export const DEFAULT_RATES = Object.freeze({
  bw: 2,
  bw_double: 3,
  color: 10,
  color_double: 15,
  spiral: 30,
  staple: 2,
  express: 10
});

export function round2(n) {
  return Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
}

export function validateUpi(upi) {
  return /^[A-Za-z0-9._-]{2,}@[A-Za-z]{2,}$/.test(String(upi || "").trim());
}

export const CUSTOMER_NAME_ERROR_MESSAGE = "Please enter your name.";
export const MOBILE_ERROR_MESSAGE = "Please enter a valid 10-digit mobile number.";

export function validatePhone(phone) {
  return /^[0-9]{10}$/.test(String(phone || "").trim());
}

/**
 * Validates and trims the customer's full name (compulsory, max 80 chars).
 */
export function validateCustomerName(raw) {
  const normalized = String(raw ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return { valid: false, normalized: "", error: CUSTOMER_NAME_ERROR_MESSAGE };
  }
  return { valid: true, normalized: normalized.slice(0, 80), error: "" };
}

/**
 * Normalizes and validates an Indian 10-digit customer mobile number.
 * Optional by default: empty/whitespace input returns valid with null.
 * Rejects letters or invalid characters when non-empty.
 */
export function normalizeIndianMobile(raw, { required = false } = {}) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) {
    if (required) {
      return { valid: false, normalized: "", error: MOBILE_ERROR_MESSAGE };
    }
    return { valid: true, normalized: null, error: "" };
  }
  if (/[A-Za-z]/.test(trimmed) || !/^\+?[0-9\s\-()]+$/.test(trimmed)) {
    return { valid: false, normalized: "", error: MOBILE_ERROR_MESSAGE };
  }
  if (trimmed.indexOf("+", 1) !== -1) {
    return { valid: false, normalized: "", error: MOBILE_ERROR_MESSAGE };
  }
  let digits = trimmed.replace(/\D/g, "");
  if (trimmed.startsWith("+")) {
    if (digits.startsWith("91") && digits.length === 12) {
      digits = digits.slice(2);
    } else {
      return { valid: false, normalized: "", error: MOBILE_ERROR_MESSAGE };
    }
  } else if (digits.length === 12 && digits.startsWith("91")) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith("0")) {
    digits = digits.slice(1);
  }
  if (!/^[6-9][0-9]{9}$/.test(digits)) {
    return { valid: false, normalized: "", error: MOBILE_ERROR_MESSAGE };
  }
  return { valid: true, normalized: digits, error: "" };
}

export function validateCustomerMobile(phone, options) {
  return normalizeIndianMobile(phone, options).valid;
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

export function parsePageRangeStrict(rawText, maxPages) {
  const max = Math.max(1, Number(maxPages || 1));
  const raw = String(rawText || "").trim();
  if (!raw) return { valid: true, billablePages: max, error: "" };

  const parts = raw.split(",").map(s => s.trim());
  if (parts.some(p => !p)) {
    return { valid: false, billablePages: max, error: "Remove extra commas in page range (e.g. 1-3, 5)." };
  }

  const seen = new Set();
  for (const part of parts) {
    const rangeMatch = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (rangeMatch) {
      const a = parseInt(rangeMatch[1], 10);
      const b = parseInt(rangeMatch[2], 10);
      if (a < 1 || b < a || b > max) {
        return {
          valid: false,
          billablePages: max,
          error: `Invalid range "${part}". Use pages between 1 and ${max}.`
        };
      }
      for (let p = a; p <= b; p++) seen.add(p);
      continue;
    }
    const singleMatch = part.match(/^(\d+)$/);
    if (singleMatch) {
      const p = parseInt(singleMatch[1], 10);
      if (p < 1 || p > max) {
        return {
          valid: false,
          billablePages: max,
          error: `Page "${part}" is out of range (1-${max}).`
        };
      }
      seen.add(p);
      continue;
    }
    return {
      valid: false,
      billablePages: max,
      error: `Invalid page entry "${part}". Use format like "1-3, 5".`
    };
  }

  return { valid: true, billablePages: seen.size || max, error: "" };
}

export function calculateFilePricing(
  { billablePages = 1, color = "B&W", sides = "Single", copies = 1, binding = "None", urgency = "Normal" },
  rates
) {
  const pages = Math.max(1, Number(billablePages || 1));
  const c = Math.max(1, Number(copies || 1));
  const r = rates || DEFAULT_RATES;
  const isColor = color === "Color";
  const singleRate = isColor ? Number(r.color ?? 0) : Number(r.bw ?? 0);
  const explicitDouble = hasExplicitDoubleRates(r);

  let perCopyPrint = 0;
  let fullDoubleSheets = 0;
  let singleSidedPages = pages;
  let physicalSheetsPerCopy = pages;
  let doubleSheetRate = null;

  if (sides === "Double") {
    if (explicitDouble) {
      doubleSheetRate = isColor ? Number(r.color_double ?? 0) : Number(r.bw_double ?? 0);
      fullDoubleSheets = Math.floor(pages / 2);
      singleSidedPages = pages % 2;
      physicalSheetsPerCopy = fullDoubleSheets + singleSidedPages;
      perCopyPrint = fullDoubleSheets * doubleSheetRate + singleSidedPages * singleRate;
    } else {
      physicalSheetsPerCopy = Math.ceil(pages / 2);
      perCopyPrint = pages * singleRate * 0.85;
    }
  } else {
    perCopyPrint = pages * singleRate;
  }

  const bindingPerCopy =
    binding === "Spiral" ? Number(r.spiral ?? 0)
    : binding === "Staple" ? Number(r.staple ?? 0)
    : 0;
  const expressTotal = urgency === "Express" ? Number(r.express ?? 0) : 0;
  const printSubtotal = round2(perCopyPrint * c);
  const bindingTotal = round2(bindingPerCopy * c);
  const total = round2((perCopyPrint + bindingPerCopy) * c + expressTotal);

  return {
    billablePages: pages,
    copies: c,
    isColor,
    sides,
    singleRate,
    doubleSheetRate,
    explicitDouble,
    fullDoubleSheets,
    singleSidedPages,
    physicalSheetsPerCopy,
    perCopyPrint: round2(perCopyPrint),
    printSubtotal,
    bindingTotal,
    expressTotal: round2(expressTotal),
    total
  };
}

export function describeFilePricing(breakdown) {
  if (!breakdown) return "";
  const modeLabel = breakdown.isColor ? "Color" : "B&W";
  if (breakdown.sides === "Double") {
    if (breakdown.explicitDouble) {
      if (breakdown.fullDoubleSheets > 0 && breakdown.singleSidedPages > 0) {
        return `${breakdown.billablePages} pg (${breakdown.fullDoubleSheets} duplex sheet × ₹${breakdown.doubleSheetRate} + 1 odd pg × ₹${breakdown.singleRate}) × ${breakdown.copies} ${breakdown.copies > 1 ? "copies" : "copy"}`;
      }
      if (breakdown.fullDoubleSheets > 0) {
        return `${breakdown.billablePages} pg (${breakdown.fullDoubleSheets} duplex ${breakdown.fullDoubleSheets > 1 ? "sheets" : "sheet"} × ₹${breakdown.doubleSheetRate}) × ${breakdown.copies} ${breakdown.copies > 1 ? "copies" : "copy"}`;
      }
      return `1 pg (${modeLabel} Single ₹${breakdown.singleRate}) × ${breakdown.copies} ${breakdown.copies > 1 ? "copies" : "copy"}`;
    }
    return `${breakdown.billablePages} pg (${modeLabel} double-sided, 15% off/pg) × ${breakdown.copies} ${breakdown.copies > 1 ? "copies" : "copy"}`;
  }
  return `${breakdown.billablePages} pg × ₹${breakdown.singleRate}/pg (${modeLabel} single-sided) × ${breakdown.copies} ${breakdown.copies > 1 ? "copies" : "copy"}`;
}

export function buildUpiPaymentUri({ upiId, shopName, amount, token, orderId }) {
  const pa = String(upiId || "").trim();
  if (!validateUpi(pa)) return "";
  const numericAmount = Number(amount || 0);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) return "";
  const pn = String(shopName || "Fast Print").trim().replace(/\s+/g, " ").slice(0, 50) || "Fast Print";
  const am = numericAmount.toFixed(2);
  const shortOrder = String(orderId || "").replace(/[^a-zA-Z0-9]/g, "").slice(0, 8).toUpperCase();
  const orderRef = shortOrder ? `FP-${token}-${shortOrder}` : `FP-${token}`;
  return `upi://pay?pa=${encodeURIComponent(pa)}&pn=${encodeURIComponent(pn)}&am=${am}&cu=INR&tn=${encodeURIComponent(orderRef)}`;
}

export const CANONICAL_PUBLIC_URL = "https://fast-print-shop.web.app";

export function resolveQrBaseUrl() {
  return CANONICAL_PUBLIC_URL;
}

export function buildShopQrUrl(shopId) {
  const cleanId = String(shopId || "").trim();
  const base = CANONICAL_PUBLIC_URL.replace(/\/+$/, "");
  return `${base}/?shop=${encodeURIComponent(cleanId)}`;
}
