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

namespace FastPrintAgentApp
{
    internal static class AppConstants
    {
        public const string DashboardUrl = "https://fast-print-shop.web.app";
        public const string GatewayBaseUrl = "https://loxtnccfwlwmfjujrhiq.supabase.co/functions/v1/agent-gateway";
        public const string NodeDistBaseUrl = "https://nodejs.org/dist/latest-v22.x";
        public const string ResourcePayloadName = "FastPrintAgentRuntime.zip";
        public const string InstalledExeName = "FastPrint-Print-Agent.exe";
        public const string StartMenuShortcutName = "FastPrint Print Agent.lnk";
        public const string RunRegistryValue = "FastPrintPrintAgent";
        public const string UninstallRegistryKey = "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\FastPrintPrintAgent";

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
                        if (log != null) log("Preserved existing shop setup (" + fileName + ").");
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
                    throw new System.TimeoutException("Operation timed out: " + Path.GetFileName(exePath));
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
            if (log != null) log("Checking official Node.js v22 LTS release (" + arch + ")...");

            string shaText;
            using (WebClient wc = new WebClient())
            {
                wc.Encoding = Encoding.UTF8;
                wc.Headers[HttpRequestHeader.UserAgent] = "FastPrint-Setup/" + BuildMeta.Version;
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
                    dl.Headers[HttpRequestHeader.UserAgent] = "FastPrint-Setup/" + BuildMeta.Version;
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

                if (log != null) log("Verifying downloaded archive SHA-256...");
                string actualHash;
                using (FileStream fs = File.OpenRead(zipPath))
                using (SHA256 sha = SHA256.Create())
                {
                    byte[] h = sha.ComputeHash(fs);
                    actualHash = BitConverter.ToString(h).Replace("-", "").ToLowerInvariant();
                }
                if (!string.Equals(actualHash, expectedHash, StringComparison.OrdinalIgnoreCase))
                {
                    throw new InvalidDataException("SHA-256 verification failed for downloaded Node.js runtime.");
                }

                ZipFile.ExtractToDirectory(zipPath, extDir);
                string[] subDirs = Directory.GetDirectories(extDir);
                if (subDirs.Length == 0 || !File.Exists(Path.Combine(subDirs[0], "node.exe")))
                {
                    throw new InvalidDataException("Downloaded Node.js archive did not contain node.exe.");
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
                throw new InvalidOperationException("Printing runtime extracted cleanly, but verification failed.");
            }
            if (log != null) log("Printing runtime (" + info.Version + ") configured automatically.");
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
                    throw new InvalidOperationException("Embedded runtime package missing.");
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
                            throw new InvalidDataException("Blocked unsafe archive entry: " + entry.FullName);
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
            if (log != null) log("Installed FastPrint application files.");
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
                        if (log != null) log("Verified printing engine components.");
                        return;
                    }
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
                if (log != null) log("Installing required components...");
                res = RunNpmCommand(nodeInfo, appDir, "ci --omit=dev --no-audit --no-fund", env, log);
            }
            if (res == null || res.ExitCode != 0)
            {
                string nm = Path.Combine(appDir, "node_modules");
                if (Directory.Exists(nm))
                {
                    try { Directory.Delete(nm, true); } catch { }
                }
                res = RunNpmCommand(nodeInfo, appDir, "install --omit=dev --no-audit --no-fund", env, log);
            }
            if (res.ExitCode != 0)
            {
                string errText = ScrubSecrets((res.Stderr + "\n" + res.Stdout).Trim());
                throw new InvalidOperationException("Could not download printing components (npm exit " + res.ExitCode + "). Check internet connection or proxy settings and retry. (" + FirstHelpfulLine(errText) + ")");
            }

            ProcessExecResult checkAfter = RunProcess(nodeInfo.NodeExe, "-e " + CmdQuote(verifyExpr), appDir, env, null, 20000);
            if (checkAfter.ExitCode != 0)
            {
                throw new InvalidOperationException("Printing components failed integrity verification: " + FirstHelpfulLine(ScrubSecrets(checkAfter.Stderr)));
            }
            if (log != null) log("Printing components verified cleanly.");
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
            string primaryStartLnk = Path.Combine(startMenuPrograms, AppConstants.StartMenuShortcutName);
            CreateShortcut(primaryStartLnk, managerExe, "--manager", installRoot, "FastPrint Print Agent");

            string oldNested = Path.Combine(startMenuPrograms, "FastPrint", AppConstants.StartMenuShortcutName);
            try { if (File.Exists(oldNested)) File.Delete(oldNested); } catch { }

