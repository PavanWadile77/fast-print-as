#!/usr/bin/env node
"use strict";

const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const { execFile } = require("child_process");

const admin = require("firebase-admin");
const { createClient } = require("@supabase/supabase-js");
const { PDFDocument, StandardFonts, rgb } = require("pdf-lib");
const http = require("http");
const AGENT_VERSION = require("./package.json").version || "2.1.0";
const SAVE_AS_PDF_PRINTER = "Save as PDF";
const DEFAULT_AGENT_GATEWAY_URL = "https://loxtnccfwlwmfjujrhiq.supabase.co/functions/v1/agent-gateway";

const BUILTIN_VIRTUAL_PRINTER_NAMES = /^(microsoft print to pdf|microsoft xps document writer|onenote(\s*\(desktop\))?|send to onenote.*|fax)$/i;
const VIRTUAL_DRIVER_PATTERNS = /microsoft print to pdf|microsoft xps document writer|send to microsoft onenote|microsoft shared fax|adobe pdf converter|foxit.*pdf.*printer|cutepdf|pdfcreator|bullzip|dopdf|nitro.*pdf.*creator|print to file/i;
const VIRTUAL_PORT_PATTERNS = /^(portprompt:|nul:|shrfax:|file:|foxit|pdf|xpsport:)/i;
const PHYSICAL_PORT_PATTERNS = /^(usb\d*|dot4_|lpt\d*:|com\d*:|wsd[-:_]|ip_|tcpip|http|https|ipp)|^(\d{1,3}\.){3}\d{1,3}/i;

const WIN_DETECTED_ERROR_NAMES = {
  0: "",
  1: "Other Error",
  2: "",
  3: "Low Paper",
  4: "Paper Out",
  5: "Low Toner",
  6: "No Toner",
  7: "Door Open",
  8: "Paper Jam",
  9: "Offline",
  10: "Service Requested",
  11: "Output Bin Full"
};

function classifyPrinterConnection(name = "", driverName = "", portName = "", isNetwork = false) {
  if (isVirtualPrinter(name, driverName, portName)) return "Virtual";
  const port = String(portName || "").trim();
  const nm = String(name || "").trim();
  if (/^usb\d*/i.test(port) || /^dot4_/i.test(port)) return "USB";
  if (isNetwork || /^\\\\/.test(nm) || /^(\d{1,3}\.){3}\d{1,3}/.test(port) || /^(ip_|wsd[-:_]|tcpip|http|https|ipp)/i.test(port)) {
    return "Wi-Fi / Network";
  }
  return "Local";
}

function isInteractivePortPrinter(name = "", portName = "") {
  const n = String(name || "").trim();
  const p = String(portName || "").trim();
  return /^(portprompt:|nul:|file:)/i.test(p) || /microsoft print to pdf|send to onenote|print to file|xps document writer/i.test(n);
}

const PAPER_DIMENSIONS_PT = {
  A4: [595.28, 841.89],
  A3: [841.89, 1190.55],
  Letter: [612, 792],
  Legal: [612, 1008]
};

const SUMATRA_PAPER_NAME = {
  A4: "A4",
  A3: "A3",
  Letter: "letter",
  Legal: "legal"
};

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, opts, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout: stdout || "", stderr: stderr || "" });
    });
  });
}

const VALID_SHOP_ID_RE = /^[A-Za-z0-9_-]{4,128}$/;

function parseConfiguredShopIds(envMap = process.env) {
  const src = envMap || {};
  const single = String(src.SHOP_ID || "").trim();
  const multiRaw = String(src.SHOP_IDS || "").trim();
  const seen = new Set();
  const invalid = [];
  const shopIds = [];
  const pushCandidate = raw => {
    const id = String(raw || "").trim();
    if (!id) return;
    if (!VALID_SHOP_ID_RE.test(id)) {
      invalid.push(id);
      return;
    }
    if (!seen.has(id)) {
      seen.add(id);
      shopIds.push(id);
    }
  };
  pushCandidate(single);
  if (multiRaw) {
    for (const part of multiRaw.split(/[\s,;]+/)) {
      pushCandidate(part);
    }
  }
  return { shopIds, invalid };
}

function createPrinterMutex() {
  const queues = new Map();
  return function withPrinterLock(printerName, taskFn) {
    const key = String(printerName || "").trim();
    if (!key || key === SAVE_AS_PDF_PRINTER) {
      return Promise.resolve().then(taskFn);
    }
    const prev = queues.get(key) || Promise.resolve();
    const run = prev.then(
      () => taskFn(),
      () => taskFn()
    );
    const tail = run.then(
      () => {},
      () => {}
    ).finally(() => {
      if (queues.get(key) === tail) queues.delete(key);
    });
    queues.set(key, tail);
    return run;
  };
}

const defaultPrinterMutex = createPrinterMutex();

function createSharedPrinterDiscovery(discoverFn = discoverWindowsPrintersWithInfo, ttlMs = 2500) {
  let inflightPromise = null;
  let lastResult = null;
  let lastFetchedAt = 0;
  return async function getSharedPrinters() {
    const now = Date.now();
    if (lastResult && now - lastFetchedAt < ttlMs) {
      return lastResult;
    }
    if (!inflightPromise) {
      inflightPromise = Promise.resolve()
        .then(() => discoverFn({ includeVirtual: true }))
        .then(res => {
          lastResult = res || { printers: [], error: "" };
          lastFetchedAt = Date.now();
          return lastResult;
        })
        .finally(() => {
          inflightPromise = null;
        });
    }
    return inflightPromise;
  };
}

function resolveSofficePath() {
  if (process.env.LIBREOFFICE_PATH && fs.existsSync(process.env.LIBREOFFICE_PATH)) {
    return process.env.LIBREOFFICE_PATH;
  }
  if (process.platform === "win32") {
    const candidates = [
      "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
      "C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe"
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  }
  return "soffice";
}

function isVirtualPrinter(name, driverName = "", portName = "") {
  const cleanPort = String(portName || "").trim();
  const cleanDriver = String(driverName || "").trim();
  const cleanName = String(name || "").trim();

  // Virtual classification MUST rely on port and driver evidence, not display name alone.
  if (cleanPort && VIRTUAL_PORT_PATTERNS.test(cleanPort)) return true;
  if (cleanDriver && VIRTUAL_DRIVER_PATTERNS.test(cleanDriver)) return true;

  // When Windows driver or port metadata was inspected (physical/network/local spooler),
  // never classify a printer as virtual based only on its name.
  if (cleanPort && PHYSICAL_PORT_PATTERNS.test(cleanPort)) return false;
  if (cleanDriver || cleanPort) return false;

  // Fallback only when both driverName and portName are absent (legacy listPrinters / lpstat)
  return BUILTIN_VIRTUAL_PRINTER_NAMES.test(cleanName);
}

function isAvailablePhysicalPrinter(printer) {
  if (!printer || printer.virtual === true || printer.spooler_available !== true) return false;
  if (!String(printer.name || "").trim() || !String(printer.driver_name || "").trim() || !String(printer.port_name || "").trim()) return false;
  if (printer.online !== true || printer.work_offline === true || printer.paused === true) return false;
  if (String(printer.detected_error || "").trim()) return false;
  if (/offline|error|unavailable|not available|pending deletion|jam|paper out|door open|no toner|intervention/i.test(String(printer.status || ""))) return false;
  if (/^(portprompt:|nul:|shrfax:|file:|foxit|pdf)/i.test(String(printer.port_name || "").trim())) return false;
  return true;
}

const WIN_PRINTER_STATUS_NAMES = {
  0: "Normal",
  1: "Paused",
  2: "Error",
  3: "Pending Deletion",
  4: "Paper Jam",
  5: "Paper Out",
  6: "Manual Feed",
  7: "Paper Problem",
  8: "Offline",
  9: "I/O Active",
  10: "Busy",
  11: "Printing",
  12: "Output Bin Full",
  13: "Not Available",
  14: "Waiting",
  15: "Processing",
  16: "Initializing",
  17: "Warming Up",
  18: "Toner Low",
  19: "No Toner",
  20: "Page Punt",
  21: "User Intervention Required",
  22: "Out of Memory",
  23: "Door Open",
  24: "Server Unknown",
  25: "Power Save"
};

function normalizeWindowsPrinterStatus(rawStatus, statusText, workOffline, detectedErrorState = 0, extendedPrinterStatus = 0) {
  const text = String(statusText || "").trim();
  const code = typeof rawStatus === "number" ? rawStatus : (/^\d+$/.test(String(rawStatus ?? "")) ? Number(rawStatus) : null);
  const errCode = Number(detectedErrorState || 0);
  const extCode = Number(extendedPrinterStatus || 0);
  const detectedErrLabel = WIN_DETECTED_ERROR_NAMES[errCode] || "";

  let label = text && !/^\d+$/.test(text)
    ? text
    : (code !== null && WIN_PRINTER_STATUS_NAMES[code]) ? WIN_PRINTER_STATUS_NAMES[code] : "Unknown";
  if (extCode === 7 && (!label || label === "Normal" || label === "Unknown")) label = "Offline";
  if (detectedErrLabel && [4, 6, 7, 8, 9, 10, 11].includes(errCode)) {
    label = detectedErrLabel;
  }

  const paused = code === 1 || extCode === 6 || /paused/i.test(label);
  const offlineByFlag = workOffline === true;
  const offlineByHardwareErr = [4, 6, 7, 8, 9, 10, 11].includes(errCode) || extCode === 7;
  const offlineByStatus = offlineByFlag || paused || offlineByHardwareErr || [2, 3, 4, 5, 7, 8, 13, 21, 22, 23, 24].includes(code) ||
    /offline|error|unavailable|not available|pending deletion|jam|paper out|door open|no toner|service requested|bin full|intervention/i.test(label);
  return {
    status: offlineByFlag && label === "Normal" ? "Offline" : label,
    paused,
    work_offline: offlineByFlag,
    detected_error: detectedErrLabel,
    online: !offlineByStatus
  };
}

function parseWindowsGetPrinterJson(rawJson) {
  const trimmed = String(rawJson || "").trim();
  if (!trimmed || trimmed === "null") return [];
  const parsed = JSON.parse(trimmed);
  const arr = Array.isArray(parsed) ? parsed : [parsed];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    if (!item || !item.Name) continue;
    const name = String(item.Name).trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const norm = normalizeWindowsPrinterStatus(
      item.PrinterStatus,
      item.PrinterStatusText,
      item.WorkOffline,
      item.DetectedErrorState,
      item.ExtendedPrinterStatus
    );
    const driverName = String(item.DriverName || "").trim();
    const portName = String(item.PortName || "").trim();
    const isNetwork = Boolean(item.Network);
    out.push({
      name,
      status: norm.status,
      online: norm.online,
      work_offline: norm.work_offline,
      paused: norm.paused,
      default: Boolean(item.Default),
      virtual: isVirtualPrinter(name, driverName, portName),
      duplex_supported: typeof item.CanDuplex === "boolean" ? item.CanDuplex : null,
      driver_name: driverName,
      port_name: portName,
      spooler_available: item.SpoolerAvailable === true,
      connection_type: classifyPrinterConnection(name, driverName, portName, isNetwork),
      job_count: Math.max(0, Number(item.JobCount || 0)),
      detected_error: norm.detected_error || ""
    });
  }
  return out;
}

async function discoverWindowsPrintersWithInfo({ includeVirtual = true } = {}) {
  let printers = [];
  let discoveryError = "";

  if (process.platform === "win32") {
    // 1. Primary: Check Print Spooler + merge union of Get-Printer, Win32_Printer & .NET CanDuplex
    try {
      const psScript = [
        "$ErrorActionPreference='Stop'",
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
        "$sp = Get-Service -Name Spooler -ErrorAction SilentlyContinue",
        "if ($sp -and $sp.Status -ne 'Running') { throw ('FP_' + 'SPOOLER_DOWN') }",
        "$spoolerAvailable = [bool]($sp -and $sp.Status -eq 'Running')",
        "try { Add-Type -AssemblyName System.Drawing -ErrorAction SilentlyContinue } catch {}",
        "$gpMap = @{}; try { Get-Printer -ErrorAction SilentlyContinue | ForEach-Object { $gpMap[$_.Name] = $_ } } catch {}",
        "$cim = @{}; try { Get-CimInstance Win32_Printer -ErrorAction SilentlyContinue | ForEach-Object { $cim[$_.Name] = $_ } } catch {}",
        "$allNames = @($gpMap.Keys + $cim.Keys | Select-Object -Unique)",
        "$list = if ($allNames.Count -gt 0) {",
        "  @($allNames | ForEach-Object {",
        "    $nm = $_; $g = $gpMap[$nm]; $c = $cim[$nm]",
        "    $driver = if ($g -and $g.DriverName) { $g.DriverName } elseif ($c) { [string]$c.DriverName } else { '' }",
        "    $port = if ($g -and $g.PortName) { $g.PortName } elseif ($c) { [string]$c.PortName } else { '' }",
        "    $stText = if ($g) { [string]$g.PrinterStatus } elseif ($c) { switch ([int]$c.PrinterStatus) { 1 {'Paused'} 2 {'Error'} 3 {'Normal'} 4 {'Printing'} 5 {'Warming Up'} 6 {'Paused'} 7 {'Offline'} default {'Normal'} } } else { 'Normal' }",
        "    $rawSt = if ($g) { $g.PrinterStatus } elseif ($c) { $stText } else { 0 }",
        "    $isDef = [bool](($g -and $g.Default -eq $true) -or ($c -and $c.Default -eq $true))",
        "    $isOff = [bool](($g -and $g.WorkOffline -eq $true) -or ($c -and $c.WorkOffline -eq $true))",
        "    $detErr = if ($c) { [int]$c.DetectedErrorState } else { 0 }",
        "    $extSt = if ($c) { [int]$c.ExtendedPrinterStatus } else { 0 }",
        "    $isNet = [bool](($g -and $g.Type -eq 'Connection') -or ($c -and $c.Network -eq $true))",
        "    $jobCount = 0; if ($g -and $null -ne $g.JobCount) { $jobCount = [int]$g.JobCount }",
        "    $canDuplex = $null",
        "    try { $ps = New-Object System.Drawing.Printing.PrinterSettings; $ps.PrinterName = $nm; if ($ps.IsValid) { $canDuplex = [bool]$ps.CanDuplex } } catch {}",
        "    [PSCustomObject]@{ Name=$nm; PrinterStatusText=$stText; PrinterStatus=$rawSt; WorkOffline=$isOff; DetectedErrorState=$detErr; ExtendedPrinterStatus=$extSt; Default=$isDef; DriverName=$driver; PortName=$port; Network=$isNet; JobCount=$jobCount; CanDuplex=$canDuplex; SpoolerAvailable=$spoolerAvailable }",
        "  })",
        "} else {",
        "  $defDotNet = ''; try { $defDotNet = (New-Object System.Drawing.Printing.PrinterSettings).PrinterName } catch {}",
        "  @([System.Drawing.Printing.PrinterSettings]::InstalledPrinters | ForEach-Object {",
        "    $ps = New-Object System.Drawing.Printing.PrinterSettings; $ps.PrinterName = $_",
        "    [PSCustomObject]@{ Name=$_; PrinterStatus='Normal'; PrinterStatusText='Normal'; WorkOffline=$false; DetectedErrorState=0; ExtendedPrinterStatus=2; Default=($_ -eq $defDotNet); DriverName=''; PortName=''; Network=$false; JobCount=0; CanDuplex=if ($ps.IsValid) { [bool]$ps.CanDuplex } else { $null }; SpoolerAvailable=$spoolerAvailable }",
        "  })",
        "}",
        "$list | ConvertTo-Json -Compress"
      ].join("; ");
      const { stdout } = await execFileAsync("powershell", ["-NoProfile", "-Command", psScript], { timeout: 15000 });
      printers = parseWindowsGetPrinterJson(stdout);
    } catch (err) {
      const stderrText = String(err?.stderr || "").trim();
      if (/FP_SPOOLER_DOWN/i.test(stderrText)) {
        discoveryError = "Windows Print Spooler service is stopped. Start Print Spooler.";
      } else if (err?.killed) {
        discoveryError = "PowerShell Get-Printer timed out";
      } else {
        discoveryError = (stderrText || String(err?.message || "Get-Printer failed")).split(/\r?\n/)[0].trim();
      }
      printers = [];
    }

    // 2. Fallback: Get-CimInstance Win32_Printer directly if Get-Printer module unavailable
    if (!printers.length && !/Print Spooler service is stopped/i.test(discoveryError)) {
      try {
        const psCim = [
          "$ErrorActionPreference='Stop'",
          "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
          "$spoolerAvailable = [bool]((Get-Service -Name Spooler -ErrorAction SilentlyContinue).Status -eq 'Running')",
          "try { Add-Type -AssemblyName System.Drawing -ErrorAction SilentlyContinue } catch {}",
          "$list = @(Get-CimInstance Win32_Printer | Select-Object Name, Default, WorkOffline, PrinterStatus, DetectedErrorState, ExtendedPrinterStatus, DriverName, PortName, Network | ForEach-Object {",
          "  $st = switch ([int]$_.PrinterStatus) { 1 {'Paused'} 2 {'Error'} 3 {'Normal'} 4 {'Printing'} 5 {'Warming Up'} 6 {'Paused'} 7 {'Offline'} default {'Normal'} }",
          "  $canDuplex = $null",
          "  try { $ps = New-Object System.Drawing.Printing.PrinterSettings; $ps.PrinterName = $_.Name; if ($ps.IsValid) { $canDuplex = [bool]$ps.CanDuplex } } catch {}",
          "  [PSCustomObject]@{ Name=$_.Name; PrinterStatusText=$st; PrinterStatus=$st; WorkOffline=[bool]$_.WorkOffline; DetectedErrorState=[int]$_.DetectedErrorState; ExtendedPrinterStatus=[int]$_.ExtendedPrinterStatus; Default=[bool]$_.Default; DriverName=$_.DriverName; PortName=$_.PortName; Network=[bool]$_.Network; CanDuplex=$canDuplex; SpoolerAvailable=$spoolerAvailable }",
          "})",
          "$list | ConvertTo-Json -Compress"
        ].join("; ");
        const { stdout } = await execFileAsync("powershell", ["-NoProfile", "-Command", psCim], { timeout: 15000 });
        printers = parseWindowsGetPrinterJson(stdout);
        if (printers.length) discoveryError = "";
      } catch (err) {
        if (!discoveryError) discoveryError = String(err?.stderr || err?.message || "Win32_Printer failed").split(/\r?\n/)[0].trim();
        printers = [];
      }
    }

    // 3. Fallback: pdf-to-printer when WMI/CIM is restricted
    if (!printers.length) {
      try {
        const { getPrinters, getDefaultPrinter: ptpDefault } = require("pdf-to-printer");
        const raw = await getPrinters();
        let defName = "";
        try {
          const d = await ptpDefault();
          defName = String(d?.name || "").trim();
        } catch {}
        const seen = new Set();
        for (const p of raw || []) {
          const name = String(p?.name || "").trim();
          if (!name || seen.has(name)) continue;
          seen.add(name);
          printers.push({
            name,
            status: "Normal",
            online: true,
            work_offline: false,
            paused: false,
            default: Boolean(defName && name === defName),
            virtual: isVirtualPrinter(name),
            duplex_supported: null,
            driver_name: "",
            port_name: "",
            spooler_available: false
          });
        }
        if (printers.length) discoveryError = "";
      } catch {
        printers = [];
      }
    }

    // 4. Fallback: .NET System.Drawing.Printing.PrinterSettings
    if (!printers.length && !/Print Spooler service is stopped/i.test(discoveryError)) {
      try {
        const psFallback = [
          "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
          "$spoolerAvailable = [bool]((Get-Service -Name Spooler -ErrorAction SilentlyContinue).Status -eq 'Running')",
          "Add-Type -AssemblyName System.Drawing",
          "$def = (New-Object System.Drawing.Printing.PrinterSettings).PrinterName",
          "$out = @([System.Drawing.Printing.PrinterSettings]::InstalledPrinters | ForEach-Object {",
          "  $ps = New-Object System.Drawing.Printing.PrinterSettings; $ps.PrinterName = $_",
          "  [PSCustomObject]@{ Name=$_; PrinterStatus='Normal'; PrinterStatusText='Normal'; WorkOffline=$false; Default=($_ -eq $def); DriverName=''; PortName=''; CanDuplex=if ($ps.IsValid) { [bool]$ps.CanDuplex } else { $null }; SpoolerAvailable=$spoolerAvailable }",
          "})",
          "$out | ConvertTo-Json -Compress"
        ].join("; ");
        const { stdout } = await execFileAsync("powershell", ["-NoProfile", "-Command", psFallback], { timeout: 15000 });
        printers = parseWindowsGetPrinterJson(stdout);
        if (printers.length) discoveryError = "";
      } catch (err) {
        if (!discoveryError) discoveryError = String(err?.stderr || err?.message || "PrinterSettings fallback failed").split(/\r?\n/)[0].trim();
        printers = [];
      }
    }
  } else {
    try {
      const { stdout } = await execFileAsync("lpstat", ["-p"]);
      let defName = "";
      try {
        const dRes = await execFileAsync("lpstat", ["-d"]);
        const m = dRes.stdout.match(/default destination:\s*(.+)/i);
        defName = m ? m[1].trim() : "";
      } catch {}
      const names = stdout
        .split("\n")
        .filter(l => l.startsWith("printer "))
        .map(l => l.split(" ")[1])
        .filter(Boolean);
      printers = [...new Set(names)].map(name => ({
        name,
        status: "Normal",
        online: true,
        work_offline: false,
        paused: false,
        default: name === defName,
        virtual: isVirtualPrinter(name),
        duplex_supported: null,
        driver_name: "",
        port_name: ""
      }));
    } catch (err) {
      discoveryError = String(err?.message || "lpstat failed").trim();
      printers = [];
    }
  }

  return {
    printers: includeVirtual ? printers : printers.filter(p => !p.virtual),
    error: discoveryError
  };
}

