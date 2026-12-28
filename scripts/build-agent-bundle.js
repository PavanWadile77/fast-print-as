#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const ROOT_DIR = path.resolve(__dirname, "..");
const AGENT_SRC_DIR = path.join(ROOT_DIR, "print-agent");
const OUT_ZIP_PATH = path.join(ROOT_DIR, "public", "downloads", "fastprint-print-agent.zip");
const DEFAULT_SETUP_EXE_PATH = path.join(ROOT_DIR, "release-files", "FastPrint-Print-Agent-Setup.exe");
const ZIP_ROOT_FOLDER = "fastprint-print-agent";
const CLI_SUBFOLDER = "advanced-cli";

const ALLOWED_CLI_RUNTIME_FILES = [
  "package.json",
  "agent.js",
  "resolve-node.ps1",
  "install-agent.bat",
  "start-agent.bat",
  "pair-agent.ps1",
  "install-autostart.ps1",
  "VERSION.json",
  "INSTALLATION.md",
  "TROUBLESHOOTING.md",
  "README.md",
  "README.txt"
];

const OPTIONAL_CLI_RUNTIME_FILES = ["package-lock.json"];

const BANNED_CONTENT_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /"private_key_id"\s*:/,
  /gserviceaccount\.com/i,
  /eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9\.[A-Za-z0-9_-]{20,}/,
  /rzp_(live|test)_[A-Za-z0-9]{10,}/
];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(date = new Date()) {
  const yr = Math.max(1980, date.getUTCFullYear()) - 1980;
  const mon = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hr = date.getUTCHours();
  const min = date.getUTCMinutes();
  const sec = Math.floor(date.getUTCSeconds() / 2);
  return {
    dosTime: ((hr & 0x1f) << 11) | ((min & 0x3f) << 5) | (sec & 0x1f),
    dosDate: ((yr & 0x7f) << 9) | ((mon & 0x0f) << 5) | (day & 0x1f)
  };
}