            if (desktopShortcut)
            {
                string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                string deskLnk = Path.Combine(desktop, AppConstants.StartMenuShortcutName);
                CreateShortcut(deskLnk, managerExe, "--manager", installRoot, "FastPrint Print Agent");
            }
        }

        public static void RegisterUninstallEntry(string managerExe, string installRoot)
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.CreateSubKey(AppConstants.UninstallRegistryKey))
                {
                    if (key != null)
                    {
                        key.SetValue("DisplayName", "FastPrint Print Agent");
                        key.SetValue("DisplayVersion", BuildMeta.Version);
                        key.SetValue("Publisher", "FastPrint");
                        key.SetValue("InstallLocation", installRoot);
                        key.SetValue("DisplayIcon", managerExe);
                        key.SetValue("UninstallString", "\"" + managerExe + "\" --uninstall");
                        key.SetValue("NoModify", 1, RegistryValueKind.DWord);
                        key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                    }
                }
            }
            catch { }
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

        public static void SafeUninstall(string installRoot, bool removePairing, bool removeSavedPdfs, bool removeRegistryAndShortcuts)
        {
            string appDir = ResolveRuntimeAppDir(installRoot);
            NodeRuntimeInfo nr = FindNodeRuntime();
            if (nr != null && nr.Found && File.Exists(Path.Combine(appDir, "agent.js")))
            {
                try
                {
                    RunProcess(nr.NodeExe, CmdQuote(Path.Combine(appDir, "agent.js")) + " --stop", appDir, null, null, 5000);
                }
                catch { }
            }

            if (removeRegistryAndShortcuts)
            {
                try
                {
                    using (RegistryKey key = Registry.CurrentUser.OpenSubKey("Software\\Microsoft\\Windows\\CurrentVersion\\Run", true))
                    {
                        if (key != null) key.DeleteValue(AppConstants.RunRegistryValue, false);
                    }
                }
                catch { }
                try { Registry.CurrentUser.DeleteSubKeyTree(AppConstants.UninstallRegistryKey, false); } catch { }

                try
                {
                    string startMenuPrograms = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
                    string startLnk = Path.Combine(startMenuPrograms, AppConstants.StartMenuShortcutName);
                    if (File.Exists(startLnk)) File.Delete(startLnk);
                    string desktopLnk = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), AppConstants.StartMenuShortcutName);
                    if (File.Exists(desktopLnk)) File.Delete(desktopLnk);
                    string startupLnk = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Startup), AppConstants.StartMenuShortcutName);
                    if (File.Exists(startupLnk)) File.Delete(startupLnk);
                }
                catch { }
            }

            if (Directory.Exists(appDir))
            {
                foreach (string file in Directory.GetFiles(appDir))
                {
                    string nm = Path.GetFileName(file);
                    if (!removePairing && (string.Equals(nm, ".device.json", StringComparison.OrdinalIgnoreCase) || string.Equals(nm, ".env", StringComparison.OrdinalIgnoreCase)))
                    {
                        continue;
                    }
                    try { File.Delete(file); } catch { }
                }
                foreach (string dir in Directory.GetDirectories(appDir))
                {
                    string dn = Path.GetFileName(dir);
                    if (!removeSavedPdfs && string.Equals(dn, "saved-pdfs", StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }
                    try { Directory.Delete(dir, true); } catch { }
                }
            }

            // Clean root manager EXE unless currently locked by self
            string mgrExe = Path.Combine(installRoot, AppConstants.InstalledExeName);
            string selfExe = Assembly.GetExecutingAssembly().Location;
            if (File.Exists(mgrExe))
            {
                if (!string.Equals(Path.GetFullPath(mgrExe), Path.GetFullPath(selfExe), StringComparison.OrdinalIgnoreCase))
                {
                    try { File.Delete(mgrExe); } catch { }
                }
            }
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
                req.UserAgent = "FastPrint-Setup/" + BuildMeta.Version;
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
                        errorMsg = "Unexpected cloud response.";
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
        private readonly string installRootDir;
        private NodeRuntimeInfo nodeInfo;
        private int currentStep = 0; // 0 = Welcome+Install, 1 = Pairing, 2 = Printers, 3 = Finish, 4 = Control Center

        private Panel headerPanel;
        private Label lblHeaderTitle;
        private Label lblHeaderSub;
        private Label lblStepBadge;
        private Panel contentPanel;
        private Panel[] panels = new Panel[5];
        private Panel footerPanel;
        private Button btnBack;
        private Button btnNext;

        // Step 0: One-Click Welcome & Automatic Install
        private CheckBox chkAutostart;
        private CheckBox chkDesktopShortcut;
        private Label lblExistingNotice;
        private ProgressBar prgInstall;
        private Label lblInstallStatus;
        private Button btnRetryInstall;
        private Button btnLocateNode;
        private LinkLabel lnkSpoolerFix;
        private volatile bool installBusy = false;
        private volatile bool installDone = false;

        // Step 1: Enter Shop Pairing Code
        private Panel pnlAlreadyPaired;
        private Label lblPairedInfo;
        private Button btnKeepPairing;
        private TextBox txtPairCode;
        private Button btnPairNow;
        private Label lblPairStatus;
        private volatile bool pairOk = false;

        // Step 2: Select Printer
        private ListView lvWizardPrinters;
        private Button btnWizardRefreshPrinters;
        private Button btnWizardTestPrint;
        private Label lblWizardPrinterStatus;

        // Step 3: Finish
        private Label lblFinishSummary;

        // Step 4: Clean Control Center
        private Label lblMgrStatusBadge;
        private Label lblMgrShopVal;
        private Label lblMgrPrinterVal;
        private Button btnMgrStart;
        private Button btnMgrStop;
        private Button btnMgrRestart;
        private ListView lvMgrPrinters;
        private Button btnMgrRefreshPrinters;
        private Button btnMgrTestPrint;
        private Button btnMgrAdvanced;
        private Label lblMgrLastAction;
        private Label lblVersionStamp;

        // Tray & Supervisor
        private NotifyIcon trayIcon;
        private ContextMenuStrip trayMenu;
        private System.Windows.Forms.Timer statusTimer;
        private Process managedAgentProc;
        private volatile bool stopRequested = false;
        private volatile bool allowTrueExit = false;
        private volatile bool showVirtualInControlCenter = false;
        private readonly List<string> ringLogs = new List<string>();
        private readonly object procLock = new object();

        public FastPrintMainForm(bool asManager, bool asBackground, string initialRoot, string srcExeDir)
        {
            startAsManager = asManager;
            startInBackground = asBackground;
            setupSourceDir = srcExeDir;
            installRootDir = initialRoot;

            InitializeChrome();
            BuildAllPanels();
            InitTray();

            if (startAsManager)
            {
                nodeInfo = AgentRuntimeHelper.FindNodeRuntime();
                ShowStep(4);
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
            Size = new Size(800, 580);
            MinimumSize = new Size(720, 520);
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

            lblHeaderTitle = new Label();
            lblHeaderTitle.Text = "FastPrint Print Agent";
            lblHeaderTitle.Font = new Font("Segoe UI", 14.5f, FontStyle.Bold);
            lblHeaderTitle.ForeColor = Color.White;
            lblHeaderTitle.Location = new Point(22, 10);
            lblHeaderTitle.AutoSize = true;

            lblHeaderSub = new Label();
            lblHeaderSub.Text = "FastPrint Print Agent Setup";
            lblHeaderSub.Font = new Font("Segoe UI", 9.5f, FontStyle.Regular);
            lblHeaderSub.ForeColor = Color.FromArgb(219, 234, 254);
            lblHeaderSub.Location = new Point(24, 38);
            lblHeaderSub.AutoSize = true;

            lblStepBadge = new Label();
            lblStepBadge.Text = "Step 1 of 4";
            lblStepBadge.Font = new Font("Segoe UI", 9f, FontStyle.Bold);
            lblStepBadge.ForeColor = Color.White;
            lblStepBadge.BackColor = AppConstants.BrandBlueHover;
            lblStepBadge.AutoSize = true;
            lblStepBadge.Padding = new Padding(10, 5, 10, 5);
            lblStepBadge.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            lblStepBadge.Location = new Point(665, 18);

            headerPanel.Controls.AddRange(new Control[] { lblHeaderTitle, lblHeaderSub, lblStepBadge });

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
            btnBack.Location = new Point(22, 13);
            btnBack.Size = new Size(105, 34);
            btnBack.Click += delegate { OnBackClicked(); };

            btnNext = MakePrimaryButton("Install FastPrint");
            btnNext.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnNext.Location = new Point(596, 13);
            btnNext.Size = new Size(176, 34);
            btnNext.Click += delegate { OnNextClicked(); };

            footerPanel.Controls.AddRange(new Control[] { btnBack, btnNext });

            contentPanel = new Panel();
            contentPanel.Dock = DockStyle.Fill;
            contentPanel.Padding = new Padding(22);
            contentPanel.BackColor = AppConstants.CanvasBg;

            Controls.Add(contentPanel);
            Controls.Add(footerPanel);
            Controls.Add(headerPanel);
        }

        private void OnMainFormShown(object sender, EventArgs e)
        {
            if (startInBackground) HideToTray(false);
        }

        private void OnMainFormClosing(object sender, FormClosingEventArgs e)
        {
            if (!allowTrueExit && currentStep == 4 && IsAgentActive())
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
                    trayIcon.ShowBalloonTip(2500, "FastPrint Print Agent", "Running quietly in the background tray.", ToolTipIcon.Info);
                }
            }
        }

        private void InitTray()
        {
            trayMenu = new ContextMenuStrip();
            trayMenu.Items.Add("Open Control Center", null, delegate { Show(); WindowState = FormWindowState.Normal; Activate(); });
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
            statusTimer.Tick += delegate { if (currentStep == 4) RefreshManagerUi(); };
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
            BuildInstallPanel(panels[0]);
            BuildPairPanel(panels[1]);
            BuildPrinterWizardPanel(panels[2]);
            BuildFinishPanel(panels[3]);
            BuildManagerPanel(panels[4]);
        }

        private void BuildInstallPanel(Panel p)
        {
            Panel card = CreateWhiteCard(0, 0, 740, 396);
            card.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;

            Label h1 = new Label();
            h1.Text = "Welcome to FastPrint";
            h1.Font = new Font("Segoe UI", 16.5f, FontStyle.Bold);
            h1.Location = new Point(26, 22);
            h1.AutoSize = true;

            Label lead = new Label();
            lead.Text = "Click 'Install FastPrint' below to prepare this computer and connect your printer automatically.\r\nNo command prompt, technical folders, or manual setup is needed.";
            lead.ForeColor = AppConstants.TextMuted;
            lead.Location = new Point(26, 60);
            lead.Size = new Size(680, 44);

            lblExistingNotice = new Label();
            lblExistingNotice.Location = new Point(26, 114);
            lblExistingNotice.Size = new Size(680, 44);
            lblExistingNotice.ForeColor = AppConstants.OkGreen;
            lblExistingNotice.BackColor = AppConstants.OkGreenBg;
            lblExistingNotice.Padding = new Padding(12, 10, 12, 10);
            lblExistingNotice.Visible = false;

            chkAutostart = new CheckBox();
            chkAutostart.Text = "Start Print Agent automatically when Windows starts (Recommended)";
            chkAutostart.Checked = true;
            chkAutostart.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            chkAutostart.Location = new Point(26, 172);
            chkAutostart.AutoSize = true;

            chkDesktopShortcut = new CheckBox();
            chkDesktopShortcut.Text = "Add FastPrint Print Agent shortcut to Desktop (Start Menu shortcut created automatically)";
            chkDesktopShortcut.Checked = true;
            chkDesktopShortcut.Location = new Point(26, 204);
            chkDesktopShortcut.AutoSize = true;

            prgInstall = new ProgressBar();
            prgInstall.Location = new Point(26, 248);
            prgInstall.Size = new Size(680, 22);
            prgInstall.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            prgInstall.Visible = false;

            lblInstallStatus = new Label();
            lblInstallStatus.Location = new Point(26, 280);
            lblInstallStatus.Size = new Size(680, 62);
            lblInstallStatus.ForeColor = AppConstants.TextMuted;
            lblInstallStatus.Visible = false;

            btnRetryInstall = MakePrimaryButton("Try Again");
            btnRetryInstall.Location = new Point(26, 348);
            btnRetryInstall.Size = new Size(125, 32);
            btnRetryInstall.Visible = false;
            btnRetryInstall.Click += delegate { RunAutomaticInstall(); };

            btnLocateNode = MakeSecondaryButton("Locate Existing node.exe...");
            btnLocateNode.Location = new Point(160, 348);
            btnLocateNode.Size = new Size(195, 32);
            btnLocateNode.Visible = false;
            btnLocateNode.Click += delegate
            {
                using (OpenFileDialog ofd = new OpenFileDialog())
                {
                    ofd.Filter = "Node.js Executable (node.exe)|node.exe";
                    if (ofd.ShowDialog() == DialogResult.OK)
                    {
                        string dir = Path.GetDirectoryName(ofd.FileName);
                        Environment.SetEnvironmentVariable("PATH", dir + ";" + Environment.GetEnvironmentVariable("PATH"));
                        RunAutomaticInstall();
                    }
                }
            };

            lnkSpoolerFix = new LinkLabel();
            lnkSpoolerFix.Text = "Open Windows Services to start Print Spooler";
            lnkSpoolerFix.LinkColor = AppConstants.BrandBlue;
            lnkSpoolerFix.Location = new Point(366, 355);
            lnkSpoolerFix.AutoSize = true;
            lnkSpoolerFix.Visible = false;
            lnkSpoolerFix.Click += delegate
            {
                try { Process.Start(new ProcessStartInfo("services.msc") { UseShellExecute = true }); } catch { }
            };

            Label verFoot = new Label();
            verFoot.Text = "FastPrint v" + BuildMeta.Version + "  (" + BuildMeta.BuildId + ")";
            verFoot.ForeColor = AppConstants.TextMuted;
            verFoot.Font = new Font("Segoe UI", 8f);
            verFoot.Location = new Point(26, 372);
            verFoot.AutoSize = true;

            card.Controls.AddRange(new Control[]
            {
                h1, lead, lblExistingNotice, chkAutostart, chkDesktopShortcut,
                prgInstall, lblInstallStatus, btnRetryInstall, btnLocateNode, lnkSpoolerFix, verFoot
            });
            p.Controls.Add(card);
            RefreshUpgradeNotice();
        }

        private void RefreshUpgradeNotice()
        {
            Dictionary<string, object> existingDevice = AgentRuntimeHelper.ReadSafeDeviceMetadata(installRootDir);
            if (existingDevice != null)
            {
                lblExistingNotice.Text = "Existing shop \"" + AgentRuntimeHelper.GetStr(existingDevice, "shopName") + "\" detected — updating keeps your pairing and saved PDFs intact.";
                lblExistingNotice.Visible = true;
            }
            else if (AgentRuntimeHelper.IsInstalledRuntimeDir(installRootDir))
            {
                lblExistingNotice.Text = "Existing installation detected — setup will update safely without removing your settings.";
                lblExistingNotice.Visible = true;
            }
            else
            {
                lblExistingNotice.Visible = false;
            }
        }

        private void RunAutomaticInstall()
        {
            if (installBusy) return;
            installBusy = true;
            installDone = false;
            btnNext.Enabled = false;
            chkAutostart.Enabled = false;
            chkDesktopShortcut.Enabled = false;
            btnRetryInstall.Visible = false;
            btnLocateNode.Visible = false;
            lnkSpoolerFix.Visible = false;
            prgInstall.Visible = true;
            prgInstall.Value = 8;
            lblInstallStatus.Visible = true;
            lblInstallStatus.ForeColor = AppConstants.TextMuted;
            lblInstallStatus.Text = "Checking Windows compatibility...";

            bool wantAutoStart = chkAutostart.Checked;
            bool wantDesktop = chkDesktopShortcut.Checked;
            string rootTarget = installRootDir;
            string appTarget = AgentRuntimeHelper.TargetAppSubDir(rootTarget);

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    if (Environment.OSVersion.Platform != PlatformID.Win32NT || Environment.OSVersion.Version.Major < 10)
                    {
                        throw new InvalidOperationException("Windows 10 or Windows 11 is required.");
                    }
                    string spoolSt;
                    bool spoolOk = AgentRuntimeHelper.CheckSpoolerRunning(out spoolSt);
                    SafeUi(delegate
                    {
                        prgInstall.Value = 20;
                        lblInstallStatus.Text = spoolOk
                            ? "Preparing FastPrint files..."
                            : "Note: Windows Print Spooler is currently " + spoolSt + ". Installing FastPrint now...";
                        if (!spoolOk) lnkSpoolerFix.Visible = true;
                    });

                    AgentRuntimeHelper.MigratePreservedConfigToAppDir(rootTarget, setupSourceDir, null);
                    AgentRuntimeHelper.ExtractEmbeddedRuntime(appTarget, null);
                    SafeUi(delegate { prgInstall.Value = 35; lblInstallStatus.Text = "Preparing printing runtime automatically..."; });

                    NodeRuntimeInfo found = AgentRuntimeHelper.FindNodeRuntime();
                    if (!found.Found)
                    {
                        found = AgentRuntimeHelper.InstallPortableNodeLts(null, delegate(int pct)
                        {
                            SafeUi(delegate { prgInstall.Value = Math.Min(65, 35 + (pct * 30 / 100)); });
                        });
                    }
                    nodeInfo = found;
                    SafeUi(delegate { prgInstall.Value = 70; lblInstallStatus.Text = "Installing printing components..."; });

                    AgentRuntimeHelper.InstallOrVerifyDependencies(appTarget, nodeInfo, null);
                    SafeUi(delegate { prgInstall.Value = 90; lblInstallStatus.Text = "Finishing setup & creating Start Menu shortcut..."; });

                    string managerExe = AgentRuntimeHelper.CopySelfAsManagerExe(rootTarget);
                    AgentRuntimeHelper.CreateAppShortcuts(managerExe, rootTarget, wantDesktop);
                    AgentRuntimeHelper.SetAutoStartEnabled(managerExe, rootTarget, wantAutoStart);
                    AgentRuntimeHelper.RegisterUninstallEntry(managerExe, rootTarget);

                    installDone = true;
                    SafeUi(delegate
                    {
                        prgInstall.Value = 100;
                        lblInstallStatus.ForeColor = AppConstants.OkGreen;
                        lblInstallStatus.Text = "FastPrint installed cleanly! Continuing to shop pairing...";
                        btnNext.Enabled = true;
                        ShowStep(1);
                    });
                }
                catch (Exception ex)
                {
                    SafeUi(delegate
                    {
                        lblInstallStatus.ForeColor = AppConstants.ErrRed;
                        lblInstallStatus.Text = ex.Message;
                        btnRetryInstall.Visible = true;
                        btnLocateNode.Visible = true;
                        chkAutostart.Enabled = true;
                        chkDesktopShortcut.Enabled = true;
                        btnNext.Enabled = true;
                    });
                }
                finally
                {
                    installBusy = false;
                }
            });
        }

        private void BuildPairPanel(Panel p)
        {
            Panel card = CreateWhiteCard(0, 0, 740, 396);
            card.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;

            Label h1 = new Label();
            h1.Text = "Enter Shop Pairing Code";
            h1.Font = new Font("Segoe UI", 15f, FontStyle.Bold);
            h1.Location = new Point(26, 22);
            h1.AutoSize = true;

            Label guide = new Label();
            guide.Text = "1. Open FastPrint Owner Dashboard -> Print Settings -> Connect a Windows PC.\r\n" +
                         "2. Click 'Generate Pairing Code' (1-time code, valid for 10 minutes).\r\n" +
                         "3. Enter the code below and click Connect Shop.";
            guide.BackColor = AppConstants.BrandBlueSoft;
            guide.Location = new Point(26, 60);
            guide.Size = new Size(680, 70);
            guide.Padding = new Padding(14, 10, 14, 10);

            Button btnOpenDash = MakeSecondaryButton("Open FastPrint Dashboard");
            btnOpenDash.Location = new Point(512, 140);
            btnOpenDash.Size = new Size(194, 30);
            btnOpenDash.Click += delegate { TryOpenUrl(AppConstants.DashboardUrl); };

            pnlAlreadyPaired = new Panel();
            pnlAlreadyPaired.BackColor = AppConstants.OkGreenBg;
            pnlAlreadyPaired.Location = new Point(26, 140);
            pnlAlreadyPaired.Size = new Size(476, 48);
            pnlAlreadyPaired.Visible = false;

            lblPairedInfo = new Label();
            lblPairedInfo.ForeColor = AppConstants.OkGreen;
            lblPairedInfo.Location = new Point(12, 6);
            lblPairedInfo.Size = new Size(315, 36);

            btnKeepPairing = MakePrimaryButton("Use Existing");
            btnKeepPairing.Location = new Point(338, 9);
            btnKeepPairing.Size = new Size(126, 30);
            btnKeepPairing.Click += delegate { pairOk = true; ShowStep(2); };
            pnlAlreadyPaired.Controls.AddRange(new Control[] { lblPairedInfo, btnKeepPairing });

            Label lblCode = new Label();
            lblCode.Text = "Shop Pairing Code (e.g. FP-ABCD-EFGH):";
            lblCode.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            lblCode.Location = new Point(26, 206);
            lblCode.AutoSize = true;

            txtPairCode = new TextBox();
            txtPairCode.Font = new Font("Consolas", 14f, FontStyle.Bold);
            txtPairCode.CharacterCasing = CharacterCasing.Upper;
            txtPairCode.Location = new Point(26, 232);
            txtPairCode.Size = new Size(320, 34);

            btnPairNow = MakePrimaryButton("Connect Shop");
            btnPairNow.Location = new Point(362, 231);
            btnPairNow.Size = new Size(165, 36);
            btnPairNow.Click += delegate { ExecutePairing(); };

            lblPairStatus = new Label();
            lblPairStatus.Location = new Point(26, 284);
            lblPairStatus.Size = new Size(680, 92);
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
            if (!Regex.IsMatch(code, @"^[A-Z0-9-]{6,24}$"))
            {
                ShowPairMsg("Please enter a valid 1-time Shop Pairing Code (for example FP-ABCD-EFGH).", false);
                return;
            }
            if (nodeInfo == null || !nodeInfo.Found) nodeInfo = AgentRuntimeHelper.FindNodeRuntime();
            if (nodeInfo == null || !nodeInfo.Found)
            {
                ShowPairMsg("Setup files are incomplete. Go Back and click Install FastPrint.", false);
                return;
            }

            btnPairNow.Enabled = false;
            btnNext.Enabled = false;
            ShowPairMsg("Connecting to your FastPrint shop...", true);

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    string workApp = AgentRuntimeHelper.ResolveRuntimeAppDir(installRootDir);
                    string args = AgentRuntimeHelper.CmdQuote(Path.Combine(workApp, "agent.js")) +
                                  " --pair " + AgentRuntimeHelper.CmdQuote(code) +
                                  " --pair-only --name " + AgentRuntimeHelper.CmdQuote(Environment.MachineName);
                    ProcessExecResult res = AgentRuntimeHelper.RunProcess(nodeInfo.NodeExe, args, workApp, null, null, 30000);
                    if (res.ExitCode != 0)
                    {
                        string rawErr = AgentRuntimeHelper.ScrubSecrets((res.Stderr + "\n" + res.Stdout).Trim());
                        string friendly = AgentRuntimeHelper.FirstHelpfulLine(rawErr);
                        if (Regex.IsMatch(rawErr, @"expired", RegexOptions.IgnoreCase))
                            friendly = "This pairing code has expired (codes last 10 minutes). Generate a fresh code in Owner Dashboard -> Print Settings.";
                        else if (Regex.IsMatch(rawErr, @"invalid|not found|used", RegexOptions.IgnoreCase))
                            friendly = "Invalid or already-used pairing code. Generate a new code in Owner Dashboard -> Print Settings.";
                        else if (Regex.IsMatch(rawErr, @"ENOTFOUND|ETIMEDOUT|fetch failed|ECONNREFUSED|network", RegexOptions.IgnoreCase))
                            friendly = "No internet connection or blocked network. Connect to Wi-Fi/internet and retry.";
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
                        ShowPairMsg("Connected to \"" + shopTitle + "\"! Click Next to check your printers.", true);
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
            Panel card = CreateWhiteCard(0, 0, 740, 396);
            card.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;

            Label h1 = new Label();
            h1.Text = "Select or Verify Printer";
            h1.Font = new Font("Segoe UI", 15f, FontStyle.Bold);
            h1.Location = new Point(26, 20);
            h1.AutoSize = true;

            Label sub = new Label();
            sub.Text = "Choose a connected USB or network printer to run a quick Test Print (optional), or finish setup now.\r\nYou can set your default shop Printer Output (or Save as PDF) in Owner Dashboard -> Print Settings.";
            sub.ForeColor = AppConstants.TextMuted;
            sub.Location = new Point(26, 54);
            sub.Size = new Size(680, 38);

            lvWizardPrinters = CreatePrintersListView(26, 100, 680, 190);
            lvWizardPrinters.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;

            btnWizardRefreshPrinters = MakeSecondaryButton("Refresh");
            btnWizardRefreshPrinters.Location = new Point(26, 302);
            btnWizardRefreshPrinters.Size = new Size(105, 30);
            btnWizardRefreshPrinters.Anchor = AnchorStyles.Bottom | AnchorStyles.Left;
            btnWizardRefreshPrinters.Click += delegate { LoadPrintersInto(lvWizardPrinters, false, lblWizardPrinterStatus); };

            btnWizardTestPrint = MakePrimaryButton("Test Print (Optional)");
            btnWizardTestPrint.Location = new Point(140, 302);
            btnWizardTestPrint.Size = new Size(165, 30);
            btnWizardTestPrint.Anchor = AnchorStyles.Bottom | AnchorStyles.Left;
            btnWizardTestPrint.Click += delegate { RunTestPrintFromList(lvWizardPrinters, lblWizardPrinterStatus, btnWizardTestPrint); };

            lblWizardPrinterStatus = new Label();
            lblWizardPrinterStatus.Location = new Point(26, 340);
            lblWizardPrinterStatus.Size = new Size(680, 44);
            lblWizardPrinterStatus.Padding = new Padding(10);
            lblWizardPrinterStatus.Anchor = AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right;
            lblWizardPrinterStatus.Visible = false;

            card.Controls.AddRange(new Control[]
            {
                h1, sub, lvWizardPrinters,
                btnWizardRefreshPrinters, btnWizardTestPrint, lblWizardPrinterStatus
            });
            p.Controls.Add(card);
        }

        private void BuildFinishPanel(Panel p)
        {
            Panel card = CreateWhiteCard(0, 0, 740, 396);
            card.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;

            Label h1 = new Label();
            h1.Text = "FastPrint Is Ready!";
            h1.Font = new Font("Segoe UI", 16f, FontStyle.Bold);
            h1.ForeColor = AppConstants.OkGreen;
            h1.Location = new Point(26, 26);
            h1.AutoSize = true;

            lblFinishSummary = new Label();
            lblFinishSummary.BackColor = AppConstants.OkGreenBg;
            lblFinishSummary.ForeColor = AppConstants.TextDark;
            lblFinishSummary.Location = new Point(26, 74);
            lblFinishSummary.Size = new Size(680, 140);
            lblFinishSummary.Padding = new Padding(16, 14, 16, 14);

            Label nextNote = new Label();
            nextNote.Text = "Open your FastPrint Owner Dashboard -> Print Settings to confirm which printer handles customer orders (or Save as PDF).\r\nYour Print Agent will start automatically as soon as you click Finish.";
            nextNote.BackColor = AppConstants.BrandBlueSoft;
            nextNote.Location = new Point(26, 232);
            nextNote.Size = new Size(680, 82);
            nextNote.Padding = new Padding(16, 14, 16, 14);

            Button btnOpenOwnerWeb = MakeSecondaryButton("Open FastPrint Dashboard");
            btnOpenOwnerWeb.Location = new Point(26, 334);
            btnOpenOwnerWeb.Size = new Size(205, 34);
            btnOpenOwnerWeb.Click += delegate { TryOpenUrl(AppConstants.DashboardUrl); };

            card.Controls.AddRange(new Control[] { h1, lblFinishSummary, nextNote, btnOpenOwnerWeb });
            p.Controls.Add(card);
        }

        private void RefreshFinishSummary()
        {
            Dictionary<string, object> meta = AgentRuntimeHelper.ReadSafeDeviceMetadata(installRootDir);
            string shopName = meta != null ? AgentRuntimeHelper.GetStr(meta, "shopName") : "Connected Shop";
            lblFinishSummary.Text =
                "Connected Shop        : " + shopName + "\r\n" +
                "Start Menu Shortcut   : FastPrint Print Agent\r\n" +
                "Start with Windows    : " + (chkAutostart.Checked ? "Enabled automatically" : "Manual launch") + "\r\n" +
                "Background Operation  : Starts automatically when you click Finish";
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
            lv.Columns.Add("Printer Name", 280);
            lv.Columns.Add("Connection", 150);
            lv.Columns.Add("Status", 140);
            lv.Columns.Add("Default", 85);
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
                statusLabel.Text = "Checking connected printers...";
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
                        statusLabel.Text = "Windows Print Spooler service is stopped. Start Print Spooler in Windows Services, then click Refresh.";
                    }
                    else if (!string.IsNullOrEmpty(errText) && rows.Count == 0)
                    {
                        statusLabel.BackColor = AppConstants.ErrRedBg;
                        statusLabel.ForeColor = AppConstants.ErrRed;
                        statusLabel.Text = errText;
                    }
                    else if (physicalCount == 0)
                    {
                        statusLabel.BackColor = AppConstants.WarnAmberBg;
                        statusLabel.ForeColor = AppConstants.WarnAmber;
                        statusLabel.Text = "No physical printers detected right now. Connect your USB/network printer and click Refresh, or use Save as PDF.";
                    }
                    else
                    {
                        statusLabel.BackColor = AppConstants.OkGreenBg;
                        statusLabel.ForeColor = AppConstants.OkGreen;
                        statusLabel.Text = "Found " + physicalCount + " printer(s). Select any printer above to test print.";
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
            statusLabel.Text = "Sending test page to \"" + selected.Name + "\"...";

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
                        statusLabel.Text = string.IsNullOrEmpty(msg) ? (ok ? "Test page printed cleanly." : "Test print failed. Check printer power & cable.") : msg;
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
            Panel statusCard = CreateWhiteCard(0, 0, 740, 126);
            statusCard.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;

            lblMgrStatusBadge = new Label();
            lblMgrStatusBadge.Text = "Agent Offline";
            lblMgrStatusBadge.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            lblMgrStatusBadge.TextAlign = ContentAlignment.MiddleCenter;
            lblMgrStatusBadge.Location = new Point(20, 18);
            lblMgrStatusBadge.Size = new Size(140, 28);

            lblMgrShopVal = new Label();
            lblMgrShopVal.Text = "Connected Shop: —";
            lblMgrShopVal.Font = new Font("Segoe UI", 12f, FontStyle.Bold);
            lblMgrShopVal.Location = new Point(174, 16);
            lblMgrShopVal.Size = new Size(370, 26);

            lblMgrPrinterVal = new Label();
            lblMgrPrinterVal.Text = "Selected Printer: —";
            lblMgrPrinterVal.ForeColor = AppConstants.TextMuted;
            lblMgrPrinterVal.Location = new Point(20, 62);
            lblMgrPrinterVal.Size = new Size(520, 22);

            lblVersionStamp = new Label();
            lblVersionStamp.Text = "FastPrint v" + BuildMeta.Version + "  ·  Build " + BuildMeta.BuildId;
            lblVersionStamp.ForeColor = AppConstants.TextMuted;
            lblVersionStamp.Font = new Font("Segoe UI", 8.5f);
            lblVersionStamp.Location = new Point(20, 92);
            lblVersionStamp.Size = new Size(520, 18);

            btnMgrStart = MakePrimaryButton("Start");
            btnMgrStart.Location = new Point(560, 16);
            btnMgrStart.Size = new Size(76, 32);
            btnMgrStart.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnMgrStart.Click += delegate { StartAgentSupervisorIfPaired(); };

            btnMgrStop = MakeSecondaryButton("Stop");
            btnMgrStop.Location = new Point(644, 16);
            btnMgrStop.Size = new Size(76, 32);
            btnMgrStop.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnMgrStop.Click += delegate { StopAgentSupervisor(false); RefreshManagerUi(); };

            btnMgrRestart = MakeSecondaryButton("Restart");
            btnMgrRestart.Location = new Point(560, 56);
            btnMgrRestart.Size = new Size(160, 30);
            btnMgrRestart.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnMgrRestart.Click += delegate { RestartAgentSupervisor(); };

            statusCard.Controls.AddRange(new Control[]
            {
                lblMgrStatusBadge, lblMgrShopVal, lblMgrPrinterVal, lblVersionStamp,
                btnMgrStart, btnMgrStop, btnMgrRestart
            });

            Panel printerCard = CreateWhiteCard(0, 138, 740, 260);
            printerCard.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;

            Label lblPTitle = new Label();
            lblPTitle.Text = "Printers on This Computer";
            lblPTitle.Font = new Font("Segoe UI", 10.5f, FontStyle.Bold);
            lblPTitle.Location = new Point(18, 14);
            lblPTitle.AutoSize = true;

            lvMgrPrinters = CreatePrintersListView(18, 44, 704, 160);
            lvMgrPrinters.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;

            btnMgrRefreshPrinters = MakeSecondaryButton("Refresh");
            btnMgrRefreshPrinters.Location = new Point(18, 214);
            btnMgrRefreshPrinters.Size = new Size(92, 30);
            btnMgrRefreshPrinters.Anchor = AnchorStyles.Bottom | AnchorStyles.Left;
            btnMgrRefreshPrinters.Click += delegate { LoadPrintersInto(lvMgrPrinters, showVirtualInControlCenter, lblMgrLastAction); };

            btnMgrTestPrint = MakePrimaryButton("Test Print");
            btnMgrTestPrint.Location = new Point(118, 214);
            btnMgrTestPrint.Size = new Size(110, 30);
            btnMgrTestPrint.Anchor = AnchorStyles.Bottom | AnchorStyles.Left;
            btnMgrTestPrint.Click += delegate { RunTestPrintFromList(lvMgrPrinters, lblMgrLastAction, btnMgrTestPrint); };

            btnMgrAdvanced = MakeSecondaryButton("Advanced Settings & Diagnostics...");
            btnMgrAdvanced.Location = new Point(474, 214);
            btnMgrAdvanced.Size = new Size(248, 30);
            btnMgrAdvanced.Anchor = AnchorStyles.Bottom | AnchorStyles.Right;
            btnMgrAdvanced.Click += delegate { ShowAdvancedDialog(); };

            printerCard.Controls.AddRange(new Control[]
            {
                lblPTitle, lvMgrPrinters, btnMgrRefreshPrinters, btnMgrTestPrint, btnMgrAdvanced
            });

            lblMgrLastAction = new Label();
            lblMgrLastAction.Location = new Point(0, 406);
            lblMgrLastAction.Size = new Size(740, 32);
            lblMgrLastAction.Padding = new Padding(10, 7, 10, 7);
            lblMgrLastAction.Anchor = AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right;
            lblMgrLastAction.Visible = false;

            p.Controls.AddRange(new Control[] { statusCard, printerCard, lblMgrLastAction });
        }

        private void ShowAdvancedDialog()
        {
            using (Form dlg = new Form())
            {
                dlg.Text = "FastPrint Advanced Settings & Diagnostics";
                dlg.Size = new Size(640, 500);
                dlg.StartPosition = FormStartPosition.CenterParent;
                dlg.BackColor = AppConstants.CanvasBg;
                dlg.FormBorderStyle = FormBorderStyle.FixedDialog;
                dlg.MaximizeBox = false;
                dlg.MinimizeBox = false;

                CheckBox chkAuto = new CheckBox();
                chkAuto.Text = "Start automatically when Windows signs in";
                chkAuto.Checked = AgentRuntimeHelper.IsAutoStartEnabled();
                chkAuto.Location = new Point(20, 18);
                chkAuto.AutoSize = true;
                chkAuto.CheckedChanged += delegate
                {
                    string mgrExe = Path.Combine(installRootDir, AppConstants.InstalledExeName);
                    if (File.Exists(mgrExe)) AgentRuntimeHelper.SetAutoStartEnabled(mgrExe, installRootDir, chkAuto.Checked);
                };

                CheckBox chkVirt = new CheckBox();
                chkVirt.Text = "Show virtual printers (Microsoft Print to PDF, OneNote)";
                chkVirt.Checked = showVirtualInControlCenter;
                chkVirt.Location = new Point(20, 48);
                chkVirt.AutoSize = true;
                chkVirt.CheckedChanged += delegate
                {
                    showVirtualInControlCenter = chkVirt.Checked;
                    LoadPrintersInto(lvMgrPrinters, showVirtualInControlCenter, lblMgrLastAction);
                };

                Button btnDiag = MakePrimaryButton("Run Diagnostics");
                btnDiag.Location = new Point(20, 84);
                btnDiag.Size = new Size(145, 32);

                Button btnChangeShop = MakeSecondaryButton("Change Shop / Re-Pair");
                btnChangeShop.Location = new Point(175, 84);
                btnChangeShop.Size = new Size(165, 32);
                btnChangeShop.Click += delegate { dlg.Close(); StopAgentSupervisor(false); ShowStep(1); };

                Button btnHideTray = MakeSecondaryButton("Minimize to Tray");
                btnHideTray.Location = new Point(350, 84);
                btnHideTray.Size = new Size(140, 32);
                btnHideTray.Click += delegate { dlg.Close(); HideToTray(true); };

                TextBox txtOut = new TextBox();
                txtOut.Multiline = true;
                txtOut.ReadOnly = true;
                txtOut.ScrollBars = ScrollBars.Vertical;
                txtOut.Font = new Font("Consolas", 8.5f);
                txtOut.BackColor = Color.White;
                txtOut.Location = new Point(20, 130);
                txtOut.Size = new Size(584, 260);
                lock (ringLogs) { txtOut.Text = string.Join("\r\n", ringLogs.ToArray()); }

                btnDiag.Click += delegate
                {
                    if (nodeInfo == null || !nodeInfo.Found) nodeInfo = AgentRuntimeHelper.FindNodeRuntime();
                    if (nodeInfo == null || !nodeInfo.Found)
                    {
                        txtOut.Text = "Printing runtime missing.";
                        return;
                    }
                    string workApp = AgentRuntimeHelper.ResolveRuntimeAppDir(installRootDir);
                    ProcessExecResult res = AgentRuntimeHelper.RunProcess(nodeInfo.NodeExe, AgentRuntimeHelper.CmdQuote(Path.Combine(workApp, "agent.js")) + " --doctor-json", workApp, null, null, 15000);
                    Dictionary<string, object> d = AgentRuntimeHelper.ParseJsonDict(res.Stdout);
                    if (d == null)
                    {
                        txtOut.Text = AgentRuntimeHelper.ScrubSecrets(res.Stderr + "\r\n" + res.Stdout);
                        return;
                    }
                    Dictionary<string, object> gw = d.ContainsKey("gatewayHealth") ? d["gatewayHealth"] as Dictionary<string, object> : null;
                    bool gwOk = gw != null && AgentRuntimeHelper.GetBool(gw, "ok");
                    bool spoolOk = AgentRuntimeHelper.GetBool(d, "spoolerRunning");
                    ArrayList pr = d.ContainsKey("printers") ? d["printers"] as ArrayList : null;

                    txtOut.Text =
                        "Installer Version : v" + BuildMeta.Version + " (" + BuildMeta.BuildId + ")\r\n" +
                        "Built UTC         : " + BuildMeta.BuiltAtUtc + "\r\n" +
                        "Windows OS        : " + AgentRuntimeHelper.GetStr(d, "osRelease") + " (" + AgentRuntimeHelper.GetStr(d, "arch") + ")\r\n" +
                        "Node.js Runtime   : " + AgentRuntimeHelper.GetStr(d, "nodeVersion") + " (Modules OK: " + AgentRuntimeHelper.GetBool(d, "allModulesOk") + ")\r\n" +
                        "Print Spooler     : " + AgentRuntimeHelper.GetStr(d, "spoolerStatus") + "\r\n" +
                        "FastPrint Cloud   : " + (gwOk ? "Connected (HTTP 200)" : "Offline / Blocked (" + (gw != null ? AgentRuntimeHelper.GetStr(gw, "error") : "") + ")") + "\r\n" +
                        "Shop Pairing      : " + (AgentRuntimeHelper.GetBool(d, "paired") ? "Paired safely" : "Not paired") + "\r\n" +
                        "Agent Process     : " + (AgentRuntimeHelper.GetBool(d, "agentRunning") ? "Running" : "Stopped") + "\r\n" +
                        "Printers Found    : " + (pr != null ? pr.Count : 0);
                };

                Button btnUninstall = MakeSecondaryButton("Uninstall FastPrint Print Agent...");
                btnUninstall.ForeColor = AppConstants.ErrRed;
                btnUninstall.Location = new Point(20, 405);
                btnUninstall.Size = new Size(250, 32);
                btnUninstall.Click += delegate
                {
                    dlg.Close();
                    if (ShowSafeUninstallPrompt(installRootDir))
                    {
                        allowTrueExit = true;
                        Close();
                    }
                };

                Button btnClose = MakePrimaryButton("Close");
                btnClose.Location = new Point(504, 405);
                btnClose.Size = new Size(100, 32);
                btnClose.Click += delegate { dlg.Close(); };

                dlg.Controls.AddRange(new Control[]
                {
                    chkAuto, chkVirt, btnDiag, btnChangeShop, btnHideTray, txtOut, btnUninstall, btnClose
                });
                dlg.ShowDialog(this);
            }
        }

        public static bool ShowSafeUninstallPrompt(string rootDir)
        {
            using (Form uf = new Form())
            {
                uf.Text = "Uninstall FastPrint Print Agent";
                uf.Size = new Size(500, 275);
                uf.StartPosition = FormStartPosition.CenterScreen;
                uf.FormBorderStyle = FormBorderStyle.FixedDialog;
                uf.MaximizeBox = false;
                uf.MinimizeBox = false;
                uf.BackColor = Color.White;

                Label info = new Label();
                info.Text = "Remove FastPrint Print Agent from this PC.\r\nYour shop pairing and saved PDFs are kept safe unless you choose to delete them:";
                info.Location = new Point(20, 18);
                info.Size = new Size(444, 42);

                CheckBox chkDelPair = new CheckBox();
                chkDelPair.Text = "Also delete saved shop pairing credentials (uncheck if reinstalling)";
                chkDelPair.Checked = false;
                chkDelPair.Location = new Point(20, 74);
                chkDelPair.AutoSize = true;

                CheckBox chkDelPdfs = new CheckBox();
                chkDelPdfs.Text = "Also delete saved PDFs folder";
                chkDelPdfs.Checked = false;
                chkDelPdfs.Location = new Point(20, 106);
                chkDelPdfs.AutoSize = true;

                Button btnOk = new Button();
                btnOk.Text = "Uninstall";
                btnOk.BackColor = AppConstants.ErrRed;
                btnOk.ForeColor = Color.White;
                btnOk.FlatStyle = FlatStyle.Flat;
                btnOk.Location = new Point(270, 175);
                btnOk.Size = new Size(95, 34);
                btnOk.DialogResult = DialogResult.OK;

                Button btnCancel = new Button();
                btnCancel.Text = "Cancel";
                btnCancel.Location = new Point(375, 175);
                btnCancel.Size = new Size(90, 34);
                btnCancel.DialogResult = DialogResult.Cancel;

                uf.Controls.AddRange(new Control[] { info, chkDelPair, chkDelPdfs, btnOk, btnCancel });
                uf.AcceptButton = btnCancel;
                uf.CancelButton = btnCancel;

                if (uf.ShowDialog() != DialogResult.OK) return false;
                AgentRuntimeHelper.SafeUninstall(rootDir, chkDelPair.Checked, chkDelPdfs.Checked, true);
                MessageBox.Show("FastPrint Print Agent has been uninstalled cleanly." + (!chkDelPair.Checked ? " Shop pairing credentials were preserved." : ""), "FastPrint Uninstall", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return true;
            }
        }

        private void AppendMgrLog(string line)
        {
            if (string.IsNullOrEmpty(line)) return;
            string safe = "[" + DateTime.Now.ToString("HH:mm:ss") + "] " + AgentRuntimeHelper.ScrubSecrets(line);
            lock (ringLogs)
            {
                ringLogs.Add(safe);
                if (ringLogs.Count > 250) ringLogs.RemoveAt(0);
            }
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
                AppendMgrLog("Shop not paired yet.");
                RefreshManagerUi();
                return;
            }
            if (nodeInfo == null || !nodeInfo.Found) nodeInfo = AgentRuntimeHelper.FindNodeRuntime();
            if (nodeInfo == null || !nodeInfo.Found)
            {
                AppendMgrLog("Printing runtime missing.");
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
                        AppendMgrLog("Connection interrupted (exit " + exitCode + "). Reconnecting in 8 seconds...");
                        ThreadPool.QueueUserWorkItem(delegate
                        {
                            Thread.Sleep(8000);
                            if (!stopRequested) SafeUi(delegate { StartAgentSupervisorIfPaired(); });
                        });
                    }
                    else if (exitCode == 2)
                    {
                        AppendMgrLog("Agent stopped (shop pairing expired or revoked).");
                    }
                };
                proc.Start();
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
                managedAgentProc = proc;
            }
            AppendMgrLog("Print Agent started.");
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
            if (!silent) AppendMgrLog("Print Agent stopped.");
        }

        private void RestartAgentSupervisor()
        {
            AppendMgrLog("Restarting Print Agent...");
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

            string selPrinter = st != null ? AgentRuntimeHelper.GetStr(st, "selectedPrinter") : "";
            lblMgrPrinterVal.Text = "Selected Printer: " + (string.IsNullOrEmpty(selPrinter) ? "Set in Owner Dashboard -> Print Settings" : selPrinter);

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

            if (step == 4)
            {
                footerPanel.Visible = false;
                lblStepBadge.Text = "Control Center";
                lblHeaderSub.Text = "Agent Status, Connected Shop & Printers";
                LoadPrintersInto(lvMgrPrinters, showVirtualInControlCenter, lblMgrLastAction);
                RefreshManagerUi();
                return;
            }

            footerPanel.Visible = true;
            lblStepBadge.Text = "Step " + (step + 1) + " of 4";
            btnBack.Visible = (step > 0);
            btnBack.Enabled = true;

            if (step == 0)
            {
                lblHeaderSub.Text = "Install FastPrint";
                btnNext.Text = "Install FastPrint";
                btnNext.Enabled = !installBusy;
                RefreshUpgradeNotice();
            }
            else if (step == 1)
            {
                lblHeaderSub.Text = "Enter Shop Pairing Code";
                btnNext.Text = "Continue ->";
                RefreshExistingPairingCard();
            }
            else if (step == 2)
            {
                lblHeaderSub.Text = "Select or Verify Printer";
                btnNext.Text = "Finish Setup ->";
                btnNext.Enabled = true;
                LoadPrintersInto(lvWizardPrinters, false, lblWizardPrinterStatus);
            }
            else if (step == 3)
            {
                lblHeaderSub.Text = "Ready";
                btnNext.Text = "Finish";
                btnNext.Enabled = true;
                RefreshFinishSummary();
            }
        }

        private void OnBackClicked()
        {
            if (currentStep > 0 && currentStep <= 3 && !installBusy)
            {
                ShowStep(currentStep - 1);
            }
        }

        private void OnNextClicked()
        {
            if (currentStep == 0)
            {
                if (installDone) ShowStep(1);
                else RunAutomaticInstall();
            }
            else if (currentStep == 1)
            {
                if (pairOk) ShowStep(2);
            }
            else if (currentStep == 2)
            {
                ShowStep(3);
            }
            else if (currentStep == 3)
            {
                ShowStep(4);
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
            bool uninstallMode = false;
            bool uninstallYes = false;
            bool uninstallRemovePairing = false;
            bool uninstallRemovePdfs = false;
            string uninstallRootDir = null;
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
                else if (string.Equals(a, "--uninstall", StringComparison.OrdinalIgnoreCase)) uninstallMode = true;
                else if (string.Equals(a, "--yes", StringComparison.OrdinalIgnoreCase)) uninstallYes = true;
                else if (string.Equals(a, "--remove-pairing", StringComparison.OrdinalIgnoreCase)) uninstallRemovePairing = true;
                else if (string.Equals(a, "--remove-pdfs", StringComparison.OrdinalIgnoreCase)) uninstallRemovePdfs = true;
                else if (string.Equals(a, "--uninstall-root", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    uninstallRootDir = args[++i];
                }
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
                    version = BuildMeta.Version,
                    buildId = BuildMeta.BuildId,
                    builtAtUtc = BuildMeta.BuiltAtUtc,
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
                Console.WriteLine(AgentRuntimeHelper.SerializeJson(new { ok = true, version = BuildMeta.Version, buildId = BuildMeta.BuildId, extractedTo = extractOnlyDir }));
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
                    version = BuildMeta.Version,
                    buildId = BuildMeta.BuildId,
                    installRoot = installAppRootDir,
                    appDir = appDir,
                    managerExe = mgrExe
                }));
                return 0;
            }

            if (uninstallMode)
            {
                try { Console.OutputEncoding = Encoding.UTF8; } catch { }
                string uRoot = !string.IsNullOrEmpty(uninstallRootDir)
                    ? uninstallRootDir
                    : Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
                if (!AgentRuntimeHelper.IsInstalledRuntimeDir(uRoot) && string.IsNullOrEmpty(uninstallRootDir))
                {
                    uRoot = AgentRuntimeHelper.DefaultInstallRoot();
                }
                if (uninstallYes)
                {
                    AgentRuntimeHelper.SafeUninstall(uRoot, uninstallRemovePairing, uninstallRemovePdfs, string.IsNullOrEmpty(uninstallRootDir));
                    Console.WriteLine(AgentRuntimeHelper.SerializeJson(new
                    {
                        ok = true,
                        uninstalled = true,
                        installRoot = uRoot,
                        preservedPairing = !uninstallRemovePairing,
                        preservedPdfs = !uninstallRemovePdfs
                    }));
                    return 0;
                }
                NativeWin.SetProcessDPIAware();
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                FastPrintMainForm.ShowSafeUninstallPrompt(uRoot);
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
