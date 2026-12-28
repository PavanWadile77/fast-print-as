# FastPrint Windows Print Agent

Connects your shop's Windows PC and physical/network printers to your FastPrint dashboard (`https://fast-print-shop.web.app`).

## Requirements

- Windows 10 or Windows 11 with printer drivers installed and tested locally
- Node.js 18+ installed (`node -v`)
- LibreOffice installed *(optional, only needed to auto-print `.doc`/`.docx` Word files)*
- Shop Owner `SHOP_ID` (Firebase UID shown in your Shop Link `/?shop=SHOP_ID`)
- Firebase Admin SDK service-account JSON saved outside `public/` (for example `../secrets/service-account.json`)
- Supabase `SERVICE_ROLE_KEY` for private `print-files` download/cleanup

> Never place `service-account.json`, `.env`, or `SUPABASE_SERVICE_ROLE_KEY` inside `public/` or commit them to Git.

## Quick Setup

1. Open PowerShell or Command Prompt in `print-agent\`:
   ```powershell
   cd D:\fastprint-supabase\print-agent
   npm install
   copy .env.example .env
   ```
2. Edit `print-agent\.env` and fill in:
   - `SHOP_ID=<your Firebase Shop UID>`
   - `GOOGLE_APPLICATION_CREDENTIALS=../secrets/service-account.json`
   - `SUPABASE_SERVICE_ROLE_KEY=<your Supabase service role key>`
3. Start the Print Agent:
   - Double-click `start-agent.bat`, **or** run:
     ```powershell
     .\start-agent.bat
     ```
   The launcher automatically reconnects if the agent exits unexpectedly due to transient network drops.

## Optional: Run Automatically When Windows Starts

To run the Print Agent automatically in the background whenever you sign in to Windows (no manual terminal needed):

```powershell
powershell -ExecutionPolicy Bypass -File .\install-autostart.ps1
```

To remove automatic startup later:

```powershell
powershell -ExecutionPolicy Bypass -File .\install-autostart.ps1 -Uninstall
```

## Using the Dashboard

1. Log in as Shop Owner on `https://fast-print-shop.web.app` and open **Print Settings**.
2. Verify **Printer Status** reads `Connected`, check **Default Printer**, and choose a physical printer (discovered automatically every 15 seconds) **or** select **Save as PDF** under **Printer Output**.
3. Click **Save Selected Printer**.
   - **Physical Printer mode:** Eligible paid/confirmed orders print automatically; click **Test Print** anytime to verify paper output.
   - **Save as PDF mode:** Works even with no physical printer connected. Existing PDFs are preserved unchanged (unless a custom page range is requested) and images/`.doc`/`.docx` files convert to verified PDFs in `PDF_OUTPUT_DIR` (defaults to `print-agent/saved-pdfs/`), with **Open / Save PDF** available directly on each completed order card.
