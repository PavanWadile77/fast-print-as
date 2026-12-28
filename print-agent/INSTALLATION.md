# FastPrint Windows Print Agent – Installation Guide (v2.1.0)

Supported Systems: **Windows 10 (64-bit)** and **Windows 11 (64-bit)**.
No manual Node.js setup, command line, or Administrator password is required.

---

## Option A: Primary One-Click Setup (`FastPrint-Print-Agent-Setup.exe`)

1. Download **`FastPrint-Print-Agent-Setup.exe`** (directly or inside `fastprint-print-agent.zip` from **Owner Dashboard -> Print Settings** on [https://fast-print-shop.web.app](https://fast-print-shop.web.app)).
   - If you downloaded `fastprint-print-agent.zip`, right-click -> **Extract All...**, then open the folder and double-click **`FastPrint-Print-Agent-Setup.exe`**.
   - All technical files are hidden inside `advanced-cli\` so only `FastPrint-Print-Agent-Setup.exe` needs to be opened.
2. If Windows SmartScreen displays a prompt on a new download, click **More info -> Run anyway**. Never disable Windows Defender.
3. Follow the 7-step Setup Wizard:
   - **Step 1 – Welcome to FastPrint:** Click **Start Setup**. Existing paired shops are preserved automatically on reinstall/upgrade.
   - **Step 2 – Check Windows Compatibility:** Checks Windows 10/11, disk space, Print Spooler, internet access, and printing runtime readiness.
   - **Step 3 – Install Required Components Automatically:** Installs application files cleanly under `%LOCALAPPDATA%\FastPrint\PrintAgent\app`, sets up SHA-256 verified Node.js v22 LTS if needed, installs printing dependencies, and creates the **`FastPrint Print Agent`** Start Menu shortcut.
   - **Step 4 – Configure Print Agent:** Set Computer Name, **Start with Windows**, and **Background Tray** mode.
   - **Step 5 – Enter Shop Pairing Code:** Generate your 1-time code in **Owner Dashboard -> Print Settings -> Connect a Windows PC** and click **Connect & Pair PC**.
   - **Step 6 – Detect Available Printers:** Inspect connected USB/Wi-Fi/Network printers and run **Test Print**.
   - **Step 7 – Finish Installation:** Click **Open Control Center**.

---

## Using the Control Center (`FastPrint Print Agent`)

Open **FastPrint Print Agent** anytime from your Windows **Start Menu** (or Desktop shortcut):
- **Agent Status:** Online / Connecting / Reconnecting / Offline / Pairing Required
- **Connected Shop:** Shows the paired shop name without exposing tokens or secrets
- **Detected Printers:** Printer name, driver, port, connection type, status, default badge, **Refresh**, and **Test Print**
- **Controls:** **Start**, **Stop**, **Restart**, **Minimize to Tray**, and **Start with Windows**
- **Diagnostics:** One-click non-secret health summary for Spooler, Gateway connection, Node runtime, and pairing

---

## Option B: Alternative Package for Technical Users (`advanced-cli\`)

If an administrator prefers CLI automation, open the `advanced-cli\` subfolder inside the extracted ZIP and run `install-agent.bat /cli` or `start-agent.bat`. Normal shop owners never need to open `advanced-cli\`.
