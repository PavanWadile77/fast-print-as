# FastPrint

FastPrint is a multi-shop SaaS document printing and order-management platform built with **Firebase**, **Supabase**, **Razorpay**, **Capacitor (Android)**, and a local **Windows Print Agent**.

Live Web Application: [https://fast-print-shop.web.app](https://fast-print-shop.web.app)

---

## Key Features

### Customer Ordering (`/?shop=<SHOP_ID>`)
- **No customer login required:** Customers scan a shop's QR code to open the shop storefront with real-time per-page pricing.
- **Document Upload:** Supports `.pdf`, `.doc`, `.docx`, `.jpg`, `.jpeg`, and `.png` up to 20 MB per file stored in a private Supabase Storage bucket (`print-files`) via short-lived signed URLs.
- **Print Configuration & Instant Pricing:** Copies, B&W / Color, single-sided / double-sided rates, orientation, and custom page ranges verified server-side against Firestore rules.
- **Validated Customer Details:** Required customer name and optional 10-digit Indian mobile number, plus clear validation feedback.
- **Payments & Tracking:** Supports scannable shop UPI QR payment (`upi://pay`) and Cash at Counter, with real-time order token status updates (`Pending` -> `Printing` -> `Completed` / `Failed`).

### Shop Owner Dashboard & FinTech Ledger
- **Live Business Summary Cards:** Real-time Firestore-backed metrics for Today's Orders, Pending Print Jobs, Completed Prints, Today's Income, Weekly Income, Monthly Income, Yearly Income, Printer Status, and Subscription & Expiry.
- **IST Financial Reporting & Ledger:** Accurate Indian Standard Time (`Asia/Kolkata`) analytics distinguishing Cash, UPI, and Razorpay verified income, daily breakdown charts, and CSV export (`analytics.js`).
- **Automated Print Queue & Privacy Cleanup:** Physical printer execution and `Save as PDF` workflow with immediate post-completion cleanup of uploaded documents (`Delete immediately after successful print`).
- **Owner Subscriptions (Razorpay):** Weekly (`₹49` / 7 days), Monthly (`₹149` / 28 days), and Yearly (`₹999` / 365 days) plans activated only after HMAC-SHA256 signature + Razorpay API payment verification inside the `razorpay-payment` Edge Function.

### Multi-Shop Windows Print Agent (`print-agent/` & `installer/`)
- **One-Click GUI Installer (`FastPrint-Print-Agent-Setup.exe`):** Branded Windows 10/11 64-bit setup wizard and Control Center (`installer/FastPrintAgentApp.cs`) requiring no administrator rights (`%LOCALAPPDATA%\FastPrint\PrintAgent`) and no `winget` dependency (SHA-256 verified official Node.js 22 LTS fallback included).
- **Device Pairing Gateway Mode:** Shop owners generate a one-time pairing code in **Print Settings** (`agent-gateway` Edge Function) to connect a Windows PC cleanly with `.device.json` short-lived refreshable shop tokens — no Firebase Admin service-account files needed on shop PCs.
- **Automatic Windows Printer Discovery:** Polls installed USB, Wi-Fi, and network printers (`Get-Printer` / `Win32_Printer`), detects driver/port/connection type/offline/default status without misclassifying by name alone, and supports virtual printers optionally.
- **Background Service & Controls:** Built-in single-instance process guard (`.agent.pid.json`), live status telemetry (`.agent-status.json`), Start / Stop / Restart controls, system tray background mode, and Test Print diagnostics.
- **Clean Distribution Bundle:** `npm run build:installer` builds both `public/downloads/FastPrint-Print-Agent-Setup.exe` and `public/downloads/fastprint-print-agent.zip` with zero credentials included.

---

## Architecture & Repository Structure

```text
.
├── public/                     # Static web frontend (HTML, CSS, Vanilla JS ES Modules)
│   ├── index.html              # Customer QR storefront & Shop Owner dashboard UI
│   ├── app.js                  # Application state, Firestore listeners, payment & gateway flows
│   ├── pricing.js              # Print pricing, UPI URI generation, customer form validators
│   ├── analytics.js            # IST analytics, financial ledger CSV export & safe cleanup rules
│   ├── demo.js                 # Dashboard chart helpers
│   ├── mobile-bridge.js        # Capacitor Android back-button & network handling
│   ├── firebase-config.js      # Public Firebase Web SDK configuration
│   ├── supabase-config.js      # Public Supabase project & Edge Function endpoints
│   └── downloads/              # Generated secretless Print Agent ZIP bundle
├── print-agent/                # Windows/Linux local Print Agent
│   ├── agent.js                # Multi-shop Gateway & Admin print queue worker + CLI diagnostics
│   ├── resolve-node.ps1        # Non-admin Node.js >= 18 + npm resolver / LTS setup helper
│   ├── setup-agent.js          # Credential & connectivity validation CLI
│   ├── pair-agent.ps1          # One-time pairing workflow for SaaS mode
│   ├── install-agent.bat       # Launches Setup.exe or CLI setup fallback (/cli)
│   ├── start-agent.bat         # Reconnecting launcher (Gateway default, /admin optional)
│   ├── install-autostart.ps1   # Standard-user Startup shortcut & logon registration
│   ├── INSTALLATION.md         # Windows 10/11 Setup Wizard & ZIP guide
│   ├── TROUBLESHOOTING.md      # Diagnostics for Spooler, SmartScreen, pairing & network
│   ├── VERSION.json            # Release version & minimum runtime metadata
│   └── .env.example            # Environment variable template (placeholders only)
├── installer/
│   ├── FastPrintAgentApp.cs    # .NET WinForms Setup Wizard & Print Agent Control Center
│   └── app.manifest            # High-DPI + Windows 10/11 compatibility manifest
├── supabase/
│   ├── config.toml             # Edge Function verify_jwt configuration
│   ├── migrations/             # Private `print-files` Storage bucket & MIME/size policy
│   └── functions/
│       ├── storage-proxy/      # Signed upload/download/delete proxy (Firebase Auth validated)
│       ├── razorpay-payment/   # Subscription order creation & server-side payment verification
│       └── agent-gateway/      # One-time pairing, token refresh, printer telemetry & job polling
├── android/                    # Capacitor Android wrapper (`com.company.FastPrint`)
├── scripts/
│   ├── build-agent-bundle.js   # Builds secretless Print Agent ZIP release archive
│   └── build-windows-installer.js # Compiles FastPrint-Print-Agent-Setup.exe + ZIP release
├── admin/
│   └── activate-plan.js        # Trusted Firebase Admin CLI for manual subscription operations
├── tests/
│   ├── unit.js                 # Offline unit test suite (20 test groups)
│   └── run-all.js              # Firebase Emulator + Print Agent integration tests (20 suites)
├── firebase.json               # Multi-site Firebase Hosting, Firestore & Emulator settings
├── firestore.rules             # Strict Firestore access control & price/plan validation rules
├── firestore.indexes.json      # Composite indexes (`orders`, `print_logs`, `agent_devices`)
├── storage.rules               # Firebase Storage safety rules (unused when Supabase Storage is active)
├── capacitor.config.json       # Capacitor app configuration
├── package.json                # Workspace scripts & Capacitor dependencies
└── .env.example                # Root environment template
```

---

## Setup Instructions

### Prerequisites
- **Node.js 18+** and **npm**
- **Firebase CLI** (`npm install -g firebase-tools`) for Emulators & Hosting/Rules deployment
- **Supabase CLI** for Edge Function deployment & secrets management
- **Java / Android Studio SDK** *(optional, only if building the Android APK from `android/`)*
- **LibreOffice** *(optional on Windows Print Agent PC for `.doc`/`.docx` conversion)*

### 1. Install Dependencies

```bash
npm install
cd print-agent && npm install && cd ..
cd tests && npm install && cd ..
cd admin && npm install && cd ..
```

### 2. Configure Environment Templates (Local Only)

Never commit `.env`, `secrets/`, `*.jks`, or `.device.json` files.

```bash
cp .env.example .env
cp print-agent/.env.example print-agent/.env
```

Fill in your local `.env` / `print-agent/.env` placeholders only when running local Admin scripts (`Direct Admin Mode`):
- `FIREBASE_PROJECT_ID=<your-firebase-project-id>`
- `GOOGLE_APPLICATION_CREDENTIALS=../secrets/service-account.json`
- `SUPABASE_URL=https://<your-supabase-project-ref>.supabase.co`
- `SUPABASE_STORAGE_BUCKET=print-files`
- `SUPABASE_SERVICE_ROLE_KEY=<your-supabase-service-role-key>`
- `SHOP_ID=<your-shop-owner-uid>` (or comma-separated `SHOP_IDS`)

For normal Windows shop setups, copy or download the packaged Print Agent from **Print Settings -> Download Print Agent** and pair using a one-time pairing code (`pair-agent.ps1` / `install-agent.bat`), which writes `print-agent/.device.json` without needing local Firebase Admin or Supabase service-role secrets.

### 3. Configure Supabase Edge Function Secrets

Set server-side secrets securely in Supabase (never in frontend files):

```bash
supabase secrets set \
  SUPABASE_SERVICE_ROLE_KEY=<your-supabase-service-role-key> \
  FIREBASE_SERVICE_ACCOUNT_JSON='<service-account-json>' \
  AGENT_TOKEN_SECRET=<strong-random-hmac-secret> \
  RAZORPAY_MODE=live \
  RAZORPAY_KEY_ID=<your-razorpay-key-id> \
  RAZORPAY_KEY_SECRET=<your-razorpay-key-secret> \
  --project-ref <your-supabase-project-ref>
```

---

## Testing

Run all syntax checks, offline unit tests, and Firebase Emulator integration tests:

```bash
# Syntax check across frontend, Edge Functions, Print Agent & tests
npm run check

# Offline unit tests (20 groups)
npm run test:unit

# Full Firebase Auth + Firestore + Hosting Emulator integration suite (20 suites)
npm test

# Build FastPrint-Print-Agent-Setup.exe + fastprint-print-agent.zip
npm run build:installer

# Rebuild the secretless downloadable Print Agent ZIP only
npm run build:agent-zip
```

---

## Deployment

```bash
# Deploy Firestore security rules & composite indexes
firebase deploy --only firestore:rules,firestore:indexes --project fastprint-app-2026

# Deploy web application to primary Hosting target
firebase deploy --only hosting:fast-print-shop --project fastprint-app-2026

# Deploy Supabase Edge Functions
supabase functions deploy storage-proxy --no-verify-jwt --project-ref <your-supabase-project-ref>
supabase functions deploy razorpay-payment --no-verify-jwt --project-ref <your-supabase-project-ref>
supabase functions deploy agent-gateway --no-verify-jwt --project-ref <your-supabase-project-ref>
```

---

## Security Practices

- Public client files (`public/firebase-config.js`, `public/supabase-config.js`, `android/app/google-services.json`) contain only non-secret public identifiers.
- Customer document access (`print-files` bucket) requires validated signed URLs (`storage-proxy`) or authenticated owner/agent credentials; uploaded files are cleaned up automatically once printing / PDF export completes.
- Strict `firestore.rules` enforce owner-scoped access, prevent client tampering with payment/subscription fields, and validate order pricing server-side.
- Print Agent device credentials (`.device.json`), `.env*` files, `secrets/`, signing keys, APKs, and local caches are excluded via `.gitignore`.
