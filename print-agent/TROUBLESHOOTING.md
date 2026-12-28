# FastPrint Print Agent – Troubleshooting Guide

## 1. Windows SmartScreen Prompt ("Windows protected your PC")
- Click **More info**, confirm the filename (`FastPrint-Print-Agent-Setup.exe`), and click **Run anyway**.
- Do **not** disable Windows Security / Windows Defender.

## 2. Installation or Node.js Runtime Setup Errors
- **Internet / Firewall blocked:** Setup requires temporary internet access to download verified Node.js v22 LTS (`https://nodejs.org`) and npm printing modules if Node 18+ is not already installed.
- **No Administrator privileges:** Setup installs to `%LOCALAPPDATA%\FastPrint\PrintAgent` and `%LOCALAPPDATA%\FastPrint\nodejs` by default, which works on standard user accounts.
- **Retry / Existing Node.js:** Click **Retry Setup**, or click **Locate Existing node.exe...** to point to an existing Node.js 18+ executable on your PC.

## 3. Pairing Code Errors
- **Expired code:** 1-time pairing codes expire after **10 minutes**. Generate a fresh code in **Owner Dashboard -> Print Settings** and click **Connect & Pair PC**.
- **Invalid or used code:** Verify no extra characters were added; each code works once.
- **Network / Time error:** Verify internet access and confirm Windows Date & Time are synced accurately.

## 4. Printer Offline / Print Failures
- **Print Spooler stopped:** Press `Win + R`, run `services.msc`, start **Print Spooler** (set Startup type to **Automatic**), then click **Refresh** in Control Center.
- **Use Printer Offline / Paused:** In Windows Settings -> **Printers & scanners**, open the print queue and uncheck **Use Printer Offline** and **Pause Printing**.
- **Interactive Virtual Printers (`Microsoft Print to PDF`, `OneNote`):** Select FastPrint's built-in **Save as PDF** mode in your Owner Dashboard instead, which runs automatically without opening Windows Save dialogs.

## 5. Agent Offline in Control Center / Dashboard
- Open **FastPrint Print Agent** from the Windows **Start Menu**.
- Click **Diagnostics** to verify Print Spooler, FastPrint Cloud connectivity, Node runtime, and pairing status (zero secrets are shown or copied).
- Click **Restart** to refresh background polling cleanly, or **Change Shop** if the computer was previously revoked from the dashboard.

## 6. Technical / CLI Alternative
- Only for advanced administrators: `advanced-cli\` inside `fastprint-print-agent.zip` contains CLI scripts (`install-agent.bat /cli`, `start-agent.bat`). Shop owners do not need to open those files.
