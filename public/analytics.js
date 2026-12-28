export const IST_TIMEZONE = "Asia/Kolkata";
export const IST_OFFSET_MS = 330 * 60 * 1000;

const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function round2(n) {
  return Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
}

export function toDate(ts) {
  if (!ts) return null;
  if (ts instanceof Date) return Number.isNaN(ts.getTime()) ? null : ts;
  if (typeof ts.toDate === "function") {
    const d = ts.toDate();
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof ts === "object" && ts.seconds !== undefined) {
    const ms = Number(ts.seconds) * 1000 + Math.floor(Number(ts.nanoseconds || 0) / 1e6);
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? null : d;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

export function toIstParts(input) {
  const d = toDate(input);
  if (!d) return null;
  const shifted = new Date(d.getTime() + IST_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  const second = shifted.getUTCSeconds();
  const dayOfWeek = shifted.getUTCDay(); // 0=Sun .. 6=Sat

  // Monday-start week key in IST
  const diffToMon = (dayOfWeek + 6) % 7;
  const monDate = new Date(Date.UTC(year, month - 1, day - diffToMon));
  const weekKey = `${monDate.getUTCFullYear()}-${pad2(monDate.getUTCMonth() + 1)}-${pad2(monDate.getUTCDate())}`;

  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    dayOfWeek,
    dateKey: `${year}-${pad2(month)}-${pad2(day)}`,
    weekKey,
    monthKey: `${year}-${pad2(month)}`,
    yearKey: String(year)
  };
}

export function formatIstDateTime(input) {
  const p = toIstParts(input);
  if (!p) return "—";
  return `${pad2(p.day)} ${MONTH_SHORT[p.month - 1]} ${p.year}, ${pad2(p.hour)}:${pad2(p.minute)} IST`;
}

export function formatIstDateLabel(dateKey) {
  const m = String(dateKey || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return String(dateKey || "");
  const monthIdx = Number(m[2]) - 1;
  return `${Number(m[3])} ${MONTH_SHORT[monthIdx] || m[2]}`;
}

export function formatIstMonthLabel(monthKey) {
  const m = String(monthKey || "").match(/^(\d{4})-(\d{2})$/);
  if (!m) return String(monthKey || "");
  const monthIdx = Number(m[2]) - 1;
  return `${MONTH_SHORT[monthIdx] || m[2]} ${m[1].slice(2)}`;
}

export function istDateKeyToBounds(dateKey) {
  const m = String(dateKey || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const startMs = Date.UTC(y, mo - 1, d, 0, 0, 0, 0) - IST_OFFSET_MS;
  const endMs = startMs + 86400 * 1000 - 1;
  return { startMs, endMs };
}

function addIstDays(dateKey, deltaDays) {
  const m = String(dateKey || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return dateKey;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

export function getFilterDateRange(filterKey, { customStart = "", customEnd = "", now = new Date() } = {}) {
  const todayParts = toIstParts(now);
  const todayKey = todayParts.dateKey;

  if (filterKey === "today") {
    const b = istDateKeyToBounds(todayKey);
    return { ...b, startDateKey: todayKey, endDateKey: todayKey, label: `Today (${formatIstDateLabel(todayKey)})` };
  }
  if (filterKey === "yesterday") {
    const yKey = addIstDays(todayKey, -1);
    const b = istDateKeyToBounds(yKey);
    return { ...b, startDateKey: yKey, endDateKey: yKey, label: `Yesterday (${formatIstDateLabel(yKey)})` };
  }
  if (filterKey === "week") {
    const startKey = todayParts.weekKey;
    const startB = istDateKeyToBounds(startKey);
    const endB = istDateKeyToBounds(todayKey);
    return {
      startMs: startB.startMs,
      endMs: endB.endMs,
      startDateKey: startKey,
      endDateKey: todayKey,
      label: `This Week (${formatIstDateLabel(startKey)} – ${formatIstDateLabel(todayKey)})`
    };
  }
  if (filterKey === "month") {
    const startKey = `${todayParts.year}-${pad2(todayParts.month)}-01`;
    const startB = istDateKeyToBounds(startKey);
    const endB = istDateKeyToBounds(todayKey);
    return {
      startMs: startB.startMs,
      endMs: endB.endMs,
      startDateKey: startKey,
      endDateKey: todayKey,
      label: `This Month (${MONTH_SHORT[todayParts.month - 1]} ${todayParts.year})`
    };
  }
  if (filterKey === "year") {
    const startKey = `${todayParts.year}-01-01`;
    const startB = istDateKeyToBounds(startKey);
    const endB = istDateKeyToBounds(todayKey);
    return {
      startMs: startB.startMs,
      endMs: endB.endMs,
      startDateKey: startKey,
      endDateKey: todayKey,
      label: `This Year (${todayParts.year})`
    };
  }
  if (filterKey === "custom") {
    let sKey = /^\d{4}-\d{2}-\d{2}$/.test(customStart) ? customStart : todayKey;
    let eKey = /^\d{4}-\d{2}-\d{2}$/.test(customEnd) ? customEnd : sKey;
    if (sKey > eKey) [sKey, eKey] = [eKey, sKey];
    const startB = istDateKeyToBounds(sKey);
    const endB = istDateKeyToBounds(eKey);
    return {
      startMs: startB.startMs,
      endMs: endB.endMs,
      startDateKey: sKey,
      endDateKey: eKey,
      label: sKey === eKey ? formatIstDateLabel(sKey) : `${formatIstDateLabel(sKey)} – ${formatIstDateLabel(eKey)}`
    };
  }

  return {
    startMs: 0,
    endMs: Number.MAX_SAFE_INTEGER,
    startDateKey: "",
    endDateKey: "",
    label: "All Time"
  };
}

export function getEffectivePrintStatus(order) {
  if (!order) return "pending";
  if (order.print_status === "cancelled") return "cancelled";
  if (order.printed === true || order.print_status === "completed") return "completed";
  if (typeof order.print_status === "string" && order.print_status) {
    return order.print_status;
  }
  if (order.status === "Ready" || order.status === "Collected") return "completed";
  if (order.print_error) return "failed";
  if (order.status === "Printing") return "printing";
  return "pending";
}

export function getEffectivePaymentStatus(order) {
  if (!order) return "pending";
  if (typeof order.payment_status === "string" && order.payment_status) {
    return order.payment_status;
  }
  return "pending";
}

export function getEffectivePaymentMethod(order) {
  if (!order) return "";
  if (String(order.payment_method || "").toLowerCase() === "razorpay" || order.payment === "Razorpay") {
    return "razorpay";
  }
  return String(order.payment || "");
}

export function getOrderDueAmount(order) {
  if (!order) return 0;
  const v = Number(order.verified_total);
  if (Number.isFinite(v) && v >= 0) return round2(v);
  return round2(Number(order.total || 0));
}

export function getOrderCollectedIncome(order) {
  if (!order) return 0;
  const payStatus = getEffectivePaymentStatus(order);
  if (payStatus !== "paid") return 0;
  const paidAt = toDate(order.paid_at);
  if (!paidAt) return 0;
  const amt = Number(order.collected_amount);
  if (!Number.isFinite(amt) || amt <= 0) return 0;
  return round2(amt);
}

export function isPhysicalPrintCompleted(order) {
  if (!order) return false;
  const payStatus = getEffectivePaymentStatus(order);
  const printStatus = String(order.print_status || "");
  if (payStatus === "cancelled" || payStatus === "refunded" || printStatus === "cancelled") {
    return false;
  }
  const phyStatus = String(order.physical_print_status || "");
  if (phyStatus === "completed") return true;
  if (phyStatus) return false;
  const isPdfOnly =
    order.print_mode === "save_as_pdf" ||
    order.pdf_generated === true ||
    order.pdf_status === "completed";
  if (isPdfOnly) return false;
  return order.printed === true || printStatus === "completed" || order.status === "Ready" || order.status === "Collected";
}

export function isPdfOnlyCompleted(order) {
  if (!order || isPhysicalPrintCompleted(order)) return false;
  const payStatus = getEffectivePaymentStatus(order);
  const printStatus = String(order.print_status || "");
  if (payStatus === "cancelled" || payStatus === "refunded" || printStatus === "cancelled") {
    return false;
  }
  return order.pdf_status === "completed" || order.pdf_generated === true || order.print_mode === "save_as_pdf";
}

export function countOrderPendingJobs(order) {
  if (!order) return { eligibleJobs: 0, pdfJobs: 0, physicalJobs: 0, unpaidAwaiting: false };
  const payStatus = getEffectivePaymentStatus(order);
  const printStatus = getEffectivePrintStatus(order);
  if (payStatus === "cancelled" || payStatus === "refunded" || printStatus === "cancelled") {
    return { eligibleJobs: 0, pdfJobs: 0, physicalJobs: 0, unpaidAwaiting: false };
  }

  const activeStates = new Set(["pending", "printing", "retry_pending"]);
  const pdfSt = String(order.pdf_status || "");
  const phySt = String(order.physical_print_status || "");
  const hasDestination = Boolean(pdfSt || phySt || order.pdf_generated || order.physical_print_completed_at);

  let pdfJobs = 0;
  let physicalJobs = 0;
  if (hasDestination) {
    if (activeStates.has(pdfSt)) pdfJobs += 1;
    if (activeStates.has(phySt)) physicalJobs += 1;
  } else if (order.printed !== true && activeStates.has(printStatus)) {
    if (order.print_mode === "save_as_pdf" || order.print_printer === "Save as PDF") {
      pdfJobs += 1;
    } else {
      physicalJobs += 1;
    }
  }

  const rawPendingCount = pdfJobs + physicalJobs;
  if (payStatus !== "paid") {
    const awaitingUnpaid =
      order.printed !== true &&
      printStatus !== "completed" &&
      (payStatus === "pending" || payStatus === "failed") &&
      printStatus !== "failed";
    return { eligibleJobs: 0, pdfJobs: 0, physicalJobs: 0, unpaidAwaiting: awaitingUnpaid };
  }

  return { eligibleJobs: rawPendingCount, pdfJobs, physicalJobs, unpaidAwaiting: false };
}

/**
 * Returns true only when all requested print/PDF work has completed successfully
 * and no pending, printing, failed, cancelled, or retry job needs uploaded files.
 */
export function canSafelyDeleteOrderFiles(order) {
  if (!order || order.files_deleted === true) return false;
  if (order.active_print_destination || order.print_lock_id) return false;
  const printStatus = String(order.print_status || "");
  const payStatus = String(order.payment_status || "");
  const pdfStatus = String(order.pdf_status || "");
  const physicalStatus = String(order.physical_print_status || "");
  const blockedStates = new Set(["pending", "printing", "failed", "retry_pending", "cancelled"]);
  if (blockedStates.has(printStatus)) return false;
  if (payStatus === "cancelled" || payStatus === "refunded") return false;
  if (blockedStates.has(pdfStatus) || blockedStates.has(physicalStatus)) return false;

  const files = Array.isArray(order.files) ? order.files.filter(f => f && f.path && !f.deleted) : [];
  if (pdfStatus || physicalStatus) {
    if (pdfStatus && pdfStatus !== "completed") return false;
    if (physicalStatus && physicalStatus !== "completed") return false;
    if (pdfStatus !== "completed" && physicalStatus !== "completed") return false;
    if (pdfStatus === "completed" && files.some(f => f.pdf_generated !== true)) return false;
    if (physicalStatus === "completed" && files.some(f => f.printed !== true)) return false;
    return true;
  }

  return order.printed === true && (!printStatus || printStatus === "completed");
}

export function getOrderPagesBreakdown(order, { printedOnly = false, physicalOnly = false } = {}) {
  const files = Array.isArray(order?.files) ? order.files : [];
  const physicalCompleted = isPhysicalPrintCompleted(order);
  const orderCompleted = physicalOnly
    ? physicalCompleted
    : (order?.printed === true || getEffectivePrintStatus(order) === "completed");
  let bwPages = 0;
  let colorPages = 0;

  for (const f of files) {
    if (!f) continue;
    if (physicalOnly) {
      if (!physicalCompleted && f.printed !== true) continue;
    } else if (printedOnly && !(f.printed === true || orderCompleted)) {
      continue;
    }
    const perCopy = Math.max(1, Number(f.billable_pages ?? f.page_count ?? 1));
    const copies = Math.max(1, Number(f.copies ?? 1));
    const totalFilePages = perCopy * copies;
    if (f.color === "Color") colorPages += totalFilePages;
    else bwPages += totalFilePages;
  }
  return { bwPages, colorPages, totalPages: bwPages + colorPages };
}

function orderFreshnessMs(o) {
  return (
    toDate(o?.updated_at)?.getTime() ||
    toDate(o?.physical_print_completed_at)?.getTime() ||
    toDate(o?.paid_at)?.getTime() ||
    toDate(o?.created_at)?.getTime() ||
    0
  );
}

export function deduplicateOrders(orders) {
  const byId = new Map();
  for (const o of Array.isArray(orders) ? orders : []) {
    if (!o || !o.id) continue;
    const prev = byId.get(o.id);
    if (!prev || orderFreshnessMs(o) >= orderFreshnessMs(prev)) {
      byId.set(o.id, o);
    }
  }
  return [...byId.values()];
}

export function computeDashboardAnalytics(rawOrders, { filter = "today", customStart = "", customEnd = "", now = new Date() } = {}) {
  const orders = deduplicateOrders(rawOrders);
  const range = getFilterDateRange(filter, { customStart, customEnd, now });
  const countedIncomeIds = new Set();

  let totalOrders = 0;
  let paidOrdersInRange = 0;
  let completedOrders = 0;
  let physicalCompletedOrders = 0;
  let completedPdfOnlyOrders = 0;
  let pendingOrders = 0;
  let eligiblePendingJobs = 0;
  let eligiblePendingPdfJobs = 0;
  let eligiblePendingPhysicalJobs = 0;
  let unpaidOrdersCount = 0;
  let failedOrders = 0;
  let cancelledOrders = 0;
  let totalPrintedPages = 0;
  let bwPages = 0;
  let colorPages = 0;
  let physicalTotalPages = 0;
  let physicalBwPages = 0;
  let physicalColorPages = 0;
  let pendingPayments = 0;
  let failedPayments = 0;
  let upiCollected = 0;
  let razorpayCollected = 0;
  let cashCollected = 0;
  let refundedTotal = 0;

  const ordersInRange = [];

  for (const o of orders) {
    const created = toDate(o.created_at);
    const createdMs = created ? created.getTime() : 0;
    const printStatus = getEffectivePrintStatus(o);
    const payStatus = getEffectivePaymentStatus(o);

    if (created && createdMs >= range.startMs && createdMs <= range.endMs) {
      ordersInRange.push(o);
      totalOrders += 1;
      if (payStatus === "paid") paidOrdersInRange += 1;

      if (printStatus === "completed") completedOrders += 1;
      else if (printStatus === "failed") failedOrders += 1;
      else if (printStatus === "cancelled" || payStatus === "cancelled" || payStatus === "refunded") cancelledOrders += 1;
      else pendingOrders += 1;

      if (isPhysicalPrintCompleted(o)) {
        physicalCompletedOrders += 1;
        const phyPg = getOrderPagesBreakdown(o, { physicalOnly: true });
        physicalBwPages += phyPg.bwPages;
        physicalColorPages += phyPg.colorPages;
        physicalTotalPages += phyPg.totalPages;
      } else if (isPdfOnlyCompleted(o)) {
        completedPdfOnlyOrders += 1;
      }

      const jobCounts = countOrderPendingJobs(o);
      eligiblePendingJobs += jobCounts.eligibleJobs;
      eligiblePendingPdfJobs += jobCounts.pdfJobs;
      eligiblePendingPhysicalJobs += jobCounts.physicalJobs;
      if (jobCounts.unpaidAwaiting) unpaidOrdersCount += 1;

      if (printStatus !== "cancelled" && payStatus !== "cancelled" && payStatus !== "refunded") {
        const pg = getOrderPagesBreakdown(o, { printedOnly: true });
        bwPages += pg.bwPages;
        colorPages += pg.colorPages;
        totalPrintedPages += pg.totalPages;
      }

      if (payStatus === "pending") {
        pendingPayments = round2(pendingPayments + getOrderDueAmount(o));
      } else if (payStatus === "failed") {
        failedPayments = round2(failedPayments + getOrderDueAmount(o));
      }
    }

    // Income strictly attributed by server-trusted paid_at timestamp and deduplicated by order.id
    if (payStatus === "paid" && !countedIncomeIds.has(o.id)) {
      const paidAt = toDate(o.paid_at);
      const amt = getOrderCollectedIncome(o);
      if (paidAt && amt > 0 && paidAt.getTime() >= range.startMs && paidAt.getTime() <= range.endMs) {
        countedIncomeIds.add(o.id);
        const method = getEffectivePaymentMethod(o);
        if (method === "razorpay") razorpayCollected = round2(razorpayCollected + amt);
        else if (method === "UPI") upiCollected = round2(upiCollected + amt);
        else if (method === "Cash") cashCollected = round2(cashCollected + amt);
      }
    }

    if (payStatus === "refunded") {
      const refAt = toDate(o.refunded_at) || toDate(o.updated_at);
      const refAmt = Number(o.refunded_amount ?? o.collected_amount ?? 0);
      if (refAt && Number.isFinite(refAmt) && refAmt > 0 && refAt.getTime() >= range.startMs && refAt.getTime() <= range.endMs) {
        refundedTotal = round2(refundedTotal + refAmt);
      }
    }
  }

  return {
    range,
    ordersInRange,
    totalOrders,
    paidOrdersInRange,
    completedOrders,
    physicalCompletedOrders,
    completedPdfOnlyOrders,
    pendingOrders,
    eligiblePendingJobs,
    eligiblePendingPdfJobs,
    eligiblePendingPhysicalJobs,
    unpaidOrdersCount,
    failedOrders,
    cancelledOrders,
    totalPrintedPages,
    bwPages,
    colorPages,
    physicalTotalPages,
    physicalBwPages,
    physicalColorPages,
    totalCollectedIncome: round2(upiCollected + razorpayCollected + cashCollected),
    upiCollected,
    razorpayCollected,
    cashCollected,
    pendingPayments,
    failedPayments,
    refundedTotal
  };
}

export function buildChartSeries(rawOrders, { filter = "today", customStart = "", customEnd = "", now = new Date() } = {}) {
  const orders = deduplicateOrders(rawOrders);
  const nowParts = toIstParts(now);
  const todayKey = nowParts.dateKey;

  // 1. Daily Income (last 14 IST days, or custom range up to 31 days)
  let dailyKeys = [];
  if (filter === "custom" && customStart && customEnd) {
    let s = customStart <= customEnd ? customStart : customEnd;
    const e = customStart <= customEnd ? customEnd : customStart;
    while (s <= e && dailyKeys.length < 31) {
      dailyKeys.push(s);
      s = addIstDays(s, 1);
    }
  } else {
    for (let i = 13; i >= 0; i--) {
      dailyKeys.push(addIstDays(todayKey, -i));
    }
  }
  const dailyMap = new Map(dailyKeys.map(k => [k, { key: k, label: formatIstDateLabel(k), razorpay: 0, upi: 0, cash: 0, total: 0 }]));

  // 2. Weekly Income (last 8 IST weeks)
  const weeklyKeys = [];
  for (let i = 7; i >= 0; i--) {
    const wkStart = addIstDays(nowParts.weekKey, -7 * i);
    weeklyKeys.push(wkStart);
  }
  const weeklyMap = new Map(weeklyKeys.map(k => [k, { key: k, label: `Wk ${formatIstDateLabel(k)}`, razorpay: 0, upi: 0, cash: 0, total: 0 }]));

  // 3. Monthly Income (last 12 IST months)
  const monthlyKeys = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(Date.UTC(nowParts.year, nowParts.month - 1 - i, 1));
    monthlyKeys.push(`${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}`);
  }
  const monthlyMap = new Map(monthlyKeys.map(k => [k, { key: k, label: formatIstMonthLabel(k), razorpay: 0, upi: 0, cash: 0, total: 0 }]));

  // 4. Yearly Income (last 4 years + any years in data)
  const yearlyMap = new Map();
  for (let y = nowParts.year - 3; y <= nowParts.year; y++) {
    yearlyMap.set(String(y), { key: String(y), label: String(y), razorpay: 0, upi: 0, cash: 0, total: 0 });
  }

  // 5. Order Volume by day (matching dailyKeys)
  const volumeMap = new Map(dailyKeys.map(k => [k, { key: k, label: formatIstDateLabel(k), completed: 0, pending: 0, failed: 0, total: 0 }]));

  const countedIds = new Set();
  for (const o of orders) {
    const cParts = toIstParts(o.created_at);
    if (cParts && volumeMap.has(cParts.dateKey)) {
      const vb = volumeMap.get(cParts.dateKey);
      const ps = getEffectivePrintStatus(o);
      const paySt = getEffectivePaymentStatus(o);
      vb.total += 1;
      if (ps === "completed") vb.completed += 1;
      else if (ps === "failed") vb.failed += 1;
      else if (ps !== "cancelled" && paySt !== "cancelled") vb.pending += 1;
    }

    const amt = getOrderCollectedIncome(o);
    if (amt > 0 && !countedIds.has(o.id)) {
      const pParts = toIstParts(o.paid_at);
      if (!pParts) continue;
      countedIds.add(o.id);

      const addTo = (map, k) => {
        if (!map.has(k)) return;
        const b = map.get(k);
        const method = getEffectivePaymentMethod(o);
        if (method === "razorpay") b.razorpay = round2(b.razorpay + amt);
        else if (method === "UPI") b.upi = round2(b.upi + amt);
        else if (method === "Cash") b.cash = round2(b.cash + amt);
        b.total = round2(b.razorpay + b.upi + b.cash);
      };

      addTo(dailyMap, pParts.dateKey);
      addTo(weeklyMap, pParts.weekKey);
      addTo(monthlyMap, pParts.monthKey);
      if (!yearlyMap.has(pParts.yearKey)) {
        yearlyMap.set(pParts.yearKey, { key: pParts.yearKey, label: pParts.yearKey, razorpay: 0, upi: 0, cash: 0, total: 0 });
      }
      addTo(yearlyMap, pParts.yearKey);
    }
  }

  const summary = computeDashboardAnalytics(orders, { filter, customStart, customEnd, now });

  return {
    dailyIncome: [...dailyMap.values()],
    weeklyIncome: [...weeklyMap.values()],
    monthlyIncome: [...monthlyMap.values()],
    yearlyIncome: [...yearlyMap.values()].sort((a, b) => a.key.localeCompare(b.key)),
    orderVolume: [...volumeMap.values()],
    pageComparison: {
      bwPages: summary.bwPages,
      colorPages: summary.colorPages,
      totalPages: summary.totalPrintedPages,
      bwPct: summary.totalPrintedPages ? Math.round((summary.bwPages / summary.totalPrintedPages) * 100) : 0,
      colorPct: summary.totalPrintedPages ? Math.round((summary.colorPages / summary.totalPrintedPages) * 100) : 0
    }
  };
}

export function buildReportData(rawOrders, { period = "daily", customStart = "", customEnd = "", now = new Date() } = {}) {
  const filterMap = {
    daily: "today",
    yesterday: "yesterday",
    weekly: "week",
    monthly: "month",
    yearly: "year",
    custom: "custom"
  };
  const filterKey = filterMap[period] || period;
  const analytics = computeDashboardAnalytics(rawOrders, { filter: filterKey, customStart, customEnd, now });
  const orders = deduplicateOrders(rawOrders);

  const buckets = new Map();
  const getBucketKeyAndLabel = parts => {
    if (period === "yearly") return { key: parts.yearKey, label: parts.yearKey };
    if (period === "monthly") return { key: parts.monthKey, label: formatIstMonthLabel(parts.monthKey) };
    if (period === "weekly") return { key: parts.weekKey, label: `Week of ${formatIstDateLabel(parts.weekKey)}` };
    return { key: parts.dateKey, label: formatIstDateLabel(parts.dateKey) };
  };
  const ensureBucket = (key, label) => {
    if (!buckets.has(key)) {
      buckets.set(key, {
        key,
        label,
        orders: 0,
        completed: 0,
        failed: 0,
        bwPages: 0,
        colorPages: 0,
        razorpayCollected: 0,
        upiCollected: 0,
        cashCollected: 0,
        totalIncome: 0,
        pendingAmount: 0,
        refundedAmount: 0
      });
    }
    return buckets.get(key);
  };

  for (const o of orders) {
    const created = toDate(o.created_at);
    const payStatus = getEffectivePaymentStatus(o);
    const printStatus = getEffectivePrintStatus(o);
    if (created && created.getTime() >= analytics.range.startMs && created.getTime() <= analytics.range.endMs) {
      const cParts = toIstParts(created);
      const { key, label } = getBucketKeyAndLabel(cParts);
      const b = ensureBucket(key, label);
      b.orders += 1;
      if (printStatus === "completed") b.completed += 1;
      if (printStatus === "failed") b.failed += 1;
      if (printStatus !== "cancelled" && payStatus !== "cancelled" && payStatus !== "refunded") {
        const pg = getOrderPagesBreakdown(o, { printedOnly: true });
        b.bwPages += pg.bwPages;
        b.colorPages += pg.colorPages;
      }
      if (payStatus === "pending") {
        b.pendingAmount = round2(b.pendingAmount + getOrderDueAmount(o));
      }
    }

    const amt = getOrderCollectedIncome(o);
    if (amt > 0) {
      const paidAt = toDate(o.paid_at);
      if (paidAt && paidAt.getTime() >= analytics.range.startMs && paidAt.getTime() <= analytics.range.endMs) {
        const pParts = toIstParts(paidAt);
        const { key, label } = getBucketKeyAndLabel(pParts);
        const b = ensureBucket(key, label);
        const method = getEffectivePaymentMethod(o);
        if (method === "razorpay") b.razorpayCollected = round2(b.razorpayCollected + amt);
        else if (method === "UPI") b.upiCollected = round2(b.upiCollected + amt);
        else if (method === "Cash") b.cashCollected = round2(b.cashCollected + amt);
        b.totalIncome = round2(b.razorpayCollected + b.upiCollected + b.cashCollected);
      }
    }

    if (payStatus === "refunded") {
      const refAt = toDate(o.refunded_at) || toDate(o.updated_at);
      const refAmt = Number(o.refunded_amount ?? o.collected_amount ?? 0);
      if (refAt && Number.isFinite(refAmt) && refAmt > 0 && refAt.getTime() >= analytics.range.startMs && refAt.getTime() <= analytics.range.endMs) {
        const rParts = toIstParts(refAt);
        const { key, label } = getBucketKeyAndLabel(rParts);
        const b = ensureBucket(key, label);
        b.refundedAmount = round2(b.refundedAmount + refAmt);
      }
    }
  }

  // Include orders whose payment was collected in this range even if created earlier
  const relevantIds = new Set(analytics.ordersInRange.map(o => o.id));
  const ledgerOrders = orders
    .filter(o => {
      if (relevantIds.has(o.id)) return true;
      const paidAt = toDate(o.paid_at);
      return Boolean(paidAt && getOrderCollectedIncome(o) > 0 && paidAt.getTime() >= analytics.range.startMs && paidAt.getTime() <= analytics.range.endMs);
    })
    .sort((a, b) => (toDate(b.created_at)?.getTime() || 0) - (toDate(a.created_at)?.getTime() || 0));

  return {
    period,
    analytics,
    buckets: [...buckets.values()].sort((a, b) => a.key.localeCompare(b.key)),
    ledgerOrders
  };
}

export function csvEscape(value) {
  let str = String(value ?? "");
  if (/^[=+\-@\t\r]/.test(str)) {
    str = "'" + str;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function generateReportCsv(report, shopName = "FastPrint Shop") {
  const { analytics, buckets, ledgerOrders } = report;
  const lines = [];
  lines.push(["FastPrint Report", shopName, "Period", analytics.range.label, "Timezone", IST_TIMEZONE].map(csvEscape).join(","));
  lines.push("");
  lines.push([
    "Total Orders", "Completed Orders", "Pending Orders", "Failed Orders",
    "Total Printed Pages", "B&W Pages", "Color Pages",
    "Razorpay Collected (INR)", "UPI Collected (INR)", "Cash Collected (INR)", "Total Collected Income (INR)",
    "Pending Payments (INR)", "Refunded (INR)"
  ].join(","));
  lines.push([
    analytics.totalOrders,
    analytics.completedOrders,
    analytics.pendingOrders,
    analytics.failedOrders,
    analytics.totalPrintedPages,
    analytics.bwPages,
    analytics.colorPages,
    analytics.razorpayCollected.toFixed(2),
    analytics.upiCollected.toFixed(2),
    analytics.cashCollected.toFixed(2),
    analytics.totalCollectedIncome.toFixed(2),
    analytics.pendingPayments.toFixed(2),
    analytics.refundedTotal.toFixed(2)
  ].join(","));

  lines.push("");
  lines.push(["Period Summary", "Orders", "Completed", "Failed", "B&W Pages", "Color Pages", "Razorpay Collected", "UPI Collected", "Cash Collected", "Total Collected", "Pending Payments", "Refunded"].join(","));
  for (const b of buckets) {
    lines.push([
      csvEscape(b.label),
      b.orders,
      b.completed,
      b.failed,
      b.bwPages,
      b.colorPages,
      b.razorpayCollected.toFixed(2),
      b.upiCollected.toFixed(2),
      b.cashCollected.toFixed(2),
      b.totalIncome.toFixed(2),
      b.pendingAmount.toFixed(2),
      b.refundedAmount.toFixed(2)
    ].join(","));
  }

  lines.push("");
  lines.push([
    "Order ID", "Token", "Created (IST)", "Customer", "Phone", "Payment Method",
    "Payment Status", "Print Status", "B&W Pages", "Color Pages",
    "Order Due (INR)", "Collected Income (INR)", "Paid At (IST)", "Refunded (INR)", "Payment Ref"
  ].join(","));
  for (const o of ledgerOrders) {
    const pg = getOrderPagesBreakdown(o, { printedOnly: false });
    const payStatus = getEffectivePaymentStatus(o);
    const printStatus = getEffectivePrintStatus(o);
    const collected = getOrderCollectedIncome(o);
    const refunded = payStatus === "refunded" ? Number(o.refunded_amount ?? 0) : 0;
    lines.push([
      csvEscape(o.id),
      csvEscape(o.token),
      csvEscape(formatIstDateTime(o.created_at)),
      csvEscape(o.customer_name || ""),
      csvEscape(o.phone || ""),
      csvEscape(getEffectivePaymentMethod(o)),
      csvEscape(payStatus),
      csvEscape(printStatus),
      pg.bwPages,
      pg.colorPages,
      getOrderDueAmount(o).toFixed(2),
      collected.toFixed(2),
      csvEscape(formatIstDateTime(o.paid_at)),
      refunded.toFixed(2),
      csvEscape(o.payment_ref || "")
    ].join(","));
  }

  return "\uFEFF" + lines.join("\r\n");
}

export function computeBusinessIntelligence(rawOrders, analyticsSummary) {
  const summary = analyticsSummary || computeDashboardAnalytics(rawOrders, { filter: "today" });
  const range = summary.range;
  const orders = deduplicateOrders(rawOrders);
  const inRange = Array.isArray(summary.ordersInRange) ? summary.ordersInRange : [];

  let paidCount = 0;
  let pendingCount = 0;
  let failedCount = 0;
  let refundedCount = 0;
  let activePrintTotal = 0;
  const typeCounts = new Map();

  for (const o of inRange) {
    const paySt = getEffectivePaymentStatus(o);
    const printSt = getEffectivePrintStatus(o);
    if (paySt === "pending") pendingCount += 1;
    else if (paySt === "failed") failedCount += 1;
    if (printSt !== "cancelled" && paySt !== "cancelled" && paySt !== "refunded") {
      activePrintTotal += 1;
      for (const f of Array.isArray(o.files) ? o.files : []) {
        if (!f) continue;
        const label = `${f.color === "Color" ? "Color" : "B&W"} ${f.sides === "Double" ? "Double-sided" : "Single-sided"}`;
        typeCounts.set(label, (typeCounts.get(label) || 0) + Math.max(1, Number(f.copies || 1)));
      }
    }
  }

  for (const o of orders) {
    const paySt = getEffectivePaymentStatus(o);
    if (paySt === "paid") {
      const paidAt = toDate(o.paid_at);
      if (paidAt && getOrderCollectedIncome(o) > 0 && paidAt.getTime() >= range.startMs && paidAt.getTime() <= range.endMs) {
        paidCount += 1;
      }
    } else if (paySt === "refunded") {
      const refAt = toDate(o.refunded_at) || toDate(o.updated_at);
      if (refAt && refAt.getTime() >= range.startMs && refAt.getTime() <= range.endMs) {
        refundedCount += 1;
      }
    }
  }

  let topTypeLabel = "No print orders yet";
  let topTypeCount = 0;
  let totalTypeUnits = 0;
  for (const [label, cnt] of typeCounts.entries()) {
    totalTypeUnits += cnt;
    if (cnt > topTypeCount) {
      topTypeCount = cnt;
      topTypeLabel = label;
    }
  }

  const totalCollected = summary.totalCollectedIncome || 0;
  const pct = part => (totalCollected > 0 ? Math.round((part / totalCollected) * 100) : 0);

  return {
    totalTransactions: inRange.length,
    successfulPaymentsCount: paidCount,
    pendingPaymentsCount: pendingCount,
    failedPaymentsCount: failedCount,
    refundedCount,
    averageOrderValue: paidCount > 0 ? round2(totalCollected / paidCount) : 0,
    mostOrderedType: topTypeLabel,
    mostOrderedTypeCount: topTypeCount,
    mostOrderedTypePct: totalTypeUnits > 0 ? Math.round((topTypeCount / totalTypeUnits) * 100) : 0,
    printerUtilizationPct: activePrintTotal > 0 ? Math.round((summary.completedOrders / activePrintTotal) * 100) : 0,
    paymentMix: {
      upi: summary.upiCollected,
      cash: summary.cashCollected,
      razorpay: summary.razorpayCollected,
      upiPct: pct(summary.upiCollected),
      cashPct: pct(summary.cashCollected),
      razorpayPct: pct(summary.razorpayCollected)
    }
  };
}
