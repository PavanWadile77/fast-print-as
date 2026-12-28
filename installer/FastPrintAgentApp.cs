using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.ServiceProcess;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("FastPrint Print Agent")]
[assembly: AssemblyDescription("FastPrint Windows Print Agent Setup Wizard and Control Center")]
[assembly: AssemblyCompany("FastPrint")]
[assembly: AssemblyProduct("FastPrint Print Agent")]
[assembly: AssemblyVersion("2.1.0.0")]
[assembly: AssemblyFileVersion("2.1.0.0")]

namespace FastPrintAgentApp
{
    internal static class AppConstants
    {
        public const string Version = "2.1.0";
        public const string DashboardUrl = "https://fast-print-shop.web.app";
        public const string GatewayBaseUrl = "https://loxtnccfwlwmfjujrhiq.supabase.co/functions/v1/agent-gateway";
        public const string NodeDistBaseUrl = "https://nodejs.org/dist/latest-v22.x";
        public const string ResourcePayloadName = "FastPrintAgentRuntime.zip";
        public const string InstalledExeName = "FastPrint-Print-Agent.exe";
        public const string SetupExeName = "FastPrint-Print-Agent-Setup.exe";
        public const string RunRegistryValue = "FastPrintPrintAgent";
        public static readonly Color BrandBlue = Color.FromArgb(37, 99, 235);       // #2563EB
        public static readonly Color BrandBlueHover = Color.FromArgb(29, 78, 216);  // #1D4ED8
        public static readonly Color BrandBlueSoft = Color.FromArgb(239, 246, 255); // #EFF6FF
        public static readonly Color CanvasBg = Color.FromArgb(248, 250, 252);      // #F8FAFC
        public static readonly Color SurfaceWhite = Color.White;
        public static readonly Color BorderSlate = Color.FromArgb(226, 232, 240);   // #E2E8F0
        public static readonly Color TextDark = Color.FromArgb(15, 23, 42);         // #0F172A
        public static readonly Color TextMuted = Color.FromArgb(71, 85, 105);       // #475569
        public static readonly Color OkGreen = Color.FromArgb(21, 128, 61);
        public static readonly Color OkGreenBg = Color.FromArgb(220, 252, 231);
        public static readonly Color WarnAmber = Color.FromArgb(180, 83, 9);
        public static readonly Color WarnAmberBg = Color.FromArgb(254, 243, 199);
        public static readonly Color ErrRed = Color.FromArgb(185, 28, 28);
        public static readonly Color ErrRedBg = Color.FromArgb(254, 226, 226);

        public static readonly string[] PreservedFiles = new string[]
        {
            ".device.json",
            ".env",
            ".agent.pid.json",
            ".agent-status.json"
        };
    }

    internal static class NativeWin
    {
        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        public static extern bool DestroyIcon(IntPtr handle);

