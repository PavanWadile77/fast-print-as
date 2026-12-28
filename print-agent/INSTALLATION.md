# FastPrint Windows Print Agent – Installation Guide (v2.1.0)

Supported Systems: **Windows 10 (64-bit)** and **Windows 11 (64-bit)**.
No Administrator password is required for normal shop installations.

---

## Option A: One-Click Graphical Setup (Recommended)

1. Sign in to [https://fast-print-shop.web.app](https://fast-print-shop.web.app) as your Shop Owner account.
2. Open **Print Settings -> Connect a Windows PC**.
3. Click **Download Print Agent (.zip)** (`fastprint-print-agent.zip`) and also click **Generate Pairing Code**.
4. Right-click `fastprint-print-agent.zip` -> **Extract All...**, then double-click `FastPrint-Print-Agent-Setup.exe` inside the extracted folder.
   - If Windows SmartScreen asks for confirmation on an unrecognized download, click **More info -> Run anyway**. Do **not** disable Windows Defender.
5. Follow the 5 quick setup screens:
   - **Step 1 (Welcome):** Keep the default folder `%LOCALAPPDATA%\FastPrint\PrintAgent` (or browse anywhere — spaces and non-English folder names are supported).
   - **Step 2 (System Check):** Automatically checks Windows compatibility, Print Spooler, internet gateway reachability, and existing Node.js.
   - **Step 3 (Node.js & Dependencies):** Automatically downloads the SHA-256 verified Node.js v22 LTS runtime (if Node 18+ isn't installed) and installs print dependencies without requiring `winget` or Administrator access.
   - **Step 4 (Pairing):** Paste your 1-time Pairing Code (`FP-XXXX-XXXX`) and enter a recognizable PC name.
   - **Step 5 (Printers & Startup):** Verify your USB / Wi-Fi / Network printers in the table, click **Run Test Print**, leave **Start automatically when Windows signs in** checked, and click **Finish & Start Agent**.
6. Return to **Owner Dashboard -> Print Settings**, choose your printer under **Printer Output**, and click **Save Selected Printer**.

---

## Option B: ZIP Release Package (`fastprint-print-agent.zip`)

1. Download `fastprint-print-agent.zip` and extract the full folder (**Extract All...** in Windows Explorer; do not run files directly from inside a closed ZIP preview).
2. Inside the extracted `fastprint-print-agent` folder:
   - **Graphical Setup:** Double-click `FastPrint-Print-Agent-Setup.exe` (or `install-agent.bat`), **OR**
   - **Command-line Fallback:** Double-click `install-agent.bat /cli` if a terminal-based setup is needed.

---

## Using the Control Center (`FastPrint Print Agent`)

After setup finishes, launch **FastPrint Print Agent** anytime from your Desktop or Start Menu:
- **Status Badge:** Shows **Agent Online**, **Connecting...**, **Reconnecting...**, or **Agent Offline**.
- **Start / Stop / Restart:** Controls the single background print worker cleanly without duplicate processes.
- **Start with Windows:** Toggles background startup at Windows sign-in cleanly for your user account.
- **Run in Background Tray:** Minimizes the window to the system tray near the Windows clock while continuing to print incoming orders automatically.
- **Test Print / Refresh Printers / Diagnostics:** Inspects printer driver, port, connection type (`USB`, `Wi-Fi / Network`, `Local`), hardware error state, and tests paper output.
