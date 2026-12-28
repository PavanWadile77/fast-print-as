# FastPrint Windows Print Agent – Installation Guide (v2.2.0)

Supported Systems: **Windows 10 (64-bit)** and **Windows 11 (64-bit)**.
No manual Node.js setup, CMD/PowerShell commands, or Administrator password is required.

---

## Simple 4-Step Setup (`FastPrint-Print-Agent-Setup.exe`)

1. Download the Print Agent ZIP from **Owner Dashboard -> Print Settings** on [https://fast-print-shop.web.app](https://fast-print-shop.web.app), right-click -> **Extract All...**, and double-click **`FastPrint-Print-Agent-Setup.exe`**.
   - If Windows SmartScreen asks on a new download, click **More info -> Run anyway**. Do not disable Windows Defender.
2. Click **`Install FastPrint`**.
   - Automatically checks Windows compatibility & Print Spooler, installs FastPrint cleanly in your user AppData folder, sets up Node.js v22 LTS automatically if needed, configures Start Menu shortcut **`FastPrint Print Agent`**, and keeps existing pairing & PDFs untouched on upgrade.
3. **Enter Shop Pairing Code:** Generate your 1-time code (`FP-XXXX-XXXX`) in **Owner Dashboard -> Print Settings -> Connect a Windows PC** and click **Connect Shop**.
4. **Select / Verify Printer & Finish:** Review your detected USB or network printer (optionally click **Test Print**), then click **Finish**. The agent starts automatically and opens your simple Control Center.

---

## Safe Uninstall & Reinstall

You can uninstall **FastPrint Print Agent** anytime from **Windows Settings -> Apps -> Installed apps** (or Control Center -> **Advanced -> Uninstall**).
- By default, uninstalling **preserves your shop pairing and any saved PDFs** so reinstalling keeps your shop connected. Remove them only if you explicitly check those options.

---

## Alternative CLI Package (`advanced-cli\`)

Technical users needing scripted CLI operation can open `advanced-cli\` inside the extracted ZIP. Normal shop owners never need those files.
