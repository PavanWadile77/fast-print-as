#!/usr/bin/env node
/**
 * FastPrint — Upload & Verify Signed Release APK in Supabase Public Storage (`app-downloads`)
 *
 * Reads SUPABASE_SERVICE_ROLE_KEY strictly from environment variable (never hardcoded or logged).
 * Optionally reads SUPABASE_URL (defaults to https://loxtnccfwlwmfjujrhiq.supabase.co).
 *
 * Usage:
 *   $env:SUPABASE_SERVICE_ROLE_KEY="<key>"
 *   node scripts/upload-android-apk.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const ROOT_DIR = path.resolve(__dirname, "..");
const DEFAULT_APK_PATH = path.join(ROOT_DIR, "release-files", "fastprint-android-release.apk");
const DEFAULT_SUPABASE_URL = "https://loxtnccfwlwmfjujrhiq.supabase.co";
const BUCKET = "app-downloads";
const OBJECT_NAME = "FastPrint.apk";

function verifyApkFileLooksValid(apkPath) {
  if (!fs.existsSync(apkPath)) {
    throw new Error(`Release APK not found at: ${apkPath}`);
  }
  const buf = fs.readFileSync(apkPath);
  if (buf.length < 100 * 1024) {
    throw new Error(`APK file unexpectedly small (${buf.length} bytes).`);
  }
  // APK files are ZIP containers starting with PK\x03\x04 and containing AndroidManifest.xml
  if (buf[0] !== 0x50 || buf[1] !== 0x4b || buf[2] !== 0x03 || buf[3] !== 0x04) {
    throw new Error("File does not start with valid APK/ZIP header (PK).");
  }
  if (!buf.includes(Buffer.from("AndroidManifest.xml"))) {
    throw new Error("Archive missing AndroidManifest.xml.");
  }
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  return { buffer: buf, size: buf.length, sha256 };
}

async function main() {
  const apkPath = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_APK_PATH;
  const supabaseUrl = (process.env.SUPABASE_URL || DEFAULT_SUPABASE_URL).replace(/\/+$/, "");
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

  const meta = verifyApkFileLooksValid(apkPath);
  console.log(`APK verified locally: ${apkPath} (${meta.size} bytes, SHA-256: ${meta.sha256})`);

  if (!serviceKey) {
    throw new Error(
      "Missing SUPABASE_SERVICE_ROLE_KEY environment variable. Set it in your local shell before uploading."
    );
  }

  const uploadUrl = `${supabaseUrl}/storage/v1/object/${BUCKET}/${OBJECT_NAME}`;
  const upRes = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${serviceKey}`,
      apikey: serviceKey,
      "Content-Type": "application/vnd.android.package-archive",
      "Cache-Control": "max-age=300",
      "x-upsert": "true"
    },
    body: meta.buffer
  });

  if (!upRes.ok) {
    const errText = await upRes.text().catch(() => "");
    throw new Error(`Supabase Storage upload failed (${upRes.status}): ${errText}`);
  }
  console.log(`Uploaded ${OBJECT_NAME} to bucket "${BUCKET}" (${upRes.status} OK).`);

  const publicDownloadUrl = `${supabaseUrl}/storage/v1/object/public/${BUCKET}/${OBJECT_NAME}?download=${OBJECT_NAME}`;
  const dlRes = await fetch(publicDownloadUrl, { method: "GET" });
  if (!dlRes.ok) {
    throw new Error(`Public download verification failed (${dlRes.status}).`);
  }
  const dlType = (dlRes.headers.get("content-type") || "").toLowerCase();
  const dlDisp = dlRes.headers.get("content-disposition") || "";
  const dlBytes = Buffer.from(await dlRes.arrayBuffer());
  const dlSha256 = crypto.createHash("sha256").update(dlBytes).digest("hex");

  if (!dlType.includes("application/vnd.android.package-archive") && !dlType.includes("application/octet-stream")) {
    throw new Error(`Unexpected Content-Type on download: ${dlType}`);
  }
  if (!dlDisp.includes(OBJECT_NAME)) {
    throw new Error(`Expected Content-Disposition with ${OBJECT_NAME}, got: ${dlDisp}`);
  }
  if (dlBytes.length !== meta.size || dlSha256 !== meta.sha256) {
    throw new Error(
      `Downloaded APK checksum mismatch! Expected ${meta.sha256} (${meta.size} bytes), got ${dlSha256} (${dlBytes.length} bytes).`
    );
  }

  console.log(JSON.stringify({
    ok: true,
    url: publicDownloadUrl,
    bytes: dlBytes.length,
    sha256: dlSha256,
    contentType: dlType,
    contentDisposition: dlDisp
  }, null, 2));
}

if (require.main === module) {
  main().catch(err => {
    console.error("APK upload failed:", err.message || err);
    process.exit(1);
  });
}

module.exports = { verifyApkFileLooksValid };
