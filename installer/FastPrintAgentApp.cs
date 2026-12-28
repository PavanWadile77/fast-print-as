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
        public const string StartMenuShortcutName = "FastPrint Print Agent.lnk";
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

        public static string DefaultInstallRoot()
        {
            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (string.IsNullOrEmpty(localApp))
            {
                localApp = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "AppData", "Local");
            }
            return Path.Combine(localApp, "FastPrint", "PrintAgent");
        }

        public static string ResolveRuntimeAppDir(string installRoot)
        {
            if (string.IsNullOrEmpty(installRoot)) installRoot = DefaultInstallRoot();
            string appSub = Path.Combine(installRoot, "app");
            if (File.Exists(Path.Combine(appSub, "agent.js"))) return appSub;
            if (File.Exists(Path.Combine(installRoot, "agent.js"))) return installRoot;
            return appSub;
        }

        public static string TargetAppSubDir(string installRoot)
        {
            if (string.IsNullOrEmpty(installRoot)) installRoot = DefaultInstallRoot();
            return Path.Combine(installRoot, "app");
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
            string appSub = Path.Combine(dir, "app");
            return (File.Exists(Path.Combine(appSub, "agent.js")) && File.Exists(Path.Combine(appSub, "package.json"))) ||
                   (File.Exists(Path.Combine(dir, "agent.js")) && File.Exists(Path.Combine(dir, "package.json")));
        }

        public static string ScrubSecrets(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return "";
            string s = raw;
            s = Regex.Replace(s, @"(?i)(Bearer\s+)[A-Za-z0-9\-_\.=]+", "$1[REDACTED]");
            s = Regex.Replace(s, @"(?i)(deviceSecret|accessToken|service_role|SUPABASE_SERVICE_ROLE_KEY|RAZORPAY_KEY_SECRET)\s*[:=]\s*[^\s,;""']+", "$1=[REDACTED]");
            s = Regex.Replace(s, @"eyJ[A-Za-z0-9\-_]{10,}\.[A-Za-z0-9\-_]{10,}\.[A-Za-z0-9\-_]{5,}", "[REDACTED_TOKEN]");
            s = Regex.Replace(s, @"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----", "[REDACTED_KEY]");
            return s;
        }

        public static void MigratePreservedConfigToAppDir(string installRoot, string extraSearchDir, Action<string> log)
        {
            string appDir = TargetAppSubDir(installRoot);
            Directory.CreateDirectory(appDir);

            List<string> searchRoots = new List<string>();
            searchRoots.Add(installRoot);
            if (!string.IsNullOrEmpty(extraSearchDir) && !string.Equals(Path.GetFullPath(extraSearchDir), Path.GetFullPath(appDir), StringComparison.OrdinalIgnoreCase))
            {
                searchRoots.Add(extraSearchDir);
                searchRoots.Add(Path.Combine(extraSearchDir, "advanced-cli"));
            }

            foreach (string fileName in new string[] { ".device.json", ".env" })
            {
                string destFile = Path.Combine(appDir, fileName);
                if (File.Exists(destFile)) continue;

                foreach (string srcDir in searchRoots)
                {
                    try
                    {
                        if (string.IsNullOrEmpty(srcDir) || !Directory.Exists(srcDir)) continue;
                        string srcFile = Path.Combine(srcDir, fileName);
                        if (!File.Exists(srcFile)) continue;
                        if (string.Equals(fileName, ".device.json", StringComparison.OrdinalIgnoreCase))
                        {
                            Dictionary<string, object> parsed = ParseJsonDict(File.ReadAllText(srcFile, Encoding.UTF8));
                            if (parsed == null || string.IsNullOrEmpty(GetStr(parsed, "deviceId")) || string.IsNullOrEmpty(GetStr(parsed, "shopId")))
                            {
                                continue;
                            }
                        }
                        File.Copy(srcFile, destFile, false);
                        if (log != null) log("Preserved existing configuration (" + fileName + ") into application folder.");
                        break;
                    }
                    catch { }
                }
            }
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
            if (log != null) log("Fetching Node.js v22 LTS manifest (" + arch + ")...");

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
                throw new InvalidOperationException("Could not find Node.js v22 LTS Windows archive entry.");
            }

            string tmpRoot = Path.Combine(Path.GetTempPath(), "fp-node-" + Guid.NewGuid().ToString("N").Substring(0, 8));
            Directory.CreateDirectory(tmpRoot);
            try
            {
                string zipPath = Path.Combine(tmpRoot, archiveName);
                string extDir = Path.Combine(tmpRoot, "extract");
                string url = AppConstants.NodeDistBaseUrl + "/" + archiveName;
                if (log != null) log("Downloading " + archiveName + "...");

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

                if (log != null) log("Verifying Node.js archive SHA-256 signature...");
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

                ZipFile.ExtractToDirectory(zipPath, extDir);
                string[] subDirs = Directory.GetDirectories(extDir);
                if (subDirs.Length == 0 || !File.Exists(Path.Combine(subDirs[0], "node.exe")))
                {
                    throw new InvalidDataException("Extracted Node.js archive did not contain node.exe.");
                }

                string targetRoot = PortableNodeRoot();
                Directory.CreateDirectory(Path.GetDirectoryName(targetRoot));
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
            if (log != null) log("Node.js " + info.Version + " installed cleanly (no Admin needed).");
            return info;
        }

        public static void CopyDirectoryMerge(string sourceDir, string targetDir)
        {
            Directory.CreateDirectory(targetDir);
            foreach (string file in Directory.GetFiles(sourceDir))
            {
                File.Copy(file, Path.Combine(targetDir, Path.GetFileName(file)), true);
            }
            foreach (string dir in Directory.GetDirectories(sourceDir))
            {
                CopyDirectoryMerge(dir, Path.Combine(targetDir, Path.GetFileName(dir)));
            }
        }

        public static void ExtractEmbeddedRuntime(string targetAppDir, Action<string> log)
        {
            Directory.CreateDirectory(targetAppDir);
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
                        if (rel.StartsWith("advanced-cli" + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                        {
                            rel = rel.Substring("advanced-cli".Length + 1);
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

                        string destPath = Path.Combine(targetAppDir, rel);
                        string fullTargetDir = Path.GetFullPath(targetAppDir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar;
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
            if (log != null) log("Installed FastPrint application runtime into internal folder.");
        }

        public static void InstallOrVerifyDependencies(string appDir, NodeRuntimeInfo nodeInfo, Action<string> log)
        {
            if (nodeInfo == null || !nodeInfo.Found)
            {
                throw new InvalidOperationException("Compatible Node.js 18+ runtime not available.");
            }

            string verifyExpr = "require('@supabase/supabase-js'); require('pdf-lib'); require('pdf-to-printer'); require('firebase-admin'); require('dotenv');";
            if (Directory.Exists(Path.Combine(appDir, "node_modules")))
            {
                try
                {
                    ProcessExecResult preCheck = RunProcess(nodeInfo.NodeExe, "-e " + CmdQuote(verifyExpr), appDir, null, null, 20000);
                    if (preCheck.ExitCode == 0)
                    {
                        if (log != null) log("Verified printing dependencies are ready.");
                        return;
                    }
                    if (log != null) log("Repairing incomplete dependencies from earlier run...");
                }
                catch { }
            }

            Dictionary<string, string> env = new Dictionary<string, string>();
            string curPath = Environment.GetEnvironmentVariable("PATH") ?? "";
            env["PATH"] = nodeInfo.NodeDir + ";" + curPath;
            env["npm_config_update_notifier"] = "false";
            env["npm_config_fund"] = "false";
            env["npm_config_audit"] = "false";

            string lockPath = Path.Combine(appDir, "package-lock.json");
            bool hasLock = File.Exists(lockPath);
            ProcessExecResult res = null;

            if (hasLock)
            {
                if (log != null) log("Installing required components (npm ci)...");
                res = RunNpmCommand(nodeInfo, appDir, "ci --omit=dev --no-audit --no-fund", env, log);
            }
            if (res == null || res.ExitCode != 0)
            {
                string nm = Path.Combine(appDir, "node_modules");
                if (Directory.Exists(nm))
                {
                    try { Directory.Delete(nm, true); } catch { }
                }
                if (log != null) log("Installing required components (npm install)...");
                res = RunNpmCommand(nodeInfo, appDir, "install --omit=dev --no-audit --no-fund", env, log);
            }
            if (res.ExitCode != 0)
            {
                string errText = ScrubSecrets((res.Stderr + "\n" + res.Stdout).Trim());
                throw new InvalidOperationException("Component installation failed (npm exit " + res.ExitCode + "). Check internet/proxy access and retry. Detail: " + FirstHelpfulLine(errText));
            }

            ProcessExecResult checkAfter = RunProcess(nodeInfo.NodeExe, "-e " + CmdQuote(verifyExpr), appDir, env, null, 20000);
            if (checkAfter.ExitCode != 0)
            {
                throw new InvalidOperationException("Installed printing modules failed verification: " + FirstHelpfulLine(ScrubSecrets(checkAfter.Stderr)));
            }
            if (log != null) log("All printing components installed and verified.");
        }

        private static ProcessExecResult RunNpmCommand(NodeRuntimeInfo nodeInfo, string appDir, string npmArgs, Dictionary<string, string> env, Action<string> log)
        {
            if (!string.IsNullOrEmpty(nodeInfo.NpmCliJs) && File.Exists(nodeInfo.NpmCliJs))
            {
                string fullArgs = CmdQuote(nodeInfo.NpmCliJs) + " " + npmArgs;
                return RunProcess(nodeInfo.NodeExe, fullArgs, appDir, env, log, 600000);
            }
            string cmdLine = "/c \"\"" + nodeInfo.NpmCmd + "\" " + npmArgs + "\"";
            return RunProcess("cmd.exe", cmdLine, appDir, env, log, 600000);
        }

        public static string FirstHelpfulLine(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return "";
            string clean = ScrubSecrets(raw);
            string[] lines = clean.Split(new char[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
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

        public static string CopySelfAsManagerExe(string installRoot)
        {
            Directory.CreateDirectory(installRoot);
            string selfExe = Assembly.GetExecutingAssembly().Location;
            string destExe = Path.Combine(installRoot, AppConstants.InstalledExeName);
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

        public static void CreateAppShortcuts(string managerExe, string installRoot, bool desktopShortcut)
        {
            string startMenuPrograms = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
            // Primary top-level Start Menu shortcut named exactly "FastPrint Print Agent"
            string primaryStartLnk = Path.Combine(startMenuPrograms, AppConstants.StartMenuShortcutName);
            CreateShortcut(primaryStartLnk, managerExe, "--manager", installRoot, "FastPrint Print Agent Control Center");

            // Remove old nested shortcut if present so Start Menu stays clean and unambiguous
            string oldNested = Path.Combine(startMenuPrograms, "FastPrint", AppConstants.StartMenuShortcutName);
            try { if (File.Exists(oldNested)) File.Delete(oldNested); } catch { }

            if (desktopShortcut)
            {
                string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                string deskLnk = Path.Combine(desktop, AppConstants.StartMenuShortcutName);
                CreateShortcut(deskLnk, managerExe, "--manager", installRoot, "FastPrint Print Agent");
            }
        }

        public static bool IsAutoStartEnabled()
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
            string startupLnk = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Startup), AppConstants.StartMenuShortcutName);
            return File.Exists(startupLnk);
        }

        public static void SetAutoStartEnabled(string managerExe, string installRoot, bool enabled)
        {
            string startupDir = Environment.GetFolderPath(Environment.SpecialFolder.Startup);
            string startupLnk = Path.Combine(startupDir, AppConstants.StartMenuShortcutName);
            string legacyVbs = Path.Combine(startupDir, "FastPrint Print Agent.vbs");
            string appDir = ResolveRuntimeAppDir(installRoot);
            foreach (string candidateVbs in new string[] { legacyVbs, Path.Combine(installRoot, "run-agent-hidden.vbs"), Path.Combine(appDir, "run-agent-hidden.vbs") })
            {
                try { if (File.Exists(candidateVbs)) File.Delete(candidateVbs); } catch { }
            }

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

            CreateShortcut(startupLnk, managerExe, "--background", installRoot, "Starts FastPrint Print Agent cleanly at Windows sign-in");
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
            if (root.ContainsKey("error") && root["error"] != null) discoveryError = ScrubSecrets(root["error"].ToString());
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

        public static Dictionary<string, object> ReadSafeDeviceMetadata(string installRoot)
        {
            string appDir = ResolveRuntimeAppDir(installRoot);
            string[] candidates = new string[]
            {
                Path.Combine(appDir, ".device.json"),
                Path.Combine(installRoot, ".device.json")
            };
            foreach (string devicePath in candidates)
            {
                if (!File.Exists(devicePath)) continue;
                try
                {
                    Dictionary<string, object> raw = ParseJsonDict(File.ReadAllText(devicePath, Encoding.UTF8));
                    if (raw == null || string.IsNullOrEmpty(GetStr(raw, "deviceId")) || string.IsNullOrEmpty(GetStr(raw, "shopId")))
                    {
                        continue;
                    }
                    Dictionary<string, object> safe = new Dictionary<string, object>();
                    safe["shopId"] = GetStr(raw, "shopId");
                    safe["shopName"] = GetStr(raw, "shopName");
                    safe["deviceId"] = GetStr(raw, "deviceId");
                    safe["pairedAt"] = GetStr(raw, "pairedAt");
                    return safe;
                }
                catch { }
            }
            return null;
        }

        public static Dictionary<string, object> ReadAgentStatusFile(string installRoot)
        {
            string appDir = ResolveRuntimeAppDir(installRoot);
            string[] candidates = new string[]
            {
                Path.Combine(appDir, ".agent-status.json"),
                Path.Combine(installRoot, ".agent-status.json")
            };
            foreach (string statusPath in candidates)
            {
                if (!File.Exists(statusPath)) continue;
                try
                {
                    return ParseJsonDict(File.ReadAllText(statusPath, Encoding.UTF8));
                }
                catch { }
            }
            return null;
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
        private readonly string setupSourceDir;
        private string installRootDir;
        private string appRuntimeDir;
        private NodeRuntimeInfo nodeInfo;
        private int currentStep = 0; // 0..6 wizard steps, 7 Control Center

        private Panel headerPanel;
        private Label lblHeaderTitle;
        private Label lblHeaderSub;
        private Label lblStepBadge;
        private Panel contentPanel;
        private Panel[] panels = new Panel[8];
        private Panel footerPanel;
        private Button btnBack;
        private Button btnNext;

        // Step 0: Welcome
        private LinkLabel lnkAdvancedInstall;
        private Panel pnlAdvancedDir;
        private TextBox txtInstallDir;
        private Button btnBrowseDir;
        private CheckBox chkDesktopShortcut;
        private Label lblExistingNotice;

        // Step 1: System compatibility check
        private Label[] lblChecks = new Label[5];
        private Label[] lblCheckDetails = new Label[5];
        private Button btnRecheckSys;
        private LinkLabel lnkSpoolerHelp;

        // Step 2: Install components automatically
        private ProgressBar prgSetup;
        private Label lblSetupStatus;
        private Label[] lblInstallItems = new Label[4];
        private Button btnToggleInstallDetails;
        private TextBox txtSetupLog;
        private Button btnRetryInstall;
        private Button btnBrowseNode;
        private volatile bool setupBusy = false;
        private volatile bool setupDone = false;

        // Step 3: Configure Print Agent
        private TextBox txtConfigDeviceName;
        private CheckBox chkConfigAutostart;
        private CheckBox chkConfigTray;
        private Label lblConfigPathSummary;

        // Step 4: Enter Shop Pairing Code
        private Panel pnlAlreadyPaired;
        private Label lblPairedInfo;
        private Button btnKeepPairing;
        private TextBox txtPairCode;
        private Button btnPairNow;
        private Label lblPairStatus;
        private volatile bool pairOk = false;

        // Step 5: Detect Available Printers
        private ListView lvWizardPrinters;
        private CheckBox chkWizardShowVirtual;
        private Button btnWizardRefreshPrinters;
        private Button btnWizardTestPrint;
        private Label lblWizardPrinterStatus;

        // Step 6: Finish Installation
        private Label lblFinishSummary;

        // Step 7: Simple Control Center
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
        private Button btnMgrLogsToggle;
        private Panel pnlMgrLogsDrawer;
        private TextBox txtMgrLogs;
        private Label lblMgrLastAction;

        // Tray & Process Supervisor
        private NotifyIcon trayIcon;
        private ContextMenuStrip trayMenu;
        private System.Windows.Forms.Timer statusTimer;
        private Process managedAgentProc;
        private volatile bool stopRequested = false;
        private volatile bool allowTrueExit = false;
        private volatile bool minimizeToTrayOnClose = true;
        private readonly object procLock = new object();

        public FastPrintMainForm(bool asManager, bool asBackground, string initialRoot, string srcExeDir)
        {
            startAsManager = asManager;
            startInBackground = asBackground;
            setupSourceDir = srcExeDir;
            installRootDir = initialRoot;
            appRuntimeDir = AgentRuntimeHelper.ResolveRuntimeAppDir(installRootDir);

            InitializeChrome();
            BuildAllPanels();
            InitTray();

            if (startAsManager)
            {
                nodeInfo = AgentRuntimeHelper.FindNodeRuntime();
                ShowStep(7);
                StartAgentSupervisorIfPaired();
            }
            else
            {
                ShowStep(0);
            }
        }

        private void InitializeChrome()
        {
            Text = "FastPrint Print Agent";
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
            lblHeaderSub.Text = "Simple Setup Wizard";
            lblHeaderSub.Font = new Font("Segoe UI", 9.5f, FontStyle.Regular);
            lblHeaderSub.ForeColor = Color.FromArgb(219, 234, 254);
            lblHeaderSub.Location = new Point(22, 38);
            lblHeaderSub.AutoSize = true;

            lblStepBadge = new Label();
            lblStepBadge.Text = "Step 1 of 7";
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
            btnNext.Location = new Point(650, 13);
            btnNext.Size = new Size(155, 34);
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
            if (!allowTrueExit && currentStep == 7 && IsAgentActive() && minimizeToTrayOnClose)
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
                    trayIcon.ShowBalloonTip(2500, "FastPrint Print Agent", "Running quietly in the background tray. Double-click this icon anytime to open Control Center.", ToolTipIcon.Info);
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
            statusTimer.Tick += delegate { if (currentStep == 7) RefreshManagerUi(); };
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
            BuildConfigurePanel(panels[3]);
            BuildPairPanel(panels[4]);
            BuildPrinterWizardPanel(panels[5]);
            BuildFinishPanel(panels[6]);
            BuildManagerPanel(panels[7]);
        }

        private void BuildWelcomePanel(Panel p)
        {
            Panel card = CreateWhiteCard(0, 0, 775, 430);
            card.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;

            Label h1 = new Label();
            h1.Text = "Welcome to FastPrint";
            h1.Font = new Font("Segoe UI", 16f, FontStyle.Bold);
            h1.Location = new Point(24, 24);
            h1.AutoSize = true;

            Label lead = new Label();
            lead.Text = "This guided setup connects your Windows computer and shop printers to your FastPrint account in just a few clicks.\r\nNo command prompt, manual downloads, or administrator password is required.";
            lead.ForeColor = AppConstants.TextMuted;
            lead.Location = new Point(24, 62);
            lead.Size = new Size(720, 44);

            Label steps = new Label();
            steps.Text = "Simple Setup Overview:\r\n" +
                         "  1. Check Windows compatibility and Print Spooler\r\n" +
                         "  2. Install FastPrint Agent and required printing runtime automatically\r\n" +
                         "  3. Configure background startup and connect using your Shop Pairing Code\r\n" +
                         "  4. Detect your installed printers and verify with a quick Test Print";
            steps.BackColor = AppConstants.BrandBlueSoft;
            steps.ForeColor = AppConstants.TextDark;
            steps.Location = new Point(24, 118);
            steps.Size = new Size(720, 114);
            steps.Padding = new Padding(16, 14, 16, 14);

            lblExistingNotice = new Label();
            lblExistingNotice.Location = new Point(24, 244);
            lblExistingNotice.Size = new Size(720, 46);
            lblExistingNotice.ForeColor = AppConstants.OkGreen;
            lblExistingNotice.BackColor = AppConstants.OkGreenBg;
            lblExistingNotice.Padding = new Padding(12, 10, 12, 10);
            lblExistingNotice.Visible = false;

            chkDesktopShortcut = new CheckBox();
            chkDesktopShortcut.Text = "Create a Desktop shortcut named \"FastPrint Print Agent\" (in addition to Start Menu shortcut)";
            chkDesktopShortcut.Checked = true;
            chkDesktopShortcut.Location = new Point(24, 304);
            chkDesktopShortcut.AutoSize = true;

            lnkAdvancedInstall = new LinkLabel();
            lnkAdvancedInstall.Text = "Change installation folder (Advanced)";
            lnkAdvancedInstall.LinkColor = AppConstants.BrandBlue;
            lnkAdvancedInstall.Location = new Point(24, 336);
            lnkAdvancedInstall.AutoSize = true;
            lnkAdvancedInstall.Click += delegate { pnlAdvancedDir.Visible = !pnlAdvancedDir.Visible; };

            pnlAdvancedDir = new Panel();
            pnlAdvancedDir.Location = new Point(24, 360);
            pnlAdvancedDir.Size = new Size(720, 40);
            pnlAdvancedDir.Visible = false;

            txtInstallDir = new TextBox();
            txtInstallDir.Text = installRootDir;
            txtInstallDir.Location = new Point(0, 6);
            txtInstallDir.Size = new Size(605, 26);

            btnBrowseDir = MakeSecondaryButton("Browse...");
            btnBrowseDir.Location = new Point(615, 4);
            btnBrowseDir.Size = new Size(100, 28);
            btnBrowseDir.Click += delegate
            {
                using (FolderBrowserDialog fbd = new FolderBrowserDialog())
                {
                    fbd.SelectedPath = txtInstallDir.Text;
                    if (fbd.ShowDialog() == DialogResult.OK)
                    {
                        txtInstallDir.Text = Path.Combine(fbd.SelectedPath, "FastPrintPrintAgent");
                        UpdateExistingInstallBanner();
                    }
                }
            };
            pnlAdvancedDir.Controls.AddRange(new Control[] { txtInstallDir, btnBrowseDir });

            card.Controls.AddRange(new Control[] { h1, lead, steps, lblExistingNotice, chkDesktopShortcut, lnkAdvancedInstall, pnlAdvancedDir });
            p.Controls.Add(card);
            UpdateExistingInstallBanner();
        }

        private void UpdateExistingInstallBanner()
        {
            string rootDir = (txtInstallDir.Text ?? "").Trim();
            Dictionary<string, object> existingDevice = AgentRuntimeHelper.ReadSafeDeviceMetadata(rootDir);
            if (existingDevice != null)
            {
                lblExistingNotice.Text = "Existing shop pairing detected for \"" + AgentRuntimeHelper.GetStr(existingDevice, "shopName") + "\". Updating keeps your shop paired safely.";
                lblExistingNotice.Visible = true;
            }
            else if (AgentRuntimeHelper.IsInstalledRuntimeDir(rootDir))
            {
                lblExistingNotice.Text = "Existing FastPrint installation found. Setup will update files cleanly without deleting your settings.";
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
            h1.Text = "Check Windows Compatibility";
            h1.Font = new Font("Segoe UI", 14f, FontStyle.Bold);
            h1.Location = new Point(24, 20);
            h1.AutoSize = true;

            Label sub = new Label();
            sub.Text = "Checking your Windows computer, print service, internet reachability, and runtime readiness.";
            sub.ForeColor = AppConstants.TextMuted;
            sub.Location = new Point(24, 52);
            sub.AutoSize = true;

            string[] titles = new string[]
            {
                "1. Windows Version (Windows 10 / 11)",
                "2. Application Folder & Free Disk Space",
                "3. Windows Print Spooler Service",
                "4. FastPrint Cloud Connectivity",
                "5. Printing Runtime (Node.js 18+)"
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
                det.AutoEllipsis = true;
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

            lnkSpoolerHelp = new LinkLabel();
            lnkSpoolerHelp.Text = "Open Windows Services (if Print Spooler is stopped)";
            lnkSpoolerHelp.LinkColor = AppConstants.BrandBlue;
            lnkSpoolerHelp.Location = new Point(190, 384);
            lnkSpoolerHelp.AutoSize = true;
            lnkSpoolerHelp.Visible = false;
            lnkSpoolerHelp.Click += delegate
            {
                try { Process.Start(new ProcessStartInfo("services.msc") { UseShellExecute = true }); } catch { }
            };

            card.Controls.AddRange(new Control[] { h1, sub, btnRecheckSys, lnkSpoolerHelp });
            p.Controls.Add(card);
        }

        private void RunSystemCompatibilityChecks()
        {
            installRootDir = (txtInstallDir.Text ?? "").Trim();
            if (string.IsNullOrEmpty(installRootDir)) installRootDir = AgentRuntimeHelper.DefaultInstallRoot();
            appRuntimeDir = AgentRuntimeHelper.TargetAppSubDir(installRootDir);

            btnRecheckSys.Enabled = false;
            btnNext.Enabled = false;
            lnkSpoolerHelp.Visible = false;
            for (int i = 0; i < 5; i++)
            {
                lblChecks[i].Text = "Checking...";
                lblChecks[i].BackColor = AppConstants.BrandBlueSoft;
                lblChecks[i].ForeColor = AppConstants.BrandBlue;
                lblCheckDetails[i].Text = "Checking...";
            }

            ThreadPool.QueueUserWorkItem(delegate
            {
                bool osOk = Environment.OSVersion.Platform == PlatformID.Win32NT && Environment.OSVersion.Version.Major >= 10;
                string arch = Environment.Is64BitOperatingSystem ? "64-bit" : "32-bit";
                SetCheckRow(0, osOk ? "PASS" : "WARN", osOk ? AppConstants.OkGreen : AppConstants.WarnAmber, osOk ? AppConstants.OkGreenBg : AppConstants.WarnAmberBg,
                    "Windows " + (Environment.OSVersion.Version.Build >= 22000 ? "11" : "10") + " (" + arch + ", build " + Environment.OSVersion.Version.Build + ")");

                bool diskOk = false;
                string diskDetail = "";
                try
                {
                    string root = Path.GetPathRoot(Path.GetFullPath(installRootDir));
                    DriveInfo di = new DriveInfo(root);
                    long freeMb = di.AvailableFreeSpace / (1024 * 1024);
                    diskOk = freeMb >= 150;
                    diskDetail = freeMb >= 150
                        ? "Ready (" + freeMb + " MB free, standard user writable)"
                        : "Low disk space (" + freeMb + " MB free — at least 150 MB recommended)";
                }
                catch (Exception ex)
                {
                    diskDetail = "Cannot access selected location: " + ex.Message;
                }
                SetCheckRow(1, diskOk ? "PASS" : "FAIL", diskOk ? AppConstants.OkGreen : AppConstants.ErrRed, diskOk ? AppConstants.OkGreenBg : AppConstants.ErrRedBg, diskDetail);

                string spoolSt;
                bool spoolOk = AgentRuntimeHelper.CheckSpoolerRunning(out spoolSt);
                SetCheckRow(2, spoolOk ? "RUNNING" : "ATTENTION", spoolOk ? AppConstants.OkGreen : AppConstants.WarnAmber, spoolOk ? AppConstants.OkGreenBg : AppConstants.WarnAmberBg,
                    spoolOk ? "Print Spooler is running cleanly" : "Print Spooler is " + spoolSt + " — start 'Print Spooler' in Services before physical printing");

                int httpCode;
                string gwErr;
                bool gwOk = AgentRuntimeHelper.CheckGatewayHealth(out httpCode, out gwErr);
                SetCheckRow(3, gwOk ? "ONLINE" : "WARNING", gwOk ? AppConstants.OkGreen : AppConstants.WarnAmber, gwOk ? AppConstants.OkGreenBg : AppConstants.WarnAmberBg,
                    gwOk ? "Connected cleanly to FastPrint Cloud (HTTP " + httpCode + ")" : "Could not reach FastPrint Cloud (" + gwErr + ") — connect internet before pairing");

                NodeRuntimeInfo found = AgentRuntimeHelper.FindNodeRuntime();
                nodeInfo = found;
                if (found.Found)
                {
                    SetCheckRow(4, "READY", AppConstants.OkGreen, AppConstants.OkGreenBg,
                        "Compatible runtime already installed (" + found.Version + ")");
                }
                else
                {
                    SetCheckRow(4, "AUTO SETUP", AppConstants.BrandBlue, AppConstants.BrandBlueSoft,
                        "Will install verified Node.js v22 LTS automatically (no manual steps required)");
                }

                SafeUi(delegate
                {
                    btnRecheckSys.Enabled = true;
                    btnNext.Enabled = diskOk;
                    lnkSpoolerHelp.Visible = !spoolOk;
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
            h1.Text = "Install Required Components";
            h1.Font = new Font("Segoe UI", 14f, FontStyle.Bold);
            h1.Location = new Point(24, 20);
            h1.AutoSize = true;

            lblSetupStatus = new Label();
            lblSetupStatus.Text = "Setting up FastPrint Print Agent automatically...";
            lblSetupStatus.ForeColor = AppConstants.TextMuted;
            lblSetupStatus.Location = new Point(24, 54);
            lblSetupStatus.Size = new Size(720, 24);

            prgSetup = new ProgressBar();
            prgSetup.Location = new Point(24, 84);
            prgSetup.Size = new Size(720, 22);
            prgSetup.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;

            string[] taskNames = new string[]
            {
                "1. Prepare application folder & preserve existing shop pairing",
                "2. Set up Node.js v22 LTS printing runtime automatically",
                "3. Install & verify local printing modules",
                "4. Install Control Center & Start Menu shortcut"
            };
            int iy = 122;
            for (int i = 0; i < 4; i++)
            {
                Label row = new Label();
                row.Text = "[ ]  " + taskNames[i];
                row.Tag = taskNames[i];
                row.Font = new Font("Segoe UI", 9.5f);
                row.Location = new Point(24, iy);
                row.Size = new Size(720, 26);
                lblInstallItems[i] = row;
                card.Controls.Add(row);
                iy += 32;
            }

            btnToggleInstallDetails = MakeSecondaryButton("Show Technical Details");
            btnToggleInstallDetails.Location = new Point(24, 258);
            btnToggleInstallDetails.Size = new Size(175, 28);
            btnToggleInstallDetails.Click += delegate
            {
                txtSetupLog.Visible = !txtSetupLog.Visible;
                btnToggleInstallDetails.Text = txtSetupLog.Visible ? "Hide Technical Details" : "Show Technical Details";
            };

            txtSetupLog = new TextBox();
            txtSetupLog.Multiline = true;
            txtSetupLog.ReadOnly = true;
            txtSetupLog.ScrollBars = ScrollBars.Vertical;
            txtSetupLog.Font = new Font("Consolas", 8.5f);
            txtSetupLog.BackColor = Color.FromArgb(248, 250, 252);
            txtSetupLog.Location = new Point(24, 292);
            txtSetupLog.Size = new Size(720, 80);
            txtSetupLog.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;
            txtSetupLog.Visible = false;

            btnRetryInstall = MakePrimaryButton("Retry Setup");
            btnRetryInstall.Location = new Point(24, 380);
            btnRetryInstall.Size = new Size(130, 32);
            btnRetryInstall.Anchor = AnchorStyles.Bottom | AnchorStyles.Left;
            btnRetryInstall.Visible = false;
            btnRetryInstall.Click += delegate { RunSetupInstallation(); };

            btnBrowseNode = MakeSecondaryButton("Locate Existing node.exe...");
            btnBrowseNode.Location = new Point(164, 380);
            btnBrowseNode.Size = new Size(205, 32);
            btnBrowseNode.Anchor = AnchorStyles.Bottom | AnchorStyles.Left;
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

            card.Controls.AddRange(new Control[] { h1, lblSetupStatus, prgSetup, btnToggleInstallDetails, txtSetupLog, btnRetryInstall, btnBrowseNode });
            p.Controls.Add(card);
        }

        private void SetInstallRowState(int idx, string prefix, Color c)
        {
            SafeUi(delegate
            {
                string labelText = lblInstallItems[idx].Tag as string;
                lblInstallItems[idx].Text = prefix + "  " + labelText;
                lblInstallItems[idx].ForeColor = c;
            });
        }

        private void AppendSetupLog(string line)
        {
            if (string.IsNullOrEmpty(line)) return;
            string safe = AgentRuntimeHelper.ScrubSecrets(line);
            SafeUi(delegate { txtSetupLog.AppendText(safe + "\r\n"); });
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
            prgSetup.Value = 8;
            lblSetupStatus.ForeColor = AppConstants.TextMuted;
            lblSetupStatus.Text = "Preparing FastPrint installation...";
            for (int i = 0; i < 4; i++) SetInstallRowState(i, "[ ]", AppConstants.TextMuted);

            bool wantDesktop = chkDesktopShortcut.Checked;
            string rootTarget = installRootDir;
            string appTarget = AgentRuntimeHelper.TargetAppSubDir(rootTarget);
            appRuntimeDir = appTarget;

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    SetInstallRowState(0, "[...]", AppConstants.BrandBlue);
                    AgentRuntimeHelper.MigratePreservedConfigToAppDir(rootTarget, setupSourceDir, AppendSetupLog);
                    AgentRuntimeHelper.ExtractEmbeddedRuntime(appTarget, AppendSetupLog);
                    SetInstallRowState(0, "[OK]", AppConstants.OkGreen);
                    SafeUi(delegate { prgSetup.Value = 25; lblSetupStatus.Text = "Checking printing runtime (Node.js 18+)..."; });

                    SetInstallRowState(1, "[...]", AppConstants.BrandBlue);
                    NodeRuntimeInfo found = AgentRuntimeHelper.FindNodeRuntime();
                    if (!found.Found)
                    {
                        SafeUi(delegate { lblSetupStatus.Text = "Downloading & verifying Node.js v22 LTS automatically..."; });
                        try
                        {
                            found = AgentRuntimeHelper.InstallPortableNodeLts(AppendSetupLog, delegate(int pct)
                            {
                                SafeUi(delegate { prgSetup.Value = Math.Min(58, 25 + (pct * 33 / 100)); });
                            });
                        }
                        catch (Exception dlEx)
                        {
                            AppendSetupLog("Direct Node.js download unavailable: " + dlEx.Message);
                            if (Directory.Exists(AgentRuntimeHelper.PortableNodeRoot()))
                            {
                                try { Directory.Delete(AgentRuntimeHelper.PortableNodeRoot(), true); } catch { }
                            }
                            throw new InvalidOperationException("Could not set up Node.js automatically. Check your internet connection or click 'Locate Existing node.exe...' if Node.js is already on this PC. (" + dlEx.Message + ")");
                        }
                    }
                    else
                    {
                        AppendSetupLog("Using existing Node.js " + found.Version);
                    }
                    nodeInfo = found;
                    SetInstallRowState(1, "[OK]", AppConstants.OkGreen);
                    SafeUi(delegate { prgSetup.Value = 62; lblSetupStatus.Text = "Installing local printing modules..."; });

                    SetInstallRowState(2, "[...]", AppConstants.BrandBlue);
                    AgentRuntimeHelper.InstallOrVerifyDependencies(appTarget, nodeInfo, AppendSetupLog);
                    SetInstallRowState(2, "[OK]", AppConstants.OkGreen);
                    SafeUi(delegate { prgSetup.Value = 88; lblSetupStatus.Text = "Creating Control Center app & Start Menu shortcut..."; });

                    SetInstallRowState(3, "[...]", AppConstants.BrandBlue);
                    string managerExe = AgentRuntimeHelper.CopySelfAsManagerExe(rootTarget);
                    AgentRuntimeHelper.CreateAppShortcuts(managerExe, rootTarget, wantDesktop);
                    SetInstallRowState(3, "[OK]", AppConstants.OkGreen);

                    setupDone = true;
                    SafeUi(delegate
                    {
                        prgSetup.Value = 100;
                        lblSetupStatus.ForeColor = AppConstants.OkGreen;
                        lblSetupStatus.Text = "All required components installed cleanly! Click Continue.";
                        btnBack.Enabled = true;
                        btnNext.Enabled = true;
                    });
                }
                catch (Exception ex)
                {
                    AppendSetupLog("[ERROR] " + ex.Message);
                    SafeUi(delegate
                    {
                        lblSetupStatus.ForeColor = AppConstants.ErrRed;
                        lblSetupStatus.Text = ex.Message;
                        btnRetryInstall.Visible = true;
                        btnBrowseNode.Visible = true;
                        txtSetupLog.Visible = true;
                        btnToggleInstallDetails.Text = "Hide Technical Details";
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

        private void BuildConfigurePanel(Panel p)
        {
            Panel card = CreateWhiteCard(0, 0, 775, 430);
            card.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;

            Label h1 = new Label();
            h1.Text = "Configure Print Agent";
            h1.Font = new Font("Segoe UI", 14f, FontStyle.Bold);
            h1.Location = new Point(24, 22);
            h1.AutoSize = true;

            Label sub = new Label();
            sub.Text = "Choose how FastPrint Print Agent should appear and run on this shop computer.";
            sub.ForeColor = AppConstants.TextMuted;
            sub.Location = new Point(24, 54);
            sub.AutoSize = true;

            Label lblPc = new Label();
            lblPc.Text = "Shop Computer Name (displayed in your FastPrint Dashboard):";
            lblPc.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            lblPc.Location = new Point(24, 96);
            lblPc.AutoSize = true;

            txtConfigDeviceName = new TextBox();
            txtConfigDeviceName.Text = Environment.MachineName;
            txtConfigDeviceName.Font = new Font("Segoe UI", 10.5f);
            txtConfigDeviceName.Location = new Point(24, 122);
            txtConfigDeviceName.Size = new Size(340, 28);

            chkConfigAutostart = new CheckBox();
            chkConfigAutostart.Text = "Start Print Agent automatically when Windows signs in (Recommended — no Admin required)";
            chkConfigAutostart.Checked = true;
            chkConfigAutostart.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            chkConfigAutostart.Location = new Point(24, 174);
            chkConfigAutostart.AutoSize = true;

            chkConfigTray = new CheckBox();
            chkConfigTray.Text = "Run cleanly in Windows system tray when Control Center window is closed";
            chkConfigTray.Checked = true;
            chkConfigTray.Location = new Point(24, 208);
            chkConfigTray.AutoSize = true;

            lblConfigPathSummary = new Label();
            lblConfigPathSummary.BackColor = AppConstants.BrandBlueSoft;
            lblConfigPathSummary.ForeColor = AppConstants.TextDark;
            lblConfigPathSummary.Location = new Point(24, 256);
            lblConfigPathSummary.Size = new Size(720, 88);
            lblConfigPathSummary.Padding = new Padding(14, 12, 14, 12);

            card.Controls.AddRange(new Control[]
            {
                h1, sub, lblPc, txtConfigDeviceName, chkConfigAutostart, chkConfigTray, lblConfigPathSummary
            });
            p.Controls.Add(card);
        }

        private void RefreshConfigureSummary()
        {
            lblConfigPathSummary.Text =
                "Application Folder: " + installRootDir + "\r\n" +
                "Start Menu Shortcut: \"FastPrint Print Agent\"\r\n" +
                "Internal runtime & credentials are kept safely inside the application directory — you never need to edit config files manually.";
        }

        private void BuildPairPanel(Panel p)
        {
            Panel card = CreateWhiteCard(0, 0, 775, 430);
            card.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;

            Label h1 = new Label();
            h1.Text = "Enter Shop Pairing Code";
            h1.Font = new Font("Segoe UI", 14f, FontStyle.Bold);
            h1.Location = new Point(24, 20);
            h1.AutoSize = true;

            Label guide = new Label();
            guide.Text = "1. Open FastPrint Owner Dashboard -> Print Settings -> Connect a Windows PC.\r\n" +
                         "2. Click 'Generate Pairing Code' (1-time code, valid for 10 minutes).\r\n" +
                         "3. Enter the code below. No Firebase or Supabase secrets are stored on this PC.";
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

            btnKeepPairing = MakeSecondaryButton("Keep Existing Shop");
            btnKeepPairing.Location = new Point(358, 9);
            btnKeepPairing.Size = new Size(134, 30);
            btnKeepPairing.Click += delegate { pairOk = true; ShowStep(5); };
            pnlAlreadyPaired.Controls.Add(lblPairedInfo);
            pnlAlreadyPaired.Controls.Add(btnKeepPairing);

            Label lblCode = new Label();
            lblCode.Text = "1-Time Pairing Code (e.g. FP-ABCD-EFGH):";
            lblCode.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            lblCode.Location = new Point(24, 200);
            lblCode.AutoSize = true;

            txtPairCode = new TextBox();
            txtPairCode.Font = new Font("Consolas", 14f, FontStyle.Bold);
            txtPairCode.CharacterCasing = CharacterCasing.Upper;
            txtPairCode.Location = new Point(24, 226);
            txtPairCode.Size = new Size(320, 34);

            btnPairNow = MakePrimaryButton("Connect & Pair PC");
            btnPairNow.Location = new Point(362, 225);
            btnPairNow.Size = new Size(175, 36);
            btnPairNow.Click += delegate { ExecutePairing(); };

            lblPairStatus = new Label();
            lblPairStatus.Location = new Point(24, 278);
            lblPairStatus.Size = new Size(720, 108);
            lblPairStatus.Padding = new Padding(12);
            lblPairStatus.Visible = false;

            card.Controls.AddRange(new Control[]
            {
                h1, guide, btnOpenDash, pnlAlreadyPaired,
                lblCode, txtPairCode, btnPairNow, lblPairStatus
            });
            p.Controls.Add(card);
        }

        private void RefreshExistingPairingCard()
        {
            Dictionary<string, object> existing = AgentRuntimeHelper.ReadSafeDeviceMetadata(installRootDir);
            if (existing != null)
            {
                pairOk = true;
                pnlAlreadyPaired.Visible = true;
                lblPairedInfo.Text = "Connected Shop: \"" + AgentRuntimeHelper.GetStr(existing, "shopName") + "\"\r\nPairing preserved cleanly.";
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
            string devName = (txtConfigDeviceName.Text ?? "").Trim();
            if (string.IsNullOrEmpty(devName)) devName = Environment.MachineName;
            if (!Regex.IsMatch(code, @"^[A-Z0-9-]{6,24}$"))
            {
                ShowPairMsg("Please enter a valid 1-time Pairing Code from your Owner Dashboard (for example FP-ABCD-EFGH).", false);
                return;
            }
            if (nodeInfo == null || !nodeInfo.Found) nodeInfo = AgentRuntimeHelper.FindNodeRuntime();
            if (nodeInfo == null || !nodeInfo.Found)
            {
                ShowPairMsg("Printing runtime not found. Go Back to Step 3 and verify setup.", false);
                return;
            }

            btnPairNow.Enabled = false;
            btnNext.Enabled = false;
            ShowPairMsg("Verifying pairing code with FastPrint Cloud...", true);

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    string workApp = AgentRuntimeHelper.ResolveRuntimeAppDir(installRootDir);
                    string args = AgentRuntimeHelper.CmdQuote(Path.Combine(workApp, "agent.js")) +
                                  " --pair " + AgentRuntimeHelper.CmdQuote(code) +
                                  " --pair-only --name " + AgentRuntimeHelper.CmdQuote(devName);
                    ProcessExecResult res = AgentRuntimeHelper.RunProcess(nodeInfo.NodeExe, args, workApp, null, null, 30000);
                    if (res.ExitCode != 0)
                    {
                        string rawErr = AgentRuntimeHelper.ScrubSecrets((res.Stderr + "\n" + res.Stdout).Trim());
                        string friendly = AgentRuntimeHelper.FirstHelpfulLine(rawErr);
                        if (Regex.IsMatch(rawErr, @"expired", RegexOptions.IgnoreCase))
                            friendly = "This pairing code has expired (codes last 10 minutes). Click 'Open FastPrint Dashboard', generate a new code, and paste it here.";
                        else if (Regex.IsMatch(rawErr, @"invalid|not found|used", RegexOptions.IgnoreCase))
                            friendly = "Invalid or already-used pairing code. Check for typos or generate a fresh code in Owner Dashboard -> Print Settings.";
                        else if (Regex.IsMatch(rawErr, @"ENOTFOUND|ETIMEDOUT|fetch failed|ECONNREFUSED|network", RegexOptions.IgnoreCase))
                            friendly = "Could not reach FastPrint Cloud due to a network/internet interruption. Verify your Wi-Fi/internet connection and retry.";
                        SafeUi(delegate
                        {
                            btnPairNow.Enabled = true;
                            ShowPairMsg(friendly, false);
                        });
                        return;
                    }

                    Dictionary<string, object> meta = AgentRuntimeHelper.ReadSafeDeviceMetadata(installRootDir);
                    string shopTitle = meta != null ? AgentRuntimeHelper.GetStr(meta, "shopName") : "your shop";
                    pairOk = true;
                    SafeUi(delegate
                    {
                        btnPairNow.Enabled = true;
                        btnNext.Enabled = true;
                        RefreshExistingPairingCard();
                        ShowPairMsg("Paired successfully with \"" + shopTitle + "\"! Click Continue to check your printers.", true);
                    });
                }
                catch (Exception ex)
                {
                    SafeUi(delegate
                    {
                        btnPairNow.Enabled = true;
                        ShowPairMsg("Pairing error: " + AgentRuntimeHelper.ScrubSecrets(ex.Message), false);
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
            h1.Text = "Detect Available Printers";
            h1.Font = new Font("Segoe UI", 14f, FontStyle.Bold);
            h1.Location = new Point(24, 18);
            h1.AutoSize = true;

            Label sub = new Label();
            sub.Text = "Select an installed USB or Network printer below to verify with Test Print (or use Save as PDF anytime).";
            sub.ForeColor = AppConstants.TextMuted;
            sub.Location = new Point(24, 48);
            sub.AutoSize = true;

            lvWizardPrinters = CreatePrintersListView(24, 80, 720, 224);
            lvWizardPrinters.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;

            btnWizardRefreshPrinters = MakeSecondaryButton("Refresh Printers");
            btnWizardRefreshPrinters.Location = new Point(24, 316);
            btnWizardRefreshPrinters.Size = new Size(140, 30);
            btnWizardRefreshPrinters.Anchor = AnchorStyles.Bottom | AnchorStyles.Left;
            btnWizardRefreshPrinters.Click += delegate { LoadPrintersInto(lvWizardPrinters, chkWizardShowVirtual.Checked, lblWizardPrinterStatus); };

            btnWizardTestPrint = MakePrimaryButton("Test Print Selected");
            btnWizardTestPrint.Location = new Point(174, 316);
            btnWizardTestPrint.Size = new Size(165, 30);
            btnWizardTestPrint.Anchor = AnchorStyles.Bottom | AnchorStyles.Left;
            btnWizardTestPrint.Click += delegate { RunTestPrintFromList(lvWizardPrinters, lblWizardPrinterStatus, btnWizardTestPrint); };

            chkWizardShowVirtual = new CheckBox();
            chkWizardShowVirtual.Text = "Show virtual printers (Microsoft Print to PDF, OneNote)";
            chkWizardShowVirtual.Location = new Point(352, 321);
            chkWizardShowVirtual.AutoSize = true;
            chkWizardShowVirtual.Anchor = AnchorStyles.Bottom | AnchorStyles.Left;
            chkWizardShowVirtual.CheckedChanged += delegate { LoadPrintersInto(lvWizardPrinters, chkWizardShowVirtual.Checked, lblWizardPrinterStatus); };

            lblWizardPrinterStatus = new Label();
            lblWizardPrinterStatus.Location = new Point(24, 358);
            lblWizardPrinterStatus.Size = new Size(720, 50);
            lblWizardPrinterStatus.Padding = new Padding(10);
            lblWizardPrinterStatus.Anchor = AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right;
            lblWizardPrinterStatus.Visible = false;

            card.Controls.AddRange(new Control[]
            {
                h1, sub, lvWizardPrinters,
                btnWizardRefreshPrinters, btnWizardTestPrint, chkWizardShowVirtual, lblWizardPrinterStatus
            });
            p.Controls.Add(card);
        }

        private void BuildFinishPanel(Panel p)
        {
            Panel card = CreateWhiteCard(0, 0, 775, 430);
            card.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;

            Label h1 = new Label();
            h1.Text = "Setup Complete — FastPrint Print Agent Is Ready!";
            h1.Font = new Font("Segoe UI", 15f, FontStyle.Bold);
            h1.ForeColor = AppConstants.OkGreen;
            h1.Location = new Point(24, 26);
            h1.AutoSize = true;

            lblFinishSummary = new Label();
            lblFinishSummary.BackColor = AppConstants.OkGreenBg;
            lblFinishSummary.ForeColor = AppConstants.TextDark;
            lblFinishSummary.Location = new Point(24, 72);
            lblFinishSummary.Size = new Size(720, 155);
            lblFinishSummary.Padding = new Padding(16, 14, 16, 14);

            Label nextNote = new Label();
            nextNote.Text = "Next Step in Your Browser:\r\n" +
                            "1. Open your FastPrint Owner Dashboard -> Print Settings.\r\n" +
                            "2. Select your desired printer under \"Printer Output\" (or Save as PDF) and click Save Selected Printer.\r\n" +
                            "3. Paid customer orders will now route cleanly through this computer.";
            nextNote.BackColor = AppConstants.BrandBlueSoft;
            nextNote.Location = new Point(24, 244);
            nextNote.Size = new Size(720, 96);
            nextNote.Padding = new Padding(16, 12, 16, 12);

            Button btnOpenOwnerWeb = MakeSecondaryButton("Open Owner Dashboard");
            btnOpenOwnerWeb.Location = new Point(24, 360);
            btnOpenOwnerWeb.Size = new Size(190, 34);
            btnOpenOwnerWeb.Click += delegate { TryOpenUrl(AppConstants.DashboardUrl); };

            card.Controls.AddRange(new Control[] { h1, lblFinishSummary, nextNote, btnOpenOwnerWeb });
            p.Controls.Add(card);
        }

        private void RefreshFinishSummary()
        {
            Dictionary<string, object> meta = AgentRuntimeHelper.ReadSafeDeviceMetadata(installRootDir);
            string shopName = meta != null ? AgentRuntimeHelper.GetStr(meta, "shopName") : "Paired Shop";
            lblFinishSummary.Text =
                "Connected Shop: " + shopName + "\r\n" +
                "Computer Name: " + (txtConfigDeviceName.Text ?? Environment.MachineName).Trim() + "\r\n" +
                "Start Menu Shortcut: \"FastPrint Print Agent\"\r\n" +
                "Start with Windows: " + (chkConfigAutostart.Checked ? "Enabled (background automatic start)" : "Manual launch") + "\r\n" +
                "All technical files are stored cleanly inside the application folder.";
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
            lv.Columns.Add("Printer Name", 205);
            lv.Columns.Add("Driver", 170);
            lv.Columns.Add("Port", 105);
            lv.Columns.Add("Connection", 95);
            lv.Columns.Add("Status", 85);
            lv.Columns.Add("Default", 56);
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
                statusLabel.Text = "Scanning Windows for installed printers...";
            });

            ThreadPool.QueueUserWorkItem(delegate
            {
                string workApp = AgentRuntimeHelper.ResolveRuntimeAppDir(installRootDir);
                string args = AgentRuntimeHelper.CmdQuote(Path.Combine(workApp, "agent.js")) + " --inspect-printers-json --include-virtual";
                ProcessExecResult res = AgentRuntimeHelper.RunProcess(nodeInfo.NodeExe, args, workApp, null, null, 18000);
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
                        item.SubItems.Add(string.IsNullOrEmpty(pr.DriverName) ? "-" : pr.DriverName);
                        item.SubItems.Add(string.IsNullOrEmpty(pr.PortName) ? "-" : pr.PortName);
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
                        statusLabel.Text = "Windows Print Spooler is stopped. Start 'Print Spooler' in Windows Services, then click Refresh Printers.";
                    }
                    else if (!string.IsNullOrEmpty(errText) && rows.Count == 0)
                    {
                        statusLabel.BackColor = AppConstants.ErrRedBg;
                        statusLabel.ForeColor = AppConstants.ErrRed;
                        statusLabel.Text = "Printer discovery error: " + errText;
                    }
                    else if (physicalCount == 0)
                    {
                        statusLabel.BackColor = AppConstants.WarnAmberBg;
                        statusLabel.ForeColor = AppConstants.WarnAmber;
                        statusLabel.Text = "No physical printers detected right now. Connect your USB/network printer and Refresh, or use Save as PDF.";
                    }
                    else
                    {
                        statusLabel.BackColor = AppConstants.OkGreenBg;
                        statusLabel.ForeColor = AppConstants.OkGreen;
                        statusLabel.Text = "Detected " + physicalCount + " physical printer(s). Select any printer above and click Test Print to verify.";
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
                statusLabel.Text = "Select a printer from the list first.";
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
            statusLabel.Text = "Sending FastPrint test page to \"" + selected.Name + "\"...";

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    string workApp = AgentRuntimeHelper.ResolveRuntimeAppDir(installRootDir);
                    string args = AgentRuntimeHelper.CmdQuote(Path.Combine(workApp, "agent.js")) +
                                  " --test-print --printer " + AgentRuntimeHelper.CmdQuote(selected.Name) + " --json";
                    ProcessExecResult res = AgentRuntimeHelper.RunProcess(nodeInfo.NodeExe, args, workApp, null, null, 30000);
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
                        statusLabel.Text = string.IsNullOrEmpty(msg) ? (ok ? "Test page sent successfully." : "Test print failed. Verify printer power and USB/network cable.") : msg;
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
            Panel statusCard = CreateWhiteCard(0, 0, 775, 146);
            statusCard.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;

            lblMgrStatusBadge = new Label();
            lblMgrStatusBadge.Text = "Agent Offline";
            lblMgrStatusBadge.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            lblMgrStatusBadge.TextAlign = ContentAlignment.MiddleCenter;
            lblMgrStatusBadge.Location = new Point(18, 16);
            lblMgrStatusBadge.Size = new Size(140, 28);

            lblMgrShopVal = new Label();
            lblMgrShopVal.Text = "Connected Shop: Checking...";
            lblMgrShopVal.Font = new Font("Segoe UI", 11.5f, FontStyle.Bold);
            lblMgrShopVal.Location = new Point(170, 14);
            lblMgrShopVal.Size = new Size(410, 24);

            lblMgrDeviceVal = new Label();
            lblMgrDeviceVal.Text = "Computer: " + Environment.MachineName;
            lblMgrDeviceVal.ForeColor = AppConstants.TextMuted;
            lblMgrDeviceVal.Location = new Point(170, 40);
            lblMgrDeviceVal.Size = new Size(410, 20);

            lblMgrPrinterVal = new Label();
            lblMgrPrinterVal.Text = "Dashboard Printer Output: -";
            lblMgrPrinterVal.ForeColor = AppConstants.TextMuted;
            lblMgrPrinterVal.Location = new Point(18, 66);
            lblMgrPrinterVal.Size = new Size(560, 20);

            lblMgrHeartbeatVal = new Label();
            lblMgrHeartbeatVal.Text = "Last Heartbeat: -";
            lblMgrHeartbeatVal.ForeColor = AppConstants.TextMuted;
            lblMgrHeartbeatVal.Location = new Point(18, 88);
            lblMgrHeartbeatVal.Size = new Size(560, 20);

            chkMgrAutostart = new CheckBox();
            chkMgrAutostart.Text = "Start with Windows";
            chkMgrAutostart.Location = new Point(18, 114);
            chkMgrAutostart.AutoSize = true;
            chkMgrAutostart.Checked = AgentRuntimeHelper.IsAutoStartEnabled();
            chkMgrAutostart.CheckedChanged += delegate
            {
                try
                {
                    string mgrExe = Path.Combine(installRootDir, AppConstants.InstalledExeName);
                    if (File.Exists(mgrExe))
                    {
                        AgentRuntimeHelper.SetAutoStartEnabled(mgrExe, installRootDir, chkMgrAutostart.Checked);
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

            btnMgrHideTray = MakeSecondaryButton("Minimize to Tray");
            btnMgrHideTray.Location = new Point(595, 92);
            btnMgrHideTray.Size = new Size(163, 30);
            btnMgrHideTray.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnMgrHideTray.Click += delegate { HideToTray(true); };

            statusCard.Controls.AddRange(new Control[]
            {
                lblMgrStatusBadge, lblMgrShopVal, lblMgrDeviceVal, lblMgrPrinterVal, lblMgrHeartbeatVal,
                chkMgrAutostart, btnMgrStart, btnMgrStop, btnMgrRestart, btnMgrHideTray
            });

            Panel printerCard = CreateWhiteCard(0, 156, 775, 224);
            printerCard.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;

            Label lblPTitle = new Label();
            lblPTitle.Text = "Detected Printers";
            lblPTitle.Font = new Font("Segoe UI", 10f, FontStyle.Bold);
            lblPTitle.Location = new Point(14, 10);
            lblPTitle.AutoSize = true;

            lvMgrPrinters = CreatePrintersListView(14, 34, 746, 140);
            lvMgrPrinters.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;

            btnMgrRefreshPrinters = MakeSecondaryButton("Refresh");
            btnMgrRefreshPrinters.Location = new Point(14, 184);
            btnMgrRefreshPrinters.Size = new Size(92, 28);
            btnMgrRefreshPrinters.Anchor = AnchorStyles.Bottom | AnchorStyles.Left;
            btnMgrRefreshPrinters.Click += delegate { LoadPrintersInto(lvMgrPrinters, chkMgrShowVirtual.Checked, lblMgrLastAction); };

            btnMgrTestPrint = MakePrimaryButton("Test Print");
            btnMgrTestPrint.Location = new Point(112, 184);
            btnMgrTestPrint.Size = new Size(96, 28);
            btnMgrTestPrint.Anchor = AnchorStyles.Bottom | AnchorStyles.Left;
            btnMgrTestPrint.Click += delegate { RunTestPrintFromList(lvMgrPrinters, lblMgrLastAction, btnMgrTestPrint); };

            chkMgrShowVirtual = new CheckBox();
            chkMgrShowVirtual.Text = "Virtual printers";
            chkMgrShowVirtual.Location = new Point(216, 188);
            chkMgrShowVirtual.AutoSize = true;
            chkMgrShowVirtual.Anchor = AnchorStyles.Bottom | AnchorStyles.Left;
            chkMgrShowVirtual.CheckedChanged += delegate { LoadPrintersInto(lvMgrPrinters, chkMgrShowVirtual.Checked, lblMgrLastAction); };

            btnMgrDiagnostics = MakeSecondaryButton("Diagnostics");
            btnMgrDiagnostics.Location = new Point(422, 184);
            btnMgrDiagnostics.Size = new Size(105, 28);
            btnMgrDiagnostics.Anchor = AnchorStyles.Bottom | AnchorStyles.Right;
            btnMgrDiagnostics.Click += delegate { ShowDiagnosticsModal(); };

            btnMgrRepair = MakeSecondaryButton("Change Shop");
            btnMgrRepair.Location = new Point(533, 184);
            btnMgrRepair.Size = new Size(108, 28);
            btnMgrRepair.Anchor = AnchorStyles.Bottom | AnchorStyles.Right;
            btnMgrRepair.Click += delegate { StopAgentSupervisor(false); ShowStep(4); };

            btnMgrLogsToggle = MakeSecondaryButton("Technical Logs");
            btnMgrLogsToggle.Location = new Point(647, 184);
            btnMgrLogsToggle.Size = new Size(113, 28);
            btnMgrLogsToggle.Anchor = AnchorStyles.Bottom | AnchorStyles.Right;
            btnMgrLogsToggle.Click += delegate
            {
                pnlMgrLogsDrawer.Visible = !pnlMgrLogsDrawer.Visible;
                btnMgrLogsToggle.Text = pnlMgrLogsDrawer.Visible ? "Hide Logs" : "Technical Logs";
            };

            printerCard.Controls.AddRange(new Control[]
            {
                lblPTitle, lvMgrPrinters, btnMgrRefreshPrinters, btnMgrTestPrint, chkMgrShowVirtual,
                btnMgrDiagnostics, btnMgrRepair, btnMgrLogsToggle
            });

            lblMgrLastAction = new Label();
            lblMgrLastAction.Location = new Point(0, 386);
            lblMgrLastAction.Size = new Size(775, 28);
            lblMgrLastAction.Padding = new Padding(10, 6, 10, 6);
            lblMgrLastAction.Anchor = AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right;
            lblMgrLastAction.Visible = false;

            pnlMgrLogsDrawer = new Panel();
            pnlMgrLogsDrawer.Location = new Point(0, 416);
            pnlMgrLogsDrawer.Size = new Size(775, 68);
            pnlMgrLogsDrawer.Anchor = AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right;
            pnlMgrLogsDrawer.Visible = false;

            txtMgrLogs = new TextBox();
            txtMgrLogs.Multiline = true;
            txtMgrLogs.ReadOnly = true;
            txtMgrLogs.ScrollBars = ScrollBars.Vertical;
            txtMgrLogs.Font = new Font("Consolas", 8.5f);
            txtMgrLogs.BackColor = AppConstants.SurfaceWhite;
            txtMgrLogs.Dock = DockStyle.Fill;
            pnlMgrLogsDrawer.Controls.Add(txtMgrLogs);

            p.Controls.AddRange(new Control[] { statusCard, printerCard, lblMgrLastAction, pnlMgrLogsDrawer });
        }

        private void ShowDiagnosticsModal()
        {
            if (nodeInfo == null || !nodeInfo.Found) nodeInfo = AgentRuntimeHelper.FindNodeRuntime();
            if (nodeInfo == null || !nodeInfo.Found)
            {
                MessageBox.Show("Node.js runtime missing. Run FastPrint-Print-Agent-Setup.exe to repair installation.", "FastPrint Diagnostics", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            string workApp = AgentRuntimeHelper.ResolveRuntimeAppDir(installRootDir);
            ProcessExecResult res = AgentRuntimeHelper.RunProcess(nodeInfo.NodeExe, AgentRuntimeHelper.CmdQuote(Path.Combine(workApp, "agent.js")) + " --doctor-json", workApp, null, null, 15000);
            Dictionary<string, object> d = AgentRuntimeHelper.ParseJsonDict(res.Stdout);
            if (d == null)
            {
                MessageBox.Show("Diagnostics check returned:\r\n" + AgentRuntimeHelper.ScrubSecrets(res.Stderr + "\n" + res.Stdout), "FastPrint Diagnostics", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }

            Dictionary<string, object> gw = d.ContainsKey("gatewayHealth") ? d["gatewayHealth"] as Dictionary<string, object> : null;
            bool gwOk = gw != null && AgentRuntimeHelper.GetBool(gw, "ok");
            bool paired = AgentRuntimeHelper.GetBool(d, "paired");
            bool spoolOk = AgentRuntimeHelper.GetBool(d, "spoolerRunning");
            bool modsOk = AgentRuntimeHelper.GetBool(d, "allModulesOk");
            ArrayList pr = d.ContainsKey("printers") ? d["printers"] as ArrayList : null;

            string report =
                "FastPrint System Diagnostics (Safe Summary — Zero Secrets)\r\n" +
                "----------------------------------------------------------\r\n" +
                "Windows OS       : " + AgentRuntimeHelper.GetStr(d, "osRelease") + " (" + AgentRuntimeHelper.GetStr(d, "arch") + ")\r\n" +
                "Node.js Runtime  : " + AgentRuntimeHelper.GetStr(d, "nodeVersion") + " (Modules OK: " + modsOk + ")\r\n" +
                "Print Spooler    : " + AgentRuntimeHelper.GetStr(d, "spoolerStatus") + " (Running: " + spoolOk + ")\r\n" +
                "Cloud Gateway    : " + (gwOk ? "Connected (HTTP 200)" : "Unreachable (" + (gw != null ? AgentRuntimeHelper.GetStr(gw, "error") : "Network error") + ")") + "\r\n" +
                "Shop Pairing     : " + (paired ? "Paired cleanly" : "Not paired yet") + "\r\n" +
                "Agent Worker     : " + (AgentRuntimeHelper.GetBool(d, "agentRunning") ? "Running" : "Stopped") + "\r\n" +
                "Printers Found   : " + (pr != null ? pr.Count : 0) + "\r\n\r\n" +
                (!spoolOk ? "Recovery Tip: Open Windows Services and start 'Print Spooler'.\r\n" : "") +
                (!gwOk ? "Recovery Tip: Check shop internet connection or Windows Firewall outbound HTTPS.\r\n" : "");

            MessageBox.Show(report, "FastPrint System Diagnostics", MessageBoxButtons.OK, gwOk && spoolOk && modsOk ? MessageBoxIcon.Information : MessageBoxIcon.Warning);
        }

        private void AppendMgrLog(string line)
        {
            if (string.IsNullOrEmpty(line)) return;
            string safeLine = AgentRuntimeHelper.ScrubSecrets(line);
            SafeUi(delegate
            {
                if (txtMgrLogs.TextLength > 24000) txtMgrLogs.Clear();
                txtMgrLogs.AppendText("[" + DateTime.Now.ToString("HH:mm:ss") + "] " + safeLine + "\r\n");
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
            Dictionary<string, object> meta = AgentRuntimeHelper.ReadSafeDeviceMetadata(installRootDir);
            if (meta == null)
            {
                AppendMgrLog("PC is not paired yet. Click 'Change Shop' to enter a pairing code.");
                RefreshManagerUi();
                return;
            }
            if (nodeInfo == null || !nodeInfo.Found) nodeInfo = AgentRuntimeHelper.FindNodeRuntime();
            if (nodeInfo == null || !nodeInfo.Found)
            {
                AppendMgrLog("Node.js 18+ runtime not found.");
                RefreshManagerUi();
                return;
            }
            string workApp = AgentRuntimeHelper.ResolveRuntimeAppDir(installRootDir);
            lock (procLock)
            {
                if (managedAgentProc != null && !managedAgentProc.HasExited) return;
                stopRequested = false;

                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = nodeInfo.NodeExe;
                psi.Arguments = AgentRuntimeHelper.CmdQuote(Path.Combine(workApp, "agent.js")) + " --replace";
                psi.WorkingDirectory = workApp;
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
                        AppendMgrLog("Connection interrupted (exit " + exitCode + "). Reconnecting automatically in 8 seconds...");
                        ThreadPool.QueueUserWorkItem(delegate
                        {
                            Thread.Sleep(8000);
                            if (!stopRequested) SafeUi(delegate { StartAgentSupervisorIfPaired(); });
                        });
                    }
                    else if (exitCode == 2)
                    {
                        AppendMgrLog("Agent stopped (device unpaired or revoked). Click 'Change Shop' to reconnect.");
                    }
                };
                proc.Start();
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
                managedAgentProc = proc;
            }
            AppendMgrLog("FastPrint Print Agent started.");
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
            string workApp = AgentRuntimeHelper.ResolveRuntimeAppDir(installRootDir);
            if (nodeInfo != null && nodeInfo.Found && File.Exists(Path.Combine(workApp, "agent.js")))
            {
                try
                {
                    AgentRuntimeHelper.RunProcess(nodeInfo.NodeExe, AgentRuntimeHelper.CmdQuote(Path.Combine(workApp, "agent.js")) + " --stop", workApp, null, null, 5000);
                }
                catch { }
            }
            if (!silent) AppendMgrLog("FastPrint Print Agent stopped.");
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

        private void RefreshManagerUi()
        {
            Dictionary<string, object> meta = AgentRuntimeHelper.ReadSafeDeviceMetadata(installRootDir);
            Dictionary<string, object> st = AgentRuntimeHelper.ReadAgentStatusFile(installRootDir);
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
                lblMgrStatusBadge.Text = "Pairing Required";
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
            lblMgrShopVal.Text = string.IsNullOrEmpty(shopName) ? "Connected Shop: Not paired yet" : "Connected Shop: " + shopName;
            lblMgrDeviceVal.Text = "Computer: " + Environment.MachineName + (meta != null ? "  |  Paired cleanly" : "");

            string selPrinter = st != null ? AgentRuntimeHelper.GetStr(st, "selectedPrinter") : "";
            string defPrinter = st != null ? AgentRuntimeHelper.GetStr(st, "defaultPrinter") : "";
            lblMgrPrinterVal.Text = "Dashboard Printer Output: " + (string.IsNullOrEmpty(selPrinter) ? "Select in Owner Dashboard" : selPrinter) +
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

            if (step == 7)
            {
                footerPanel.Visible = false;
                lblStepBadge.Text = "Control Center";
                lblHeaderSub.Text = "Live Status, Connected Shop, Printers & Controls";
                chkMgrAutostart.Checked = AgentRuntimeHelper.IsAutoStartEnabled();
                LoadPrintersInto(lvMgrPrinters, chkMgrShowVirtual.Checked, lblMgrLastAction);
                RefreshManagerUi();
                return;
            }

            footerPanel.Visible = true;
            lblStepBadge.Text = "Step " + (step + 1) + " of 7";
            btnBack.Visible = (step > 0);
            btnBack.Enabled = true;

            if (step == 0)
            {
                lblHeaderSub.Text = "Welcome to FastPrint";
                btnNext.Text = "Start Setup ->";
                btnNext.Enabled = true;
                UpdateExistingInstallBanner();
            }
            else if (step == 1)
            {
                lblHeaderSub.Text = "Check Windows Compatibility";
                btnNext.Text = "Install Components ->";
                RunSystemCompatibilityChecks();
            }
            else if (step == 2)
            {
                lblHeaderSub.Text = "Install Required Components Automatically";
                btnNext.Text = "Continue ->";
                RunSetupInstallation();
            }
            else if (step == 3)
            {
                lblHeaderSub.Text = "Configure Print Agent";
                btnNext.Text = "Continue ->";
                btnNext.Enabled = true;
                RefreshConfigureSummary();
            }
            else if (step == 4)
            {
                lblHeaderSub.Text = "Enter Shop Pairing Code";
                btnNext.Text = "Continue ->";
                RefreshExistingPairingCard();
            }
            else if (step == 5)
            {
                lblHeaderSub.Text = "Detect Available Printers";
                btnNext.Text = "Continue ->";
                btnNext.Enabled = true;
                LoadPrintersInto(lvWizardPrinters, chkWizardShowVirtual.Checked, lblWizardPrinterStatus);
            }
            else if (step == 6)
            {
                lblHeaderSub.Text = "Finish Installation";
                btnNext.Text = "Open Control Center ->";
                btnNext.Enabled = true;
                RefreshFinishSummary();
            }
        }

        private void OnBackClicked()
        {
            if (currentStep > 0 && currentStep <= 6 && !setupBusy)
            {
                ShowStep(currentStep - 1);
            }
        }

        private void OnNextClicked()
        {
            if (currentStep == 0)
            {
                string d = (txtInstallDir.Text ?? "").Trim();
                if (string.IsNullOrEmpty(d)) d = AgentRuntimeHelper.DefaultInstallRoot();
                installRootDir = d;
                appRuntimeDir = AgentRuntimeHelper.TargetAppSubDir(d);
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
                minimizeToTrayOnClose = chkConfigTray.Checked;
                try
                {
                    string mgrExe = Path.Combine(installRootDir, AppConstants.InstalledExeName);
                    if (File.Exists(mgrExe))
                    {
                        AgentRuntimeHelper.SetAutoStartEnabled(mgrExe, installRootDir, chkConfigAutostart.Checked);
                    }
                }
                catch { }
                ShowStep(4);
            }
            else if (currentStep == 4)
            {
                if (pairOk) ShowStep(5);
            }
            else if (currentStep == 5)
            {
                ShowStep(6);
            }
            else if (currentStep == 6)
            {
                ShowStep(7);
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
            string installAppRootDir = null;
            string migrateSourceDir = null;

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
                else if (string.Equals(a, "--install-app-dir", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    installAppRootDir = args[++i];
                }
                else if (string.Equals(a, "--migrate-from", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    migrateSourceDir = args[++i];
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

            if (!string.IsNullOrEmpty(installAppRootDir))
            {
                try { Console.OutputEncoding = Encoding.UTF8; } catch { }
                AgentRuntimeHelper.MigratePreservedConfigToAppDir(installAppRootDir, migrateSourceDir, null);
                string appDir = AgentRuntimeHelper.TargetAppSubDir(installAppRootDir);
                AgentRuntimeHelper.ExtractEmbeddedRuntime(appDir, null);
                string mgrExe = AgentRuntimeHelper.CopySelfAsManagerExe(installAppRootDir);
                Console.WriteLine(AgentRuntimeHelper.SerializeJson(new
                {
                    ok = true,
                    installRoot = installAppRootDir,
                    appDir = appDir,
                    managerExe = mgrExe
                }));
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

            string targetRoot = launchedFromInstalledManager ? exeDir : AgentRuntimeHelper.DefaultInstallRoot();

            if (launchedFromInstalledManager)
            {
                bool createdNew;
                singleInstanceMutex = new Mutex(true, "Local\\FastPrintAgentControlCenter_" + Math.Abs(targetRoot.ToLowerInvariant().GetHashCode()), out createdNew);
                if (!createdNew)
                {
                    if (!backgroundMode)
                    {
                        MessageBox.Show("FastPrint Print Agent is already running (check your Windows notification tray near the clock).", "FastPrint Print Agent", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    }
                    return 0;
                }
            }

            try
            {
                Application.Run(new FastPrintMainForm(launchedFromInstalledManager, backgroundMode, targetRoot, exeDir));
                return 0;
            }
            catch (Exception ex)
            {
                MessageBox.Show("FastPrint Print Agent encountered an unexpected error:\r\n\r\n" + AgentRuntimeHelper.ScrubSecrets(ex.Message), "FastPrint Error", MessageBoxButtons.OK, MessageBoxIcon.Error);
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