function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const compressed = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = compressed.length < raw.length;
    const payload = useDeflate ? compressed : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);
    const { dosTime, dosDate } = toDosTimeDate(entry.mtime || new Date("2026-12-28T00:00:00Z"));

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0x0800, 6);
    localHdr.writeUInt16LE(method, 8);
    localHdr.writeUInt16LE(dosTime, 10);
    localHdr.writeUInt16LE(dosDate, 12);
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(payload.length, 18);
    localHdr.writeUInt32LE(raw.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);

    localParts.push(localHdr, nameBuf, payload);

    const centHdr = Buffer.alloc(46);
    centHdr.writeUInt32LE(0x02014b50, 0);
    centHdr.writeUInt16LE(20, 4);
    centHdr.writeUInt16LE(20, 6);
    centHdr.writeUInt16LE(0x0800, 8);
    centHdr.writeUInt16LE(method, 10);
    centHdr.writeUInt16LE(dosTime, 12);
    centHdr.writeUInt16LE(dosDate, 14);
    centHdr.writeUInt32LE(crc, 16);
    centHdr.writeUInt32LE(payload.length, 20);
    centHdr.writeUInt32LE(raw.length, 24);
    centHdr.writeUInt16LE(nameBuf.length, 28);
    centHdr.writeUInt16LE(0, 30);
    centHdr.writeUInt16LE(0, 32);
    centHdr.writeUInt16LE(0, 34);
    centHdr.writeUInt16LE(0, 36);
    centHdr.writeUInt32LE(0, 38);
    centHdr.writeUInt32LE(offset, 42);

    centralParts.push(centHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + payload.length;
  }

  const centralDirSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function readZipEntries(zipBuf) {
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP archive: missing End of Central Directory record.");
  }
  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  const items = [];
  let ptr = cdOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (zipBuf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error(`Invalid ZIP central directory signature at index ${idx}.`);
    }
    const method = zipBuf.readUInt16LE(ptr + 10);
    const crc = zipBuf.readUInt32LE(ptr + 16);
    const compSize = zipBuf.readUInt32LE(ptr + 20);
    const uncompSize = zipBuf.readUInt32LE(ptr + 24);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extraLen = zipBuf.readUInt16LE(ptr + 30);
    const commentLen = zipBuf.readUInt16LE(ptr + 32);
    const localOffset = zipBuf.readUInt32LE(ptr + 42);
    const name = zipBuf.slice(ptr + 46, ptr + 46 + nameLen).toString("utf8");
    ptr += 46 + nameLen + extraLen + commentLen;

    if (zipBuf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid local file header for "${name}".`);
    }
    const lNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const lExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const compressedSlice = zipBuf.slice(dataStart, dataStart + compSize);
    const content = method === 8 ? zlib.inflateRawSync(compressedSlice) : compressedSlice;
    if (content.length !== uncompSize || crc32(content) !== crc) {
      throw new Error(`Corrupt ZIP entry checksum for "${name}".`);
    }
    items.push({ name, content });
  }
  return items;
}

function assertSafeBundleFile(relPath, buf) {
  const base = path.basename(relPath).toLowerCase();
  if (
    base.startsWith(".env") ||
    base === ".device.json" ||
    base === ".agent.pid.json" ||
    base === ".agent-status.json" ||
    base.includes("service-account") ||
    relPath.includes("secrets/")
  ) {
    throw new Error(`Blocked secret or private file from bundle: ${relPath}`);
  }
  if (base === "fastprint-print-agent-setup.exe") {
    if (buf.length < 20000 || buf.subarray(0, 2).toString("ascii") !== "MZ") {
      throw new Error(`Invalid Windows PE executable in bundle: ${relPath}`);
    }
    return;
  }
  const text = buf.toString("utf8");
  for (const re of BANNED_CONTENT_PATTERNS) {
    if (re.test(text)) {
      throw new Error(`Blocked secret pattern (${re}) found in bundle file: ${relPath}`);
    }
  }
}

function verifyAgentZipBuffer(zipBuf) {
  const entries = readZipEntries(zipBuf);
  const allowedRuntime = new Set([...ALLOWED_CLI_RUNTIME_FILES, ...OPTIONAL_CLI_RUNTIME_FILES]);
  const isCleanReleaseLayout = entries.some(e => e.name === `${ZIP_ROOT_FOLDER}/FastPrint-Print-Agent-Setup.exe`);

  for (const item of entries) {
    if (!item.name.startsWith(`${ZIP_ROOT_FOLDER}/`)) {
      throw new Error(`Unexpected ZIP root path: ${item.name}`);
    }
    const rel = item.name.slice(ZIP_ROOT_FOLDER.length + 1);
    if (isCleanReleaseLayout) {
      const okTop = rel === "FastPrint-Print-Agent-Setup.exe" || rel === "README.txt";
      const okCli = rel.startsWith(`${CLI_SUBFOLDER}/`) && allowedRuntime.has(rel.slice(CLI_SUBFOLDER.length + 1));
      if (!okTop && !okCli) {
        throw new Error(`Disallowed or misplaced file inside clean release bundle: ${rel}`);
      }
    } else if (!allowedRuntime.has(rel)) {
      throw new Error(`Disallowed file inside runtime payload bundle: ${rel}`);
    }
    assertSafeBundleFile(rel, item.content);
  }

  for (const reqFile of ALLOWED_CLI_RUNTIME_FILES) {
    const expectedPath = isCleanReleaseLayout && reqFile !== "README.txt"
      ? `${ZIP_ROOT_FOLDER}/${CLI_SUBFOLDER}/${reqFile}`
      : `${ZIP_ROOT_FOLDER}/${reqFile}`;
    if (!entries.some(e => e.name === expectedPath)) {
      throw new Error(`Missing required file in bundle: ${expectedPath}`);
    }
  }
  return entries.map(e => ({ name: e.name, bytes: e.content.length }));
}

function buildAgentBundle({
  srcDir = AGENT_SRC_DIR,
  outPath = OUT_ZIP_PATH,
  setupExePath = DEFAULT_SETUP_EXE_PATH,
  includeSetupExe = true
} = {}) {
  const hasSetupExe = Boolean(includeSetupExe && setupExePath && fs.existsSync(setupExePath));
  const entries = [];

  if (hasSetupExe) {
    const exeRaw = fs.readFileSync(setupExePath);
    assertSafeBundleFile("FastPrint-Print-Agent-Setup.exe", exeRaw);
    entries.push({
      name: `${ZIP_ROOT_FOLDER}/FastPrint-Print-Agent-Setup.exe`,
      data: exeRaw,
      mtime: fs.statSync(setupExePath).mtime
    });

    const readmeTxtPath = path.join(srcDir, "README.txt");
    if (!fs.existsSync(readmeTxtPath)) {
      throw new Error(`Missing required file: ${readmeTxtPath}`);
    }
    const txtRaw = fs.readFileSync(readmeTxtPath);
    assertSafeBundleFile("README.txt", txtRaw);
    entries.push({
      name: `${ZIP_ROOT_FOLDER}/README.txt`,
      data: txtRaw,
      mtime: fs.statSync(readmeTxtPath).mtime
    });
  }

  const allCliFiles = [...ALLOWED_CLI_RUNTIME_FILES, ...OPTIONAL_CLI_RUNTIME_FILES];
  for (const rel of allCliFiles) {
    const abs = path.join(srcDir, rel);
    if (!fs.existsSync(abs)) {
      if (OPTIONAL_CLI_RUNTIME_FILES.includes(rel)) continue;
      throw new Error(`Missing required agent file for bundle: ${abs}`);
    }
    const raw = fs.readFileSync(abs);
    assertSafeBundleFile(rel, raw);
    const entryName = hasSetupExe
      ? `${ZIP_ROOT_FOLDER}/${CLI_SUBFOLDER}/${rel}`
      : `${ZIP_ROOT_FOLDER}/${rel}`;
    entries.push({
      name: entryName,
      data: raw,
      mtime: fs.statSync(abs).mtime
    });
  }

  const zipBuf = buildZipBuffer(entries);
  const verified = verifyAgentZipBuffer(zipBuf);

  const outDir = path.dirname(outPath);
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(outPath, zipBuf);

  return {
    outPath,
    zipBytes: zipBuf.length,
    files: verified
  };
}

if (require.main === module) {
  const res = buildAgentBundle();
  console.log(`Built ${path.relative(ROOT_DIR, res.outPath)} (${res.zipBytes} bytes, ${res.files.length} files, 0 secrets):`);
  for (const f of res.files) {
    console.log(`  - ${f.name} (${f.bytes} bytes)`);
  }
}

module.exports = {
  ALLOWED_BUNDLE_FILES: ALLOWED_CLI_RUNTIME_FILES,
  ALLOWED_CLI_RUNTIME_FILES,
  OPTIONAL_BUNDLE_FILES: OPTIONAL_CLI_RUNTIME_FILES,
  BANNED_CONTENT_PATTERNS,
  OUT_ZIP_PATH,
  DEFAULT_SETUP_EXE_PATH,
  ZIP_ROOT_FOLDER,
  CLI_SUBFOLDER,
  buildZipBuffer,
  readZipEntries,
  verifyAgentZipBuffer,
  buildAgentBundle
};
