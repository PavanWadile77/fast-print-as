# FastPrint Windows Print Agent (v2.1.0)

Connects your shop's Windows 10 / Windows 11 PC and USB/Network printers to your FastPrint dashboard ([https://fast-print-shop.web.app](https://fast-print-shop.web.app)).

## Quick Start (Shop Owners)

1. Open [https://fast-print-shop.web.app](https://fast-print-shop.web.app) -> **Print Settings -> Connect a Windows PC**.
2. Download and double-click **`FastPrint-Print-Agent-Setup.exe`** (from the extracted `fastprint-print-agent.zip` or direct setup executable).
3. Follow the on-screen Setup Wizard:
   - Installs cleanly into `%LOCALAPPDATA%\FastPrint\PrintAgent` with technical internals stored under `app\` (no Administrator password or CMD required).
   - Creates the Windows Start Menu shortcut **`FastPrint Print Agent`**.
   - Preserves existing shop pairing credentials cleanly across upgrades and reinstalls.
4. Enter your 1-time Pairing Code, run **Test Print**, and open the **Control Center** (`Start`, `Stop`, `Restart`, `Start with Windows`, `Diagnostics`, `Test Print`).

## Guides

- [INSTALLATION.md](./INSTALLATION.md) — Graphical Setup Wizard & technical ZIP/CLI guide
- [TROUBLESHOOTING.md](./TROUBLESHOOTING.md) — Recovery instructions for installation, network, pairing, Node.js, and printer issues
- [VERSION.json](./VERSION.json) — Version & minimum system metadata

## Security Note

- Shop PCs store only shop-scoped, revocable device credentials inside `%LOCALAPPDATA%\FastPrint\PrintAgent\app\`.
- No Firebase Admin service-account JSON or Supabase `service_role` keys are ever bundled, exposed in UI/logs, or required on shop computers.
