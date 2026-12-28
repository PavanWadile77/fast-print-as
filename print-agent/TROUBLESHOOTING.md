# FastPrint Print Agent – Troubleshooting Guide

## 1. Windows SmartScreen Prompt ("Windows protected your PC")
- Click **More info**, verify the filename (`FastPrint-Print-Agent-Setup.exe`), and click **Run anyway**.
- Never disable Windows Security / Windows Defender or run unverified third-party executables.

## 2. Node.js or Dependency Installation Fails
- **Offline / Proxy network:** Ensure the PC can reach `https://nodejs.org` and `https://registry.npmjs.org` (`https://loxtnccfwlwmfjujrhiq.supabase.co`).
- **Pre-installed older Node.js:** Node.js 18+ is required (`v22 LTS` recommended). The installer configures an isolated user runtime in `%LOCALAPPDATA%\FastPrint\nodejs` automatically if your global Node.js is older.
- **Interrupted `npm install`:** Click **Retry Setup** in the wizard, or run `install-agent.bat /cli` — it automatically repairs incomplete `node_modules` folders.

## 3. Pairing Code Rejected or Expired
- Pairing codes expire after **10 minutes** and work only **once**.
- Open **Owner Dashboard -> Print Settings -> Generate Pairing Code**, wait for a fresh code, copy it cleanly without spaces, and try again.
- Ensure the PC's system date/time is accurate (off-clock PCs can fail TLS HTTPS requests).

## 4. Printer Shows Offline / Does Not Print
- **Print Spooler Stopped:** Press `Win + R`, type `services.msc`, find **Print Spooler**, right-click -> **Start** (Startup type: **Automatic**), then click **Refresh Printers**.
- **Work Offline / Paused:** Open Windows **Settings -> Bluetooth & devices -> Printers & scanners**, click your printer -> **Open print queue** -> uncheck **Use Printer Offline** and **Pause Printing**.
- **USB / Network Cable:** Unplug and reconnect USB, or confirm the shop PC and Wi-Fi/Ethernet printer are on the same network.
- **Interactive Virtual Printers (`Microsoft Print to PDF`, `OneNote`):** Use FastPrint's built-in **Save as PDF** output in Owner Dashboard instead of `Microsoft Print to PDF`, which pops up a Windows Save dialog and cannot run unattended.

## 5. Agent Shows Offline in Owner Dashboard
- Open **FastPrint Print Agent** from the Desktop or System Tray and confirm the badge shows **Agent Online**.
- Click **Diagnostics** inside the Control Center to test Windows Print Spooler, Gateway HTTPS connectivity (`/health`), and saved device pairing.
- If the device was **Revoked** in Owner Dashboard, click **Re-Pair PC** and generate a new pairing code.
- Ensure Windows Firewall or shop antivirus is not blocking outbound HTTPS (`443`) to `*.supabase.co`.

## 6. Legacy Direct Admin Mode (Advanced Only)
Only for multi-shop owner servers explicitly using Firebase Admin service-account credentials (`start-agent.bat /admin`):
- Run `node setup-agent.js --validate-all` inside `print-agent\` to inspect local `.env`, `secrets\service-account.json`, and `SUPABASE_SERVICE_ROLE_KEY`.
- Never place service-account JSON or `.env` secrets onto customer/staff shop PCs.
