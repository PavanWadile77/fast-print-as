# FastPrint Windows Print Agent (v2.1.0)

Connects your shop's Windows 10 / Windows 11 PC and USB/Network printers to your FastPrint dashboard ([https://fast-print-shop.web.app](https://fast-print-shop.web.app)).

## Quick Start (Recommended: One-Click Installer)

1. Open [https://fast-print-shop.web.app](https://fast-print-shop.web.app) as Shop Owner -> **Print Settings -> Connect a Windows PC**.
2. Click **Download Print Agent (.zip)** (`fastprint-print-agent.zip`), extract it, and click **Generate Pairing Code**.
3. Double-click `FastPrint-Print-Agent-Setup.exe` inside the extracted folder and follow the 5-step wizard:
   - Installs to `%LOCALAPPDATA%\FastPrint\PrintAgent` (no Administrator password required).
   - Verifies Windows, Print Spooler, gateway access, and Node.js 22 LTS (no dependency on `winget`).
   - Pairs this PC with a one-time code (`FP-XXXX-XXXX`) — **no Firebase service-account JSON or Supabase secret keys are stored on shop PCs**.
   - Lists installed printers (Name, Driver, Port, Connection Type, Status, Default), runs a Test Print, and optionally starts automatically with Windows.

## Guides Included

- [INSTALLATION.md](./INSTALLATION.md) — Step-by-step Setup Wizard & ZIP package instructions
- [TROUBLESHOOTING.md](./TROUBLESHOOTING.md) — Fixes for SmartScreen, Print Spooler, Pairing Codes, Firewall & Node.js setup
- [VERSION.json](./VERSION.json) — Agent version and minimum runtime metadata

## Advanced: Multi-Shop Direct Admin Mode

If you intentionally run multiple owner shops from a trusted local server using Direct Admin Mode (`start-agent.bat /admin`), copy `.env.example` to `.env` locally and run `node setup-agent.js --validate-all`. Never distribute `.env` or `secrets/service-account.json` to external shop PCs.