async function discoverWindowsPrinters({ includeVirtual = true } = {}) {
  const { printers } = await discoverWindowsPrintersWithInfo({ includeVirtual });
  return printers;
}

async function listPrinters(options = {}) {
  const includeVirtual = options?.includeVirtual ?? true;
  const discovered = await discoverWindowsPrinters({ includeVirtual });
  return discovered.map(p => p.name);
}

async function getDefaultPrinter() {
  try {
    const discovered = await discoverWindowsPrinters({ includeVirtual: true });
    const def = discovered.find(p => p.default);
    if (def?.name) return def.name;
  } catch {
    // Fallback below
  }

  if (process.platform === "win32") {
    try {
      const { getDefaultPrinter: ptpDefault } = require("pdf-to-printer");
      const def = await ptpDefault();
      if (def && def.name) return String(def.name).trim();
    } catch {
      // Fallback below
    }

    try {
      const { stdout } = await execFileAsync("powershell", [
        "-NoProfile",
        "-Command",
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-CimInstance -ClassName Win32_Printer -Filter 'Default = True' | Select-Object -First 1 -ExpandProperty Name"
      ]);
      const name = stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean);
      if (name) return name;
    } catch {
      // Fallback below
    }

    try {
      const { stdout } = await execFileAsync("powershell", [
        "-NoProfile",
        "-Command",
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Add-Type -AssemblyName System.Drawing; $ps = New-Object System.Drawing.Printing.PrinterSettings; if ($ps.IsDefaultPrinter) { $ps.PrinterName }"
      ]);
      const name = stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean);
      if (name) return name;
    } catch {
      return "";
    }
    return "";
  }

  try {
    const { stdout } = await execFileAsync("lpstat", ["-d"]);
    const m = stdout.match(/default destination:\s*(.+)/i);
    return m ? m[1].trim() : "";
  } catch {
    return "";
  }
}

function parsePageRange(raw, totalPages) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const pages = new Set();
  for (const part of s.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const rangeMatch = trimmed.match(/^(\d+)\s*-\s*(\d+)$/);
    if (rangeMatch) {
      const a = parseInt(rangeMatch[1], 10);
      const b = parseInt(rangeMatch[2], 10);
      if (a >= 1 && b >= a) {
        const end = Math.min(b, totalPages);
        for (let p = Math.max(1, a); p <= end; p++) pages.add(p);
      }
      continue;
    }
    const singleMatch = trimmed.match(/^(\d+)$/);
    if (singleMatch) {
      const p = parseInt(singleMatch[1], 10);
      if (p >= 1 && p <= totalPages) pages.add(p);
    }
  }
  if (!pages.size) return null;
  return [...pages].sort((a, b) => a - b);
}

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function calculateVerifiedPrice(fileItem, actualPages, rates) {
  const selectedPages = parsePageRange(fileItem.pages, actualPages);
  const billablePages = selectedPages ? selectedPages.length : actualPages;
  const r = rates || {};
  const isColor = fileItem.color === "Color";
  const singleRate = isColor ? Number(r.color || 0) : Number(r.bw || 0);
  const hasExplicitDouble =
    r.bw_double !== undefined &&
    r.bw_double !== null &&
    r.bw_double !== "" &&
    r.color_double !== undefined &&
    r.color_double !== null &&
    r.color_double !== "" &&
    Number.isFinite(Number(r.bw_double)) &&
    Number.isFinite(Number(r.color_double));

  let perCopyPrint = 0;
  if (fileItem.sides === "Double") {
    if (hasExplicitDouble) {
      const doubleRate = isColor ? Number(r.color_double || 0) : Number(r.bw_double || 0);
      perCopyPrint = Math.floor(billablePages / 2) * doubleRate + (billablePages % 2) * singleRate;
    } else {
      perCopyPrint = billablePages * singleRate * 0.85;
    }
  } else {
    perCopyPrint = billablePages * singleRate;
  }

  const copies = Math.max(1, Number(fileItem.copies || 1));
  let total = perCopyPrint * copies;
  if (fileItem.binding === "Spiral") total += Number(r.spiral || 0) * copies;
  if (fileItem.binding === "Staple") total += Number(r.staple || 0) * copies;
  if (fileItem.urgency === "Express") total += Number(r.express || 0);
  return { billablePages, price: round2(total) };
}

function detectImageFormat(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "jpeg";
  }
  return null;
}

async function convertImageToPdf(imagePath, outPdfPath, paper = "A4", orientation = "Portrait") {
  const bytes = fs.readFileSync(imagePath);
  const fmt = detectImageFormat(bytes);
  if (!fmt) {
    throw new Error(`Unsupported or corrupted image file: ${path.basename(imagePath)}`);
  }
  const pdfDoc = await PDFDocument.create();
  const image = fmt === "png" ? await pdfDoc.embedPng(bytes) : await pdfDoc.embedJpg(bytes);

  const dims = PAPER_DIMENSIONS_PT[paper] || PAPER_DIMENSIONS_PT.A4;
  const pageW = orientation === "Landscape" ? dims[1] : dims[0];
  const pageH = orientation === "Landscape" ? dims[0] : dims[1];
  const margin = 24;
  const maxW = pageW - margin * 2;
  const maxH = pageH - margin * 2;

  const scale = Math.min(maxW / image.width, maxH / image.height);
  const drawW = image.width * scale;
  const drawH = image.height * scale;

  const page = pdfDoc.addPage([pageW, pageH]);
  page.drawImage(image, {
    x: (pageW - drawW) / 2,
    y: (pageH - drawH) / 2,
    width: drawW,
    height: drawH
  });

  const pdfBytes = await pdfDoc.save();
  fs.writeFileSync(outPdfPath, pdfBytes);
  return outPdfPath;
}

async function convertToPdf(localPath, fileItem) {
  const ext = path.extname(localPath).toLowerCase();
  if (ext === ".pdf") return localPath;

  const outPdf = localPath.replace(/\.[^.]+$/, ".pdf");
  if (ext === ".jpg" || ext === ".jpeg" || ext === ".png") {
    return convertImageToPdf(localPath, outPdf, fileItem.paper, fileItem.orientation);
  }

  if (ext === ".doc" || ext === ".docx") {
    const soffice = resolveSofficePath();
    try {
      await execFileAsync(soffice, [
        "--headless",
        "--norestore",
        "--convert-to",
        "pdf",
        "--outdir",
        path.dirname(localPath),
        localPath
      ], { timeout: 120000 });
    } catch (err) {
      if (err.code === "ENOENT") {
        throw new Error("LibreOffice (soffice) is required to print Word documents (.doc/.docx). Install LibreOffice or set LIBREOFFICE_PATH.");
      }
      throw new Error(`LibreOffice conversion failed: ${err.stderr || err.message}`);
    }
    if (!fs.existsSync(outPdf)) {
      throw new Error(`LibreOffice did not produce expected PDF: ${outPdf}`);
    }
    return outPdf;
  }

  throw new Error(`Unsupported file extension: ${ext}`);
}

async function preparePdfForPrinting(pdfPath, pagesSpec, tempDir, index) {
  const rawBytes = fs.readFileSync(pdfPath);
  const srcDoc = await PDFDocument.load(rawBytes, { ignoreEncryption: true });
  const totalPages = srcDoc.getPageCount();
  const selected = parsePageRange(pagesSpec, totalPages);

  if (!selected || selected.length === totalPages) {
    return { printPath: pdfPath, totalPages };
  }

  const outDoc = await PDFDocument.create();
  const copied = await outDoc.copyPages(srcDoc, selected.map(p => p - 1));
  copied.forEach(p => outDoc.addPage(p));
  const slicedPath = path.join(tempDir, `sliced-${index}.pdf`);
  fs.writeFileSync(slicedPath, await outDoc.save());
  return { printPath: slicedPath, totalPages };
}

function buildWindowsPrintOptions(printer, fileItem) {
  const copies = Math.max(1, Math.min(100, Number(fileItem.copies || 1)));
  return {
    printer,
    copies,
    paperSize: SUMATRA_PAPER_NAME[fileItem.paper] || "A4",
    orientation: fileItem.orientation === "Landscape" ? "landscape" : "portrait",
    monochrome: fileItem.color === "B&W",
    side: fileItem.sides === "Double" ? "duplexlong" : "simplex",
    scale: "fit",
    silent: true
  };
}

async function buildTestPagePdf(shopData = {}, selectedPrinter = "") {
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([595.28, 841.89]);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);

  const lines = [
    ["FastPrint · Windows Printer Connection Test", 18, true],
    ["", 10, false],
    [`Shop Name: ${String(shopData.shop_name || "FastPrint Shop")}`, 12, false],
    [`Shop ID: ${String(shopData.id || shopData.owner_uid || "-")}`, 11, false],
    [`Selected Printer: ${selectedPrinter || "Not set"}`, 12, true],
    [`Computer Name: ${os.hostname()}`, 11, false],
    [`Agent Version: ${AGENT_VERSION}`, 11, false],
    [`Printed At (UTC): ${new Date().toISOString()}`, 11, false],
    ["Paper: A4 Portrait · Mode: Black & White · Sides: Single-sided", 11, false],
    ["", 10, false],
    ["If this page printed cleanly, your Windows Print Agent and printer are ready.", 11, false]
  ];

  let y = 760;
  for (const [text, size, isBold] of lines) {
    if (text) {
      page.drawText(text, {
        x: 56,
        y,
        size,
        font: isBold ? fontBold : fontRegular,
        color: isBold ? rgb(0.145, 0.388, 0.922) : rgb(0.06, 0.09, 0.16)
      });
    }
    y -= size + 10;
  }

  return Buffer.from(await pdfDoc.save());
}

function deriveLocalPdfHmacKey(seedSecret = "") {
  const material = String(seedSecret || process.env.SUPABASE_SERVICE_ROLE_KEY || os.hostname() || "fastprint-local").trim();
  return crypto.createHmac("sha256", material).update("fastprint-local-pdf-v1").digest();
}

function signLocalPdfFileName(fileName, hmacKey) {
  if (!hmacKey) return "";
  return crypto.createHmac("sha256", hmacKey).update(String(fileName || "")).digest("hex");
}

function verifyLocalPdfSignature(fileName, sigHex, hmacKey) {
  if (!hmacKey || !sigHex || typeof sigHex !== "string") return false;
  const expected = signLocalPdfFileName(fileName, hmacKey);
  if (sigHex.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(sigHex, "utf8"), Buffer.from(expected, "utf8"));
  } catch {
    return false;
  }
}

async function generateAndVerifyOutputPdf({
  localPath,
  fileItem,
  order,
  fileIndex,
  outputDir,
  tempDir,
  localPdfBaseUrl = "",
  hmacKey = null,
  pdfSubdir = ""
}) {
  if (!outputDir) throw new Error("Missing PDF output directory.");
  fs.mkdirSync(outputDir, { recursive: true });

  const ext = path.extname(localPath).toLowerCase();
  let sourcePdfPath = "";
  let totalPages = 1;
  let preservedOriginal = false;

  if (ext === ".pdf") {
    const rawBytes = fs.readFileSync(localPath);
    if (!rawBytes.length || rawBytes.subarray(0, 5).toString("utf8") !== "%PDF-") {
      throw new Error(`Uploaded file "${fileItem?.name || path.basename(localPath)}" is not a valid PDF.`);
    }
    const srcDoc = await PDFDocument.load(rawBytes, { ignoreEncryption: true });
    totalPages = srcDoc.getPageCount();
    if (totalPages < 1) {
      throw new Error(`Uploaded PDF "${fileItem?.name || path.basename(localPath)}" contains no pages.`);
    }
    const selected = parsePageRange(fileItem?.pages, totalPages);
    if (!selected || selected.length === totalPages) {
      sourcePdfPath = localPath;
      preservedOriginal = true;
    } else {
      const sliced = await preparePdfForPrinting(localPath, fileItem?.pages, tempDir, fileIndex);
      sourcePdfPath = sliced.printPath;
      preservedOriginal = false;
    }
  } else {
    const convertedPath = await convertToPdf(localPath, fileItem);
    const prepared = await preparePdfForPrinting(convertedPath, fileItem?.pages, tempDir, fileIndex);
    sourcePdfPath = prepared.printPath;
    totalPages = prepared.totalPages;
    preservedOriginal = false;
  }

  const safeToken = String(order?.token || order?.id?.slice(0, 6) || "order").replace(/[^A-Za-z0-9_-]/g, "") || "order";
  const ts = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 17);
  const randSuffix = crypto.randomBytes(2).toString("hex");
  const rawBase = path.basename(
    String(fileItem?.name || path.basename(localPath)),
    path.extname(String(fileItem?.name || localPath))
  );
  const safeBase = (rawBase.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "document").slice(0, 48);
  const outFileName = `fastprint-${safeToken}-${ts}-${randSuffix}-${fileIndex + 1}-${safeBase}.pdf`;
  const destPath = path.join(outputDir, outFileName);
  const stagingPath = path.join(outputDir, `.tmp-${crypto.randomUUID()}.pdf`);

  try {
    fs.copyFileSync(sourcePdfPath, stagingPath);
    fs.renameSync(stagingPath, destPath);
  } catch (err) {
    try { fs.rmSync(stagingPath, { force: true }); } catch {}
    throw new Error(`Could not write output PDF "${outFileName}": ${err.message}`);
  }

  // Strictly verify the saved output PDF exists, is readable, starts with %PDF-, and parses >= 1 page
  if (!fs.existsSync(destPath)) {
    throw new Error(`PDF verification failed: output file missing at ${destPath}`);
  }
  const stat = fs.statSync(destPath);
  if (!stat.size) {
    try { fs.rmSync(destPath, { force: true }); } catch {}
    throw new Error(`PDF verification failed: generated file ${outFileName} is empty.`);
  }
  const verifiedBytes = fs.readFileSync(destPath);
  if (verifiedBytes.subarray(0, 5).toString("utf8") !== "%PDF-") {
    try { fs.rmSync(destPath, { force: true }); } catch {}
    throw new Error(`PDF verification failed: generated file ${outFileName} lacks %PDF header.`);
  }
  const verifiedDoc = await PDFDocument.load(verifiedBytes, { ignoreEncryption: true });
  const verifiedPages = verifiedDoc.getPageCount();
  if (verifiedPages < 1) {
    try { fs.rmSync(destPath, { force: true }); } catch {}
    throw new Error(`PDF verification failed: generated file ${outFileName} has 0 pages.`);
  }

  const cleanSubdir = String(pdfSubdir || "").replace(/[^A-Za-z0-9_-]/g, "");
  const fileKey = cleanSubdir ? `${cleanSubdir}/${outFileName}` : outFileName;
  const sig = hmacKey ? signLocalPdfFileName(fileKey, hmacKey) : "";
  const outputPdfUrl = localPdfBaseUrl && sig
    ? `${localPdfBaseUrl.replace(/\/+$/, "")}/pdf?file=${encodeURIComponent(fileKey)}&sig=${encodeURIComponent(sig)}`
    : "";

  return {
    outputPdfPath: destPath,
    outputPdfName: outFileName,
    outputPdfKey: fileKey,
    size: stat.size,
    totalPages,
    verifiedPages,
    preservedOriginal,
    outputPdfUrl
  };
}

