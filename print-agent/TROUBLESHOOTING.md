# FastPrint Print Agent – Troubleshooting Guide (v2.2.0)

## 1. Windows SmartScreen Prompt ("Windows protected your PC")
- Click **More info**, verify `FastPrint-Print-Agent-Setup.exe`, and click **Run anyway**. Never disable Windows Defender.

## 2. Automatic Setup Cannot Download Components
- Ensure the PC has internet access (needed only during initial install if Node.js 18+ isn't already installed).
- Click **Try Again** after connecting to Wi-Fi/internet, or use **Advanced Options** inside the error box to locate an existing `node.exe`.

## 3. Pairing Code Invalid or Expired
- Pairing codes work **once** and expire after **10 minutes**.
- Open **Owner Dashboard -> Print Settings -> Connect a Windows PC**, click **Generate Pairing Code**, and enter the new code.

## 4. Printer Shows Offline / Test Print Fails
- **Print Spooler stopped:** Press `Win + R`, type `services.msc`, start **Print Spooler** (Automatic), then click **Refresh**.
- **Paused / Work Offline:** Open Windows **Printers & scanners** -> **Open print queue** -> uncheck **Use Printer Offline** and **Pause Printing**.
- **Virtual PDF printers (`Microsoft Print to PDF`):** Use FastPrint's built-in **Save as PDF** mode in your Owner Dashboard instead.

## 5. Agent Offline in Control Center or Dashboard
- Open **FastPrint Print Agent** from the **Start Menu**, verify it reads **Agent Online**, or click **Restart**.
- Open **Advanced -> Diagnostics** to verify Build ID, Spooler, Cloud reachability, and pairing (zero tokens or secrets are ever displayed).
