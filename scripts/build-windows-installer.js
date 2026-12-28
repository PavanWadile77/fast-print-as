#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFileSync } = require("child_process");
const bundleMod = require("./build-agent-bundle.js");

const ROOT_DIR = path.resolve(__dirname, "..");
const INSTALLER_SRC = path.join(ROOT_DIR, "installer", "FastPrintAgentApp.cs");
const INSTALLER_MANIFEST = path.join(ROOT_DIR, "installer", "app.manifest");
const VERSION_JSON_PATH = path.join(ROOT_DIR, "print-agent", "VERSION.json");
const DEFAULT_OUT_EXE = path.join(ROOT_DIR, "release-files", "FastPrint-Print-Agent-Setup.exe");

function findDotNetCsc() {
  const candidates = [
    "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
    "C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe"
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(".NET Framework 4.x C# compiler (csc.exe) not found on this machine.");
}

function resolveBuildMetadata(agentSrcDir) {
  let version = "2.2.0";
  const verPath = agentSrcDir ? path.join(agentSrcDir, "VERSION.json") : VERSION_JSON_PATH;
  if (fs.existsSync(verPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(verPath, "utf8"));
      if (parsed && parsed.version) version = String(parsed.version).trim();
    } catch {}
  }
  let gitSha = "local";
  try {
    gitSha = execFileSync("git", ["rev-parse", "--short=7", "HEAD"], { cwd: ROOT_DIR, encoding: "utf8", windowsHide: true }).trim() || "local";
  } catch {}
  const builtAtUtc = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const stamp = builtAtUtc.replace(/[-:T]/g, "").slice(0, 12);
  const buildId = `${version}-${stamp}-${gitSha}`;
  return { version, gitSha, builtAtUtc, buildId };
}

function buildWindowsInstaller({
  outExePath = DEFAULT_OUT_EXE,
  srcDir = path.join(ROOT_DIR, "print-agent"),
  csPath = INSTALLER_SRC,
  manifestPath = INSTALLER_MANIFEST
} = {}) {
  if (process.platform !== "win32") {
    throw new Error("Building FastPrint-Print-Agent-Setup.exe requires Windows (.NET Framework csc.exe).");
  }
  if (!fs.existsSync(csPath)) {
    throw new Error(`Missing C# installer source: ${csPath}`);
  }
  const csSource = fs.readFileSync(csPath, "utf8");
  for (const pat of bundleMod.BANNED_CONTENT_PATTERNS || []) {
    if (pat.test(csSource)) {
      throw new Error(`Blocked secret pattern detected in ${csPath}`);
    }
  }

  const csc = findDotNetCsc();
  const buildMeta = resolveBuildMetadata(srcDir);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fp-exe-build-"));
  const runtimeZipPath = path.join(tmpDir, "FastPrintAgentRuntime.zip");
  const buildInfoCsPath = path.join(tmpDir, "BuildInfo.g.cs");

  try {
    // Build strictly secretless runtime payload without nesting another EXE inside the resource
    bundleMod.buildAgentBundle({
      srcDir,
      outPath: runtimeZipPath,
      includeSetupExe: false
    });

    const esc = v => String(v || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const buildInfoSrc = [
      "using System.Reflection;",
      `[assembly: AssemblyVersion("${esc(buildMeta.version)}.0")]`,
      `[assembly: AssemblyFileVersion("${esc(buildMeta.version)}.0")]`,
      "namespace FastPrintAgentApp {",
      "  internal static class BuildMeta {",
      `    public const string Version = "${esc(buildMeta.version)}";`,
      `    public const string BuildId = "${esc(buildMeta.buildId)}";`,
      `    public const string BuiltAtUtc = "${esc(buildMeta.builtAtUtc)}";`,
      "  }",
      "}",
      ""
    ].join("\r\n");
    fs.writeFileSync(buildInfoCsPath, buildInfoSrc, "utf8");

    const outDir = path.dirname(path.resolve(outExePath));
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

    const args = [
      "/nologo",
      "/target:winexe",
      "/platform:anycpu",
      "/optimize+",
      "/utf8output",
      `/out:${path.resolve(outExePath)}`,
      `/resource:${runtimeZipPath},FastPrintAgentRuntime.zip`,
      "/r:System.dll",
      "/r:System.Core.dll",
      "/r:System.Drawing.dll",
      "/r:System.Windows.Forms.dll",
      "/r:System.IO.Compression.dll",
      "/r:System.IO.Compression.FileSystem.dll",
      "/r:System.ServiceProcess.dll",
      "/r:System.Web.Extensions.dll"
    ];
    if (fs.existsSync(manifestPath)) {
      args.push(`/win32manifest:${manifestPath}`);
    }
    args.push(csPath, buildInfoCsPath);

    execFileSync(csc, args, { encoding: "utf8", windowsHide: true });

    const stat = fs.statSync(outExePath);
    const hdr = fs.readFileSync(outExePath).subarray(0, 2).toString("ascii");
    if (hdr !== "MZ" || stat.size < 20000) {
      throw new Error(`Compiled installer validation failed (${outExePath}, bytes=${stat.size})`);
    }
    return {
      outExePath: path.resolve(outExePath),
      exeBytes: stat.size,
      runtimeZipBytes: fs.statSync(runtimeZipPath).size,
      cscPath: csc,
      buildId: buildMeta.buildId,
      version: buildMeta.version
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  let outExe = DEFAULT_OUT_EXE;
  let buildZipToo = false;
  let outZip = bundleMod.OUT_ZIP_PATH;

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out-exe" && argv[i + 1]) outExe = path.resolve(argv[++i]);
    else if (argv[i] === "--out-zip" && argv[i + 1]) outZip = path.resolve(argv[++i]);
    else if (argv[i] === "--with-zip") buildZipToo = true;
  }

  const exeRes = buildWindowsInstaller({ outExePath: outExe });
  console.log(`Built ${path.relative(ROOT_DIR, exeRes.outExePath) || exeRes.outExePath} (${exeRes.exeBytes} bytes, buildId=${exeRes.buildId}, runtime payload=${exeRes.runtimeZipBytes} bytes)`);
  if (buildZipToo) {
    const zipRes = bundleMod.buildAgentBundle({
      outPath: outZip,
      setupExePath: exeRes.outExePath,
      includeSetupExe: true
    });
    console.log(`Built ${path.relative(ROOT_DIR, zipRes.outPath) || zipRes.outPath} (${zipRes.zipBytes} bytes, ${zipRes.files.length} files, 0 secrets)`);
  }
}

module.exports = {
  DEFAULT_OUT_EXE,
  INSTALLER_SRC,
  INSTALLER_MANIFEST,
  findDotNetCsc,
  resolveBuildMetadata,
  buildWindowsInstaller
};