function startLocalPdfServer({ outputDir, port = 41975, hmacKey }) {
  return new Promise(resolve => {
    const resolvedDir = path.resolve(outputDir);
    fs.mkdirSync(resolvedDir, { recursive: true });
    const allowOrigin = origin => {
      if (!origin) return "*";
      if (/^https:\/\/(fast-print-shop|fastprint-app-2026)\.(web\.app|firebaseapp\.com)$/i.test(origin)) return origin;
      if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return origin;
      return "";
    };

    const server = http.createServer((req, res) => {
      const origin = req.headers.origin || "";
      const allowed = allowOrigin(origin);
      const headers = {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      };
      if (allowed) headers["Access-Control-Allow-Origin"] = allowed;

      if (req.method === "OPTIONS") {
        res.writeHead(204, { ...headers, "Access-Control-Allow-Methods": "GET, OPTIONS" });
        return res.end();
      }
      if (req.method !== "GET") {
        res.writeHead(405, headers);
        return res.end("Method not allowed");
      }

      const urlObj = new URL(req.url || "/", "http://127.0.0.1");
      if (urlObj.pathname !== "/pdf") {
        res.writeHead(404, headers);
        return res.end("Not found");
      }

      const rawName = String(urlObj.searchParams.get("file") || "").replace(/\\/g, "/");
      const sig = urlObj.searchParams.get("sig") || "";
      const parts = rawName.split("/").filter(Boolean);
      const validParts =
        (parts.length === 1 || (parts.length === 2 && VALID_SHOP_ID_RE.test(parts[0]))) &&
        parts.every(p => p !== "." && p !== "..") &&
        rawName === parts.join("/");
      const baseName = validParts ? parts[parts.length - 1] : "";
      if (!validParts || !baseName.toLowerCase().endsWith(".pdf")) {
        res.writeHead(400, headers);
        return res.end("Invalid PDF filename");
      }
      if (!verifyLocalPdfSignature(rawName, sig, hmacKey)) {
        res.writeHead(403, headers);
        return res.end("Invalid signature");
      }

      const targetPath = path.resolve(resolvedDir, ...parts);
      if (!targetPath.startsWith(resolvedDir + path.sep) || !fs.existsSync(targetPath)) {
        res.writeHead(404, headers);
        return res.end("PDF file not found");
      }

      const asAttachment = urlObj.searchParams.get("download") === "1";
      res.writeHead(200, {
        ...headers,
        "Content-Type": "application/pdf",
        "Content-Disposition": `${asAttachment ? "attachment" : "inline"}; filename="${baseName.replace(/"/g, "")}"`
      });
      fs.createReadStream(targetPath).pipe(res);
    });

    server.on("error", err => {
      if (port !== 0 && err?.code === "EADDRINUSE") {
        server.listen(0, "127.0.0.1");
        return;
      }
      resolve(null);
    });

    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr.port === "number") {
        resolve({ server, port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}` });
      } else {
        resolve(null);
      }
    });
  });
}

async function inspectWindowsPrinterQueue(printerName) {
  const safeB64 = Buffer.from(String(printerName || ""), "utf8").toString("base64");
  const psQueue = [
    "$ErrorActionPreference='Stop'",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    `$pname = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${safeB64}'))`,
    "$sp = Get-Service -Name Spooler -ErrorAction SilentlyContinue",
    "$spRunning = [bool]($sp -and $sp.Status -eq 'Running')",
    "$gp = Get-Printer -Name $pname -ErrorAction SilentlyContinue | Select-Object -First 1",
    "$c = Get-CimInstance Win32_Printer -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq $pname } | Select-Object -First 1",
    "$jobs = @(); try { $jobs = @(Get-PrintJob -PrinterName $pname -ErrorAction SilentlyContinue | Select-Object Id, DocumentName, @{n='JobStatus';e={[string]$_.JobStatus}}, SubmittedTime) } catch {}",
    "[PSCustomObject]@{ SpoolerRunning=$spRunning; Exists=[bool]($gp -or $c); Name=if($gp){$gp.Name}elseif($c){$c.Name}else{$pname}; PortName=if($gp){$gp.PortName}elseif($c){$c.PortName}else{''}; PrinterStatus=if($gp){$gp.PrinterStatus}elseif($c){$c.PrinterStatus}else{0}; PrinterStatusText=if($gp){[string]$gp.PrinterStatus}elseif($c){[string]$c.PrinterStatus}else{'Unknown'}; WorkOffline=[bool](($gp -and $gp.WorkOffline -eq $true) -or ($c -and $c.WorkOffline -eq $true)); DetectedErrorState=if($c){[int]$c.DetectedErrorState}else{0}; ExtendedPrinterStatus=if($c){[int]$c.ExtendedPrinterStatus}else{0}; Jobs=$jobs } | ConvertTo-Json -Depth 4 -Compress"
  ].join("; ");
  const { stdout } = await execFileAsync("powershell", ["-NoProfile", "-Command", psQueue], { timeout: 12000 });
  const parsed = JSON.parse(String(stdout || "{}").trim() || "{}");
  const norm = normalizeWindowsPrinterStatus(
    parsed.PrinterStatus,
    parsed.PrinterStatusText,
    parsed.WorkOffline,
    parsed.DetectedErrorState,
    parsed.ExtendedPrinterStatus
  );
  const jobs = Array.isArray(parsed.Jobs) ? parsed.Jobs : (parsed.Jobs ? [parsed.Jobs] : []);
  return {
    spoolerRunning: Boolean(parsed.SpoolerRunning),
    exists: Boolean(parsed.Exists),
    name: String(parsed.Name || printerName),
    portName: String(parsed.PortName || ""),
    norm,
    jobs
  };
}

async function printPdf(pdfPath, printer, fileItem, customPrinterFn = null, spoolInspectFn = null) {
  if (!fs.existsSync(pdfPath) || fs.statSync(pdfPath).size === 0) {
    throw new Error(`Print file missing or empty: ${path.basename(pdfPath)}`);
  }
  if (customPrinterFn) {
    return customPrinterFn(pdfPath, printer, fileItem);
  }

  if (process.platform === "win32") {
    const checkQueue = spoolInspectFn || inspectWindowsPrinterQueue;
    const pre = await checkQueue(printer);
    if (!pre.spoolerRunning) {
      throw new Error("Windows Print Spooler service is not running.");
    }
    if (!pre.exists) {
      throw new Error(`Printer "${printer}" is not installed on this Windows PC.`);
    }
    if (isInteractivePortPrinter(pre.name, pre.portName)) {
      throw new Error(`Printer "${printer}" (${pre.portName || "virtual port"}) opens an interactive save dialog and cannot be printed directly. Use "Save as PDF" instead.`);
    }
    if (!pre.norm.online) {
      throw new Error(`Printer "${printer}" cannot accept jobs (${pre.norm.status}${pre.norm.paused ? ", Paused" : ""}).`);
    }
    const preErrorIds = new Set(pre.jobs.map(j => Number(j?.Id)).filter(Number.isFinite));

    const { print } = require("pdf-to-printer");
    const opts = buildWindowsPrintOptions(printer, fileItem);
    await print(pdfPath, opts);

    await new Promise(r => setTimeout(r, 450));
    const post = await checkQueue(printer).catch(() => null);
    if (post) {
      if (!post.spoolerRunning) {
        throw new Error("Windows Print Spooler stopped during job submission.");
      }
      if (!post.norm.online) {
        throw new Error(`Windows Print Spooler reported "${post.norm.status}" on "${printer}".`);
      }
      const failedJob = post.jobs.find(j => {
        const jid = Number(j?.Id);
        const isNew = !Number.isFinite(jid) || !preErrorIds.has(jid);
        return isNew && /error|paper\s*out|jam|offline|intervention|paused|deleted|restart|blocked/i.test(String(j?.JobStatus || ""));
      });
      if (failedJob) {
        throw new Error(`Windows Print Spooler job failed on "${printer}": ${failedJob.JobStatus}`);
      }
    }
    return opts;
  }

  const copies = Math.max(1, Math.min(100, Number(fileItem.copies || 1)));
  const mediaMap = { A4: "A4", A3: "A3", Letter: "Letter", Legal: "Legal" };
  const args = ["-d", printer, "-n", String(copies), "-o", `media=${mediaMap[fileItem.paper] || "A4"}`];
  if (fileItem.sides === "Double") args.push("-o", "sides=two-sided-long-edge");
  else args.push("-o", "sides=one-sided");
  if (fileItem.color === "B&W") args.push("-o", "print-color-mode=monochrome");
  if (fileItem.orientation === "Landscape") args.push("-o", "landscape");
  args.push(pdfPath);
  await execFileAsync("lp", args);
  return { printer, copies, args };
}

function initFirebaseAdmin() {
  if (admin.apps.length) return admin.app();

  const projectId = process.env.FIREBASE_PROJECT_ID || "fastprint-app-2026";

  if (process.env.FIRESTORE_EMULATOR_HOST) {
    return admin.initializeApp({ projectId });
  }

  const credPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!credPath) {
    throw new Error("Missing GOOGLE_APPLICATION_CREDENTIALS env var pointing to Firebase service-account JSON.");
  }
  const resolved = path.isAbsolute(credPath) ? credPath : path.resolve(__dirname, credPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Service account JSON file not found at: ${resolved}`);
  }
  const serviceAccount = JSON.parse(fs.readFileSync(resolved, "utf8"));
  if (typeof serviceAccount.private_key === "string" && serviceAccount.private_key.includes("\\n")) {
    serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, "\n");
  }
  return admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    projectId: serviceAccount.project_id || projectId
  });
}

function createSupabaseStorageAdapter(supabase, defaultBucket = "print-files", fetchImpl = null) {
  const doFetch = fetchImpl || supabase?.storage?.fetch || globalThis.fetch;
  return {
    async downloadToFile(fileObj, localPath) {
      const bucketName = fileObj?.bucket || defaultBucket;
      const objectPath = fileObj?.path;
      if (!objectPath) throw new Error("Missing Supabase Storage file path.");

      // Prefer short-lived signed download URL for private bucket access
      const { data: signedData, error: signErr } = await supabase.storage
        .from(bucketName)
        .createSignedUrl(objectPath, 60);
      if (!signErr && signedData?.signedUrl) {
        const res = await doFetch(signedData.signedUrl);
        if (!res.ok) {
          throw new Error(`Signed URL download failed for ${bucketName}/${objectPath}: HTTP ${res.status}`);
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (!buf.length) {
          throw new Error(`Downloaded empty file for ${bucketName}/${objectPath}`);
        }
        fs.writeFileSync(localPath, buf);
        return localPath;
      }

      throw new Error(`Supabase download failed for ${bucketName}/${objectPath}: ${signErr?.message || "unable to sign URL"}`);
    },
    async removeFile(fileObj) {
      const bucketName = fileObj?.bucket || defaultBucket;
      const objectPath = fileObj?.path;
      if (!objectPath) return;
      const { error } = await supabase.storage.from(bucketName).remove([objectPath]);
      if (error && !/not found/i.test(error.message || "")) {
        throw new Error(`Supabase delete failed for ${bucketName}/${objectPath}: ${error.message}`);
      }
    }
  };
}

function initSupabaseStorage() {
  const supabaseUrl = (process.env.SUPABASE_URL || "https://loxtnccfwlwmfjujrhiq.supabase.co").trim();
  const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  const bucketName = (process.env.SUPABASE_STORAGE_BUCKET || "print-files").trim();
  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in environment or print-agent/.env.");
  }
  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
  return createSupabaseStorageAdapter(supabase, bucketName);
}

function isOrderEligibleForPrint(order, shop, maxRetries = 3) {
  if (!order || !shop) return { ok: false, reason: "missing_context" };
  const orderStatus = String(order.status || "").trim().toLowerCase();
  if (shop.id && order.shop_id && order.shop_id !== shop.id) {
    return { ok: false, reason: "shop_id_mismatch" };
  }
  if (shop.account_status && shop.account_status !== "active") {
    return { ok: false, reason: `shop_account_${shop.account_status}` };
  }
  if (shop.plan_active === false) {
    return { ok: false, reason: "shop_plan_inactive" };
  }
  if (!shop.printer) {
    return { ok: false, reason: "no_printer_selected" };
  }
  if (order.printed === true || order.print_status === "completed") {
    return { ok: false, reason: "already_printed" };
  }
  if (["cancelled", "canceled", "failed"].includes(orderStatus) ||
      ["cancelled", "canceled", "refunded"].includes(String(order.payment_status || "").trim().toLowerCase()) ||
      order.print_status === "cancelled") {
    return { ok: false, reason: "cancelled_or_refunded" };
  }
  if (order.payment_status !== "paid") {
    return { ok: false, reason: order.payment_status === "failed" ? "payment_failed" : "payment_not_confirmed" };
  }
  if (order.status === "Ready" || order.status === "Collected") {
    return { ok: false, reason: "order_already_ready" };
  }
  if (order.files_deleted === true) {
    return { ok: false, reason: "files_deleted" };
  }
  const files = Array.isArray(order.files) ? order.files : [];
  const hasPrintableFile = files.some(f => f && !f.deleted && f.path);
  if (!hasPrintableFile) {
    return { ok: false, reason: "no_printable_files" };
  }

  const attempts = Number(order.print_attempts ?? order.retry_count ?? 0);
  if (order.print_status !== "retry_pending" && attempts >= maxRetries) {
    return { ok: false, reason: "max_retries_reached" };
  }

  const manualRequested = Boolean(order.print_requested_at) || order.status === "Printing" || order.print_status === "retry_pending";
  if (!shop.auto_print && !manualRequested) {
    return { ok: false, reason: "auto_print_disabled" };
  }
  return { ok: true, reason: "paid_ready" };
}

async function normalizeAndDiscoverPrinters({
  inspectPrintersFn = null,
  listPrintersFn = listPrinters,
  getDefaultPrinterFn = getDefaultPrinter,
  sharedDiscoverFn = null
} = {}) {
  if (inspectPrintersFn) {
    const res = await inspectPrintersFn();
    return { printers: Array.isArray(res) ? res : [], discoveryError: "" };
  }
  if (listPrintersFn === listPrinters) {
    const res = sharedDiscoverFn
      ? await sharedDiscoverFn()
      : await discoverWindowsPrintersWithInfo({ includeVirtual: true });
    return {
      printers: Array.isArray(res?.printers) ? res.printers : [],
      discoveryError: String(res?.error || "")
    };
  }
  const rawNames = await listPrintersFn();
  let defName = "";
  try {
    defName = String((await getDefaultPrinterFn()) || "").trim();
  } catch {
    defName = "";
  }
  const printers = (Array.isArray(rawNames) ? rawNames : []).map(item => {
    if (item && typeof item === "object") {
      return {
        name: String(item.name || "").trim(),
        status: String(item.status || "Normal"),
        online: item.online !== false && !item.work_offline && !item.paused,
        work_offline: Boolean(item.work_offline),
        paused: Boolean(item.paused),
        default: typeof item.default === "boolean" ? item.default : String(item.name || "") === defName,
        virtual: Boolean(item.virtual),
        duplex_supported: typeof item.duplex_supported === "boolean" ? item.duplex_supported : null,
        driver_name: String(item.driver_name || ""),
        port_name: String(item.port_name || ""),
        spooler_available: item.spooler_available === true
      };
    }
    const name = String(item || "").trim();
    return {
      name,
      status: "Normal",
      online: Boolean(name),
      work_offline: false,
      paused: false,
      default: Boolean(defName && name === defName),
      virtual: false,
      duplex_supported: null,
      driver_name: "",
      port_name: "",
      spooler_available: false
    };
  }).filter(p => p.name);
  return { printers, discoveryError: "" };
}

async function executeOrderFileJob({
  fileItem,
  localPath,
  fileIndex,
  order,
  shop,
  isPdfMode,
  selectedPrinter,
  selectedMatch,
  resolvedPdfOutputDir,
  localPdfBaseUrl = "",
  hmacKey = null,
  pdfSubdir = "",
  tempDir,
  printerFn = null,
  withPrinterMutexFn = defaultPrinterMutex
}) {
  if (!isPdfMode && fileItem.sides === "Double" && selectedMatch?.duplex_supported === false) {
    throw new Error(
      `Double-sided printing requested for "${fileItem.name}", but printer "${selectedPrinter}" does not support automatic duplex printing.`
    );
  }
  if (isPdfMode) {
    const gen = await generateAndVerifyOutputPdf({
      localPath,
      fileItem,
      order,
      fileIndex,
      outputDir: resolvedPdfOutputDir,
      tempDir,
      localPdfBaseUrl,
      hmacKey,
      pdfSubdir
    });
    const verified = calculateVerifiedPrice(fileItem, gen.totalPages, shop?.rates || {});
    return {
      verifiedPages: gen.totalPages,
      verifiedPrice: verified.price,
      pdfMeta: {
        pdf_generated: true,
        output_pdf_name: gen.outputPdfName,
        output_pdf_path: gen.outputPdfPath,
        output_pdf_size: gen.size,
        output_pdf_url: gen.outputPdfUrl || "",
        preserved_original_pdf: gen.preservedOriginal
      }
    };
  }
  const pdfPath = await convertToPdf(localPath, fileItem);
  const { printPath, totalPages } = await preparePdfForPrinting(pdfPath, fileItem.pages, tempDir, fileIndex);
  const verified = calculateVerifiedPrice(fileItem, totalPages, shop?.rates || {});
  await withPrinterMutexFn(selectedPrinter, () => printPdf(printPath, selectedPrinter, fileItem, printerFn));
  return {
    verifiedPages: totalPages,
    verifiedPrice: verified.price,
    pdfMeta: null
  };
}

function createAgent({
  db,
  storage,
  shopId,
  maxRetries = 3,
  printerFn = null,
  listPrintersFn = listPrinters,
  getDefaultPrinterFn = getDefaultPrinter,
  inspectPrintersFn = null,
  sharedDiscoverFn = null,
  withPrinterMutexFn = defaultPrinterMutex,
  pdfOutputDir = null,
  pdfSubdir = "",
  localPdfBaseUrl = "",
  pdfServerPort = null,
  hmacKey = null
}) {
  if (!storage || typeof storage.downloadToFile !== "function" || typeof storage.removeFile !== "function") {
    throw new Error("createAgent requires a Supabase-compatible storage adapter.");
  }
  const resolvedPdfOutputDir = pdfOutputDir
    ? path.resolve(pdfOutputDir)
    : path.resolve(process.env.PDF_OUTPUT_DIR || path.join(__dirname, "saved-pdfs"));
  const resolvedHmacKey = hmacKey || (localPdfBaseUrl ? deriveLocalPdfHmacKey() : null);
  const instanceId = `agent-${os.hostname()}-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
  const computerName = os.hostname();
  const inFlight = new Set();
  const retryBackoffUntil = new Map();
  const retryTimers = new Map();
  let currentShop = null;
  let testPrintBusy = false;

  let lastDiscoveryError = "";

  async function detectAllPrinters() {
    const res = await normalizeAndDiscoverPrinters({
      inspectPrintersFn,
      listPrintersFn,
      getDefaultPrinterFn,
      sharedDiscoverFn
    });
    lastDiscoveryError = res.discoveryError || "";
    return res.printers;
  }

  async function writePrintLog(entry) {
    try {
      await db.collection("print_logs").add({
        shop_id: shopId,
        agent_instance: instanceId,
        ...entry,
        created_at: admin.firestore.FieldValue.serverTimestamp()
      });
    } catch {
      // Non-fatal audit log failure
    }
  }

  async function reportPrinters(opts = {}) {
    const shopRef = db.collection("shops").doc(shopId);
    const shopSnap = await shopRef.get();
    if (!shopSnap.exists) {
      console.error(`Shop document shops/${shopId} does not exist in Firestore. Verify SHOP_ID in print-agent/.env.`);
      return [];
    }

    const shopData = shopSnap.data() || {};
    const envVirtual = ["1", "true"].includes(String(process.env.ENABLE_VIRTUAL_PRINTERS || "").toLowerCase());
    const includeVirtual = opts.includeVirtual ?? (Boolean(shopData.include_virtual_printers) || envVirtual);

    const allDetected = await detectAllPrinters();
    const selectableEntries = allDetected.filter(p => includeVirtual || !p.virtual);
    const printers = selectableEntries.map(p => p.name);

    let defaultPrinter = "";
    try {
      const detectedDef = allDetected.find(p => p.default)?.name || "";
      defaultPrinter = listPrintersFn !== listPrinters || inspectPrintersFn
        ? String((await getDefaultPrinterFn()) || detectedDef || "").trim()
        : String(detectedDef || (await getDefaultPrinterFn()) || "").trim();
    } catch {
      defaultPrinter = allDetected.find(p => p.default)?.name || "";
    }

    let selectedPrinter = String(shopData.printer || "").trim();
    const isPdfMode = selectedPrinter === SAVE_AS_PDF_PRINTER;
    const patch = {
      shop_id: shopId,
      agent_status: "connected",
      computer_name: computerName,
      agent_version: AGENT_VERSION,
      printer_mode: isPdfMode ? "save_as_pdf" : "physical_printer",
      pdf_output_dir: resolvedPdfOutputDir,
      pdf_server_port: pdfServerPort || null,
      printers,
      available_printers: allDetected.map(p => ({
        name: p.name,
        status: p.status,
        online: Boolean(p.online),
        work_offline: Boolean(p.work_offline),
        paused: Boolean(p.paused),
        default: Boolean(p.default || (defaultPrinter && p.name === defaultPrinter)),
        virtual: Boolean(p.virtual),
        duplex_supported: p.duplex_supported,
        driver_name: p.driver_name || "",
        port_name: p.port_name || "",
        spooler_available: p.spooler_available === true,
        connection_type: p.connection_type || (p.virtual ? "Virtual" : "Local"),
        job_count: Math.max(0, Number(p.job_count || 0)),
        detected_error: p.detected_error || ""
      })),
      default_printer: defaultPrinter || null,
      last_seen: admin.firestore.FieldValue.serverTimestamp(),
      agent_last_seen: admin.firestore.FieldValue.serverTimestamp(),
      updated_at: admin.firestore.FieldValue.serverTimestamp()
    };
    if (opts.markRefreshComplete) {
      patch.printer_refresh_completed_at = admin.firestore.FieldValue.serverTimestamp();
    }

    // Only auto-select Windows default printer if no printer or Save as PDF is configured
    if (!selectedPrinter && defaultPrinter && (!allDetected.length || printers.includes(defaultPrinter))) {
      selectedPrinter = defaultPrinter;
      patch.printer = selectedPrinter;
      patch.printer_auto_selected = true;
    }

    const match = selectedPrinter && !isPdfMode ? allDetected.find(p => p.name === selectedPrinter) : null;
    const isOnline = isPdfMode ? true : Boolean(match && match.online);
    patch.selected_printer = selectedPrinter || null;
    patch.printer_status = isPdfMode
      ? "online"
      : !selectedPrinter
        ? "unknown"
        : isOnline
          ? "online"
          : (match?.paused ? "paused" : "offline");
    if (isOnline || (!selectedPrinter && allDetected.some(p => p.online))) {
      patch.printer_last_seen = admin.firestore.FieldValue.serverTimestamp();
    }

    if (isPdfMode) {
      patch.agent_error = null;
    } else if (lastDiscoveryError && !allDetected.length) {
      patch.agent_error = `Windows printer scan failed: ${lastDiscoveryError}`;
    } else if (!allDetected.length) {
      patch.agent_error = "No physical printers detected on this Windows PC. Connect a printer or select Save as PDF.";
    } else if (selectedPrinter && !isOnline) {
      patch.agent_error = `Printer offline – connect printer to continue. (${selectedPrinter}: ${match ? match.status : "not detected"})`;
    } else if (allDetected.length && !selectableEntries.length) {
      patch.agent_error = `Only virtual printers found (${allDetected.map(p => p.name).join(", ")}). Connect a physical printer or select Save as PDF.`;
    } else {
      patch.agent_error = null;
    }

    const prevStatus = currentShop?.printer_status || "";
    await shopRef.update(patch);
    currentShop = { ...shopData, ...patch };
    console.log(
      `Printers reported (${patch.printer_status}) [${computerName}]:`,
      printers.join(", ") || "none",
      defaultPrinter ? `| default: ${defaultPrinter}` : ""
    );
    if (opts.resumeQueueOnReconnect && prevStatus !== "online" && patch.printer_status === "online" && selectedPrinter) {
      checkPendingOrders().catch(e => console.error("Queue resume after reconnect failed:", e.message));
    }
    return printers;
  }

  async function acquireOrderLock(orderRef, selectedPrinter) {
    const jobId = crypto.randomUUID();
    return db.runTransaction(async tx => {
      const snap = await tx.get(orderRef);
      if (!snap.exists) return null;
      const order = snap.data();
      if (order.shop_id !== shopId) {
        return null;
      }
      if (
        order.printed === true ||
        order.print_status === "completed" ||
        order.print_status === "cancelled" ||
        order.status === "Ready" ||
        order.status === "Collected" ||
        order.files_deleted === true
      ) {
        return null;
      }
      const attempts = Number(order.print_attempts ?? order.retry_count ?? 0);
      if (order.print_status !== "retry_pending" && attempts >= maxRetries) {
        return null;
      }
      const completedJobIds = Array.isArray(order.completed_job_ids) ? order.completed_job_ids : [];
      if (order.print_job_id && completedJobIds.includes(order.print_job_id)) {
        return null;
      }

      const nowMs = Date.now();
      const lockUntilMs = order.print_lock_until?.toMillis ? order.print_lock_until.toMillis() : 0;
      if (order.print_lock_id && order.print_lock_id !== instanceId && lockUntilMs > nowMs) {
        return null;
      }

      const leaseUntil = admin.firestore.Timestamp.fromMillis(nowMs + 5 * 60 * 1000);
      tx.update(orderRef, {
        status: order.status === "Ready" || order.status === "Collected" ? order.status : "Printing",
        print_lock_id: instanceId,
        print_lock_until: leaseUntil,
        print_job_id: jobId,
        print_status: "printing",
        print_error: null,
        print_printer: selectedPrinter || null,
        print_started_at: admin.firestore.FieldValue.serverTimestamp(),
        updated_at: admin.firestore.FieldValue.serverTimestamp()
      });
      return { id: snap.id, ...order, print_job_id: jobId };
    });
  }

  async function deleteStorageFiles(files) {
    const deletedPaths = [];
    const errors = [];
    for (const f of files) {
      if (!f || !f.path || f.deleted) continue;
      try {
        await storage.removeFile(f);
        deletedPaths.push(f.path);
      } catch (err) {
        console.warn(`Failed to delete ${f.path}:`, err.message);
        errors.push(`${f.path}: ${err.message}`);
      }
    }
    return { deletedPaths, errors };
  }

  function isOrderSafeForFileDeletion(order, { requireAllFilePrinted = true } = {}) {
    if (!order || order.shop_id !== shopId) return false;
    if (order.active_print_destination || order.print_lock_id) return false;
    const printStatus = String(order.print_status || "");
    const payStatus = String(order.payment_status || "");
    const pdfStatus = String(order.pdf_status || "");
    const physicalStatus = String(order.physical_print_status || "");
    const blocked = new Set(["pending", "printing", "failed", "retry_pending", "cancelled"]);
    if (blocked.has(printStatus)) return false;
    if (payStatus === "cancelled" || payStatus === "refunded") return false;
    if (blocked.has(pdfStatus) || blocked.has(physicalStatus)) return false;

    const files = Array.isArray(order.files) ? order.files.filter(f => f && f.path && !f.deleted) : [];
    if (pdfStatus || physicalStatus) {
      if (pdfStatus && pdfStatus !== "completed") return false;
      if (physicalStatus && physicalStatus !== "completed") return false;
      if (pdfStatus !== "completed" && physicalStatus !== "completed") return false;
      if (pdfStatus === "completed" && files.some(f => f.pdf_generated !== true)) return false;
      if (physicalStatus === "completed" && files.some(f => f.printed !== true)) return false;
      return true;
    }

    if (order.printed !== true) return false;
    if (printStatus && printStatus !== "completed") return false;
    if (requireAllFilePrinted && files.some(f => f.printed !== true)) return false;
    return true;
  }

  async function finalizePrintedFilesCleanup(orderRef) {
    const snap = await orderRef.get();
    if (!snap.exists) return false;
    const order = snap.data();
    if (order.shop_id !== shopId) {
      throw new Error("Cross-shop file cleanup blocked.");
    }
    if (order.files_deleted === true) return true;
    // Never delete files before print_status is confirmed Completed and all required files/destinations succeeded
    if (!isOrderSafeForFileDeletion(order, { requireAllFilePrinted: true })) {
      return false;
    }
    const files = Array.isArray(order.files) ? order.files.map(f => ({ ...f })) : [];
    const hasUnprintedFile = files.some(f => f && f.path && !f.deleted && f.printed !== true && f.pdf_generated !== true);
    if (hasUnprintedFile) {
      return false;
    }

    const toDelete = files.filter(f => f && f.path && !f.deleted);
    if (!toDelete.length) {
      await orderRef.update({
        files_deleted: true,
        file_deleted_at: admin.firestore.FieldValue.serverTimestamp(),
        file_deleted_reason: "printed",
        file_delete_error: null,
        updated_at: admin.firestore.FieldValue.serverTimestamp()
      });
      return true;
    }

    const { deletedPaths, errors } = await deleteStorageFiles(toDelete);
    const deletedSet = new Set(deletedPaths);
    const nextFiles = files.map(f =>
      f && f.path && deletedSet.has(f.path)
        ? { ...f, path: "", deleted: true }
        : f
    );

    if (errors.length === 0) {
      await orderRef.update({
        files: nextFiles,
        files_deleted: true,
        file_deleted_at: admin.firestore.FieldValue.serverTimestamp(),
        file_deleted_reason: "printed",
        file_delete_error: null,
        updated_at: admin.firestore.FieldValue.serverTimestamp()
      });
      return true;
    }

    const errMsg = errors.join("; ").slice(0, 400);
    await orderRef.update({
      files: nextFiles,
      files_deleted: false,
      file_deleted_reason: "cleanup_pending",
      file_delete_error: errMsg,
      updated_at: admin.firestore.FieldValue.serverTimestamp()
    });
    await writePrintLog({
      order_id: orderRef.id,
      job_id: order.print_job_id || null,
      printer: currentShop?.printer || null,
      status: "cleanup_failed",
      error: errMsg
    });
    return false;
  }

  async function retryPendingDeletions() {
    const snap = await db.collection("orders")
      .where("shop_id", "==", shopId)
      .where("files_deleted", "==", false)
      .get();

    for (const doc of snap.docs) {
      const d = doc.data();
      if (d.printed === true && d.file_deleted_reason === "cleanup_pending") {
        await finalizePrintedFilesCleanup(doc.ref).catch(err => {
          console.warn(`Cleanup retry failed for ${doc.id}:`, err.message);
        });
      }
    }
  }

  async function processOrder(orderId, requestedDestination = null, requestedPrinter = null) {
    const destination = requestedDestination === "pdf" || requestedDestination === "physical"
      ? requestedDestination
      : null;
    if (inFlight.has(orderId)) return false;

    inFlight.add(orderId);
    const orderRef = db.collection("orders").doc(orderId);
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fp-"));

    try {
      const shopSnap = await db.collection("shops").doc(shopId).get();
      if (!shopSnap.exists) return false;
      currentShop = shopSnap.data();

      const orderSnap = await orderRef.get();
      if (!orderSnap.exists) return false;
      const preCheck = orderSnap.data();
      if (preCheck.shop_id !== shopId) {
        return false;
      }

      const eligibility = isOrderEligibleForPrint(preCheck, currentShop, maxRetries);
      if (!eligibility.ok) {
        if (
          eligibility.reason !== "already_printed" &&
          eligibility.reason !== "auto_print_disabled" &&
          eligibility.reason !== "no_printer_selected"
        ) {
          console.log(`${orderId}: skipped (${eligibility.reason})`);
        }
        return false;
      }

      // Clear local backoff immediately if owner triggered a manual retry reset
      if (preCheck.print_status === "retry_pending" || ((preCheck.retry_count || 0) === 0 && !preCheck.print_error)) {
        retryBackoffUntil.delete(orderId);
      }
      const waitUntil = retryBackoffUntil.get(orderId) || 0;
      if (Date.now() < waitUntil) return false;

      const selectedPrinter = String(currentShop.printer || "").trim();
      const isPdfMode = selectedPrinter === SAVE_AS_PDF_PRINTER;

      // Check printer availability BEFORE locking/transitioning order to Printing (physical printer mode only)
      let selectedMatch = null;
      if (!isPdfMode) {
        const includeVirtual = Boolean(currentShop.include_virtual_printers) ||
          ["1", "true"].includes(String(process.env.ENABLE_VIRTUAL_PRINTERS || "").toLowerCase());
        const allDetected = await detectAllPrinters();
        const selectablePrinters = allDetected.filter(p => includeVirtual || !p.virtual).map(p => p.name);
        selectedMatch = allDetected.find(p => p.name === selectedPrinter) || null;
        const printerOnline = Boolean(selectedMatch && selectedMatch.online);
        if (!printerOnline) {
          const reasonDetail = selectedMatch
            ? `status: ${selectedMatch.status}${selectedMatch.work_offline ? " (Work Offline)" : ""}`
            : `available: ${allDetected.map(p => p.name).join(", ") || "none"}`;
          const offlineMsg = `Printer offline – connect printer to continue. Selected printer "${selectedPrinter}" is offline or not installed (${reasonDetail}).`;
          await db.collection("shops").doc(shopId).update({
            shop_id: shopId,
            agent_status: "connected",
            computer_name: computerName,
            agent_version: AGENT_VERSION,
            printers: selectablePrinters,
            selected_printer: selectedPrinter || null,
            printer_status: selectedMatch?.paused ? "paused" : "offline",
            agent_error: offlineMsg,
            last_seen: admin.firestore.FieldValue.serverTimestamp(),
            agent_last_seen: admin.firestore.FieldValue.serverTimestamp(),
            updated_at: admin.firestore.FieldValue.serverTimestamp()
          });
          // Keep order pending (do not burn retry attempts when printer is offline)
          if (preCheck.print_error !== offlineMsg || preCheck.print_status === "printing") {
            await orderRef.update({
              print_status: "pending",
              print_error: offlineMsg,
              print_lock_id: null,
              print_lock_until: null,
              updated_at: admin.firestore.FieldValue.serverTimestamp()
            });
          }
          console.warn(`${orderId}: ${offlineMsg}`);
          return false;
        }
      }

      const order = await acquireOrderLock(orderRef, selectedPrinter);
      if (!order) return false;

      await writePrintLog({
        order_id: orderId,
        job_id: order.print_job_id,
        printer: selectedPrinter,
        mode: isPdfMode ? "save_as_pdf" : "physical_printer",
        status: "printing"
      });

      console.log(
        isPdfMode
          ? `Generating PDF for order ${order.token} (${order.id}) into "${resolvedPdfOutputDir}" [job ${order.print_job_id}]`
          : `Printing order ${order.token} (${order.id}) on "${selectedPrinter}" [job ${order.print_job_id}]`
      );
      const files = Array.isArray(order.files) ? order.files.map(f => ({ ...f })) : [];
      let verifiedTotal = 0;
      let printedAnyOrDone = false;

      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        if (f.printed || f.deleted || !f.path) {
          verifiedTotal += Number(f.verified_price ?? f.price ?? 0);
          if (f.printed) printedAnyOrDone = true;
          continue;
        }

        const safeName = path.basename(f.path);
        const localPath = path.join(tempDir, `${i}-${safeName}`);
        await storage.downloadToFile(f, localPath);

        const jobRes = await executeOrderFileJob({
          fileItem: f,
          localPath,
          fileIndex: i,
          order,
          shop: currentShop,
          isPdfMode,
          selectedPrinter,
          selectedMatch,
          resolvedPdfOutputDir,
          localPdfBaseUrl,
          hmacKey: resolvedHmacKey,
          pdfSubdir,
          tempDir,
          printerFn,
          withPrinterMutexFn
        });
        verifiedTotal += jobRes.verifiedPrice;
        f.verified_pages = jobRes.verifiedPages;
        f.verified_price = jobRes.verifiedPrice;
        if (jobRes.pdfMeta) {
          f.pdf_generated = jobRes.pdfMeta.pdf_generated;
          f.output_pdf_name = jobRes.pdfMeta.output_pdf_name;
          f.output_pdf_path = jobRes.pdfMeta.output_pdf_path;
          f.output_pdf_size = jobRes.pdfMeta.output_pdf_size;
          if (jobRes.pdfMeta.output_pdf_url) f.output_pdf_url = jobRes.pdfMeta.output_pdf_url;
          f.preserved_original_pdf = jobRes.pdfMeta.preserved_original_pdf;
        }

        printedAnyOrDone = true;

        // Mark per-file print completion so retries never duplicate work;
        // actual Supabase file deletion runs strictly AFTER full order completion.
        f.printed = true;
        f.print_job_id = order.print_job_id;

        await orderRef.update({
          files,
          updated_at: admin.firestore.FieldValue.serverTimestamp()
        });
      }

      if (!printedAnyOrDone) {
        throw new Error("Order contains no printable files.");
      }

      verifiedTotal = round2(verifiedTotal);
      const priceMismatch = verifiedTotal > Number(order.total || 0) + 0.5;

      // Step 1: Confirm job Completed in Firestore first
      const completedPatch = {
        status: order.status === "Ready" || order.status === "Collected" ? order.status : "Printing",
        print_status: "completed",
        print_mode: isPdfMode ? "save_as_pdf" : "physical_printer",
        pdf_generated: isPdfMode,
        pdf_output_dir: isPdfMode ? resolvedPdfOutputDir : null,
        printed: true,
        files,
        verified_total: verifiedTotal,
        price_mismatch: priceMismatch,
        print_error: null,
        print_lock_id: null,
        print_lock_until: null,
        completed_job_ids: admin.firestore.FieldValue.arrayUnion(order.print_job_id),
        print_completed_at: admin.firestore.FieldValue.serverTimestamp(),
        printed_at: admin.firestore.FieldValue.serverTimestamp(),
        updated_at: admin.firestore.FieldValue.serverTimestamp()
      };
      if (isPdfMode) {
        completedPatch.pdf_generated_at = admin.firestore.FieldValue.serverTimestamp();
      }
      await orderRef.update(completedPatch);

      await writePrintLog({
        order_id: orderId,
        job_id: order.print_job_id,
        printer: selectedPrinter,
        mode: isPdfMode ? "save_as_pdf" : "physical_printer",
        status: "completed",
        verified_total: verifiedTotal
      });

      // Step 2: Only after Completed is confirmed, delete files immediately from Supabase Storage
      const cleaned = await finalizePrintedFilesCleanup(orderRef);

      retryBackoffUntil.delete(orderId);
      console.log(
        cleaned
          ? `Order ${order.token} printed & customer files deleted`
          : `Order ${order.token} printed (storage cleanup queued for retry)`
      );
      return true;
    } catch (err) {
      console.error(`Order ${orderId} print failed:`, err.message);
      try {
        const snap = await orderRef.get();
        if (snap.exists) {
          const cur = snap.data();
          const prevAttempts = Number(cur.print_attempts ?? cur.retry_count ?? 0);
          const nextRetries = prevAttempts + 1;
          const backoffMs = Math.min(180000, 15000 * Math.pow(2, nextRetries - 1));
          retryBackoffUntil.set(orderId, Date.now() + backoffMs);

          const errorText = nextRetries >= maxRetries
            ? `Printing failed after ${nextRetries} attempts: ${err.message}`
            : `Failed (attempt ${nextRetries}/${maxRetries}): ${err.message}`;

          await orderRef.update({
            print_status: "failed",
            retry_count: nextRetries,
            print_attempts: nextRetries,
            print_error: errorText,
            last_print_attempt_at: admin.firestore.FieldValue.serverTimestamp(),
            print_lock_id: null,
            print_lock_until: null,
            updated_at: admin.firestore.FieldValue.serverTimestamp()
          });

          await writePrintLog({
            order_id: orderId,
            job_id: cur.print_job_id || null,
            printer: currentShop?.printer || null,
            status: "failed",
            attempt: nextRetries,
            error: err.message
          });

          if (nextRetries < maxRetries) {
            if (retryTimers.has(orderId)) clearTimeout(retryTimers.get(orderId));
            const timer = setTimeout(async () => {
              retryTimers.delete(orderId);
              try {
                const s = await orderRef.get();
                if (!s.exists) return;
                const d = s.data();
                if (d.print_status === "failed" && !d.printed && !d.files_deleted && Number(d.print_attempts ?? d.retry_count ?? 0) < maxRetries) {
                  await orderRef.update({
                    print_status: "retry_pending",
                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                  });
                }
              } catch {
                // Next poll will recover if eligible
              }
            }, backoffMs);
            if (typeof timer.unref === "function") timer.unref();
            retryTimers.set(orderId, timer);
          }
        }
      } catch (updateErr) {
        console.error("Failed updating retry status:", updateErr.message);
      }
      return false;
    } finally {
      inFlight.delete(orderId);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  async function checkPendingOrders() {
    const snap = await db.collection("orders")
      .where("shop_id", "==", shopId)
      .where("printed", "==", false)
      .orderBy("created_at", "asc")
      .get();

    for (const doc of snap.docs) {
      const data = doc.data();
      // Recover stale printing jobs left behind after agent or OS restart
      if (data.print_status === "printing") {
        const lockUntilMs = data.print_lock_until?.toMillis ? data.print_lock_until.toMillis() : 0;
        if (lockUntilMs <= Date.now()) {
          await doc.ref.update({
            print_status: "retry_pending",
            print_lock_id: null,
            print_lock_until: null,
            updated_at: admin.firestore.FieldValue.serverTimestamp()
          });
        }
      }
      // Transition expired-backoff failed orders (< maxRetries) to retry_pending
      if (data.print_status === "failed") {
        const attempts = Number(data.print_attempts ?? data.retry_count ?? 0);
        const waitUntil = retryBackoffUntil.get(doc.id) || 0;
        if (attempts < maxRetries && Date.now() >= waitUntil) {
          await doc.ref.update({
            print_status: "retry_pending",
            updated_at: admin.firestore.FieldValue.serverTimestamp()
          });
        }
      }
      await processOrder(doc.id);
    }

    await retryPendingDeletions();
  }

  async function cleanupExpiredFiles(maxAgeMs = 24 * 3600 * 1000) {
    const cutoff = admin.firestore.Timestamp.fromMillis(Date.now() - maxAgeMs);
    const snap = await db.collection("orders")
      .where("shop_id", "==", shopId)
      .where("files_deleted", "==", false)
      .where("created_at", "<", cutoff)
      .get();

    for (const doc of snap.docs) {
      const order = doc.data();
      // Strictly never delete files when a job is pending, printing, failed, cancelled, or awaiting retry
      if (!isOrderSafeForFileDeletion(order, { requireAllFilePrinted: false })) {
        continue;
      }
      const files = Array.isArray(order.files) ? order.files : [];
      const { deletedPaths, errors } = await deleteStorageFiles(files);
      const deletedSet = new Set(deletedPaths);
      const updatedFiles = files.map(f =>
        f && f.path && deletedSet.has(f.path) ? { ...f, path: "", deleted: true } : f
      );
      const allDeleted = errors.length === 0;
      const patch = {
        files: updatedFiles,
        files_deleted: allDeleted,
        file_deleted_reason: allDeleted ? "printed" : "cleanup_pending",
        file_delete_error: allDeleted ? null : errors.join("; ").slice(0, 400),
        updated_at: admin.firestore.FieldValue.serverTimestamp()
      };
      if (allDeleted) {
        patch.file_deleted_at = admin.firestore.FieldValue.serverTimestamp();
      }
      await doc.ref.update(patch);
      console.log(`Completed-order files purged for order ${order.token} (${doc.id})`);
    }
  }

  async function runTestPrint(requestedPrinter = null) {
    if (testPrintBusy) {
      return { ok: false, error: "A test print is already running." };
    }
    testPrintBusy = true;
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fp-testprint-"));
    const shopRef = db.collection("shops").doc(shopId);
    try {
      const shopSnap = await shopRef.get();
      if (!shopSnap.exists) {
        return { ok: false, error: "Shop document not found." };
      }
      const shopData = shopSnap.data() || {};
      const targetPrinter = String(requestedPrinter || shopData.printer || "").trim();
      if (targetPrinter === SAVE_AS_PDF_PRINTER) {
        const msg = "Test Print is for physical printers only — switch from Save as PDF to a physical printer first.";
        await shopRef.update({
          test_print_status: "failed",
          test_print_printer: targetPrinter,
          test_print_error: msg,
          test_print_completed_at: admin.firestore.FieldValue.serverTimestamp(),
          updated_at: admin.firestore.FieldValue.serverTimestamp()
        });
        return { ok: false, error: msg };
      }
      if (!targetPrinter) {
        const msg = "No printer selected in Print Settings.";
        await shopRef.update({
          test_print_status: "failed",
          test_print_printer: null,
          test_print_error: msg,
          test_print_completed_at: admin.firestore.FieldValue.serverTimestamp(),
          updated_at: admin.firestore.FieldValue.serverTimestamp()
        });
        return { ok: false, error: msg };
      }

      const allDetected = await detectAllPrinters();
      const match = allDetected.find(p => p.name === targetPrinter) || null;
      if (!match || !match.online) {
        const msg = `Printer offline – connect printer to continue. (${targetPrinter}: ${match ? match.status : "not detected"})`;
        await shopRef.update({
          printer_status: match?.paused ? "paused" : "offline",
          test_print_status: "failed",
          test_print_printer: targetPrinter,
          test_print_error: msg,
          test_print_completed_at: admin.firestore.FieldValue.serverTimestamp(),
          updated_at: admin.firestore.FieldValue.serverTimestamp()
        });
        return { ok: false, error: msg };
      }

      const pdfBytes = await buildTestPagePdf(shopData, targetPrinter);
      const testPdfPath = path.join(tempDir, "fastprint-test-page.pdf");
      fs.writeFileSync(testPdfPath, pdfBytes);

      await withPrinterMutexFn(targetPrinter, () =>
        printPdf(testPdfPath, targetPrinter, {
          copies: 1,
          paper: "A4",
          orientation: "Portrait",
          color: "B&W",
          sides: "Single"
        }, printerFn)
      );

      await shopRef.update({
        printer_status: "online",
        printer_last_seen: admin.firestore.FieldValue.serverTimestamp(),
        last_seen: admin.firestore.FieldValue.serverTimestamp(),
        agent_last_seen: admin.firestore.FieldValue.serverTimestamp(),
        test_print_status: "completed",
        test_print_printer: targetPrinter,
        test_print_error: null,
        test_print_completed_at: admin.firestore.FieldValue.serverTimestamp(),
        updated_at: admin.firestore.FieldValue.serverTimestamp()
      });
      await writePrintLog({
        order_id: null,
        job_id: `test-${crypto.randomUUID()}`,
        printer: targetPrinter,
        status: "test_print_completed"
      });
      console.log(`Test print completed on "${targetPrinter}"`);
      return { ok: true, printer: targetPrinter };
    } catch (err) {
      const msg = err?.message || "Test print failed.";
      console.error("Test print failed:", msg);
      try {
        await shopRef.update({
          test_print_status: "failed",
          test_print_error: msg,
          test_print_completed_at: admin.firestore.FieldValue.serverTimestamp(),
          updated_at: admin.firestore.FieldValue.serverTimestamp()
        });
      } catch {
        // Ignore secondary write error
      }
      return { ok: false, error: msg };
    } finally {
      testPrintBusy = false;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  function stopTimers() {
    for (const t of retryTimers.values()) clearTimeout(t);
    retryTimers.clear();
  }

  return {
    instanceId,
    reportPrinters,
    runTestPrint,
    processOrder,
    checkPendingOrders,
    finalizePrintedFilesCleanup,
    retryPendingDeletions,
    cleanupExpiredFiles,
    stopTimers
  };
}

async function validateConfiguredShopsExist(db, shopIds) {
  const validated = [];
  for (const sid of shopIds) {
    const snap = await db.collection("shops").doc(sid).get();
    if (!snap.exists) {
      throw new Error(`Configured SHOP_ID "${sid}" was not found in Firestore shops collection.`);
    }
    const data = snap.data() || {};
    validated.push({ id: sid, shop_name: String(data.shop_name || sid), printer: String(data.printer || "") });
  }
  return validated;
}

function attachShopRunner({
  db,
  storage,
  shopId,
  maxRetries,
  pollFallbackMs,
  printerReportMs,
  pdfOutputDir,
  pdfSubdir,
  localPdfBaseUrl,
  pdfServerPort,
  hmacKey,
  sharedDiscoverFn,
  withPrinterMutexFn,
  startedAtMs
}) {
  const agent = createAgent({
    db,
    storage,
    shopId,
    maxRetries,
    sharedDiscoverFn,
    withPrinterMutexFn,
    pdfOutputDir,
    pdfSubdir,
    localPdfBaseUrl,
    pdfServerPort,
    hmacKey
  });

  const toMillisSafe = v => (v && typeof v.toMillis === "function" ? v.toMillis() : 0);
  let unsubOrders = null;
  let unsubShop = null;
  let reconnectTimer = null;
  let stopped = false;
  let lastShopConfigSig = "";
  let lastHandledRefreshMs = 0;
  let lastHandledTestPrintMs = 0;
  let printerTimer = null;
  let pollTimer = null;
  let cleanupTimer = null;

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      attachListeners();
      agent.reportPrinters().catch(() => {});
      agent.checkPendingOrders().catch(() => {});
    }, 5000);
    if (typeof reconnectTimer.unref === "function") reconnectTimer.unref();
  }

  function attachListeners() {
    if (stopped) return;
    if (unsubOrders) { try { unsubOrders(); } catch {} unsubOrders = null; }
    if (unsubShop) { try { unsubShop(); } catch {} unsubShop = null; }

    unsubOrders = db.collection("orders")
      .where("shop_id", "==", shopId)
      .where("printed", "==", false)
      .orderBy("created_at", "asc")
      .onSnapshot(
        async snap => {
          for (const doc of snap.docs) {
            await agent.processOrder(doc.id);
          }
        },
        err => {
          console.error(`[${shopId}] Order listener disconnected, reconnecting in 5s:`, err.message);
          scheduleReconnect();
        }
      );

    unsubShop = db.collection("shops").doc(shopId).onSnapshot(
      async snap => {
        if (!snap.exists) return;
        const d = snap.data() || {};

        const refreshReqMs = toMillisSafe(d.printer_refresh_requested_at);
        const refreshDoneMs = toMillisSafe(d.printer_refresh_completed_at);
        if (refreshReqMs > refreshDoneMs && refreshReqMs !== lastHandledRefreshMs) {
          lastHandledRefreshMs = refreshReqMs;
          await agent.reportPrinters({ markRefreshComplete: true }).catch(e => {
            console.error(`[${shopId}] Manual printer refresh failed:`, e.message);
          });
        }

        const testReqMs = toMillisSafe(d.test_print_requested_at);
        const testDoneMs = toMillisSafe(d.test_print_completed_at);
        if (testReqMs > testDoneMs && testReqMs >= startedAtMs - 60000 && testReqMs !== lastHandledTestPrintMs) {
          lastHandledTestPrintMs = testReqMs;
          await agent.runTestPrint(d.printer).catch(e => {
            console.error(`[${shopId}] Test print error:`, e.message);
          });
        }

        const sig = JSON.stringify([
          d.printer || "",
          Boolean(d.auto_print),
          Boolean(d.allow_cash_auto_print),
          Boolean(d.include_virtual_printers),
          d.account_status || "",
          d.plan_active !== false
        ]);
        if (sig === lastShopConfigSig) return;
        const prevSig = lastShopConfigSig;
        lastShopConfigSig = sig;
        let shouldReReport = false;
        if (prevSig) {
          try {
            const prevArr = JSON.parse(prevSig);
            shouldReReport = prevArr[0] !== (d.printer || "") || prevArr[3] !== Boolean(d.include_virtual_printers);
          } catch {
            shouldReReport = true;
          }
        }
        if (shouldReReport) {
          await agent.reportPrinters().catch(() => {});
        }
        if (d.printer) {
          await agent.checkPendingOrders().catch(() => {});
        }
      },
      err => {
        console.error(`[${shopId}] Shop listener disconnected, reconnecting in 5s:`, err.message);
        scheduleReconnect();
      }
    );
  }

  return {
    shopId,
    agent,
    async start() {
      await agent.reportPrinters().catch(err => {
        const msg = String(err?.message || err);
        if (/UNAUTHENTICATED|Invalid JWT Signature|invalid_grant/i.test(msg)) {
          throw err;
        }
        console.warn(`[${shopId}] Initial printer report skipped (will retry):`, msg);
      });
      await agent.cleanupExpiredFiles().catch(err => console.warn(`[${shopId}] Initial cleanup skipped:`, err.message));
      await agent.checkPendingOrders().catch(err => console.warn(`[${shopId}] Initial pending check skipped (will retry):`, err.message));

      attachListeners();
      printerTimer = setInterval(
        () => agent.reportPrinters({ resumeQueueOnReconnect: true }).catch(e => console.error(`[${shopId}] Printer report error:`, e.message)),
        printerReportMs
      );
      pollTimer = setInterval(() => agent.checkPendingOrders().catch(e => console.error(`[${shopId}] Poll error:`, e.message)), pollFallbackMs);
      cleanupTimer = setInterval(() => agent.cleanupExpiredFiles().catch(e => console.error(`[${shopId}] Cleanup error:`, e.message)), 15 * 60 * 1000);
    },
    stop() {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (unsubOrders) unsubOrders();
      if (unsubShop) unsubShop();
      agent.stopTimers();
      if (printerTimer) clearInterval(printerTimer);
      if (pollTimer) clearInterval(pollTimer);
      if (cleanupTimer) clearInterval(cleanupTimer);
    }
  };
}

function resolveDeviceCredPath(explicitPath = null, baseDir = __dirname, env = process.env) {
  const fromEnv = env && typeof env.AGENT_DEVICE_CREDENTIALS === "string" ? env.AGENT_DEVICE_CREDENTIALS.trim() : "";
  return path.resolve(explicitPath || fromEnv || path.join(baseDir || __dirname, ".device.json"));
}

function inspectDeviceCredentialsFile(credPath) {
  if (!credPath || !fs.existsSync(credPath)) {
    return { exists: false, valid: false, creds: null, error: "" };
  }
  try {
    const raw = fs.readFileSync(credPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.deviceId || !parsed.deviceSecret || !parsed.shopId) {
      return { exists: true, valid: false, creds: null, error: "Missing deviceId, deviceSecret, or shopId in .device.json." };
    }
    const creds = {
      gatewayUrl: String(parsed.gatewayUrl || DEFAULT_AGENT_GATEWAY_URL).replace(/\/+$/, ""),
      shopId: String(parsed.shopId).trim(),
      shopName: String(parsed.shopName || "FastPrint Shop"),
      deviceId: String(parsed.deviceId).trim(),
      deviceSecret: String(parsed.deviceSecret).trim(),
      accessToken: String(parsed.accessToken || "").trim(),
      expiresAt: parsed.expiresAt || null,
      pairedAt: parsed.pairedAt || null
    };
    return { exists: true, valid: true, creds, error: "" };
  } catch (err) {
    return { exists: true, valid: false, creds: null, error: err?.message || "Invalid JSON in .device.json." };
  }
}

function loadDeviceCredentials(credPath = resolveDeviceCredPath()) {
  return inspectDeviceCredentialsFile(credPath).creds;
}

function saveDeviceCredentials(creds, credPath = resolveDeviceCredPath()) {
  if (!credPath) return;
  const dir = path.dirname(credPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const safe = {
    gatewayUrl: String(creds.gatewayUrl || DEFAULT_AGENT_GATEWAY_URL).replace(/\/+$/, ""),
    shopId: String(creds.shopId || "").trim(),
    shopName: String(creds.shopName || "FastPrint Shop"),
    deviceId: String(creds.deviceId || "").trim(),
    deviceSecret: String(creds.deviceSecret || "").trim(),
    accessToken: String(creds.accessToken || "").trim(),
    expiresAt: creds.expiresAt || null,
    pairedAt: creds.pairedAt || new Date().toISOString()
  };
  const tmpPath = `${credPath}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(safe, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, credPath);
}

function resolveAgentStateFiles(credPath = null, baseDir = __dirname) {
  const dir = credPath ? path.dirname(path.resolve(credPath)) : path.resolve(baseDir || __dirname);
  return {
    stateDir: dir,
    lockPath: path.join(dir, ".agent.pid.json"),
    statusPath: path.join(dir, ".agent-status.json")
  };
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function stopPidGracefully(pid, timeoutMs = 2500) {
  const num = Number(pid);
  if (!isPidAlive(num) || num === process.pid) return true;
  try {
    process.kill(num, "SIGTERM");
  } catch {
    try {
      process.kill(num);
    } catch {
      return !isPidAlive(num);
    }
  }
  const deadline = Date.now() + Math.max(500, timeoutMs);
  while (Date.now() < deadline) {
    if (!isPidAlive(num)) return true;
    await new Promise(r => setTimeout(r, 150));
  }
  try {
    process.kill(num, "SIGKILL");
  } catch {}
  await new Promise(r => setTimeout(r, 200));
  return !isPidAlive(num);
}

async function acquireAgentProcessLock({ lockPath, replaceExisting = false, meta = {} } = {}) {
  const resolved = path.resolve(lockPath || path.join(__dirname, ".agent.pid.json"));
  const dir = path.dirname(resolved);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  if (fs.existsSync(resolved)) {
    let existing = null;
    try {
      existing = JSON.parse(fs.readFileSync(resolved, "utf8"));
    } catch {
      existing = null;
    }
    const existingPid = Number(existing?.pid);
    if (existingPid && existingPid !== process.pid && isPidAlive(existingPid)) {
      if (!replaceExisting) {
        return {
          acquired: false,
          existingPid,
          existingMeta: existing
        };
      }
      await stopPidGracefully(existingPid, 3000);
    }
    try { fs.unlinkSync(resolved); } catch {}
  }

  const record = {
    pid: process.pid,
    hostname: os.hostname(),
    version: AGENT_VERSION,
    startedAt: new Date().toISOString(),
    ...meta
  };
  const tmpPath = `${resolved}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(record, null, 2), { encoding: "utf8" });
  fs.renameSync(tmpPath, resolved);
  return { acquired: true, lockPath: resolved, record };
}

function releaseAgentProcessLock(lockPath) {
  if (!lockPath) return;
  try {
    if (!fs.existsSync(lockPath)) return;
    const raw = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (Number(raw?.pid) === process.pid) {
      fs.unlinkSync(lockPath);
    }
  } catch {}
}

function writeAgentRuntimeStatus(statusPath, patch = {}) {
  if (!statusPath) return;
  try {
    const dir = path.dirname(statusPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    let prev = {};
    if (fs.existsSync(statusPath)) {
      try { prev = JSON.parse(fs.readFileSync(statusPath, "utf8")) || {}; } catch { prev = {}; }
    }
    const next = {
      ...prev,
      ...patch,
      pid: patch.pid !== undefined ? patch.pid : process.pid,
      computerName: os.hostname(),
      agentVersion: AGENT_VERSION,
      updatedAt: new Date().toISOString()
    };
    const tmpPath = `${statusPath}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2), { encoding: "utf8" });
    fs.renameSync(tmpPath, statusPath);
  } catch {}
}

function readAgentRuntimeStatus({ lockPath, statusPath }) {
  let lock = null;
  if (lockPath && fs.existsSync(lockPath)) {
    try { lock = JSON.parse(fs.readFileSync(lockPath, "utf8")); } catch { lock = null; }
  }
  const running = Boolean(lock?.pid && isPidAlive(lock.pid));
  let status = null;
  if (statusPath && fs.existsSync(statusPath)) {
    try { status = JSON.parse(fs.readFileSync(statusPath, "utf8")); } catch { status = null; }
  }
  return {
    running,
    pid: running ? Number(lock.pid) : null,
    lock,
    status: status || {
      state: running ? "connecting" : "stopped",
      agentVersion: AGENT_VERSION,
      computerName: os.hostname()
    }
  };
}

function loadRuntimeEnvFiles({
  argv = process.argv.slice(2),
  baseDir = __dirname,
  credPath = null,
  env = process.env,
  dotenvLib = null
} = {}) {
  const dotenv = dotenvLib || require("dotenv");
  const cli = parseAgentCliArgs(argv);
  const resolvedCredPath = resolveDeviceCredPath(credPath, baseDir, env);
  const localEnvPath = path.resolve(baseDir, ".env");
  const parentEnvPath = path.resolve(baseDir, "..", ".env");

  if (fs.existsSync(localEnvPath)) {
    dotenv.config({ path: localEnvPath, processEnv: env });
  }

  // Re-evaluate after local .env in case AGENT_DEVICE_CREDENTIALS was set locally
  const effectiveCredPath = resolveDeviceCredPath(credPath, baseDir, env);
  const hasPairedDevice = Boolean(loadDeviceCredentials(effectiveCredPath));

  // Only load parent ../.env when explicitly running Direct Admin Mode or when unpaired and not pairing.
  // Never allow an unrelated parent .env to pollute or override a paired SaaS device.
  const shouldLoadParentEnv = Boolean(cli.adminMode) || (!cli.hasPairFlag && !hasPairedDevice);
  const loadedFiles = fs.existsSync(localEnvPath) ? [localEnvPath] : [];
  if (shouldLoadParentEnv && fs.existsSync(parentEnvPath)) {
    dotenv.config({ path: parentEnvPath, processEnv: env });
    loadedFiles.push(parentEnvPath);
  }
  return {
    cli,
    credPath: effectiveCredPath,
    hasPairedDevice,
    loadedParentEnv: shouldLoadParentEnv && fs.existsSync(parentEnvPath),
    loadedFiles
  };
}

async function downloadSignedUrlToFile(signedUrl, localPath, fetchImpl = globalThis.fetch) {
  if (!signedUrl) throw new Error("Missing signed download URL from gateway.");
  const doFetch = fetchImpl || globalThis.fetch;
  const res = await doFetch(signedUrl);
  if (!res.ok) {
    throw new Error(`Signed URL download failed: HTTP ${res.status}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) {
    throw new Error("Downloaded empty file from signed URL.");
  }
  fs.writeFileSync(localPath, buf);
  return localPath;
}

function parseAgentCliArgs(argv = process.argv.slice(2)) {
  const out = {
    pairCode: "",
    hasPairFlag: false,
    pairOnly: false,
    adminMode: false,
    gatewayUrl: "",
    deviceName: "",
    inspectPrintersJson: false,
    includeVirtual: true,
    testPrint: false,
    printerName: "",
    doctorJson: false,
    statusJson: false,
    stopAgent: false,
    replaceExisting: false,
    jsonOutput: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] || "");
    if (arg === "--pair" || arg === "-p") {
      out.hasPairFlag = true;
      out.pairCode = String(argv[i + 1] || "").trim();
      i += 1;
    } else if (arg.startsWith("--pair=")) {
      out.hasPairFlag = true;
      out.pairCode = arg.slice(7).trim();
    } else if (arg === "--pair-only") {
      out.pairOnly = true;
    } else if (arg === "--admin" || (process.platform === "win32" && /^\/admin$/i.test(arg))) {
      out.adminMode = true;
    } else if (arg === "--gateway" && argv[i + 1]) {
      out.gatewayUrl = String(argv[i + 1]).trim();
      i += 1;
    } else if (arg.startsWith("--gateway=")) {
      out.gatewayUrl = arg.slice(10).trim();
    } else if (arg === "--name" && argv[i + 1]) {
      out.deviceName = String(argv[i + 1]).trim();
      i += 1;
    } else if (arg.startsWith("--name=")) {
      out.deviceName = arg.slice(7).trim();
    } else if (arg === "--inspect-printers-json") {
      out.inspectPrintersJson = true;
    } else if (arg === "--exclude-virtual") {
      out.includeVirtual = false;
    } else if (arg === "--include-virtual") {
      out.includeVirtual = true;
    } else if (arg === "--test-print") {
      out.testPrint = true;
      if (argv[i + 1] && !String(argv[i + 1]).startsWith("-")) {
        out.printerName = String(argv[i + 1]).trim();
        i += 1;
      }
    } else if (arg.startsWith("--test-print=")) {
      out.testPrint = true;
      out.printerName = arg.slice(13).trim();
    } else if (arg === "--printer" && argv[i + 1]) {
      out.printerName = String(argv[i + 1]).trim();
      i += 1;
    } else if (arg.startsWith("--printer=")) {
      out.printerName = arg.slice(10).trim();
    } else if (arg === "--doctor-json") {
      out.doctorJson = true;
      out.jsonOutput = true;
    } else if (arg === "--status-json") {
      out.statusJson = true;
      out.jsonOutput = true;
    } else if (arg === "--stop") {
      out.stopAgent = true;
    } else if (arg === "--replace") {
      out.replaceExisting = true;
    } else if (arg === "--json") {
      out.jsonOutput = true;
    }
  }
  return out;
}

function hasCompleteAdminEnv(env = process.env, baseDir = __dirname) {
  const { shopIds } = parseConfiguredShopIds(env);
  if (!shopIds.length) return false;
  const supaKey = String(env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  const explicitSa = String(env.GOOGLE_APPLICATION_CREDENTIALS || env.FIREBASE_SERVICE_ACCOUNT_PATH || "").trim();
  const saCandidates = explicitSa
    ? [path.resolve(baseDir, explicitSa), path.resolve(explicitSa)]
    : [
        path.resolve(baseDir, "..", "secrets", "service-account.json"),
        path.resolve(baseDir, "secrets", "service-account.json"),
        path.resolve(baseDir, "service-account.json")
      ];
  const hasSa = Boolean(env.FIREBASE_SERVICE_ACCOUNT_JSON) || saCandidates.some(p => fs.existsSync(p));
  return Boolean(supaKey && hasSa);
}

function resolveStartupMode({ argv = [], env = process.env, credPath = null, baseDir = __dirname } = {}) {
  const cli = parseAgentCliArgs(argv);
  if (cli.hasPairFlag) {
    return { mode: "pair", cli };
  }
  const { shopIds, invalid } = parseConfiguredShopIds(env);
  if (cli.adminMode) {
    return { mode: "admin", explicitAdmin: true, cli, shopIds, invalid };
  }
  const resolvedCredPath = resolveDeviceCredPath(credPath, baseDir, env);
  const deviceCheck = inspectDeviceCredentialsFile(resolvedCredPath);
  if (deviceCheck.valid && deviceCheck.creds) {
    return { mode: "gateway", cli, creds: deviceCheck.creds, credPath: resolvedCredPath };
  }
  if (hasCompleteAdminEnv(env, baseDir) || shopIds.length || invalid.length || env.SHOP_ID || env.SHOP_IDS) {
    return { mode: "admin", explicitAdmin: false, cli, shopIds, invalid };
  }
  return {
    mode: "unconfigured",
    cli,
    invalidDeviceFile: deviceCheck.exists && !deviceCheck.valid,
    deviceFileError: deviceCheck.error || ""
  };
}

async function pairDeviceWithGateway({
  pairingCode,
  gatewayUrl = "",
  deviceName = "",
  credPath = resolveDeviceCredPath(),
  fetchImpl = globalThis.fetch,
  verifyRefresh = true
} = {}) {
  const cleanCode = String(pairingCode || "").trim().toUpperCase();
  if (!cleanCode) {
    throw new Error("Pairing code is required. Generate a 1-time code in FastPrint Owner Dashboard -> Print Settings.");
  }
  const resolvedGateway = String(gatewayUrl || process.env.AGENT_GATEWAY_URL || DEFAULT_AGENT_GATEWAY_URL).replace(/\/+$/, "");
  const resolvedName = String(deviceName || os.hostname() || "Windows PC").trim().slice(0, 80);
  const doFetch = fetchImpl || globalThis.fetch;

  const res = await doFetch(`${resolvedGateway}/pair-device`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      pairingCode: cleanCode,
      deviceName: resolvedName,
      agentVersion: AGENT_VERSION
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.deviceId || !data?.deviceSecret || !data?.shopId) {
    const code = data?.code || "pair_failed";
    const err = new Error(`${data?.error || "Pairing failed."} (HTTP ${res.status} / ${code})`);
    err.status = res.status;
    err.code = code;
    throw err;
  }

  let saved = {
    gatewayUrl: resolvedGateway,
    shopId: String(data.shopId).trim(),
    shopName: String(data.shopName || "FastPrint Shop"),
    deviceId: String(data.deviceId).trim(),
    deviceSecret: String(data.deviceSecret).trim(),
    accessToken: String(data.accessToken || "").trim(),
    expiresAt: data.expiresAt || null,
    pairedAt: new Date().toISOString()
  };

  let refreshHttpStatus = null;
  if (verifyRefresh) {
    const refreshRes = await doFetch(`${resolvedGateway}/refresh-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deviceId: saved.deviceId,
        deviceSecret: saved.deviceSecret,
        agentVersion: AGENT_VERSION
      })
    });
    const refreshData = await refreshRes.json().catch(() => ({}));
    refreshHttpStatus = refreshRes.status;
    if (!refreshRes.ok || !refreshData?.accessToken || String(refreshData?.shopId || "").trim() !== saved.shopId) {
      const rCode = refreshData?.code || "refresh_verify_failed";
      const err = new Error(`${refreshData?.error || "Device token refresh verification failed."} (HTTP ${refreshRes.status} / ${rCode})`);
      err.status = refreshRes.status;
      err.code = rCode;
      throw err;
    }
    saved = {
      ...saved,
      shopName: String(refreshData.shopName || saved.shopName),
      accessToken: String(refreshData.accessToken).trim(),
      expiresAt: refreshData.expiresAt || saved.expiresAt
    };
  }

  if (credPath) {
    saveDeviceCredentials(saved, credPath);
    const verifiedDisk = loadDeviceCredentials(credPath);
    if (!verifiedDisk || verifiedDisk.deviceId !== saved.deviceId || verifiedDisk.shopId !== saved.shopId) {
      throw new Error(`Could not verify saved device credentials at ${credPath}`);
    }
  }
  return {
    ...saved,
    pairHttpStatus: res.status,
    refreshHttpStatus
  };
}

function createGatewayTransport({
  creds,
  credPath = null,
  fetchImpl = globalThis.fetch,
  onCredsUpdated = null
}) {
  if (!creds?.deviceId || !creds?.deviceSecret || !creds?.shopId) {
    throw new Error("Device credentials require shopId, deviceId, and deviceSecret.");
  }
  const doFetch = fetchImpl || globalThis.fetch;
  let current = {
    ...creds,
    gatewayUrl: String(creds.gatewayUrl || DEFAULT_AGENT_GATEWAY_URL).replace(/\/+$/, "")
  };
  let refreshPromise = null;

  function needsRefresh() {
    if (!current.accessToken || !current.expiresAt) return true;
    const expMs = new Date(current.expiresAt).getTime();
    return !Number.isFinite(expMs) || expMs - Date.now() < 120000;
  }

  function makeFatalIfNeeded(status, data, fallbackMsg) {
    const code = String(data?.code || "gateway_error");
    const baseMsg = String(data?.error || fallbackMsg);
    const err = new Error(status ? `${baseMsg} (HTTP ${status} / ${code})` : baseMsg);
    err.status = status;
    err.code = code;
    if (
      (status === 403 && (code === "device_revoked" || code === "shop_suspended")) ||
      (status === 401 && (code === "device_not_found" || code === "invalid_device_credentials"))
    ) {
      err.fatal = true;
    }
    return err;
  }

  async function refresh() {
    if (refreshPromise) return refreshPromise;
    refreshPromise = (async () => {
      const res = await doFetch(`${current.gatewayUrl}/refresh-token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: current.deviceId,
          deviceSecret: current.deviceSecret,
          agentVersion: AGENT_VERSION
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.accessToken) {
        throw makeFatalIfNeeded(res.status, data, `Token refresh failed (HTTP ${res.status}).`);
      }
      if (data.shopId && String(data.shopId).trim() !== String(current.shopId).trim()) {
        const mismatchErr = new Error(`Token refresh returned mismatched shopId (${data.shopId}).`);
        mismatchErr.status = 403;
        mismatchErr.code = "shop_id_mismatch";
        mismatchErr.fatal = true;
        throw mismatchErr;
      }
      current = {
        ...current,
        shopId: data.shopId || current.shopId,
        shopName: data.shopName || current.shopName,
        accessToken: data.accessToken,
        expiresAt: data.expiresAt || null
      };
      if (credPath) {
        saveDeviceCredentials(current, credPath);
      }
      if (typeof onCredsUpdated === "function") {
        onCredsUpdated({ ...current });
      }
      return current.accessToken;
    })();
    try {
      return await refreshPromise;
    } finally {
      refreshPromise = null;
    }
  }

  async function call(routePath, payload = {}, retried = false) {
    if (needsRefresh()) {
      await refresh();
    }
    const cleanRoute = routePath.startsWith("/") ? routePath : `/${routePath}`;
    const res = await doFetch(`${current.gatewayUrl}${cleanRoute}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${current.accessToken}`
      },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && !retried) {
      await refresh();
      return call(routePath, payload, true);
    }
    if (!res.ok) {
      throw makeFatalIfNeeded(res.status, data, `Gateway ${cleanRoute} failed (HTTP ${res.status}).`);
    }
    return data;
  }

  return {
    getCreds: () => ({ ...current }),
    refresh,
    call
  };
}