        public static Icon CreateBrandIcon()
        {
            using (Bitmap bmp = new Bitmap(32, 32))
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);
                using (SolidBrush bg = new SolidBrush(AppConstants.BrandBlue))
                using (GraphicsPath path = CreateRoundedRect(new Rectangle(1, 1, 29, 29), 7))
                {
                    g.FillPath(bg, path);
                }
                using (Font f = new Font("Segoe UI", 11.5f, FontStyle.Bold, GraphicsUnit.Point))
                using (StringFormat sf = new StringFormat())
                {
                    sf.Alignment = StringAlignment.Center;
                    sf.LineAlignment = StringAlignment.Center;
                    g.DrawString("FP", f, Brushes.White, new RectangleF(1, 1, 30, 30), sf);
                }
                IntPtr hIcon = bmp.GetHicon();
                try
                {
                    return (Icon)Icon.FromHandle(hIcon).Clone();
                }
                finally
                {
                    DestroyIcon(hIcon);
                }
            }
        }

        public static GraphicsPath CreateRoundedRect(Rectangle bounds, int radius)
        {
            int d = radius * 2;
            GraphicsPath path = new GraphicsPath();
            path.AddArc(bounds.X, bounds.Y, d, d, 180, 90);
            path.AddArc(bounds.Right - d, bounds.Y, d, d, 270, 90);
            path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0, 90);
            path.AddArc(bounds.X, bounds.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }
    }

    internal sealed class NodeRuntimeInfo
    {
        public bool Found;
        public string NodeExe;
        public string NodeDir;
        public string NpmCliJs;
        public string NpmCmd;
        public string Version;
        public int Major;
    }

    internal sealed class PrinterRowInfo
    {
        public string Name;
        public string DriverName;
        public string PortName;
        public string ConnectionType;
        public string Status;
        public bool Online;
        public bool IsDefault;
        public bool Virtual;
        public string DetectedError;
    }

    internal sealed class ProcessExecResult
    {
        public int ExitCode;
        public string Stdout;
        public string Stderr;
    }

    internal static class AgentRuntimeHelper
    {
        private static readonly JavaScriptSerializer JsonSer = new JavaScriptSerializer() { MaxJsonLength = 8 * 1024 * 1024 };

        public static string DefaultInstallDir()
        {
            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (string.IsNullOrEmpty(localApp))
            {
                localApp = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "AppData", "Local");
            }
            return Path.Combine(localApp, "FastPrint", "PrintAgent");
        }

        public static string PortableNodeRoot()
        {
            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            return Path.Combine(localApp, "FastPrint", "nodejs");
        }

        public static bool HasEmbeddedPayload()
        {
            Assembly asm = Assembly.GetExecutingAssembly();
            return asm.GetManifestResourceInfo(AppConstants.ResourcePayloadName) != null;
        }

        public static bool IsInstalledRuntimeDir(string dir)
        {
            if (string.IsNullOrEmpty(dir) || !Directory.Exists(dir)) return false;
            return File.Exists(Path.Combine(dir, "agent.js")) && File.Exists(Path.Combine(dir, "package.json"));
        }

        public static ProcessExecResult RunProcess(string exePath, string arguments, string workDir, Dictionary<string, string> extraEnv, Action<string> onOutput, int timeoutMs)
        {
            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = exePath;
            psi.Arguments = arguments ?? "";
            psi.WorkingDirectory = string.IsNullOrEmpty(workDir) ? Environment.CurrentDirectory : workDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = Encoding.UTF8;
            psi.StandardErrorEncoding = Encoding.UTF8;
            if (extraEnv != null)
            {
                foreach (KeyValuePair<string, string> kv in extraEnv)
                {
                    psi.EnvironmentVariables[kv.Key] = kv.Value;
                }
            }

            StringBuilder outBuf = new StringBuilder();
            StringBuilder errBuf = new StringBuilder();
            using (Process p = new Process())
            {
                p.StartInfo = psi;
                p.OutputDataReceived += delegate(object s, DataReceivedEventArgs e)
                {
                    if (e.Data != null)
                    {
                        lock (outBuf) { outBuf.AppendLine(e.Data); }
                        if (onOutput != null) onOutput(e.Data);
                    }
                };
                p.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e)
                {
                    if (e.Data != null)
                    {
                        lock (errBuf) { errBuf.AppendLine(e.Data); }
                        if (onOutput != null) onOutput(e.Data);
                    }
                };
                p.Start();
                p.BeginOutputReadLine();
                p.BeginErrorReadLine();
                bool exited = p.WaitForExit(timeoutMs <= 0 ? 600000 : timeoutMs);
                if (!exited)
                {
                    try { p.Kill(); } catch { }
                    throw new System.TimeoutException("Process timed out: " + Path.GetFileName(exePath));
                }
                p.WaitForExit();
                return new ProcessExecResult
                {
                    ExitCode = p.ExitCode,
                    Stdout = outBuf.ToString(),
                    Stderr = errBuf.ToString()
                };
            }
        }

        public static string QuoteArg(string val)
        {
            if (val == null) return "\"\"";
            return "\"" + val.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
        }

        public static string CmdQuote(string val)
        {
            if (val == null) return "\"\"";
            return "\"" + val.Replace("\"", "\\\"") + "\"";
        }

        public static NodeRuntimeInfo FindNodeRuntime()
        {
            List<string> candidates = new List<string>();
            candidates.Add(Path.Combine(PortableNodeRoot(), "node.exe"));

            string progFiles = Environment.GetEnvironmentVariable("ProgramFiles");
            string progFiles86 = Environment.GetEnvironmentVariable("ProgramFiles(x86)");
            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string userProf = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

            if (!string.IsNullOrEmpty(progFiles)) candidates.Add(Path.Combine(progFiles, "nodejs", "node.exe"));
            if (!string.IsNullOrEmpty(progFiles86)) candidates.Add(Path.Combine(progFiles86, "nodejs", "node.exe"));
            if (!string.IsNullOrEmpty(localApp)) candidates.Add(Path.Combine(localApp, "Programs", "nodejs", "node.exe"));
            if (!string.IsNullOrEmpty(userProf)) candidates.Add(Path.Combine(userProf, "scoop", "apps", "nodejs-lts", "current", "node.exe"));

            string[] pathSources = new string[]
            {
                Environment.GetEnvironmentVariable("PATH"),
                Environment.GetEnvironmentVariable("Path", EnvironmentVariableTarget.User),
                Environment.GetEnvironmentVariable("Path", EnvironmentVariableTarget.Machine)
            };
            foreach (string rawPath in pathSources)
            {
                if (string.IsNullOrEmpty(rawPath)) continue;
                string[] parts = rawPath.Split(';');
                foreach (string part in parts)
                {
                    string clean = (part ?? "").Trim().Trim('"');
                    if (!string.IsNullOrEmpty(clean))
                    {
                        candidates.Add(Path.Combine(clean, "node.exe"));
                    }
                }
            }

            HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            NodeRuntimeInfo bestFound = null;
            foreach (string cand in candidates)
            {
                if (string.IsNullOrEmpty(cand)) continue;
                string full;
                try { full = Path.GetFullPath(cand); } catch { continue; }
                if (!seen.Add(full) || !File.Exists(full)) continue;

                try
                {
                    ProcessExecResult res = RunProcess(full, "-p \"process.versions.node\"", Path.GetDirectoryName(full), null, null, 8000);
                    if (res.ExitCode != 0) continue;
                    string ver = (res.Stdout ?? "").Trim();
                    Match m = Regex.Match(ver, @"^(\d+)\.");
                    if (!m.Success) continue;
                    int major = int.Parse(m.Groups[1].Value);
                    string dir = Path.GetDirectoryName(full);
                    string npmCli = Path.Combine(dir, "node_modules", "npm", "bin", "npm-cli.js");
                    string npmCmd = Path.Combine(dir, "npm.cmd");
                    bool hasNpm = File.Exists(npmCli) || File.Exists(npmCmd);
                    if (major >= 18 && hasNpm)
                    {
                        return new NodeRuntimeInfo
                        {
                            Found = true,
                            NodeExe = full,
                            NodeDir = dir,
                            NpmCliJs = File.Exists(npmCli) ? npmCli : "",
                            NpmCmd = File.Exists(npmCmd) ? npmCmd : "",
                            Version = "v" + ver,
                            Major = major
                        };
                    }
                    if (bestFound == null)
                    {
                        bestFound = new NodeRuntimeInfo
                        {
                            Found = false,
                            NodeExe = full,
                            NodeDir = dir,
                            Version = "v" + ver,
                            Major = major
                        };
                    }
                }
                catch { }
            }
            return bestFound ?? new NodeRuntimeInfo { Found = false, Version = "", Major = 0 };
        }

        public static NodeRuntimeInfo InstallPortableNodeLts(Action<string> log, Action<int> onPercent)
        {
            ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12 | (SecurityProtocolType)3072;
            string arch = Environment.Is64BitOperatingSystem ? "x64" : "x86";
            if (log != null) log("Checking official Node.js v22 LTS release manifest (" + arch + ")...");

            string shaText;
            using (WebClient wc = new WebClient())
            {
                wc.Encoding = Encoding.UTF8;
                wc.Headers[HttpRequestHeader.UserAgent] = "FastPrint-Setup/" + AppConstants.Version;
                shaText = wc.DownloadString(AppConstants.NodeDistBaseUrl + "/SHASUMS256.txt");
            }

            string archiveName = null;
            string expectedHash = null;
            Regex rx = new Regex("^([a-fA-F0-9]{64})\\s+(node-v22\\.\\d+\\.\\d+-win-" + arch + "\\.zip)\\s*$");
            string[] lines = shaText.Split(new char[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
            foreach (string ln in lines)
            {
                Match m = rx.Match(ln.Trim());
                if (m.Success)
                {
                    expectedHash = m.Groups[1].Value.ToLowerInvariant();
                    archiveName = m.Groups[2].Value;
                    break;
                }
            }
            if (string.IsNullOrEmpty(archiveName) || string.IsNullOrEmpty(expectedHash))
            {
                throw new InvalidOperationException("Could not find official Node.js v22 Windows archive in SHASUMS256.txt.");
            }

            string tmpRoot = Path.Combine(Path.GetTempPath(), "fp-node-" + Guid.NewGuid().ToString("N").Substring(0, 8));
            Directory.CreateDirectory(tmpRoot);
            try
            {
                string zipPath = Path.Combine(tmpRoot, archiveName);
                string extDir = Path.Combine(tmpRoot, "extract");
                string url = AppConstants.NodeDistBaseUrl + "/" + archiveName;
                if (log != null) log("Downloading signed Node.js archive: " + archiveName + "...");

                ManualResetEvent doneEvt = new ManualResetEvent(false);
                Exception dlErr = null;
                using (WebClient dl = new WebClient())
                {
                    dl.Headers[HttpRequestHeader.UserAgent] = "FastPrint-Setup/" + AppConstants.Version;
                    dl.DownloadProgressChanged += delegate(object s, DownloadProgressChangedEventArgs e)
                    {
                        if (onPercent != null) onPercent(e.ProgressPercentage);
                    };
                    dl.DownloadFileCompleted += delegate(object s, AsyncCompletedEventArgs e)
                    {
                        dlErr = e.Error;
                        doneEvt.Set();
                    };
                    dl.DownloadFileAsync(new Uri(url), zipPath);
                    doneEvt.WaitOne();
                }
                if (dlErr != null) throw dlErr;

                if (log != null) log("Verifying SHA-256 checksum of downloaded Node.js runtime...");
                string actualHash;
                using (FileStream fs = File.OpenRead(zipPath))
                using (SHA256 sha = SHA256.Create())
                {
                    byte[] h = sha.ComputeHash(fs);
                    actualHash = BitConverter.ToString(h).Replace("-", "").ToLowerInvariant();
                }
                if (!string.Equals(actualHash, expectedHash, StringComparison.OrdinalIgnoreCase))
                {
                    throw new InvalidDataException("SHA-256 checksum mismatch for " + archiveName + ".");
                }

                if (log != null) log("Extracting Node.js runtime to " + PortableNodeRoot() + "...");
                ZipFile.ExtractToDirectory(zipPath, extDir);
                string[] subDirs = Directory.GetDirectories(extDir);
                if (subDirs.Length == 0 || !File.Exists(Path.Combine(subDirs[0], "node.exe")))
                {
                    throw new InvalidDataException("Extracted Node.js archive did not contain node.exe.");
                }

                string targetRoot = PortableNodeRoot();
                string parentDir = Path.GetDirectoryName(targetRoot);
                Directory.CreateDirectory(parentDir);
                if (Directory.Exists(targetRoot))
                {
                    try { Directory.Delete(targetRoot, true); } catch { }
                }
                if (Directory.Exists(targetRoot))
                {
                    CopyDirectoryMerge(subDirs[0], targetRoot);
                }
                else
                {
                    Directory.Move(subDirs[0], targetRoot);
                }
            }
            finally
            {
                try { Directory.Delete(tmpRoot, true); } catch { }
            }

            NodeRuntimeInfo info = FindNodeRuntime();
            if (!info.Found)
            {
                throw new InvalidOperationException("Node.js runtime extracted cleanly, but npm verification failed.");
            }
            if (log != null) log("Node.js " + info.Version + " ready at " + info.NodeExe);
            return info;
        }

        public static void CopyDirectoryMerge(string sourceDir, string targetDir)
        {
            Directory.CreateDirectory(targetDir);
            foreach (string file in Directory.GetFiles(sourceDir))
            {
                string dest = Path.Combine(targetDir, Path.GetFileName(file));
                File.Copy(file, dest, true);
            }
            foreach (string dir in Directory.GetDirectories(sourceDir))
            {
                CopyDirectoryMerge(dir, Path.Combine(targetDir, Path.GetFileName(dir)));
            }
        }

        public static void ExtractEmbeddedRuntime(string targetDir, Action<string> log)
        {
            Directory.CreateDirectory(targetDir);
            Assembly asm = Assembly.GetExecutingAssembly();
            using (Stream stream = asm.GetManifestResourceStream(AppConstants.ResourcePayloadName))
            {
                if (stream == null)
                {
                    throw new InvalidOperationException("Embedded runtime resource (" + AppConstants.ResourcePayloadName + ") missing.");
                }
                using (ZipArchive archive = new ZipArchive(stream, ZipArchiveMode.Read))
                {
                    foreach (ZipArchiveEntry entry in archive.Entries)
                    {
                        if (string.IsNullOrEmpty(entry.Name)) continue;
                        string rel = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                        if (rel.StartsWith("fastprint-print-agent" + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                        {
                            rel = rel.Substring("fastprint-print-agent".Length + 1);
                        }
                        if (string.IsNullOrEmpty(rel)) continue;

                        string fileNameOnly = Path.GetFileName(rel);
                        bool isPreserved = false;
                        foreach (string p in AppConstants.PreservedFiles)
                        {
                            if (string.Equals(fileNameOnly, p, StringComparison.OrdinalIgnoreCase))
                            {
                                isPreserved = true;
                                break;
                            }
                        }

                        string destPath = Path.Combine(targetDir, rel);
                        string fullTargetDir = Path.GetFullPath(targetDir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar;
                        string fullDest = Path.GetFullPath(destPath);
                        if (!fullDest.StartsWith(fullTargetDir, StringComparison.OrdinalIgnoreCase))
                        {
                            throw new InvalidDataException("Blocked unsafe path traversal entry: " + entry.FullName);
                        }
                        if (isPreserved && File.Exists(fullDest)) continue;

                        Directory.CreateDirectory(Path.GetDirectoryName(fullDest));
                        using (Stream entryStream = entry.Open())
                        using (FileStream outStream = new FileStream(fullDest, FileMode.Create, FileAccess.Write, FileShare.None))
                        {
                            entryStream.CopyTo(outStream);
                        }
                    }
                }
            }
            if (log != null) log("Extracted FastPrint Print Agent files to " + targetDir);
        }

        public static void InstallOrVerifyDependencies(string targetDir, NodeRuntimeInfo nodeInfo, Action<string> log)
        {
            if (nodeInfo == null || !nodeInfo.Found)
            {
                throw new InvalidOperationException("Compatible Node.js 18+ runtime not available.");
            }

            string verifyExpr = "require('@supabase/supabase-js'); require('pdf-lib'); require('pdf-to-printer'); require('firebase-admin'); require('dotenv');";
            if (Directory.Exists(Path.Combine(targetDir, "node_modules")))
            {
                try
                {
                    ProcessExecResult preCheck = RunProcess(nodeInfo.NodeExe, "-e " + CmdQuote(verifyExpr), targetDir, null, null, 20000);
                    if (preCheck.ExitCode == 0)
                    {
                        if (log != null) log("Verified all existing Node.js print dependencies load cleanly.");
                        return;
                    }
                    if (log != null) log("Detected incomplete node_modules from a prior setup; repairing automatically...");
                }
                catch { }
            }

            Dictionary<string, string> env = new Dictionary<string, string>();
            string curPath = Environment.GetEnvironmentVariable("PATH") ?? "";
            env["PATH"] = nodeInfo.NodeDir + ";" + curPath;
            env["npm_config_update_notifier"] = "false";
            env["npm_config_fund"] = "false";
            env["npm_config_audit"] = "false";

            string lockPath = Path.Combine(targetDir, "package-lock.json");
            bool hasLock = File.Exists(lockPath);
            ProcessExecResult res = null;

            if (hasLock)
            {
                if (log != null) log("Running npm ci --omit=dev...");
                res = RunNpmCommand(nodeInfo, targetDir, "ci --omit=dev --no-audit --no-fund", env, log);
            }
            if (res == null || res.ExitCode != 0)
            {
                string nm = Path.Combine(targetDir, "node_modules");
                if (Directory.Exists(nm))
                {
                    if (log != null) log("Cleaning partial node_modules before npm install retry...");
                    try { Directory.Delete(nm, true); } catch { }
                }
                if (log != null) log("Running npm install --omit=dev...");
                res = RunNpmCommand(nodeInfo, targetDir, "install --omit=dev --no-audit --no-fund", env, log);
            }
            if (res.ExitCode != 0)
            {
                string errText = (res.Stderr + "\n" + res.Stdout).Trim();
                throw new InvalidOperationException("Dependency installation failed (npm exit " + res.ExitCode + "). " + FirstHelpfulLine(errText));
            }

            ProcessExecResult checkAfter = RunProcess(nodeInfo.NodeExe, "-e " + CmdQuote(verifyExpr), targetDir, env, null, 20000);
            if (checkAfter.ExitCode != 0)
            {
                throw new InvalidOperationException("Installed dependencies failed module verification: " + FirstHelpfulLine(checkAfter.Stderr));
            }
            if (log != null) log("All production dependencies installed and verified.");
        }

        private static ProcessExecResult RunNpmCommand(NodeRuntimeInfo nodeInfo, string targetDir, string npmArgs, Dictionary<string, string> env, Action<string> log)
        {
            if (!string.IsNullOrEmpty(nodeInfo.NpmCliJs) && File.Exists(nodeInfo.NpmCliJs))
            {
                string fullArgs = CmdQuote(nodeInfo.NpmCliJs) + " " + npmArgs;
                return RunProcess(nodeInfo.NodeExe, fullArgs, targetDir, env, log, 600000);
            }
            string cmdLine = "/c \"\"" + nodeInfo.NpmCmd + "\" " + npmArgs + "\"";
            return RunProcess("cmd.exe", cmdLine, targetDir, env, log, 600000);
        }

        public static string FirstHelpfulLine(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return "";
            string[] lines = raw.Split(new char[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
            for (int i = 0; i < lines.Length; i++)
            {
                string s = lines[i].Trim();
                if (!string.IsNullOrEmpty(s))
                {
                    return s.Length > 260 ? s.Substring(0, 260) + "..." : s;
                }
            }
            return "";
        }

        public static string CopySelfAsManagerExe(string targetDir)
        {
            string selfExe = Assembly.GetExecutingAssembly().Location;
            string destExe = Path.Combine(targetDir, AppConstants.InstalledExeName);
            if (!string.Equals(Path.GetFullPath(selfExe), Path.GetFullPath(destExe), StringComparison.OrdinalIgnoreCase))
            {
                File.Copy(selfExe, destExe, true);
            }
            return destExe;
        }

        public static void CreateShortcut(string lnkPath, string targetExe, string arguments, string workDir, string description)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(lnkPath));
            Dictionary<string, string> env = new Dictionary<string, string>();
            env["FP_LNK"] = lnkPath;
            env["FP_TARGET"] = targetExe;
            env["FP_ARGS"] = arguments ?? "";
            env["FP_WORKDIR"] = workDir;
            env["FP_DESC"] = description ?? "FastPrint Print Agent";
            string ps = "$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut($env:FP_LNK); $s.TargetPath = $env:FP_TARGET; $s.Arguments = $env:FP_ARGS; $s.WorkingDirectory = $env:FP_WORKDIR; $s.Description = $env:FP_DESC; $s.Save()";
            ProcessExecResult res = RunProcess("powershell.exe", "-NoProfile -ExecutionPolicy Bypass -Command " + CmdQuote(ps), workDir, env, null, 15000);
            if (res.ExitCode != 0)
            {
                throw new InvalidOperationException("Failed creating shortcut: " + FirstHelpfulLine(res.Stderr));
            }
        }

        public static void CreateAppShortcuts(string managerExe, string installDir, bool desktopShortcut)
        {
            string startMenuPrograms = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
            string startLnk = Path.Combine(startMenuPrograms, "FastPrint", "FastPrint Print Agent.lnk");
            CreateShortcut(startLnk, managerExe, "--manager", installDir, "Open FastPrint Print Agent Control Center");
            if (desktopShortcut)
            {
                string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                string deskLnk = Path.Combine(desktop, "FastPrint Print Agent.lnk");
                CreateShortcut(deskLnk, managerExe, "--manager", installDir, "FastPrint Print Agent");
            }
        }

        public static bool IsAutoStartEnabled(string installDir)
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey("Software\\Microsoft\\Windows\\CurrentVersion\\Run", false))
                {
                    if (key != null)
                    {
                        object v = key.GetValue(AppConstants.RunRegistryValue);
                        if (v != null && !string.IsNullOrEmpty(v.ToString())) return true;
                    }
                }
            }
            catch { }
            string startupLnk = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Startup), "FastPrint Print Agent.lnk");
            return File.Exists(startupLnk);
        }

        public static void SetAutoStartEnabled(string managerExe, string installDir, bool enabled)
        {
            string startupDir = Environment.GetFolderPath(Environment.SpecialFolder.Startup);
            string startupLnk = Path.Combine(startupDir, "FastPrint Print Agent.lnk");
            string legacyVbs = Path.Combine(startupDir, "FastPrint Print Agent.vbs");
            string localLegacyVbs = Path.Combine(installDir, "run-agent-hidden.vbs");

            try { if (File.Exists(legacyVbs)) File.Delete(legacyVbs); } catch { }
            try { if (File.Exists(localLegacyVbs)) File.Delete(localLegacyVbs); } catch { }

            if (!enabled)
            {
                try
                {
                    using (RegistryKey key = Registry.CurrentUser.OpenSubKey("Software\\Microsoft\\Windows\\CurrentVersion\\Run", true))
                    {
                        if (key != null) key.DeleteValue(AppConstants.RunRegistryValue, false);
                    }
                }
                catch { }
                try { if (File.Exists(startupLnk)) File.Delete(startupLnk); } catch { }
                return;
            }

            CreateShortcut(startupLnk, managerExe, "--background", installDir, "Starts FastPrint Print Agent cleanly at Windows sign-in");
            try
            {
                using (RegistryKey key = Registry.CurrentUser.CreateSubKey("Software\\Microsoft\\Windows\\CurrentVersion\\Run"))
                {
                    if (key != null)
                    {
                        key.SetValue(AppConstants.RunRegistryValue, "\"" + managerExe + "\" --background");
                    }
                }
            }
            catch { }
        }

        public static bool CheckSpoolerRunning(out string statusText)
        {
            try
            {
                using (ServiceController sc = new ServiceController("Spooler"))
                {
                    statusText = sc.Status.ToString();
                    return sc.Status == ServiceControllerStatus.Running;
                }
            }
            catch (Exception ex)
            {
                statusText = ex.Message;
                return false;
            }
        }

        public static bool CheckGatewayHealth(out int httpStatus, out string errorMsg)
        {
            ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12 | (SecurityProtocolType)3072;
            httpStatus = 0;
            errorMsg = "";
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(AppConstants.GatewayBaseUrl + "/health");
                req.Method = "GET";
                req.Timeout = 7000;
                req.UserAgent = "FastPrint-Setup/" + AppConstants.Version;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    httpStatus = (int)resp.StatusCode;
                    using (StreamReader sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                    {
                        string body = sr.ReadToEnd();
                        Dictionary<string, object> obj = ParseJsonDict(body);
                        if (obj != null && obj.ContainsKey("ok") && Convert.ToBoolean(obj["ok"]))
                        {
                            return true;
                        }
                        errorMsg = "Unexpected gateway health response.";
                        return false;
                    }
                }
            }
            catch (WebException wex)
            {
                if (wex.Response is HttpWebResponse)
                {
                    HttpWebResponse hr = (HttpWebResponse)wex.Response;
                    httpStatus = (int)hr.StatusCode;
                }
                errorMsg = wex.Message;
                return false;
            }
            catch (Exception ex)
            {
                errorMsg = ex.Message;
                return false;
            }
        }

        public static Dictionary<string, object> ParseJsonDict(string json)
        {
            if (string.IsNullOrEmpty(json)) return null;
            try
            {
                return JsonSer.Deserialize<Dictionary<string, object>>(json);
            }
            catch
            {
                return null;
            }
        }

        public static List<PrinterRowInfo> ParsePrintersFromAgentOutput(string json, out bool spoolerRunning, out string discoveryError)
        {
            spoolerRunning = false;
            discoveryError = "";
            List<PrinterRowInfo> rows = new List<PrinterRowInfo>();
            Dictionary<string, object> root = ParseJsonDict(json);
            if (root == null) return rows;
            if (root.ContainsKey("spoolerRunning")) spoolerRunning = Convert.ToBoolean(root["spoolerRunning"]);
            if (root.ContainsKey("error") && root["error"] != null) discoveryError = root["error"].ToString();
            if (!root.ContainsKey("printers") || root["printers"] == null) return rows;

            ArrayList list = root["printers"] as ArrayList;
            if (list == null) return rows;
            foreach (object itemObj in list)
            {
                Dictionary<string, object> p = itemObj as Dictionary<string, object>;
                if (p == null) continue;
                PrinterRowInfo info = new PrinterRowInfo();
                info.Name = GetStr(p, "name");
                info.DriverName = GetStr(p, "driver_name");
                info.PortName = GetStr(p, "port_name");
                info.ConnectionType = GetStr(p, "connection_type");
                info.Status = GetStr(p, "status");
                info.DetectedError = GetStr(p, "detected_error");
                info.Online = GetBool(p, "online");
                info.IsDefault = GetBool(p, "default");
                info.Virtual = GetBool(p, "virtual");
                if (string.IsNullOrEmpty(info.ConnectionType))
                {
                    info.ConnectionType = info.Virtual ? "Virtual" : "Local";
                }
                rows.Add(info);
            }
            return rows;
        }

        public static string GetStr(Dictionary<string, object> dict, string key)
        {
            object v;
            if (dict != null && dict.TryGetValue(key, out v) && v != null) return v.ToString();
            return "";
        }

        public static bool GetBool(Dictionary<string, object> dict, string key)
        {
            object v;
            if (dict != null && dict.TryGetValue(key, out v) && v != null)
            {
                try { return Convert.ToBoolean(v); } catch { }
            }
            return false;
        }

        public static Dictionary<string, object> ReadSafeDeviceMetadata(string installDir)
        {
            string devicePath = Path.Combine(installDir, ".device.json");
            if (!File.Exists(devicePath)) return null;
            try
            {
                Dictionary<string, object> raw = ParseJsonDict(File.ReadAllText(devicePath, Encoding.UTF8));
                if (raw == null || string.IsNullOrEmpty(GetStr(raw, "deviceId")) || string.IsNullOrEmpty(GetStr(raw, "shopId")))
                {
                    return null;
                }
                Dictionary<string, object> safe = new Dictionary<string, object>();
                safe["shopId"] = GetStr(raw, "shopId");
                safe["shopName"] = GetStr(raw, "shopName");
                safe["deviceId"] = GetStr(raw, "deviceId");
                safe["pairedAt"] = GetStr(raw, "pairedAt");
                return safe;
            }
            catch
            {
                return null;
            }
        }

        public static Dictionary<string, object> ReadAgentStatusFile(string installDir)
        {
            string statusPath = Path.Combine(installDir, ".agent-status.json");
            if (!File.Exists(statusPath)) return null;
            try
            {
                return ParseJsonDict(File.ReadAllText(statusPath, Encoding.UTF8));
            }
            catch
            {
                return null;
            }
        }

        public static string SerializeJson(object obj)
        {
            return JsonSer.Serialize(obj);
        }
    }

    internal sealed class FastPrintMainForm : Form
    {
        private readonly bool startAsManager;
        private readonly bool startInBackground;
        private string installDir;
        private NodeRuntimeInfo nodeInfo;
        private int currentStep = 0; // 0..4 wizard steps, 5 manager dashboard

        private Panel headerPanel;
        private Label lblHeaderTitle;
        private Label lblHeaderSub;
        private Label lblStepBadge;
        private Panel contentPanel;
        private Panel[] panels = new Panel[6];
        private Panel footerPanel;
        private Button btnBack;
        private Button btnNext;

        // Step 0: Welcome
        private TextBox txtInstallDir;
        private Button btnBrowseDir;
        private CheckBox chkDesktopShortcut;
        private Label lblExistingNotice;

        // Step 1: System check
        private Label[] lblChecks = new Label[5];
        private Label[] lblCheckDetails = new Label[5];
        private Button btnRecheckSys;

        // Step 2: Setup & Node
        private ProgressBar prgSetup;
        private Label lblSetupStatus;
        private TextBox txtSetupLog;
        private Button btnRetryInstall;
        private Button btnBrowseNode;
        private volatile bool setupBusy = false;
        private volatile bool setupDone = false;

        // Step 3: Pairing
        private Panel pnlAlreadyPaired;
        private Label lblPairedInfo;
        private Button btnKeepPairing;
        private TextBox txtPairCode;
        private TextBox txtDeviceName;
        private Button btnPairNow;
        private Label lblPairStatus;
        private volatile bool pairOk = false;

        // Step 4: Printers & Autostart
        private ListView lvWizardPrinters;
        private CheckBox chkWizardShowVirtual;
        private CheckBox chkWizardAutostart;
        private Button btnWizardRefreshPrinters;
        private Button btnWizardTestPrint;
        private Label lblWizardPrinterStatus;

        // Step 5: Control Center
        private Label lblMgrStatusBadge;
        private Label lblMgrShopVal;
        private Label lblMgrDeviceVal;
        private Label lblMgrPrinterVal;
        private Label lblMgrHeartbeatVal;
        private Button btnMgrStart;
        private Button btnMgrStop;
        private Button btnMgrRestart;
        private Button btnMgrHideTray;
        private CheckBox chkMgrAutostart;
        private ListView lvMgrPrinters;
        private CheckBox chkMgrShowVirtual;
        private Button btnMgrRefreshPrinters;
        private Button btnMgrTestPrint;
        private Button btnMgrRepair;
        private Button btnMgrDiagnostics;
        private TextBox txtMgrLogs;
        private Label lblMgrLastAction;

        // Tray & Process Supervisor
        private NotifyIcon trayIcon;
        private ContextMenuStrip trayMenu;
        private System.Windows.Forms.Timer statusTimer;
        private Process managedAgentProc;
        private volatile bool stopRequested = false;
        private volatile bool allowTrueExit = false;
        private readonly object procLock = new object();

        public FastPrintMainForm(bool asManager, bool asBackground, string initialDir)
        {
            startAsManager = asManager;
            startInBackground = asBackground;
            installDir = initialDir;
            InitializeChrome();
            BuildAllPanels();
            InitTray();

            if (startAsManager)
            {
                nodeInfo = AgentRuntimeHelper.FindNodeRuntime();
                ShowStep(5);
                StartAgentSupervisorIfPaired();
            }
            else
            {
                ShowStep(0);
            }
        }

        private void InitializeChrome()
        {
            Text = "FastPrint Print Agent (v" + AppConstants.Version + ")";
            Size = new Size(840, 620);
            MinimumSize = new Size(760, 560);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = AppConstants.CanvasBg;
            ForeColor = AppConstants.TextDark;
            Font = new Font("Segoe UI", 9.5f, FontStyle.Regular);
            Icon = NativeWin.CreateBrandIcon();
            FormClosing += OnMainFormClosing;
            Shown += OnMainFormShown;

            headerPanel = new Panel();
            headerPanel.Dock = DockStyle.Top;
            headerPanel.Height = 68;
            headerPanel.BackColor = AppConstants.BrandBlue;
            headerPanel.Padding = new Padding(20, 12, 20, 12);

            lblHeaderTitle = new Label();
            lblHeaderTitle.Text = "FastPrint Windows Print Agent";
            lblHeaderTitle.Font = new Font("Segoe UI", 14f, FontStyle.Bold);
            lblHeaderTitle.ForeColor = Color.White;
            lblHeaderTitle.Location = new Point(20, 10);
            lblHeaderTitle.AutoSize = true;

            lblHeaderSub = new Label();
            lblHeaderSub.Text = "Setup Wizard & Printer Control Center";
            lblHeaderSub.Font = new Font("Segoe UI", 9.5f, FontStyle.Regular);
            lblHeaderSub.ForeColor = Color.FromArgb(219, 234, 254);
            lblHeaderSub.Location = new Point(22, 38);
            lblHeaderSub.AutoSize = true;

            lblStepBadge = new Label();
            lblStepBadge.Text = "Step 1 of 5";
            lblStepBadge.Font = new Font("Segoe UI", 9f, FontStyle.Bold);
            lblStepBadge.ForeColor = Color.White;
            lblStepBadge.BackColor = AppConstants.BrandBlueHover;
            lblStepBadge.AutoSize = true;
            lblStepBadge.Padding = new Padding(10, 5, 10, 5);
            lblStepBadge.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            lblStepBadge.Location = new Point(680, 18);

            headerPanel.Controls.Add(lblHeaderTitle);
            headerPanel.Controls.Add(lblHeaderSub);
            headerPanel.Controls.Add(lblStepBadge);

            footerPanel = new Panel();
            footerPanel.Dock = DockStyle.Bottom;
            footerPanel.Height = 60;
            footerPanel.BackColor = AppConstants.SurfaceWhite;
            footerPanel.Paint += delegate(object s, PaintEventArgs e)
            {
                using (Pen p = new Pen(AppConstants.BorderSlate))
                {
                    e.Graphics.DrawLine(p, 0, 0, footerPanel.Width, 0);
                }
            };

            btnBack = MakeSecondaryButton("<- Back");
            btnBack.Location = new Point(20, 13);
            btnBack.Size = new Size(105, 34);
            btnBack.Click += delegate { OnBackClicked(); };

            btnNext = MakePrimaryButton("Continue ->");
            btnNext.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnNext.Location = new Point(665, 13);
            btnNext.Size = new Size(135, 34);
            btnNext.Click += delegate { OnNextClicked(); };

            footerPanel.Controls.Add(btnBack);
            footerPanel.Controls.Add(btnNext);

            contentPanel = new Panel();
            contentPanel.Dock = DockStyle.Fill;
            contentPanel.Padding = new Padding(20);
            contentPanel.BackColor = AppConstants.CanvasBg;

            Controls.Add(contentPanel);
            Controls.Add(footerPanel);
            Controls.Add(headerPanel);
        }

        private void OnMainFormShown(object sender, EventArgs e)
        {
            if (startInBackground)
            {
                HideToTray(false);
            }
        }

        private void OnMainFormClosing(object sender, FormClosingEventArgs e)
        {
            if (!allowTrueExit && currentStep == 5 && IsAgentActive())
            {
                e.Cancel = true;
                HideToTray(true);
                return;
            }
            StopAgentSupervisor(true);
            if (trayIcon != null) { trayIcon.Visible = false; trayIcon.Dispose(); }
            if (statusTimer != null) { statusTimer.Stop(); statusTimer.Dispose(); }
        }

        private void HideToTray(bool showBalloon)
        {
            Hide();
            if (trayIcon != null)
            {
                trayIcon.Visible = true;
                if (showBalloon)
                {
                    trayIcon.ShowBalloonTip(2500, "FastPrint Print Agent", "Still running cleanly in the background. Right-click this tray icon to manage or exit.", ToolTipIcon.Info);
                }
            }
        }

        private void InitTray()
        {
            trayMenu = new ContextMenuStrip();
            trayMenu.Items.Add("Open FastPrint Print Agent", null, delegate { Show(); WindowState = FormWindowState.Normal; Activate(); });
            trayMenu.Items.Add(new ToolStripSeparator());
            trayMenu.Items.Add("Start Agent", null, delegate { StartAgentSupervisorIfPaired(); });
            trayMenu.Items.Add("Stop Agent", null, delegate { StopAgentSupervisor(false); RefreshManagerUi(); });
            trayMenu.Items.Add("Restart Agent", null, delegate { RestartAgentSupervisor(); });
            trayMenu.Items.Add(new ToolStripSeparator());
            trayMenu.Items.Add("Exit FastPrint Agent", null, delegate
            {
                allowTrueExit = true;
                Close();
            });

            trayIcon = new NotifyIcon();
            trayIcon.Icon = Icon;
            trayIcon.Text = "FastPrint Print Agent";
            trayIcon.ContextMenuStrip = trayMenu;
            trayIcon.Visible = startAsManager;
            trayIcon.DoubleClick += delegate { Show(); WindowState = FormWindowState.Normal; Activate(); };

            statusTimer = new System.Windows.Forms.Timer();
            statusTimer.Interval = 2000;
            statusTimer.Tick += delegate { if (currentStep == 5) RefreshManagerUi(); };
            statusTimer.Start();
        }

        private Button MakePrimaryButton(string text)
        {
            Button b = new Button();
            b.Text = text;
            b.BackColor = AppConstants.BrandBlue;
            b.ForeColor = Color.White;
            b.FlatStyle = FlatStyle.Flat;
            b.FlatAppearance.BorderSize = 0;
            b.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            b.Cursor = Cursors.Hand;
            return b;
        }

        private Button MakeSecondaryButton(string text)
        {
            Button b = new Button();
            b.Text = text;
            b.BackColor = Color.White;
            b.ForeColor = AppConstants.TextDark;
            b.FlatStyle = FlatStyle.Flat;
            b.FlatAppearance.BorderColor = AppConstants.BorderSlate;
            b.FlatAppearance.BorderSize = 1;
            b.Font = new Font("Segoe UI", 9.5f, FontStyle.Regular);
            b.Cursor = Cursors.Hand;
            return b;
        }

        private Panel CreateWhiteCard(int x, int y, int w, int h)
        {
            Panel card = new Panel();
            card.Location = new Point(x, y);
            card.Size = new Size(w, h);
            card.BackColor = AppConstants.SurfaceWhite;
            card.Paint += delegate(object s, PaintEventArgs e)
            {
                using (Pen p = new Pen(AppConstants.BorderSlate))
                {
                    e.Graphics.DrawRectangle(p, 0, 0, card.Width - 1, card.Height - 1);
                }
            };
            return card;
        }

        private void BuildAllPanels()
        {
            for (int i = 0; i < panels.Length; i++)
            {
                Panel p = new Panel();
                p.Dock = DockStyle.Fill;
                p.Visible = false;
                p.BackColor = AppConstants.CanvasBg;
                panels[i] = p;
                contentPanel.Controls.Add(p);
            }
            BuildWelcomePanel(panels[0]);
            BuildSysCheckPanel(panels[1]);
            BuildInstallPanel(panels[2]);
            BuildPairPanel(panels[3]);
            BuildPrinterWizardPanel(panels[4]);
            BuildManagerPanel(panels[5]);
        }

        private void BuildWelcomePanel(Panel p)
        {
            Panel card = CreateWhiteCard(0, 0, 775, 430);
            card.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;

            Label h1 = new Label();
            h1.Text = "Welcome to FastPrint Print Agent";
            h1.Font = new Font("Segoe UI", 15f, FontStyle.Bold);
            h1.Location = new Point(24, 22);
            h1.AutoSize = true;

            Label lead = new Label();
            lead.Text = "Connect this Windows PC and your shop printers cleanly to your FastPrint shop account. Standard user permissions work automatically — no technical commands needed.";
            lead.ForeColor = AppConstants.TextMuted;
            lead.Location = new Point(24, 58);
            lead.Size = new Size(720, 42);

            Label steps = new Label();
            steps.Text = "What this setup will do:\r\n" +
                         "  1. Check Windows 10/11 compatibility, Print Spooler & FastPrint connectivity\r\n" +
                         "  2. Verify or set up Node.js 22 LTS & printing modules cleanly\r\n" +
                         "  3. Connect this PC to your shop using a 1-time Pairing Code\r\n" +
                         "  4. Detect installed USB & Network printers and run a Test Print";
            steps.BackColor = AppConstants.BrandBlueSoft;
            steps.ForeColor = AppConstants.TextDark;
            steps.Location = new Point(24, 110);
            steps.Size = new Size(720, 108);
            steps.Padding = new Padding(14, 12, 14, 12);

            Label lblDir = new Label();
            lblDir.Text = "Installation Folder (no administrator password required):";
            lblDir.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            lblDir.Location = new Point(24, 236);
            lblDir.AutoSize = true;

            txtInstallDir = new TextBox();
            txtInstallDir.Text = installDir;
            txtInstallDir.Location = new Point(24, 262);
            txtInstallDir.Size = new Size(610, 26);
            txtInstallDir.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;

            btnBrowseDir = MakeSecondaryButton("Browse...");
            btnBrowseDir.Location = new Point(644, 260);
            btnBrowseDir.Size = new Size(100, 28);
            btnBrowseDir.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnBrowseDir.Click += delegate
            {
                using (FolderBrowserDialog fbd = new FolderBrowserDialog())
                {
                    fbd.SelectedPath = txtInstallDir.Text;
                    if (fbd.ShowDialog() == DialogResult.OK)
                    {
                        txtInstallDir.Text = Path.Combine(fbd.SelectedPath, "FastPrintAgent");
                        UpdateExistingInstallBanner();
                    }
                }
            };

            chkDesktopShortcut = new CheckBox();
            chkDesktopShortcut.Text = "Create a Desktop shortcut (FastPrint Print Agent)";
            chkDesktopShortcut.Checked = true;
            chkDesktopShortcut.Location = new Point(24, 304);
            chkDesktopShortcut.AutoSize = true;

            lblExistingNotice = new Label();
            lblExistingNotice.Location = new Point(24, 344);
            lblExistingNotice.Size = new Size(720, 48);
            lblExistingNotice.ForeColor = AppConstants.OkGreen;
            lblExistingNotice.BackColor = AppConstants.OkGreenBg;
            lblExistingNotice.Padding = new Padding(12, 10, 12, 10);
            lblExistingNotice.Visible = false;

            card.Controls.AddRange(new Control[] { h1, lead, steps, lblDir, txtInstallDir, btnBrowseDir, chkDesktopShortcut, lblExistingNotice });
            p.Controls.Add(card);
            UpdateExistingInstallBanner();
        }

        private void UpdateExistingInstallBanner()
        {
            string dir = (txtInstallDir.Text ?? "").Trim();
            Dictionary<string, object> existingDevice = AgentRuntimeHelper.ReadSafeDeviceMetadata(dir);
            if (existingDevice != null)
            {
                lblExistingNotice.Text = "Existing pairing detected for \"" + AgentRuntimeHelper.GetStr(existingDevice, "shopName") + "\". Upgrading preserves your shop pairing safely.";
                lblExistingNotice.Visible = true;
            }
            else if (AgentRuntimeHelper.IsInstalledRuntimeDir(dir))
            {
                lblExistingNotice.Text = "Existing FastPrint installation folder detected. Setup will update runtime files cleanly.";
                lblExistingNotice.Visible = true;
            }
            else
            {
                lblExistingNotice.Visible = false;
            }
        }

        private void BuildSysCheckPanel(Panel p)
        {
            Panel card = CreateWhiteCard(0, 0, 775, 430);
            card.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;

            Label h1 = new Label();
            h1.Text = "System Compatibility Check";
            h1.Font = new Font("Segoe UI", 14f, FontStyle.Bold);
            h1.Location = new Point(24, 20);
            h1.AutoSize = true;

            Label sub = new Label();
            sub.Text = "Verifying Windows compatibility, print spooler, network access, and Node.js before setup.";
            sub.ForeColor = AppConstants.TextMuted;
            sub.Location = new Point(24, 52);
            sub.AutoSize = true;

            string[] titles = new string[]
            {
                "1. Windows OS & Architecture",
                "2. Install Folder & Disk Space",
                "3. Windows Print Spooler Service",
                "4. FastPrint Gateway Connection",
                "5. Node.js 18+ & npm Availability"
            };
            int y = 90;
            for (int i = 0; i < 5; i++)
            {
                Label badge = new Label();
                badge.Text = "Checking...";
                badge.TextAlign = ContentAlignment.MiddleCenter;
                badge.Font = new Font("Segoe UI", 8.5f, FontStyle.Bold);
                badge.BackColor = AppConstants.BrandBlueSoft;
                badge.ForeColor = AppConstants.BrandBlue;
                badge.Location = new Point(24, y);
                badge.Size = new Size(105, 24);
                lblChecks[i] = badge;

                Label title = new Label();
                title.Text = titles[i];
                title.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
                title.Location = new Point(142, y + 2);
                title.AutoSize = true;

                Label det = new Label();
                det.Text = "Pending...";
                det.ForeColor = AppConstants.TextMuted;
                det.Location = new Point(142, y + 24);
                det.Size = new Size(600, 22);
                lblCheckDetails[i] = det;

                card.Controls.Add(badge);
                card.Controls.Add(title);
                card.Controls.Add(det);
                y += 56;
            }

            btnRecheckSys = MakeSecondaryButton("Re-Check System");
            btnRecheckSys.Location = new Point(24, 376);
            btnRecheckSys.Size = new Size(150, 32);
            btnRecheckSys.Click += delegate { RunSystemCompatibilityChecks(); };

            card.Controls.AddRange(new Control[] { h1, sub, btnRecheckSys });
            p.Controls.Add(card);
        }

        private void RunSystemCompatibilityChecks()
        {
            installDir = (txtInstallDir.Text ?? "").Trim();
            btnRecheckSys.Enabled = false;
            btnNext.Enabled = false;
            for (int i = 0; i < 5; i++)
            {
                lblChecks[i].Text = "Checking...";
                lblChecks[i].BackColor = AppConstants.BrandBlueSoft;
                lblChecks[i].ForeColor = AppConstants.BrandBlue;
                lblCheckDetails[i].Text = "Running check...";
            }

            ThreadPool.QueueUserWorkItem(delegate
            {
                // 1. OS Check
                bool osOk = Environment.OSVersion.Platform == PlatformID.Win32NT && Environment.OSVersion.Version.Major >= 10;
                string arch = Environment.Is64BitOperatingSystem ? "64-bit" : "32-bit";
                SetCheckRow(0, osOk ? "PASS" : "WARN", osOk ? AppConstants.OkGreen : AppConstants.WarnAmber, osOk ? AppConstants.OkGreenBg : AppConstants.WarnAmberBg,
                    "Windows NT " + Environment.OSVersion.Version + " (" + arch + ")");

                // 2. Folder + disk
                bool diskOk = false;
                string diskDetail = "";
                try
                {
                    string root = Path.GetPathRoot(Path.GetFullPath(installDir));
                    DriveInfo di = new DriveInfo(root);
                    long freeMb = di.AvailableFreeSpace / (1024 * 1024);
                    diskOk = freeMb >= 150;
                    diskDetail = "Target: " + installDir + " (" + freeMb + " MB free)";
                }
                catch (Exception ex)
                {
                    diskDetail = "Folder error: " + ex.Message;
                }
                SetCheckRow(1, diskOk ? "PASS" : "FAIL", diskOk ? AppConstants.OkGreen : AppConstants.ErrRed, diskOk ? AppConstants.OkGreenBg : AppConstants.ErrRedBg, diskDetail);

                // 3. Spooler
                string spoolSt;
                bool spoolOk = AgentRuntimeHelper.CheckSpoolerRunning(out spoolSt);
                SetCheckRow(2, spoolOk ? "RUNNING" : "WARN", spoolOk ? AppConstants.OkGreen : AppConstants.WarnAmber, spoolOk ? AppConstants.OkGreenBg : AppConstants.WarnAmberBg,
                    spoolOk ? "Print Spooler service is Running (USB & Network printers supported)" : "Print Spooler status: " + spoolSt + " (start Print Spooler in Services for physical printing)");

                // 4. Gateway
                int httpCode;
                string gwErr;
                bool gwOk = AgentRuntimeHelper.CheckGatewayHealth(out httpCode, out gwErr);
                SetCheckRow(3, gwOk ? "ONLINE" : "WARN", gwOk ? AppConstants.OkGreen : AppConstants.ErrRed, gwOk ? AppConstants.OkGreenBg : AppConstants.ErrRedBg,
                    gwOk ? "Connected to FastPrint Gateway (HTTP " + httpCode + ")" : "Unreachable (" + gwErr + ") — check internet/proxy before pairing");

                // 5. Node.js
                NodeRuntimeInfo found = AgentRuntimeHelper.FindNodeRuntime();
                nodeInfo = found;
                if (found.Found)
                {
                    SetCheckRow(4, "READY", AppConstants.OkGreen, AppConstants.OkGreenBg,
                        "Detected Node.js " + found.Version + " + npm at " + found.NodeExe);
                }
                else
                {
                    string extra = !string.IsNullOrEmpty(found.Version)
                        ? "Old Node.js " + found.Version + " found — Setup will configure Node.js v22 LTS cleanly without Admin rights"
                        : "Node.js not found — Setup will install verified Node.js v22 LTS automatically (no winget/Admin needed)";
                    SetCheckRow(4, "AUTO SETUP", AppConstants.BrandBlue, AppConstants.BrandBlueSoft, extra);
                }

                SafeUi(delegate
                {
                    btnRecheckSys.Enabled = true;
                    btnNext.Enabled = diskOk;
                });
            });
        }

        private void SetCheckRow(int idx, string badge, Color fg, Color bg, string detail)
        {
            SafeUi(delegate
            {
                lblChecks[idx].Text = badge;
                lblChecks[idx].ForeColor = fg;
                lblChecks[idx].BackColor = bg;
                lblCheckDetails[idx].Text = detail;
            });
        }

        private void BuildInstallPanel(Panel p)
        {
            Panel card = CreateWhiteCard(0, 0, 775, 430);
            card.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;

            Label h1 = new Label();
            h1.Text = "Node.js & Dependency Setup";
            h1.Font = new Font("Segoe UI", 14f, FontStyle.Bold);
            h1.Location = new Point(24, 20);
            h1.AutoSize = true;

            lblSetupStatus = new Label();
            lblSetupStatus.Text = "Ready to install FastPrint runtime files and print dependencies.";
            lblSetupStatus.ForeColor = AppConstants.TextMuted;
            lblSetupStatus.Location = new Point(24, 54);
            lblSetupStatus.Size = new Size(720, 24);

            prgSetup = new ProgressBar();
            prgSetup.Location = new Point(24, 86);
            prgSetup.Size = new Size(720, 22);
            prgSetup.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;

            txtSetupLog = new TextBox();
            txtSetupLog.Multiline = true;
            txtSetupLog.ReadOnly = true;
            txtSetupLog.ScrollBars = ScrollBars.Vertical;
            txtSetupLog.Font = new Font("Consolas", 9f);
            txtSetupLog.BackColor = Color.FromArgb(248, 250, 252);
            txtSetupLog.Location = new Point(24, 120);
            txtSetupLog.Size = new Size(720, 245);
            txtSetupLog.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;

            btnRetryInstall = MakeSecondaryButton("Retry Setup");
            btnRetryInstall.Location = new Point(24, 378);
            btnRetryInstall.Size = new Size(130, 32);
            btnRetryInstall.Visible = false;
            btnRetryInstall.Click += delegate { RunSetupInstallation(); };

            btnBrowseNode = MakeSecondaryButton("Select Existing node.exe...");
            btnBrowseNode.Location = new Point(164, 378);
            btnBrowseNode.Size = new Size(200, 32);
            btnBrowseNode.Visible = false;
            btnBrowseNode.Click += delegate
            {
                using (OpenFileDialog ofd = new OpenFileDialog())
                {
                    ofd.Filter = "Node.js Executable (node.exe)|node.exe";
                    if (ofd.ShowDialog() == DialogResult.OK)
                    {
                        string dir = Path.GetDirectoryName(ofd.FileName);
                        Environment.SetEnvironmentVariable("PATH", dir + ";" + Environment.GetEnvironmentVariable("PATH"));
                        RunSetupInstallation();
                    }
                }
            };

            card.Controls.AddRange(new Control[] { h1, lblSetupStatus, prgSetup, txtSetupLog, btnRetryInstall, btnBrowseNode });
            p.Controls.Add(card);
        }

        private void AppendSetupLog(string line)
        {
            if (string.IsNullOrEmpty(line)) return;
            SafeUi(delegate
            {
                txtSetupLog.AppendText(line + "\r\n");
            });
        }

        private void RunSetupInstallation()
        {
            if (setupBusy) return;
            setupBusy = true;
            setupDone = false;
            btnRetryInstall.Visible = false;
            btnBrowseNode.Visible = false;
            btnBack.Enabled = false;
            btnNext.Enabled = false;
            txtSetupLog.Clear();
            prgSetup.Value = 10;
            lblSetupStatus.ForeColor = AppConstants.TextMuted;
            lblSetupStatus.Text = "Preparing installation folder...";

            bool wantDesktop = chkDesktopShortcut.Checked;
            string target = installDir;

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    AppendSetupLog("[1/4] Extracting FastPrint runtime into: " + target);
                    AgentRuntimeHelper.ExtractEmbeddedRuntime(target, AppendSetupLog);
                    SafeUi(delegate { prgSetup.Value = 28; lblSetupStatus.Text = "Checking Node.js >= 18 runtime..."; });

                    NodeRuntimeInfo found = AgentRuntimeHelper.FindNodeRuntime();
                    if (!found.Found)
                    {
                        SafeUi(delegate { lblSetupStatus.Text = "Downloading & verifying Node.js v22 LTS (no Admin needed)..."; });
                        try
                        {
                            found = AgentRuntimeHelper.InstallPortableNodeLts(AppendSetupLog, delegate(int pct)
                            {
                                SafeUi(delegate { prgSetup.Value = Math.Min(60, 28 + (pct * 32 / 100)); });
                            });
                        }
                        catch (Exception dlEx)
                        {
                            AppendSetupLog("Direct Node.js LTS download failed: " + dlEx.Message);
                            AppendSetupLog("Checking winget fallback...");
                            try
                            {
                                ProcessExecResult wg = AgentRuntimeHelper.RunProcess("winget", "install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements", target, null, AppendSetupLog, 300000);
                                if (wg.ExitCode == 0) found = AgentRuntimeHelper.FindNodeRuntime();
                            }
                            catch { }
                            if (!found.Found)
                            {
                                throw new InvalidOperationException("Node.js 18+ installation failed: " + dlEx.Message + " Connect to internet or select an existing Node.js 18+ installation.");
                            }
                        }
                    }
                    else
                    {
                        AppendSetupLog("[2/4] Using Node.js " + found.Version + " (" + found.NodeExe + ")");
                    }
                    nodeInfo = found;
                    SafeUi(delegate { prgSetup.Value = 65; lblSetupStatus.Text = "Installing and verifying Node.js printing modules..."; });

                    AppendSetupLog("[3/4] Checking npm production dependencies...");
                    AgentRuntimeHelper.InstallOrVerifyDependencies(target, nodeInfo, AppendSetupLog);
                    SafeUi(delegate { prgSetup.Value = 90; lblSetupStatus.Text = "Creating FastPrint Control Center & shortcuts..."; });

                    string managerExe = AgentRuntimeHelper.CopySelfAsManagerExe(target);
                    AgentRuntimeHelper.CreateAppShortcuts(managerExe, target, wantDesktop);
                    AppendSetupLog("[4/4] Setup files & shortcuts ready at " + managerExe);

                    setupDone = true;
                    SafeUi(delegate
                    {
                        prgSetup.Value = 100;
                        lblSetupStatus.ForeColor = AppConstants.OkGreen;
                        lblSetupStatus.Text = "Runtime files & dependencies installed successfully!";
                        btnBack.Enabled = true;
                        btnNext.Enabled = true;
                    });
                }
                catch (Exception ex)
                {
                    AppendSetupLog("\r\n[ERROR] " + ex.Message);
                    SafeUi(delegate
                    {
                        lblSetupStatus.ForeColor = AppConstants.ErrRed;
                        lblSetupStatus.Text = ex.Message;
                        btnRetryInstall.Visible = true;
                        btnBrowseNode.Visible = true;
                        btnBack.Enabled = true;
                        btnNext.Enabled = false;
                    });
                }
                finally
                {
                    setupBusy = false;
                }
            });
        }

        private void BuildPairPanel(Panel p)
        {
            Panel card = CreateWhiteCard(0, 0, 775, 430);
            card.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;

            Label h1 = new Label();
            h1.Text = "Connect PC to Your FastPrint Shop";
            h1.Font = new Font("Segoe UI", 14f, FontStyle.Bold);
            h1.Location = new Point(24, 20);
            h1.AutoSize = true;

            Label guide = new Label();
            guide.Text = "1. Open FastPrint Owner Dashboard -> Print Settings -> Connect a Windows PC.\r\n" +
                         "2. Click 'Generate Pairing Code' (valid for 10 minutes, one-time use).\r\n" +
                         "3. Paste the code below — no Firebase or Supabase secret keys are ever stored on this PC.";
            guide.BackColor = AppConstants.BrandBlueSoft;
            guide.Location = new Point(24, 56);
            guide.Size = new Size(720, 68);
            guide.Padding = new Padding(12, 10, 12, 10);

            Button btnOpenDash = MakeSecondaryButton("Open FastPrint Dashboard");
            btnOpenDash.Location = new Point(540, 134);
            btnOpenDash.Size = new Size(204, 30);
            btnOpenDash.Click += delegate { TryOpenUrl(AppConstants.DashboardUrl); };

            pnlAlreadyPaired = new Panel();
            pnlAlreadyPaired.BackColor = AppConstants.OkGreenBg;
            pnlAlreadyPaired.Location = new Point(24, 134);
            pnlAlreadyPaired.Size = new Size(504, 48);
            pnlAlreadyPaired.Visible = false;

            lblPairedInfo = new Label();
            lblPairedInfo.ForeColor = AppConstants.OkGreen;
            lblPairedInfo.Location = new Point(10, 6);
            lblPairedInfo.Size = new Size(340, 36);

            btnKeepPairing = MakeSecondaryButton("Keep Existing");
            btnKeepPairing.Location = new Point(358, 9);
            btnKeepPairing.Size = new Size(134, 30);
            btnKeepPairing.Click += delegate { pairOk = true; ShowStep(4); };
            pnlAlreadyPaired.Controls.Add(lblPairedInfo);
            pnlAlreadyPaired.Controls.Add(btnKeepPairing);

            Label lblCode = new Label();
            lblCode.Text = "1-Time Pairing Code (e.g. FP-ABCD-EFGH):";
            lblCode.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            lblCode.Location = new Point(24, 196);
            lblCode.AutoSize = true;

            txtPairCode = new TextBox();
            txtPairCode.Font = new Font("Consolas", 13f, FontStyle.Bold);
            txtPairCode.CharacterCasing = CharacterCasing.Upper;
            txtPairCode.Location = new Point(24, 222);
            txtPairCode.Size = new Size(280, 30);

            Label lblPc = new Label();
            lblPc.Text = "Computer Name (visible in your Dashboard):";
            lblPc.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            lblPc.Location = new Point(330, 196);
            lblPc.AutoSize = true;

            txtDeviceName = new TextBox();
            txtDeviceName.Text = Environment.MachineName;
            txtDeviceName.Font = new Font("Segoe UI", 10.5f);
            txtDeviceName.Location = new Point(330, 222);
            txtDeviceName.Size = new Size(240, 30);

            btnPairNow = MakePrimaryButton("Pair This PC");
            btnPairNow.Location = new Point(590, 220);
            btnPairNow.Size = new Size(154, 34);
            btnPairNow.Click += delegate { ExecutePairing(); };

            lblPairStatus = new Label();
            lblPairStatus.Location = new Point(24, 272);
            lblPairStatus.Size = new Size(720, 110);
            lblPairStatus.Padding = new Padding(12);
            lblPairStatus.Visible = false;

            card.Controls.AddRange(new Control[]
            {
                h1, guide, btnOpenDash, pnlAlreadyPaired,
                lblCode, txtPairCode, lblPc, txtDeviceName, btnPairNow, lblPairStatus
            });
            p.Controls.Add(card);
        }

        private void RefreshExistingPairingCard()
        {
            Dictionary<string, object> existing = AgentRuntimeHelper.ReadSafeDeviceMetadata(installDir);
            if (existing != null)
            {
                pairOk = true;
                pnlAlreadyPaired.Visible = true;
                lblPairedInfo.Text = "Paired with \"" + AgentRuntimeHelper.GetStr(existing, "shopName") + "\"\r\nDevice: " + AgentRuntimeHelper.GetStr(existing, "deviceId");
                btnNext.Enabled = true;
            }
            else
            {
                pairOk = false;
                pnlAlreadyPaired.Visible = false;
                btnNext.Enabled = false;
            }
        }

        private void ExecutePairing()
        {
            string code = Regex.Replace((txtPairCode.Text ?? "").Trim().ToUpperInvariant(), @"\s+", "");
            string devName = (txtDeviceName.Text ?? "").Trim();
            if (string.IsNullOrEmpty(devName)) devName = Environment.MachineName;
            if (!Regex.IsMatch(code, @"^[A-Z0-9-]{6,24}$"))
            {
                ShowPairMsg("Enter a valid FastPrint pairing code (for example FP-ABCD-EFGH).", false);
                return;
            }
            if (nodeInfo == null || !nodeInfo.Found) nodeInfo = AgentRuntimeHelper.FindNodeRuntime();
            if (nodeInfo == null || !nodeInfo.Found)
            {
                ShowPairMsg("Node.js runtime not found. Go Back and run Dependency Setup.", false);
                return;
            }

            btnPairNow.Enabled = false;
            btnNext.Enabled = false;
            ShowPairMsg("Connecting to FastPrint Gateway and verifying pairing code...", true);

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    string args = AgentRuntimeHelper.CmdQuote(Path.Combine(installDir, "agent.js")) +
                                  " --pair " + AgentRuntimeHelper.CmdQuote(code) +
                                  " --pair-only --name " + AgentRuntimeHelper.CmdQuote(devName);
                    ProcessExecResult res = AgentRuntimeHelper.RunProcess(nodeInfo.NodeExe, args, installDir, null, null, 30000);
                    if (res.ExitCode != 0)
                    {
                        string rawErr = (res.Stderr + "\n" + res.Stdout).Trim();
                        string friendly = AgentRuntimeHelper.FirstHelpfulLine(rawErr);
                        if (Regex.IsMatch(rawErr, @"expired", RegexOptions.IgnoreCase))
                            friendly = "This pairing code has expired. Generate a fresh code in Owner Dashboard -> Print Settings and try again.";
                        else if (Regex.IsMatch(rawErr, @"invalid|not found|used", RegexOptions.IgnoreCase))
                            friendly = "Invalid or already used pairing code. Generate a new code in Owner Dashboard -> Print Settings.";
                        else if (Regex.IsMatch(rawErr, @"ENOTFOUND|ETIMEDOUT|fetch failed|ECONNREFUSED|network", RegexOptions.IgnoreCase))
                            friendly = "Network connection failed while reaching FastPrint Gateway. Check internet or proxy/firewall settings and retry.";
                        SafeUi(delegate
                        {
                            btnPairNow.Enabled = true;
                            ShowPairMsg(friendly, false);
                        });
                        return;
                    }

                    Dictionary<string, object> meta = AgentRuntimeHelper.ReadSafeDeviceMetadata(installDir);
                    string shopTitle = meta != null ? AgentRuntimeHelper.GetStr(meta, "shopName") : "your shop";
                    string devId = meta != null ? AgentRuntimeHelper.GetStr(meta, "deviceId") : "";
                    pairOk = true;
                    SafeUi(delegate
                    {
                        btnPairNow.Enabled = true;
                        btnNext.Enabled = true;
                        RefreshExistingPairingCard();
                        ShowPairMsg("Paired successfully with \"" + shopTitle + "\" (Device " + devId + "). Click Continue to verify your printers.", true);
                    });
                }
                catch (Exception ex)
                {
                    SafeUi(delegate
                    {
                        btnPairNow.Enabled = true;
                        ShowPairMsg("Pairing error: " + ex.Message, false);
                    });
                }
            });
        }

        private void ShowPairMsg(string msg, bool ok)
        {
            lblPairStatus.Visible = true;
            lblPairStatus.BackColor = ok ? AppConstants.OkGreenBg : AppConstants.ErrRedBg;
            lblPairStatus.ForeColor = ok ? AppConstants.OkGreen : AppConstants.ErrRed;
            lblPairStatus.Text = msg;
        }

        private void BuildPrinterWizardPanel(Panel p)
        {
            Panel card = CreateWhiteCard(0, 0, 775, 430);
            card.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;

            Label h1 = new Label();
            h1.Text = "Printer Detection & Test Print";
            h1.Font = new Font("Segoe UI", 14f, FontStyle.Bold);
            h1.Location = new Point(24, 18);
            h1.AutoSize = true;

            Label sub = new Label();
            sub.Text = "Select any installed USB or network printer below to run a Test Print. You can also use Save as PDF anytime.";
            sub.ForeColor = AppConstants.TextMuted;
            sub.Location = new Point(24, 48);
            sub.AutoSize = true;

            lvWizardPrinters = CreatePrintersListView(24, 80, 720, 200);
            lvWizardPrinters.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;

            btnWizardRefreshPrinters = MakeSecondaryButton("Refresh Printers");
            btnWizardRefreshPrinters.Location = new Point(24, 292);
            btnWizardRefreshPrinters.Size = new Size(140, 30);
            btnWizardRefreshPrinters.Anchor = AnchorStyles.Bottom | AnchorStyles.Left;
            btnWizardRefreshPrinters.Click += delegate { LoadPrintersInto(lvWizardPrinters, chkWizardShowVirtual.Checked, lblWizardPrinterStatus); };

            btnWizardTestPrint = MakePrimaryButton("Run Test Print");
            btnWizardTestPrint.Location = new Point(174, 292);
            btnWizardTestPrint.Size = new Size(145, 30);
            btnWizardTestPrint.Anchor = AnchorStyles.Bottom | AnchorStyles.Left;
            btnWizardTestPrint.Click += delegate { RunTestPrintFromList(lvWizardPrinters, lblWizardPrinterStatus, btnWizardTestPrint); };

            chkWizardShowVirtual = new CheckBox();
            chkWizardShowVirtual.Text = "Show virtual printers (Microsoft Print to PDF, OneNote, XPS)";
            chkWizardShowVirtual.Location = new Point(336, 297);
            chkWizardShowVirtual.AutoSize = true;
            chkWizardShowVirtual.Anchor = AnchorStyles.Bottom | AnchorStyles.Left;
            chkWizardShowVirtual.CheckedChanged += delegate { LoadPrintersInto(lvWizardPrinters, chkWizardShowVirtual.Checked, lblWizardPrinterStatus); };

            chkWizardAutostart = new CheckBox();
            chkWizardAutostart.Text = "Start FastPrint Print Agent automatically in background when Windows signs in (Recommended)";
            chkWizardAutostart.Checked = true;
            chkWizardAutostart.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            chkWizardAutostart.Location = new Point(24, 336);
            chkWizardAutostart.AutoSize = true;
            chkWizardAutostart.Anchor = AnchorStyles.Bottom | AnchorStyles.Left;

            lblWizardPrinterStatus = new Label();
            lblWizardPrinterStatus.Location = new Point(24, 366);
            lblWizardPrinterStatus.Size = new Size(720, 44);
            lblWizardPrinterStatus.Padding = new Padding(10);
            lblWizardPrinterStatus.Anchor = AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right;
            lblWizardPrinterStatus.Visible = false;

            card.Controls.AddRange(new Control[]
            {
                h1, sub, lvWizardPrinters,
                btnWizardRefreshPrinters, btnWizardTestPrint, chkWizardShowVirtual,
                chkWizardAutostart, lblWizardPrinterStatus
            });
            p.Controls.Add(card);
        }

        private ListView CreatePrintersListView(int x, int y, int w, int h)
        {
            ListView lv = new ListView();
            lv.Location = new Point(x, y);
            lv.Size = new Size(w, h);
            lv.View = View.Details;
            lv.FullRowSelect = true;
            lv.GridLines = true;
            lv.MultiSelect = false;
            lv.Columns.Add("Printer Name", 200);
            lv.Columns.Add("Driver", 170);
            lv.Columns.Add("Port", 105);
            lv.Columns.Add("Connection", 95);
            lv.Columns.Add("Status", 85);
            lv.Columns.Add("Default", 58);
            return lv;
        }

        private void LoadPrintersInto(ListView lv, bool includeVirtual, Label statusLabel)
        {
            if (nodeInfo == null || !nodeInfo.Found) nodeInfo = AgentRuntimeHelper.FindNodeRuntime();
            if (nodeInfo == null || !nodeInfo.Found) return;

            SafeUi(delegate
            {
                statusLabel.Visible = true;
                statusLabel.BackColor = AppConstants.BrandBlueSoft;
                statusLabel.ForeColor = AppConstants.BrandBlue;
                statusLabel.Text = "Scanning Windows Print Spooler for installed printers...";
            });

            ThreadPool.QueueUserWorkItem(delegate
            {
                string args = AgentRuntimeHelper.CmdQuote(Path.Combine(installDir, "agent.js")) + " --inspect-printers-json --include-virtual";
                ProcessExecResult res = AgentRuntimeHelper.RunProcess(nodeInfo.NodeExe, args, installDir, null, null, 18000);
                bool spoolerOk;
                string errText;
                List<PrinterRowInfo> rows = AgentRuntimeHelper.ParsePrintersFromAgentOutput(res.Stdout, out spoolerOk, out errText);

                SafeUi(delegate
                {
                    lv.BeginUpdate();
                    lv.Items.Clear();
                    int physicalCount = 0;
                    foreach (PrinterRowInfo pr in rows)
                    {
                        if (!pr.Virtual) physicalCount++;
                        if (!includeVirtual && pr.Virtual) continue;
                        ListViewItem item = new ListViewItem(pr.Name);
                        item.Tag = pr;
                        item.SubItems.Add(string.IsNullOrEmpty(pr.DriverName) ? "—" : pr.DriverName);
                        item.SubItems.Add(string.IsNullOrEmpty(pr.PortName) ? "—" : pr.PortName);
                        item.SubItems.Add(pr.Virtual ? "Virtual" : pr.ConnectionType);
                        string st = pr.Online ? "Online" : (string.IsNullOrEmpty(pr.DetectedError) ? pr.Status : pr.DetectedError);
                        item.SubItems.Add(st);
                        item.SubItems.Add(pr.IsDefault ? "Default" : "");
                        if (!pr.Online) item.ForeColor = AppConstants.WarnAmber;
                        lv.Items.Add(item);
                    }
                    if (lv.Items.Count > 0) lv.Items[0].Selected = true;
                    lv.EndUpdate();

                    if (!spoolerOk)
                    {
                        statusLabel.BackColor = AppConstants.ErrRedBg;
                        statusLabel.ForeColor = AppConstants.ErrRed;
                        statusLabel.Text = "Windows Print Spooler service is stopped. Start Print Spooler in Windows Services, then click Refresh Printers.";
                    }
                    else if (!string.IsNullOrEmpty(errText) && rows.Count == 0)
                    {
                        statusLabel.BackColor = AppConstants.ErrRedBg;
                        statusLabel.ForeColor = AppConstants.ErrRed;
                        statusLabel.Text = "Printer discovery issue: " + errText;
                    }
                    else if (physicalCount == 0)
                    {
                        statusLabel.BackColor = AppConstants.WarnAmberBg;
                        statusLabel.ForeColor = AppConstants.WarnAmber;
                        statusLabel.Text = "No physical printers detected right now. Connect your USB/network printer and click Refresh, or use Save as PDF in Owner Dashboard.";
                    }
                    else
                    {
                        statusLabel.BackColor = AppConstants.OkGreenBg;
                        statusLabel.ForeColor = AppConstants.OkGreen;
                        statusLabel.Text = "Detected " + physicalCount + " physical printer(s). Select a printer above to test print, or select Printer Output in your Owner Dashboard.";
                    }
                });
            });
        }

        private void RunTestPrintFromList(ListView lv, Label statusLabel, Button triggerBtn)
        {
            if (lv.SelectedItems.Count == 0)
            {
                statusLabel.Visible = true;
                statusLabel.BackColor = AppConstants.WarnAmberBg;
                statusLabel.ForeColor = AppConstants.WarnAmber;
                statusLabel.Text = "Select a physical printer in the list first.";
                return;
            }
            PrinterRowInfo selected = lv.SelectedItems[0].Tag as PrinterRowInfo;
            if (selected == null) return;
            if (nodeInfo == null || !nodeInfo.Found) nodeInfo = AgentRuntimeHelper.FindNodeRuntime();
            if (nodeInfo == null || !nodeInfo.Found) return;

            triggerBtn.Enabled = false;
            statusLabel.Visible = true;
            statusLabel.BackColor = AppConstants.BrandBlueSoft;
            statusLabel.ForeColor = AppConstants.BrandBlue;
            statusLabel.Text = "Sending test page to \"" + selected.Name + "\"...";

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    string args = AgentRuntimeHelper.CmdQuote(Path.Combine(installDir, "agent.js")) +
                                  " --test-print --printer " + AgentRuntimeHelper.CmdQuote(selected.Name) + " --json";
                    ProcessExecResult res = AgentRuntimeHelper.RunProcess(nodeInfo.NodeExe, args, installDir, null, null, 30000);
                    Dictionary<string, object> parsed = AgentRuntimeHelper.ParseJsonDict(res.Stdout);
                    bool ok = parsed != null ? AgentRuntimeHelper.GetBool(parsed, "ok") : (res.ExitCode == 0);
                    string msg = parsed != null
                        ? (ok ? AgentRuntimeHelper.GetStr(parsed, "message") : AgentRuntimeHelper.GetStr(parsed, "error"))
                        : AgentRuntimeHelper.FirstHelpfulLine(res.Stderr + "\n" + res.Stdout);
                    SafeUi(delegate
                    {
                        triggerBtn.Enabled = true;
                        statusLabel.BackColor = ok ? AppConstants.OkGreenBg : AppConstants.ErrRedBg;
                        statusLabel.ForeColor = ok ? AppConstants.OkGreen : AppConstants.ErrRed;
                        statusLabel.Text = string.IsNullOrEmpty(msg) ? (ok ? "Test print succeeded." : "Test print failed.") : msg;
                    });
                }
                catch (Exception ex)
                {
                    SafeUi(delegate
                    {
                        triggerBtn.Enabled = true;
                        statusLabel.BackColor = AppConstants.ErrRedBg;
                        statusLabel.ForeColor = AppConstants.ErrRed;
                        statusLabel.Text = ex.Message;
                    });
                }
            });
        }

        private void BuildManagerPanel(Panel p)
        {
            Panel statusCard = CreateWhiteCard(0, 0, 775, 148);
            statusCard.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;

            lblMgrStatusBadge = new Label();
            lblMgrStatusBadge.Text = "Stopped";
            lblMgrStatusBadge.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            lblMgrStatusBadge.TextAlign = ContentAlignment.MiddleCenter;
            lblMgrStatusBadge.Location = new Point(18, 16);
            lblMgrStatusBadge.Size = new Size(140, 28);

            lblMgrShopVal = new Label();
            lblMgrShopVal.Text = "Shop: Checking...";
            lblMgrShopVal.Font = new Font("Segoe UI", 11f, FontStyle.Bold);
            lblMgrShopVal.Location = new Point(170, 14);
            lblMgrShopVal.Size = new Size(410, 24);

            lblMgrDeviceVal = new Label();
            lblMgrDeviceVal.Text = "Device: —";
            lblMgrDeviceVal.ForeColor = AppConstants.TextMuted;
            lblMgrDeviceVal.Location = new Point(170, 40);
            lblMgrDeviceVal.Size = new Size(410, 20);

            lblMgrPrinterVal = new Label();
            lblMgrPrinterVal.Text = "Selected Printer Output: —";
            lblMgrPrinterVal.ForeColor = AppConstants.TextMuted;
            lblMgrPrinterVal.Location = new Point(18, 66);
            lblMgrPrinterVal.Size = new Size(560, 20);

            lblMgrHeartbeatVal = new Label();
            lblMgrHeartbeatVal.Text = "Last Heartbeat: —";
            lblMgrHeartbeatVal.ForeColor = AppConstants.TextMuted;
            lblMgrHeartbeatVal.Location = new Point(18, 88);
            lblMgrHeartbeatVal.Size = new Size(560, 20);

            chkMgrAutostart = new CheckBox();
            chkMgrAutostart.Text = "Start with Windows";
            chkMgrAutostart.Location = new Point(18, 114);
            chkMgrAutostart.AutoSize = true;
            chkMgrAutostart.Checked = AgentRuntimeHelper.IsAutoStartEnabled(installDir);
            chkMgrAutostart.CheckedChanged += delegate
            {
                try
                {
                    string mgrExe = Path.Combine(installDir, AppConstants.InstalledExeName);
                    if (File.Exists(mgrExe))
                    {
                        AgentRuntimeHelper.SetAutoStartEnabled(mgrExe, installDir, chkMgrAutostart.Checked);
                    }
                }
                catch { }
            };

            btnMgrStart = MakePrimaryButton("Start");
            btnMgrStart.Location = new Point(595, 16);
            btnMgrStart.Size = new Size(80, 32);
            btnMgrStart.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnMgrStart.Click += delegate { StartAgentSupervisorIfPaired(); };

            btnMgrStop = MakeSecondaryButton("Stop");
            btnMgrStop.Location = new Point(682, 16);
            btnMgrStop.Size = new Size(76, 32);
            btnMgrStop.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnMgrStop.Click += delegate { StopAgentSupervisor(false); RefreshManagerUi(); };

            btnMgrRestart = MakeSecondaryButton("Restart");
            btnMgrRestart.Location = new Point(595, 54);
            btnMgrRestart.Size = new Size(163, 30);
            btnMgrRestart.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnMgrRestart.Click += delegate { RestartAgentSupervisor(); };

            btnMgrHideTray = MakeSecondaryButton("Run in Background Tray");
            btnMgrHideTray.Location = new Point(595, 92);
            btnMgrHideTray.Size = new Size(163, 30);
            btnMgrHideTray.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnMgrHideTray.Click += delegate { HideToTray(true); };

            statusCard.Controls.AddRange(new Control[]
            {
                lblMgrStatusBadge, lblMgrShopVal, lblMgrDeviceVal, lblMgrPrinterVal, lblMgrHeartbeatVal,
                chkMgrAutostart, btnMgrStart, btnMgrStop, btnMgrRestart, btnMgrHideTray
            });

            Panel printerCard = CreateWhiteCard(0, 158, 775, 184);
            printerCard.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;

            lvMgrPrinters = CreatePrintersListView(14, 12, 746, 122);
            lvMgrPrinters.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;

            btnMgrRefreshPrinters = MakeSecondaryButton("Refresh Printers");
            btnMgrRefreshPrinters.Location = new Point(14, 144);
            btnMgrRefreshPrinters.Size = new Size(125, 28);
            btnMgrRefreshPrinters.Click += delegate { LoadPrintersInto(lvMgrPrinters, chkMgrShowVirtual.Checked, lblMgrLastAction); };

            btnMgrTestPrint = MakePrimaryButton("Test Print");
            btnMgrTestPrint.Location = new Point(146, 144);
            btnMgrTestPrint.Size = new Size(100, 28);
            btnMgrTestPrint.Click += delegate { RunTestPrintFromList(lvMgrPrinters, lblMgrLastAction, btnMgrTestPrint); };

            chkMgrShowVirtual = new CheckBox();
            chkMgrShowVirtual.Text = "Virtual printers";
            chkMgrShowVirtual.Location = new Point(256, 148);
            chkMgrShowVirtual.AutoSize = true;
            chkMgrShowVirtual.CheckedChanged += delegate { LoadPrintersInto(lvMgrPrinters, chkMgrShowVirtual.Checked, lblMgrLastAction); };

            btnMgrRepair = MakeSecondaryButton("Re-Pair PC");
            btnMgrRepair.Location = new Point(512, 144);
            btnMgrRepair.Size = new Size(110, 28);
            btnMgrRepair.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnMgrRepair.Click += delegate { StopAgentSupervisor(false); ShowStep(3); };

            btnMgrDiagnostics = MakeSecondaryButton("Diagnostics");
            btnMgrDiagnostics.Location = new Point(628, 144);
            btnMgrDiagnostics.Size = new Size(132, 28);
            btnMgrDiagnostics.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnMgrDiagnostics.Click += delegate { RunLiveDiagnostics(); };

            printerCard.Controls.AddRange(new Control[]
            {
                lvMgrPrinters, btnMgrRefreshPrinters, btnMgrTestPrint, chkMgrShowVirtual, btnMgrRepair, btnMgrDiagnostics
            });

            lblMgrLastAction = new Label();
            lblMgrLastAction.Location = new Point(0, 348);
            lblMgrLastAction.Size = new Size(775, 26);
            lblMgrLastAction.Padding = new Padding(8, 5, 8, 5);
            lblMgrLastAction.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            lblMgrLastAction.Visible = false;

            txtMgrLogs = new TextBox();
            txtMgrLogs.Multiline = true;
            txtMgrLogs.ReadOnly = true;
            txtMgrLogs.ScrollBars = ScrollBars.Vertical;
            txtMgrLogs.Font = new Font("Consolas", 8.5f);
            txtMgrLogs.BackColor = AppConstants.SurfaceWhite;
            txtMgrLogs.Location = new Point(0, 378);
            txtMgrLogs.Size = new Size(775, 96);
            txtMgrLogs.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;

            p.Controls.AddRange(new Control[] { statusCard, printerCard, lblMgrLastAction, txtMgrLogs });
        }

        private void AppendMgrLog(string line)
        {
            if (string.IsNullOrEmpty(line)) return;
            SafeUi(delegate
            {
                if (txtMgrLogs.TextLength > 24000) txtMgrLogs.Clear();
                txtMgrLogs.AppendText("[" + DateTime.Now.ToString("HH:mm:ss") + "] " + line + "\r\n");
            });
        }

        private bool IsAgentActive()
        {
            lock (procLock)
            {
                return managedAgentProc != null && !managedAgentProc.HasExited;
            }
        }

        private void StartAgentSupervisorIfPaired()
        {
            Dictionary<string, object> meta = AgentRuntimeHelper.ReadSafeDeviceMetadata(installDir);
            if (meta == null)
            {
                AppendMgrLog("PC is not paired yet. Click 'Re-Pair PC' to connect your shop.");
                RefreshManagerUi();
                return;
            }
            if (nodeInfo == null || !nodeInfo.Found) nodeInfo = AgentRuntimeHelper.FindNodeRuntime();
            if (nodeInfo == null || !nodeInfo.Found)
            {
                AppendMgrLog("Node.js 18+ runtime not found. Re-run FastPrint-Print-Agent-Setup.exe.");
                RefreshManagerUi();
                return;
            }
            lock (procLock)
            {
                if (managedAgentProc != null && !managedAgentProc.HasExited) return;
                stopRequested = false;

                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = nodeInfo.NodeExe;
                psi.Arguments = AgentRuntimeHelper.CmdQuote(Path.Combine(installDir, "agent.js")) + " --replace";
                psi.WorkingDirectory = installDir;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                psi.StandardOutputEncoding = Encoding.UTF8;
                psi.StandardErrorEncoding = Encoding.UTF8;

                Process proc = new Process();
                proc.StartInfo = psi;
                proc.EnableRaisingEvents = true;
                proc.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) AppendMgrLog(e.Data); };
                proc.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) AppendMgrLog(e.Data); };
                proc.Exited += delegate
                {
                    int exitCode = 0;
                    try { exitCode = proc.ExitCode; } catch { }
                    lock (procLock)
                    {
                        if (managedAgentProc == proc) managedAgentProc = null;
                    }
                    bool manualStop = stopRequested;
                    SafeUi(delegate { RefreshManagerUi(); });
                    if (!manualStop && exitCode != 0 && exitCode != 2)
                    {
                        AppendMgrLog("Agent exited unexpectedly (code " + exitCode + "). Reconnecting automatically in 8 seconds...");
                        ThreadPool.QueueUserWorkItem(delegate
                        {
                            Thread.Sleep(8000);
                            if (!stopRequested) SafeUi(delegate { StartAgentSupervisorIfPaired(); });
                        });
                    }
                    else if (exitCode == 2)
                    {
                        AppendMgrLog("Agent stopped (authentication/device revoked or unconfigured). Click Re-Pair PC if needed.");
                    }
                };
                proc.Start();
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
                managedAgentProc = proc;
            }
            AppendMgrLog("Started FastPrint Print Agent background worker.");
            RefreshManagerUi();
        }

        private void StopAgentSupervisor(bool silent)
        {
            stopRequested = true;
            lock (procLock)
            {
                if (managedAgentProc != null && !managedAgentProc.HasExited)
                {
                    try { managedAgentProc.Kill(); } catch { }
                    try { managedAgentProc.WaitForExit(2000); } catch { }
                }
                managedAgentProc = null;
            }
            if (nodeInfo != null && nodeInfo.Found && File.Exists(Path.Combine(installDir, "agent.js")))
            {
                try
                {
                    AgentRuntimeHelper.RunProcess(nodeInfo.NodeExe, AgentRuntimeHelper.CmdQuote(Path.Combine(installDir, "agent.js")) + " --stop", installDir, null, null, 5000);
                }
                catch { }
            }
            if (!silent) AppendMgrLog("Print Agent stopped.");
        }

        private void RestartAgentSupervisor()
        {
            AppendMgrLog("Restarting FastPrint Print Agent...");
            StopAgentSupervisor(true);
            ThreadPool.QueueUserWorkItem(delegate
            {
                Thread.Sleep(600);
                SafeUi(delegate { StartAgentSupervisorIfPaired(); });
            });
        }

        private void RunLiveDiagnostics()
        {
            if (nodeInfo == null || !nodeInfo.Found) nodeInfo = AgentRuntimeHelper.FindNodeRuntime();
            if (nodeInfo == null || !nodeInfo.Found) return;
            ThreadPool.QueueUserWorkItem(delegate
            {
                ProcessExecResult res = AgentRuntimeHelper.RunProcess(nodeInfo.NodeExe, AgentRuntimeHelper.CmdQuote(Path.Combine(installDir, "agent.js")) + " --doctor-json", installDir, null, null, 15000);
                AppendMgrLog("Diagnostics: " + (res.Stdout ?? res.Stderr).Trim());
            });
        }

        private void RefreshManagerUi()
        {
            Dictionary<string, object> meta = AgentRuntimeHelper.ReadSafeDeviceMetadata(installDir);
            Dictionary<string, object> st = AgentRuntimeHelper.ReadAgentStatusFile(installDir);
            bool alive = IsAgentActive();
            string state = st != null ? AgentRuntimeHelper.GetStr(st, "state") : (alive ? "connecting" : "stopped");
            if (!alive && state == "connected") state = "stopped";

            if (state == "connected")
            {
                lblMgrStatusBadge.Text = "Agent Online";
                lblMgrStatusBadge.ForeColor = AppConstants.OkGreen;
                lblMgrStatusBadge.BackColor = AppConstants.OkGreenBg;
            }
            else if (state == "connecting" || state == "disconnected")
            {
                lblMgrStatusBadge.Text = state == "connecting" ? "Connecting..." : "Reconnecting...";
                lblMgrStatusBadge.ForeColor = AppConstants.WarnAmber;
                lblMgrStatusBadge.BackColor = AppConstants.WarnAmberBg;
            }
            else if (state == "revoked")
            {
                lblMgrStatusBadge.Text = "Device Revoked";
                lblMgrStatusBadge.ForeColor = AppConstants.ErrRed;
                lblMgrStatusBadge.BackColor = AppConstants.ErrRedBg;
            }
            else
            {
                lblMgrStatusBadge.Text = "Agent Offline";
                lblMgrStatusBadge.ForeColor = AppConstants.TextMuted;
                lblMgrStatusBadge.BackColor = AppConstants.BorderSlate;
            }

            string shopName = st != null ? AgentRuntimeHelper.GetStr(st, "shopName") : "";
            if (string.IsNullOrEmpty(shopName) && meta != null) shopName = AgentRuntimeHelper.GetStr(meta, "shopName");
            string shopId = meta != null ? AgentRuntimeHelper.GetStr(meta, "shopId") : "";
            string devId = meta != null ? AgentRuntimeHelper.GetStr(meta, "deviceId") : "";
            lblMgrShopVal.Text = string.IsNullOrEmpty(shopName) ? "Shop: Not paired yet" : "Shop: " + shopName + (string.IsNullOrEmpty(shopId) ? "" : " (" + shopId + ")");
            lblMgrDeviceVal.Text = string.IsNullOrEmpty(devId) ? "Device: Not paired" : "Device ID: " + devId + "  |  PC: " + Environment.MachineName;

            string selPrinter = st != null ? AgentRuntimeHelper.GetStr(st, "selectedPrinter") : "";
            string defPrinter = st != null ? AgentRuntimeHelper.GetStr(st, "defaultPrinter") : "";
            lblMgrPrinterVal.Text = "Dashboard Printer Output: " + (string.IsNullOrEmpty(selPrinter) ? "Not set yet" : selPrinter) +
                                    (string.IsNullOrEmpty(defPrinter) ? "" : "  |  Windows Default: " + defPrinter);
            string hb = st != null ? AgentRuntimeHelper.GetStr(st, "lastHeartbeatAt") : "";
            lblMgrHeartbeatVal.Text = "Last Heartbeat: " + (string.IsNullOrEmpty(hb) ? "Waiting..." : hb);

            btnMgrStart.Enabled = !alive && meta != null;
            btnMgrStop.Enabled = alive;
            btnMgrRestart.Enabled = meta != null;
        }

        private void ShowStep(int step)
        {
            currentStep = step;
            for (int i = 0; i < panels.Length; i++)
            {
                panels[i].Visible = (i == step);
            }

            if (step == 5)
            {
                footerPanel.Visible = false;
                lblStepBadge.Text = "Control Center";
                lblHeaderSub.Text = "Live Print Agent Status, Printers & Controls";
                chkMgrAutostart.Checked = AgentRuntimeHelper.IsAutoStartEnabled(installDir);
                LoadPrintersInto(lvMgrPrinters, chkMgrShowVirtual.Checked, lblMgrLastAction);
                RefreshManagerUi();
                return;
            }

            footerPanel.Visible = true;
            lblStepBadge.Text = "Step " + (step + 1) + " of 5";
            btnBack.Visible = (step > 0);
            btnBack.Enabled = true;

            if (step == 0)
            {
                lblHeaderSub.Text = "Step 1: Choose Install Location";
                btnNext.Text = "Continue ->";
                btnNext.Enabled = true;
            }
            else if (step == 1)
            {
                lblHeaderSub.Text = "Step 2: System Compatibility Check";
                btnNext.Text = "Install Runtime ->";
                RunSystemCompatibilityChecks();
            }
            else if (step == 2)
            {
                lblHeaderSub.Text = "Step 3: Node.js & Dependency Setup";
                btnNext.Text = "Continue ->";
                RunSetupInstallation();
            }
            else if (step == 3)
            {
                lblHeaderSub.Text = "Step 4: Pair Shop Account";
                btnNext.Text = "Continue ->";
                RefreshExistingPairingCard();
            }
            else if (step == 4)
            {
                lblHeaderSub.Text = "Step 5: Printers & Startup";
                btnNext.Text = "Finish & Start Agent";
                btnNext.Enabled = true;
                LoadPrintersInto(lvWizardPrinters, chkWizardShowVirtual.Checked, lblWizardPrinterStatus);
            }
        }

        private void OnBackClicked()
        {
            if (currentStep > 0 && currentStep <= 4 && !setupBusy)
            {
                ShowStep(currentStep - 1);
            }
        }

        private void OnNextClicked()
        {
            if (currentStep == 0)
            {
                string d = (txtInstallDir.Text ?? "").Trim();
                if (string.IsNullOrEmpty(d))
                {
                    MessageBox.Show("Select a valid installation folder.", "FastPrint Setup", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                installDir = d;
                ShowStep(1);
            }
            else if (currentStep == 1)
            {
                ShowStep(2);
            }
            else if (currentStep == 2)
            {
                if (setupDone) ShowStep(3);
            }
            else if (currentStep == 3)
            {
                if (pairOk) ShowStep(4);
            }
            else if (currentStep == 4)
            {
                try
                {
                    string mgrExe = Path.Combine(installDir, AppConstants.InstalledExeName);
                    if (File.Exists(mgrExe))
                    {
                        AgentRuntimeHelper.SetAutoStartEnabled(mgrExe, installDir, chkWizardAutostart.Checked);
                    }
                }
                catch { }
                ShowStep(5);
                StartAgentSupervisorIfPaired();
            }
        }

        private void SafeUi(Action act)
        {
            if (IsDisposed) return;
            if (InvokeRequired)
            {
                try { BeginInvoke(act); } catch { }
            }
            else
            {
                act();
            }
        }

        private void TryOpenUrl(string url)
        {
            try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { }
        }
    }

    internal static class Program
    {
        private static Mutex singleInstanceMutex;

        [STAThread]
        private static int Main(string[] args)
        {
            bool setupMode = false;
            bool managerMode = false;
            bool backgroundMode = false;
            bool selfCheck = false;
            string extractOnlyDir = null;

            for (int i = 0; i < args.Length; i++)
            {
                string a = (args[i] ?? "").Trim();
                if (string.Equals(a, "--self-check", StringComparison.OrdinalIgnoreCase)) selfCheck = true;
                else if (string.Equals(a, "--setup", StringComparison.OrdinalIgnoreCase)) setupMode = true;
                else if (string.Equals(a, "--manager", StringComparison.OrdinalIgnoreCase)) managerMode = true;
                else if (string.Equals(a, "--background", StringComparison.OrdinalIgnoreCase)) { managerMode = true; backgroundMode = true; }
                else if (string.Equals(a, "--extract-only", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    extractOnlyDir = args[++i];
                }
            }

            if (selfCheck)
            {
                try { Console.OutputEncoding = Encoding.UTF8; } catch { }
                string spoolSt;
                bool spoolRunning = AgentRuntimeHelper.CheckSpoolerRunning(out spoolSt);
                NodeRuntimeInfo nr = AgentRuntimeHelper.FindNodeRuntime();
                Console.WriteLine(AgentRuntimeHelper.SerializeJson(new
                {
                    ok = true,
                    app = "FastPrint-Print-Agent-Setup",
                    version = AppConstants.Version,
                    os64 = Environment.Is64BitOperatingSystem,
                    embeddedPayload = AgentRuntimeHelper.HasEmbeddedPayload(),
                    spoolerRunning = spoolRunning,
                    nodeFound = nr.Found,
                    nodeVersion = nr.Version
                }));
                return 0;
            }

            if (!string.IsNullOrEmpty(extractOnlyDir))
            {
                try { Console.OutputEncoding = Encoding.UTF8; } catch { }
                AgentRuntimeHelper.ExtractEmbeddedRuntime(extractOnlyDir, null);
                Console.WriteLine(AgentRuntimeHelper.SerializeJson(new { ok = true, extractedTo = extractOnlyDir }));
                return 0;
            }

            NativeWin.SetProcessDPIAware();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            string exePath = Assembly.GetExecutingAssembly().Location;
            string exeDir = Path.GetDirectoryName(exePath);
            string exeName = Path.GetFileName(exePath);
            bool launchedFromInstalledManager =
                !setupMode &&
                (managerMode ||
                 (string.Equals(exeName, AppConstants.InstalledExeName, StringComparison.OrdinalIgnoreCase) &&
                  AgentRuntimeHelper.IsInstalledRuntimeDir(exeDir)));

            string targetDir = launchedFromInstalledManager ? exeDir : AgentRuntimeHelper.DefaultInstallDir();

            if (launchedFromInstalledManager)
            {
                bool createdNew;
                singleInstanceMutex = new Mutex(true, "Local\\FastPrintAgentControlCenter_" + Math.Abs(targetDir.ToLowerInvariant().GetHashCode()), out createdNew);
                if (!createdNew)
                {
                    if (!backgroundMode)
                    {
                        MessageBox.Show("FastPrint Print Agent Control Center is already running (check your system tray near the clock).", "FastPrint Print Agent", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    }
                    return 0;
                }
            }

            try
            {
                Application.Run(new FastPrintMainForm(launchedFromInstalledManager, backgroundMode, targetDir));
                return 0;
            }
            catch (Exception ex)
            {
                MessageBox.Show("FastPrint Print Agent encountered an unexpected error:\r\n\r\n" + ex.Message, "FastPrint Error", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
            finally
            {
                if (singleInstanceMutex != null)
                {
                    try { singleInstanceMutex.ReleaseMutex(); singleInstanceMutex.Dispose(); } catch { }
                }
            }
        }
    }
}