function createGatewayAgent({
  transport,
  shopId,
  maxRetries = 3,
  printerFn = null,
  listPrintersFn = listPrinters,
  getDefaultPrinterFn = getDefaultPrinter,
  inspectPrintersFn = null,
  sharedDiscoverFn = null,
  withPrinterMutexFn = defaultPrinterMutex,
  pdfOutputDir = null,
  pdfSubdir = "",
  localPdfBaseUrl = "",
  hmacKey = null,
  pdfServerPort = null,
  fetchImpl = globalThis.fetch,
  computerName = os.hostname()
}) {
  if (!transport || typeof transport.call !== "function") {
    throw new Error("createGatewayAgent requires a valid gateway transport.");
  }
  const resolvedPdfOutputDir = pdfOutputDir
    ? path.resolve(pdfOutputDir)
    : path.resolve(process.env.PDF_OUTPUT_DIR || path.join(__dirname, "saved-pdfs"));
  const resolvedHmacKey = hmacKey || (localPdfBaseUrl ? deriveLocalPdfHmacKey() : null);
  const inFlight = new Set();
  const retryBackoffUntil = new Map();
  const lastOfflineErr = new Map();
  let currentShop = null;
  let lastDiscoveryError = "";
  let testPrintBusy = false;
  let lastHandledRefreshMs = 0;
  let lastHandledTestPrintMs = 0;
  const startedAtMs = Date.now();

  function toMs(val) {
    if (!val) return 0;
    const ms = new Date(val).getTime();
    return Number.isFinite(ms) ? ms : 0;
  }

  async function detectAllPrinters() {
    const res = await normalizeAndDiscoverPrinters({
      inspectPrintersFn,
      listPrintersFn,
      getDefaultPrinterFn,
      sharedDiscoverFn
    });
    lastDiscoveryError = res.discoveryError || "";
    return res.printers;
  }

  async function handleShopDirectives(shop) {
    if (!shop) return;
    const prevPrinter = String(currentShop?.printer || "").trim();
    const nextPrinter = String(shop?.printer || "").trim();
    currentShop = shop;
    if (prevPrinter && nextPrinter && prevPrinter !== nextPrinter) {
      await reportPrinters().catch(() => {});
    }
    const refreshReqMs = toMs(shop.printer_refresh_requested_at);
    const refreshDoneMs = toMs(shop.printer_refresh_completed_at);
    if (refreshReqMs > refreshDoneMs && refreshReqMs !== lastHandledRefreshMs) {
      lastHandledRefreshMs = refreshReqMs;
      await reportPrinters({ markRefreshComplete: true }).catch(() => {});
    }
    const testReqMs = toMs(shop.test_print_requested_at);
    const testDoneMs = toMs(shop.test_print_completed_at);
    if (testReqMs > testDoneMs && testReqMs >= startedAtMs - 60000 && testReqMs !== lastHandledTestPrintMs) {
      lastHandledTestPrintMs = testReqMs;
      await runTestPrint(shop.printer).catch(() => {});
    }
  }

  async function reportPrinters(opts = {}) {
    const allDetected = await detectAllPrinters();
    const defPrinter = (allDetected.find(p => p.default)?.name) || "";
    const res = await transport.call("/report-printers", {
      availablePrinters: allDetected,
      defaultPrinter: defPrinter,
      computerName,
      agentVersion: AGENT_VERSION,
      discoveryError: lastDiscoveryError || "",
      pdfOutputDir: resolvedPdfOutputDir,
      pdfServerPort: pdfServerPort || null,
      markRefreshComplete: Boolean(opts.markRefreshComplete)
    });
    if (res?.shop) {
      currentShop = res.shop;
    }
    return { printers: allDetected, shop: currentShop };
  }

  async function runTestPrint(requestedPrinter = null) {
    if (testPrintBusy) return { ok: false, error: "A test print is already running." };
    testPrintBusy = true;
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fp-testprint-"));
    try {
      const targetPrinter = String(requestedPrinter || currentShop?.printer || "").trim();
      if (targetPrinter === SAVE_AS_PDF_PRINTER) {
        const msg = "Test Print is for physical printers only — switch from Save as PDF to a physical printer first.";
        await transport.call("/test-print-result", { ok: false, printer: targetPrinter, error: msg });
        return { ok: false, error: msg };
      }
      if (!targetPrinter) {
        const msg = "No printer selected in Print Settings.";
        await transport.call("/test-print-result", { ok: false, printer: "", error: msg });
        return { ok: false, error: msg };
      }
      const allDetected = await detectAllPrinters();
      const match = allDetected.find(p => p.name === targetPrinter) || null;
      if (!match || !match.online) {
        const msg = `Printer offline – connect printer to continue. (${targetPrinter}: ${match ? match.status : "not detected"})`;
        await transport.call("/test-print-result", { ok: false, printer: targetPrinter, error: msg });
        return { ok: false, error: msg };
      }
      const pdfBytes = await buildTestPagePdf(currentShop || { shop_name: shopId }, targetPrinter);
      const testPdfPath = path.join(tempDir, "fastprint-test-page.pdf");
      fs.writeFileSync(testPdfPath, pdfBytes);
      await withPrinterMutexFn(targetPrinter, () =>
        printPdf(testPdfPath, targetPrinter, {
          copies: 1,
          paper: "A4",
          orientation: "Portrait",
          color: "B&W",
          sides: "Single"
        }, printerFn)
      );
      await transport.call("/test-print-result", { ok: true, printer: targetPrinter });
      return { ok: true, printer: targetPrinter };
    } catch (err) {
      const msg = err?.message || "Test print failed.";
      await transport.call("/test-print-result", { ok: false, printer: currentShop?.printer || "", error: msg }).catch(() => {});
      return { ok: false, error: msg };
    } finally {
      testPrintBusy = false;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  async function processOrder(orderId, destination = null, requestedPrinter = null) {
    if (destination !== "pdf" && destination !== "physical") destination = null;
    if (inFlight.has(orderId)) return false;
    const waitUntil = retryBackoffUntil.get(orderId) || 0;
    if (Date.now() < waitUntil) return false;

    inFlight.add(orderId);
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fp-"));
    let acquiredJobId = "";
    try {
      let selectedPrinter = destination === "pdf"
        ? SAVE_AS_PDF_PRINTER
        : destination === "physical"
          ? String(requestedPrinter || "").trim()
          : String(currentShop?.printer || "").trim();
      const isPdfMode = selectedPrinter === SAVE_AS_PDF_PRINTER;
      let selectedMatch = null;
      if (destination === "physical") {
        const allDetected = await detectAllPrinters();
        selectedMatch = allDetected.find(p => p.name === selectedPrinter) || null;
        if (!selectedMatch || !isAvailablePhysicalPrinter(selectedMatch)) {
          await reportPrinters().catch(() => {});
          return false;
        }
      } else if (selectedPrinter && !isPdfMode) {
        const allDetected = await detectAllPrinters();
        selectedMatch = allDetected.find(p => p.name === selectedPrinter) || null;
        if (!selectedMatch || !selectedMatch.online) {
          const reasonDetail = selectedMatch
            ? `status: ${selectedMatch.status}${selectedMatch.work_offline ? " (Work Offline)" : ""}`
            : `available: ${allDetected.map(p => p.name).join(", ") || "none"}`;
          const offlineMsg = `Printer offline – connect printer to continue. Selected printer "${selectedPrinter}" is offline or not installed (${reasonDetail}).`;
          if (lastOfflineErr.get(orderId) !== offlineMsg) {
            lastOfflineErr.set(orderId, offlineMsg);
            await reportPrinters().catch(() => {});
            await transport.call("/fail-job", { orderId, keepPending: true, error: offlineMsg }).catch(() => {});
          }
          return false;
        }
        lastOfflineErr.delete(orderId);
      }

      const lockRes = await transport.call("/acquire-lock", {
        orderId,
        maxRetries,
        ...(destination ? { destination } : {})
      });
      if (!lockRes?.acquired || !lockRes?.order) {
        return false;
      }
      if (lockRes.shop) currentShop = lockRes.shop;
      const order = lockRes.order;
      acquiredJobId = order.print_job_id;
      const activePrinter = destination === "pdf"
        ? SAVE_AS_PDF_PRINTER
        : destination === "physical"
          ? String(order.printer || "").trim()
          : String(currentShop?.printer || selectedPrinter || "").trim();
      const activePdfMode = destination === "pdf" || (destination === null && activePrinter === SAVE_AS_PDF_PRINTER);
      if (destination === "physical" || (!activePdfMode && activePrinter && (!selectedMatch || selectedMatch.name !== activePrinter))) {
        const latestPrinters = await detectAllPrinters();
        selectedMatch = latestPrinters.find(p => p.name === activePrinter) || null;
        if (!selectedMatch || (destination === "physical" ? !isAvailablePhysicalPrinter(selectedMatch) : !selectedMatch.online)) {
          const reasonDetail = selectedMatch
            ? `status: ${selectedMatch.status}${selectedMatch.work_offline ? " (Work Offline)" : ""}`
            : `available: ${latestPrinters.map(p => p.name).join(", ") || "none"}`;
          const offlineMsg = `Printer offline – connect printer to continue. Selected printer "${activePrinter}" is offline or not installed (${reasonDetail}).`;
          lastOfflineErr.set(orderId, offlineMsg);
          await reportPrinters().catch(() => {});
          await transport.call("/fail-job", {
            orderId,
            keepPending: true,
            error: offlineMsg,
            ...(destination ? { destination } : {})
          }).catch(() => {});
          return false;
        }
      }

      const files = Array.isArray(order.files) ? order.files : [];
      let verifiedTotal = 0;
      let printedAnyOrDone = false;

      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        const destinationAlreadyDone = destination === "pdf"
          ? f.pdf_generated === true
          : destination === "physical"
            ? f.printed === true
            : activePdfMode
              ? f.pdf_generated === true
              : f.printed === true;
        if (destinationAlreadyDone || f.deleted || !f.path) {
          verifiedTotal += Number(f.verified_price ?? f.price ?? 0);
          if (destinationAlreadyDone) printedAnyOrDone = true;
          continue;
        }
        const safeName = path.basename(f.path);
        const localPath = path.join(tempDir, `${i}-${safeName}`);
        await downloadSignedUrlToFile(f.downloadUrl, localPath, fetchImpl);

        const jobRes = await executeOrderFileJob({
          fileItem: f,
          localPath,
          fileIndex: i,
          order,
          shop: currentShop,
          isPdfMode: activePdfMode,
          selectedPrinter: activePrinter,
          selectedMatch,
          resolvedPdfOutputDir,
          localPdfBaseUrl,
          hmacKey: resolvedHmacKey,
          pdfSubdir,
          tempDir,
          printerFn,
          withPrinterMutexFn
        });
        verifiedTotal += jobRes.verifiedPrice;
        printedAnyOrDone = true;

        await transport.call("/file-printed", {
          orderId,
          fileIndex: i,
          jobId: acquiredJobId,
          verifiedPages: jobRes.verifiedPages,
          verifiedPrice: jobRes.verifiedPrice,
          pdfMeta: jobRes.pdfMeta,
          ...(destination ? { destination } : {})
        });
      }

      if (!printedAnyOrDone) {
        throw new Error("Order contains no printable files.");
      }

      verifiedTotal = round2(verifiedTotal);
      const priceMismatch = verifiedTotal > Number(order.total || 0) + 0.5;
      await transport.call("/complete-job", {
        orderId,
        jobId: acquiredJobId,
        verifiedTotal,
        priceMismatch,
        pdfOutputDir: activePdfMode ? resolvedPdfOutputDir : null,
        ...(destination ? { destination } : {})
      });
      retryBackoffUntil.delete(orderId);
      console.log(`Order ${order.token || orderId} ${activePdfMode ? "PDF saved" : "printed"} via SaaS gateway [job ${acquiredJobId}]`);
      return true;
    } catch (err) {
      if (err?.fatal) throw err;
      console.error(`Order ${orderId} gateway print failed:`, err.message);
      retryBackoffUntil.set(orderId, Date.now() + 20000);
      if (acquiredJobId || err.code !== "invalid_order_id") {
        await transport.call("/fail-job", {
          orderId,
          maxRetries,
          error: err.message,
          ...(destination ? { destination } : {})
        }).catch(() => {});
      }
      return false;
    } finally {
      inFlight.delete(orderId);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  async function pollAndProcessOrders() {
    const res = await transport.call("/poll-jobs", { maxRetries });
    if (res?.shop) {
      await handleShopDirectives(res.shop);
    }
    const candidates = Array.isArray(res?.orders) ? res.orders : [];
    for (const o of candidates) {
      if (o?.print_status === "retry_pending" || Number(o?.retry_count || 0) === 0) {
        retryBackoffUntil.delete(o.id);
        lastOfflineErr.delete(o.id);
      }
      await processOrder(o.id, o.destination || null, o.printer || null);
    }
    return candidates.length;
  }

  async function cleanupExpiredFiles() {
    return transport.call("/cleanup-expired", {});
  }

  return {
    reportPrinters,
    runTestPrint,
    processOrder,
    pollAndProcessOrders,
    cleanupExpiredFiles,
    stopTimers() {
      retryBackoffUntil.clear();
    }
  };
}

async function checkWindowsSpoolerRunning() {
  if (process.platform !== "win32") return { spoolerRunning: true, status: "Non-Windows" };
  try {
    const { stdout } = await execFileAsync(
      "powershell",
      ["-NoProfile", "-Command", "$sp=Get-Service -Name Spooler -ErrorAction SilentlyContinue; if($sp){[string]$sp.Status}else{'Missing'}"],
      { timeout: 6000 }
    );
    const st = String(stdout || "").trim() || "Unknown";
    return { spoolerRunning: /^Running$/i.test(st), status: st };
  } catch (err) {
    return { spoolerRunning: false, status: err?.message || "Unknown" };
  }
}

async function runDoctorDiagnostics({ credPath = resolveDeviceCredPath(), baseDir = __dirname, fetchImpl = globalThis.fetch } = {}) {
  const nodeMajor = Number(String(process.versions?.node || "0").split(".")[0] || 0);
  const reqModules = ["dotenv", "pdf-lib", "pdf-to-printer", "@supabase/supabase-js", "firebase-admin"];
  const moduleChecks = {};
  let allModulesOk = true;
  for (const modName of reqModules) {
    try {
      require.resolve(modName);
      moduleChecks[modName] = true;
    } catch {
      moduleChecks[modName] = false;
      allModulesOk = false;
    }
  }

  const deviceInfo = inspectDeviceCredentialsFile(credPath);
  const stateFiles = resolveAgentStateFiles(credPath, baseDir);
  const runtimeState = readAgentRuntimeStatus(stateFiles);
  const gatewayUrl = String(
    deviceInfo.creds?.gatewayUrl || process.env.AGENT_GATEWAY_URL || DEFAULT_AGENT_GATEWAY_URL
  ).replace(/\/+$/, "");

  const doFetch = fetchImpl || globalThis.fetch;
  let gatewayHealth = { ok: false, status: 0, error: "" };
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    const res = await doFetch(`${gatewayUrl}/health`, { method: "GET", signal: controller.signal }).finally(() => clearTimeout(timer));
    const json = await res.json().catch(() => ({}));
    gatewayHealth = {
      ok: Boolean(res.ok && json?.ok),
      status: res.status,
      error: res.ok ? "" : (json?.error || `HTTP ${res.status}`)
    };
  } catch (err) {
    gatewayHealth = {
      ok: false,
      status: 0,
      error: err?.name === "AbortError" ? "Gateway connection timed out" : (err?.message || "Network unreachable")
    };
  }

  const spooler = await checkWindowsSpoolerRunning();
  const discovered = await discoverWindowsPrintersWithInfo({ includeVirtual: true });

  return {
    ok: nodeMajor >= 18 && allModulesOk && gatewayHealth.ok,
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    computerName: os.hostname(),
    installDir: baseDir,
    nodeVersion: process.version,
    nodeOk: nodeMajor >= 18,
    modules: moduleChecks,
    allModulesOk,
    spoolerRunning: spooler.spoolerRunning,
    spoolerStatus: spooler.status,
    gatewayUrl,
    gatewayHealth,
    paired: Boolean(deviceInfo.valid && deviceInfo.creds),
    device: deviceInfo.valid && deviceInfo.creds
      ? {
          shopId: deviceInfo.creds.shopId,
          shopName: deviceInfo.creds.shopName,
          deviceId: deviceInfo.creds.deviceId,
          pairedAt: deviceInfo.creds.pairedAt || null
        }
      : null,
    agentRunning: runtimeState.running,
    agentPid: runtimeState.pid,
    agentStatus: runtimeState.status,
    printers: discovered.printers,
    printerDiscoveryError: discovered.error || ""
  };
}

async function runCliTestPrint({ printerName, credPath = resolveDeviceCredPath(), baseDir = __dirname, printerFn = null, spoolInspectFn = null } = {}) {
  const discovered = await discoverWindowsPrintersWithInfo({ includeVirtual: true });
  const printers = discovered.printers || [];
  let target = String(printerName || "").trim();
  if (!target) {
    const def = printers.find(p => p.default && !p.virtual) || printers.find(p => !p.virtual) || printers.find(p => p.default);
    target = def ? def.name : "";
  }
  if (!target) {
    throw new Error("No physical printer specified or detected on this Windows PC.");
  }
  if (target === SAVE_AS_PDF_PRINTER) {
    throw new Error("Save as PDF is not a physical printer. Choose an installed printer for Test Print.");
  }
  const match = printers.find(p => p.name === target) || null;
  if (match && !match.online) {
    throw new Error(`Printer "${target}" is not ready (${match.status}${match.work_offline ? ", Work Offline" : ""}).`);
  }
  const deviceInfo = inspectDeviceCredentialsFile(credPath);
  const shopMeta = deviceInfo.creds
    ? { shop_name: deviceInfo.creds.shopName || deviceInfo.creds.shopId, id: deviceInfo.creds.shopId }
    : { shop_name: os.hostname(), id: "local-setup" };

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fp-cli-test-"));
  try {
    const pdfBytes = await buildTestPagePdf(shopMeta, target);
    const pdfPath = path.join(tempDir, "fastprint-test-page.pdf");
    fs.writeFileSync(pdfPath, pdfBytes);
    await printPdf(
      pdfPath,
      target,
      { copies: 1, paper: "A4", orientation: "Portrait", color: "B&W", sides: "Single" },
      printerFn,
      spoolInspectFn
    );
    return { ok: true, printer: target, message: `Test page sent successfully to "${target}".` };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function runDeviceGatewayMode(creds, credPath, opts = {}) {
  const stateFiles = resolveAgentStateFiles(credPath, __dirname);
  const lockRes = await acquireAgentProcessLock({
    lockPath: opts.lockPath || stateFiles.lockPath,
    replaceExisting: Boolean(opts.replaceExisting),
    meta: { mode: "gateway", shopId: creds.shopId, deviceId: creds.deviceId }
  });
  if (!lockRes.acquired) {
    const err = new Error(
      `FastPrint Print Agent is already running in the background (PID ${lockRes.existingPid}). Stop the existing process or pass --replace.`
    );
    err.code = "already_running";
    err.existingPid = lockRes.existingPid;
    throw err;
  }
  const activeLockPath = lockRes.lockPath;
  const activeStatusPath = opts.statusPath || stateFiles.statusPath;

  const maxRetries = Math.max(1, parseInt(process.env.MAX_PRINT_RETRIES || "3", 10));
  const pollDeviceMs = Math.max(3000, parseInt(process.env.POLL_DEVICE_MS || "4000", 10));
  const printerReportMs = Math.max(10000, parseInt(process.env.PRINTER_REPORT_MS || "12000", 10));
  const pdfOutputDir = path.resolve(process.env.PDF_OUTPUT_DIR || path.join(__dirname, "saved-pdfs"));
  const desiredPdfPort = parseInt(process.env.PDF_HTTP_PORT || "41975", 10) || 41975;
  const hmacKey = deriveLocalPdfHmacKey(`${creds.deviceId}:${creds.deviceSecret}`);
  const pdfServer = await startLocalPdfServer({ outputDir: pdfOutputDir, port: desiredPdfPort, hmacKey });
  const sharedDiscoverFn = createSharedPrinterDiscovery(discoverWindowsPrintersWithInfo, 2500);
  const withPrinterMutexFn = createPrinterMutex();
  const transport = createGatewayTransport({ creds, credPath });

  const agent = createGatewayAgent({
    transport,
    shopId: creds.shopId,
    maxRetries,
    sharedDiscoverFn,
    withPrinterMutexFn,
    pdfOutputDir,
    localPdfBaseUrl: pdfServer?.baseUrl || "",
    hmacKey,
    pdfServerPort: pdfServer?.port || null
  });

  writeAgentRuntimeStatus(activeStatusPath, {
    state: "connecting",
    mode: "gateway",
    shopId: creds.shopId,
    shopName: creds.shopName || "",
    deviceId: creds.deviceId,
    lastError: "",
    pdfOutputDir
  });

  let connectionState = "connecting";
  let lastDisconnectedSig = "";
  let printerTimer = null;
  let pollTimer = null;
  let cleanupTimer = null;
  let pollingBusy = false;

  function markConnected(detail = "", rep = null) {
    const prev = connectionState;
    connectionState = "connected";
    lastDisconnectedSig = "";
    const liveCreds = transport.getCreds();
    const nowIso = new Date().toISOString();
    const statusPatch = {
      state: "connected",
      mode: "gateway",
      shopId: liveCreds.shopId,
      shopName: rep?.shop?.shop_name || liveCreds.shopName || "",
      deviceId: liveCreds.deviceId,
      selectedPrinter: String(rep?.shop?.printer || ""),
      defaultPrinter: rep?.printers?.find?.(p => p.default)?.name || undefined,
      lastConnectedAt: prev !== "connected" ? nowIso : undefined,
      lastHeartbeatAt: nowIso,
      lastError: "",
      pdfOutputDir
    };
    if (Array.isArray(rep?.printers)) {
      statusPatch.printers = rep.printers;
      statusPatch.printerCount = rep.printers.length;
    }
    Object.keys(statusPatch).forEach(k => statusPatch[k] === undefined && delete statusPatch[k]);
    writeAgentRuntimeStatus(activeStatusPath, statusPatch);

    if (prev !== "connected") {
      const actionVerb = prev === "disconnected" ? "Reconnected" : "Connected";
      console.log(
        `[FastPrint STATUS] ${actionVerb} to shop "${liveCreds.shopName}" (${liveCreds.shopId}) [device ${liveCreds.deviceId}]` +
        (detail ? ` | ${detail}` : "")
      );
      if (prev === "disconnected" && detail !== "printers synced") {
        agent.reportPrinters().catch(() => {});
      }
    }
  }

  function handleFatalOrWarn(label, err) {
    if (err?.fatal) {
      connectionState = "disconnected";
      writeAgentRuntimeStatus(activeStatusPath, {
        state: "revoked",
        lastError: err.message
      });
      console.error(`\n[FastPrint DISCONNECTED / AUTH] ${err.message}`);
      console.error("Generate a new 1-time Pairing Code in Owner Dashboard -> Print Settings and run FastPrint Print Agent to pair again.");
      cleanupAndExit(2);
      return;
    }
    const msg = err?.message || String(err);
    const sig = `${label}:${msg}`;
    const wasConnected = connectionState !== "disconnected";
    connectionState = "disconnected";
    writeAgentRuntimeStatus(activeStatusPath, {
      state: "disconnected",
      lastError: `${label}: ${msg}`
    });
    if (wasConnected || sig !== lastDisconnectedSig) {
      lastDisconnectedSig = sig;
      console.warn(`[FastPrint STATUS] Disconnected (${label}): ${msg}. Retrying automatically...`);
    }
  }

  function cleanupAndExit(code = 0) {
    if (printerTimer) clearInterval(printerTimer);
    if (pollTimer) clearInterval(pollTimer);
    if (cleanupTimer) clearInterval(cleanupTimer);
    agent.stopTimers();
    if (pdfServer?.server) { try { pdfServer.server.close(); } catch {} }
    writeAgentRuntimeStatus(activeStatusPath, {
      state: "stopped",
      pid: null
    });
    releaseAgentProcessLock(activeLockPath);
    process.exit(code);
  }

  try {
    const rep = await agent.reportPrinters();
    markConnected(`printers synced (${rep?.printers?.length || 0} detected)`, rep);
  } catch (err) {
    if (err?.fatal) {
      handleFatalOrWarn("Device rejected", err);
      return;
    }
    handleFatalOrWarn("Initial printer report", err);
  }
  await agent.cleanupExpiredFiles().catch(() => {});
  try {
    await agent.pollAndProcessOrders();
    markConnected();
  } catch (err) {
    handleFatalOrWarn("Initial job poll", err);
  }

  printerTimer = setInterval(async () => {
    try {
      const rep = await agent.reportPrinters();
      markConnected(`printers synced (${rep?.printers?.length || 0} detected)`, rep);
    } catch (err) {
      handleFatalOrWarn("Printer report", err);
    }
  }, printerReportMs);

  pollTimer = setInterval(async () => {
    if (pollingBusy) return;
    pollingBusy = true;
    try {
      await agent.pollAndProcessOrders();
      markConnected();
    } catch (err) {
      handleFatalOrWarn("Job poll", err);
    } finally {
      pollingBusy = false;
    }
  }, pollDeviceMs);
  cleanupTimer = setInterval(
    () => agent.cleanupExpiredFiles().catch(err => handleFatalOrWarn("Cleanup", err)),
    15 * 60 * 1000
  );

  console.log(
    `FastPrint SaaS Print Agent running in Gateway Mode for "${creds.shopName}" (${creds.shopId}) [device ${creds.deviceId}] | refresh=${Math.round(printerReportMs / 1000)}s | PDF root=${pdfOutputDir}` +
    (pdfServer ? ` | local PDF server=${pdfServer.baseUrl}` : "")
  );

  process.on("SIGINT", () => cleanupAndExit(0));
  process.on("SIGTERM", () => cleanupAndExit(0));
  process.on("exit", () => releaseAgentProcessLock(activeLockPath));
}

async function main() {
  if (typeof globalThis.fetch !== "function") {
    console.error(`Node.js 18+ with built-in fetch is required (detected ${process.version}).`);
    process.exit(2);
  }
  const envState = loadRuntimeEnvFiles({ argv: process.argv.slice(2), baseDir: __dirname });
  const credPath = envState.credPath;
  const cli = envState.cli || parseAgentCliArgs(process.argv.slice(2));
  const stateFiles = resolveAgentStateFiles(credPath, __dirname);

  if (cli.inspectPrintersJson) {
    const spooler = await checkWindowsSpoolerRunning();
    const res = await discoverWindowsPrintersWithInfo({ includeVirtual: cli.includeVirtual });
    console.log(JSON.stringify({
      ok: spooler.spoolerRunning && (!res.error || res.printers.length > 0),
      platform: process.platform,
      spoolerRunning: spooler.spoolerRunning,
      spoolerStatus: spooler.status,
      error: res.error || "",
      printers: res.printers || []
    }));
    process.exit(0);
  }

  if (cli.doctorJson) {
    const diag = await runDoctorDiagnostics({ credPath, baseDir: __dirname });
    console.log(JSON.stringify(diag));
    process.exit(0);
  }

  if (cli.statusJson) {
    const st = readAgentRuntimeStatus(stateFiles);
    console.log(JSON.stringify(st));
    process.exit(0);
  }

  if (cli.stopAgent) {
    const st = readAgentRuntimeStatus(stateFiles);
    if (!st.running || !st.pid) {
      writeAgentRuntimeStatus(stateFiles.statusPath, { state: "stopped", pid: null });
      console.log(JSON.stringify({ ok: true, stopped: false, message: "Print Agent is not currently running." }));
      process.exit(0);
    }
    const stopped = await stopPidGracefully(st.pid, 4000);
    if (stopped) {
      writeAgentRuntimeStatus(stateFiles.statusPath, { state: "stopped", pid: null });
      try { if (fs.existsSync(stateFiles.lockPath)) fs.unlinkSync(stateFiles.lockPath); } catch {}
    }
    console.log(JSON.stringify({ ok: stopped, stopped, pid: st.pid }));
    process.exit(stopped ? 0 : 1);
  }

  if (cli.testPrint) {
    try {
      const res = await runCliTestPrint({ printerName: cli.printerName, credPath, baseDir: __dirname });
      if (cli.jsonOutput) console.log(JSON.stringify(res));
      else console.log(res.message);
      process.exit(0);
    } catch (err) {
      const msg = err?.message || "Test print failed.";
      if (cli.jsonOutput) console.log(JSON.stringify({ ok: false, error: msg }));
      else console.error(msg);
      process.exit(1);
    }
  }

  const startup = resolveStartupMode({
    argv: process.argv.slice(2),
    env: process.env,
    credPath,
    baseDir: __dirname
  });

  if (startup.mode === "pair") {
    if (!startup.cli.pairCode) {
      console.error("Usage: node agent.js --pair FP-XXXX-XXXX [--name \"Shop PC\"] [--pair-only]");
      process.exit(2);
    }
    const creds = await pairDeviceWithGateway({
      pairingCode: startup.cli.pairCode,
      gatewayUrl: startup.cli.gatewayUrl,
      deviceName: startup.cli.deviceName,
      credPath
    });
    console.log(
      `Paired PC "${os.hostname()}" with shop "${creds.shopName}" (${creds.shopId}) [device ${creds.deviceId}] ` +
      `(pair HTTP ${creds.pairHttpStatus || 200}, token-refresh HTTP ${creds.refreshHttpStatus || 200}).`
    );
    console.log(`Saved shop-scoped credentials to ${credPath}`);
    if (startup.cli.pairOnly) {
      writeAgentRuntimeStatus(stateFiles.statusPath, {
        state: "stopped",
        mode: "gateway",
        shopId: creds.shopId,
        shopName: creds.shopName || "",
        deviceId: creds.deviceId,
        lastError: ""
      });
      process.exit(0);
    }
    await runDeviceGatewayMode(creds, credPath, { replaceExisting: Boolean(cli.replaceExisting) });
    return;
  }

  if (startup.mode === "gateway") {
    try {
      await runDeviceGatewayMode(startup.creds, credPath, { replaceExisting: Boolean(cli.replaceExisting) });
    } catch (err) {
      if (err?.code === "already_running") {
        console.log(err.message);
        process.exit(0);
      }
      throw err;
    }
    return;
  }

  if (startup.mode === "unconfigured") {
    if (startup.invalidDeviceFile) {
      console.error(`Saved device file at ${credPath} is incomplete or unreadable (${startup.deviceFileError}).`);
      console.error("Run pair-agent.ps1 or install-agent.bat /pair to pair this PC again.");
    } else {
      console.error("Print Agent is not paired yet.");
      console.error("1. Open your FastPrint Shop Owner Dashboard -> Print Settings -> Connect This Windows PC.");
      console.error("2. Click \"Generate Pairing Code\", then run install-agent.bat or pair-agent.ps1 on this PC.");
    }
    process.exit(2);
  }

  const { shopIds, invalid } = startup;
  if (invalid.length) {
    console.error(`Invalid SHOP_ID / SHOP_IDS value(s): ${invalid.join(", ")}`);
    process.exit(2);
  }
  if (!shopIds.length) {
    console.error("Direct Admin Mode requires SHOP_ID (or comma-separated SHOP_IDS) in environment or print-agent/.env.");
    process.exit(2);
  }

  initFirebaseAdmin();
  const db = admin.firestore();
  const storage = initSupabaseStorage();

  await validateConfiguredShopsExist(db, shopIds).catch(err => {
    const msg = String(err?.message || err);
    if (/UNAUTHENTICATED|Invalid JWT Signature|invalid_grant/i.test(msg)) {
      console.error("\n[FastPrint ERROR] Firebase service-account authentication failed (key revoked or deleted in Google Cloud IAM).");
      console.error("Run setup-agent.ps1 or node setup-agent.js --validate-all to replace secrets\\service-account.json, then restart.");
    } else {
      console.error("\n[FastPrint ERROR]", msg);
    }
    process.exit(2);
  });

  const maxRetries = Math.max(1, parseInt(process.env.MAX_PRINT_RETRIES || "3", 10));
  const pollFallbackMs = Math.max(5000, parseInt(process.env.POLL_FALLBACK_MS || "30000", 10));
  const printerReportMs = Math.max(10000, parseInt(process.env.PRINTER_REPORT_MS || "12000", 10));
  const adminLock = await acquireAgentProcessLock({
    lockPath: stateFiles.lockPath,
    replaceExisting: Boolean(cli.replaceExisting),
    meta: { mode: "admin", shopIds }
  });
  if (!adminLock.acquired) {
    console.log(`FastPrint Print Agent is already running (PID ${adminLock.existingPid}). Stop it first or pass --replace.`);
    process.exit(0);
  }
  writeAgentRuntimeStatus(stateFiles.statusPath, {
    state: "connected",
    mode: "admin",
    shopId: shopIds[0] || "",
    shopName: shopIds.join(", "),
    deviceId: "direct-admin",
    lastError: "",
    lastConnectedAt: new Date().toISOString(),
    lastHeartbeatAt: new Date().toISOString()
  });

  const basePdfOutputDir = path.resolve(process.env.PDF_OUTPUT_DIR || path.join(__dirname, "saved-pdfs"));
  const desiredPdfPort = parseInt(process.env.PDF_HTTP_PORT || "41975", 10) || 41975;
  const hmacKey = deriveLocalPdfHmacKey();
  const pdfServer = await startLocalPdfServer({ outputDir: basePdfOutputDir, port: desiredPdfPort, hmacKey });
  const startedAtMs = Date.now();
  const sharedDiscoverFn = createSharedPrinterDiscovery(discoverWindowsPrintersWithInfo, 2500);
  const withPrinterMutexFn = createPrinterMutex();
  const isMultiShop = shopIds.length > 1;

  const runners = shopIds.map(sid =>
    attachShopRunner({
      db,
      storage,
      shopId: sid,
      maxRetries,
      pollFallbackMs,
      printerReportMs,
      pdfOutputDir: isMultiShop ? path.join(basePdfOutputDir, sid) : basePdfOutputDir,
      pdfSubdir: isMultiShop ? sid : "",
      localPdfBaseUrl: pdfServer?.baseUrl || "",
      pdfServerPort: pdfServer?.port || null,
      hmacKey,
      sharedDiscoverFn,
      withPrinterMutexFn,
      startedAtMs
    })
  );

  for (const runner of runners) {
    try {
      await runner.start();
    } catch (err) {
      const msg = String(err?.message || err);
      if (/UNAUTHENTICATED|Invalid JWT Signature|invalid_grant/i.test(msg)) {
        console.error("\n[FastPrint ERROR] Firebase service-account authentication failed (key revoked or deleted in Google Cloud IAM).");
        console.error("Run setup-agent.ps1 or node setup-agent.js --validate-all to replace secrets\\service-account.json, then restart.");
        runners.forEach(r => r.stop());
        if (pdfServer?.server) { try { pdfServer.server.close(); } catch {} }
        writeAgentRuntimeStatus(stateFiles.statusPath, { state: "revoked", pid: null, lastError: msg });
        releaseAgentProcessLock(adminLock.lockPath);
        process.exit(2);
      }
      throw err;
    }
  }

  console.log(
    `FastPrint agent running for ${shopIds.length} shop(s): ${shopIds.join(", ")} | refresh=${Math.round(printerReportMs / 1000)}s | PDF root=${basePdfOutputDir}` +
    (pdfServer ? ` | local PDF server=${pdfServer.baseUrl}` : "")
  );

  const shutdown = () => {
    runners.forEach(r => r.stop());
    if (pdfServer?.server) { try { pdfServer.server.close(); } catch {} }
    writeAgentRuntimeStatus(stateFiles.statusPath, { state: "stopped", pid: null });
    releaseAgentProcessLock(adminLock.lockPath);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("exit", () => releaseAgentProcessLock(adminLock.lockPath));
}

if (require.main === module) {
  main().catch(err => {
    const msg = String(err?.message || err);
    console.error("Print agent startup failed:", msg);
    const isConfigFatal = Boolean(err?.fatal) || /Missing .* env|Service account JSON|SHOP_ID|UNAUTHENTICATED|Invalid JWT Signature|invalid_grant|not found in Firestore|Pairing code|not paired/i.test(msg);
    process.exit(isConfigFatal ? 2 : 1);
  });
}

module.exports = {
  SAVE_AS_PDF_PRINTER,
  DEFAULT_AGENT_GATEWAY_URL,
  parseConfiguredShopIds,
  validateConfiguredShopsExist,
  createPrinterMutex,
  createSharedPrinterDiscovery,
  resolveDeviceCredPath,
  inspectDeviceCredentialsFile,
  loadDeviceCredentials,
  saveDeviceCredentials,
  loadRuntimeEnvFiles,
  hasCompleteAdminEnv,
  downloadSignedUrlToFile,
  parseAgentCliArgs,
  resolveStartupMode,
  pairDeviceWithGateway,
  createGatewayTransport,
  createGatewayAgent,
  isVirtualPrinter,
  isAvailablePhysicalPrinter,
  classifyPrinterConnection,
  isInteractivePortPrinter,
  normalizeWindowsPrinterStatus,
  parseWindowsGetPrinterJson,
  discoverWindowsPrinters,
  discoverWindowsPrintersWithInfo,
  inspectWindowsPrinterQueue,
  buildTestPagePdf,
  generateAndVerifyOutputPdf,
  deriveLocalPdfHmacKey,
  signLocalPdfFileName,
  verifyLocalPdfSignature,
  startLocalPdfServer,
  listPrinters,
  getDefaultPrinter,
  resolveAgentStateFiles,
  isPidAlive,
  acquireAgentProcessLock,
  releaseAgentProcessLock,
  writeAgentRuntimeStatus,
  readAgentRuntimeStatus,
  checkWindowsSpoolerRunning,
  runDoctorDiagnostics,
  runCliTestPrint,
  runDeviceGatewayMode,
  parsePageRange,
  calculateVerifiedPrice,
  detectImageFormat,
  convertImageToPdf,
  convertToPdf,
  preparePdfForPrinting,
  buildWindowsPrintOptions,
  printPdf,
  resolveSofficePath,
  createSupabaseStorageAdapter,
  initSupabaseStorage,
  isOrderEligibleForPrint,
  createAgent
};
