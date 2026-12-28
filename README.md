<!-- FastPrint | Project documentation -->

<div align="center">

# FastPrint

### Print smarter. Order faster. Manage better.

**A digital printing platform connecting customers with local print shops.**

[Live Platform](https://fast-print-shop.web.app/) · [Source Code](https://github.com/PavanWadile77/fast-print-as) · [Developer](https://github.com/PavanWadile77)

<br/>

[![Total Repository Views](https://hits.sh/github.com/PavanWadile77/fast-print-as.svg?style=for-the-badge&label=TOTAL%20VIEWS&color=2563eb)](https://hits.sh/github.com/PavanWadile77/fast-print-as/)
[![Today's Views](https://hits.sh/github.com/PavanWadile77/fast-print-as.svg?view=today-total&style=for-the-badge&label=TODAY%27S%20VIEWS&color=0f766e)](https://hits.sh/github.com/PavanWadile77/fast-print-as/)

<br/>

<img src="https://img.shields.io/badge/Platform-Web%20%7C%20Android-2563EB?style=for-the-badge" alt="Platform" />
<img src="https://img.shields.io/badge/Architecture-Multi--shop%20SaaS-0F766E?style=for-the-badge" alt="Architecture" />
<img src="https://img.shields.io/badge/Printing-Windows%20Print%20Agent-475569?style=for-the-badge" alt="Printing" />
<img src="https://img.shields.io/badge/Status-Under%20Active%20Development-orange?style=for-the-badge" alt="Project status" />

</div>

---

## Overview

FastPrint streamlines the document-printing experience. Customers can submit print orders online, configure document settings, review pricing, and choose an available payment method. Print shop owners get a central dashboard to manage orders, monitor print activity, review business summaries, and connect a Windows computer to their shop printer through the FastPrint Print Agent.

The project is designed around a **multi-shop model**, where each participating print shop manages its own workspace, orders, devices, and operational data.

## The Problem

Traditional printing often requires customers to visit a shop just to submit files and explain print requirements. Shop owners may also need to manage orders, payments, and print queues manually.

## The FastPrint Approach

- **For customers:** Submit documents and print instructions online before visiting the shop.
- **For shop owners:** Manage orders, payments, printer connectivity, and business activity from one dashboard.
- **For print operations:** Use a Windows Print Agent to connect the web platform with locally installed printers.

## Product Capabilities

| Customer experience | Shop-owner experience |
|---|---|
| Upload supported documents | Review and manage incoming orders |
| Select print preferences | Monitor pending and completed print jobs |
| Configure copies and page ranges | View business and income summaries |
| Review estimated pricing | Export reports as CSV |
| Choose UPI or cash at counter | Manage subscription and shop settings |
| Track order progress | Connect and monitor print devices |

### Customer Ordering
- Document upload for supported PDF, office-document, and image formats.
- Print configuration including copies, page range, colour mode, and sidedness where supported.
- Price preview before order submission.
- Shop-specific UPI QR payment flow and Cash at Counter option.
- Order status visibility.

### Shop Management
- Owner dashboard with order and print activity.
- Financial summaries with reporting periods.
- Payment-method breakdowns and CSV export.
- Subscription and expiry information.
- Shop settings and printer preferences.

### Windows Print Agent
- Pair a Windows computer with a shop using a one-time pairing workflow.
- Discover printers installed on the Windows computer.
- Report printer connectivity and status to the platform.
- Process supported print jobs and Save as PDF workflows.
- Keep device and job operations scoped to the paired shop.

## System Workflow

```mermaid
flowchart TD
    A[Customer opens shop link or QR] --> B[Uploads document]
    B --> C[Selects print preferences]
    C --> D[Reviews price and submits order]
    D --> E[UPI payment or cash at counter]
    E --> F[Shop owner reviews order]
    F --> G[Print Agent receives eligible job]
    G --> H[Windows printer or Save as PDF]
    H --> I[Order status is updated]
    I --> J[Customer collects print]
```

## Technology

| Layer | Technologies |
|---|---|
| Web application | HTML, CSS, JavaScript |
| Authentication and database | Firebase Authentication, Cloud Firestore |
| File storage | Supabase Storage |
| Server-side workflows | Supabase Edge Functions |
| Payments | Razorpay integration, UPI workflow |
| Local printing | Node.js, Windows Print Spooler, PowerShell |
| Android wrapper | Capacitor, Android Gradle |
| Quality checks | Node.js tests, Firebase Emulator Suite |

## Architecture at a Glance

```text
                 ┌──────────────────────┐
                 │   FastPrint Web App  │
                 └──────────┬───────────┘
                            │
              ┌─────────────┼─────────────┐
              │             │             │
        ┌─────▼─────┐ ┌─────▼─────┐ ┌─────▼──────┐
        │ Firebase  │ │ Supabase  │ │  Payment   │
        │ Auth/DB   │ │ Storage & │ │  Workflow  │
        │           │ │ Functions │ │            │
        └───────────┘ └─────┬─────┘ └────────────┘
                            │
                     ┌──────▼───────┐
                     │ Print Agent  │
                     │ Windows PC   │
                     └──────┬───────┘
                            │
                     ┌──────▼───────┐
                     │ Local Printer│
                     └──────────────┘
```

## Repository Structure

```text
fast-print-as/
├── public/                  # Web app, dashboard, and downloadable assets
├── print-agent/             # Windows Print Agent and setup scripts
├── supabase/
│   ├── functions/           # Edge Functions
│   └── migrations/          # Database and storage migrations
├── android/                 # Capacitor Android project
├── admin/                   # Administrative utilities
├── scripts/                 # Build and packaging scripts
├── tests/                   # Unit and emulator integration tests
├── firestore.rules          # Firestore security rules
├── firestore.indexes.json   # Firestore composite indexes
├── firebase.json            # Firebase configuration
└── README.md
```

## Local Development

### Prerequisites

- Node.js and npm
- Git
- Firebase CLI (for Firebase workflows)
- Supabase CLI (for Supabase workflows)
- Android Studio and Java (only when working on the Android project)

### Clone the Repository

```bash
git clone https://github.com/PavanWadile77/fast-print-as.git
cd fast-print-as
```

### Install Dependencies

Run the install command in each workspace:

```bash
npm install
cd print-agent && npm install
cd ../tests && npm install
cd ../admin && npm install
```

### Environment Configuration

Use the example environment files as templates:

- `.env.example`
- `print-agent/.env.example`

Create local environment files and configure your own Firebase and Supabase project values. Keep all real credentials in local environment files or the provider's secret manager.

For a normal shop computer, use the Print Agent pairing flow from the shop owner's **Print Settings** page. Do not copy server-side secrets onto customer or shop computers.

## Quality Checks

Run the available project checks from the repository root:

```bash
npm run check
npm run test:unit
npm test
npm run build:agent-zip
```

- `npm run check` — JavaScript and MJS syntax checks.
- `npm run test:unit` — offline unit tests.
- `npm test` — configured integration test workflow.
- `npm run build:agent-zip` — builds the downloadable Print Agent bundle.

## Deployment

Deployment requires access to the correct Firebase and Supabase projects and correctly configured server-side secrets. Review the project configuration and security rules before deploying.

Typical deployment commands:

```bash
# Firebase rules and indexes
firebase deploy --only firestore:rules,firestore:indexes --project <firebase-project-id>

# FastPrint Hosting target
firebase deploy --only hosting:fast-print-shop --project <firebase-project-id>

# Supabase Edge Functions
supabase functions deploy agent-gateway --project-ref <supabase-project-ref>
supabase functions deploy storage-proxy --project-ref <supabase-project-ref>
supabase functions deploy razorpay-payment --project-ref <supabase-project-ref>
```

Do not run production deployments without reviewing the target project, function authentication configuration, and required secrets.

## Security Considerations

- Enforce shop-scoped access in database and server-side operations.
- Validate payment results on trusted server-side code; never trust a client-side payment-success flag.
- Keep service-account JSON, API secrets, signing keys, device credentials, and local `.env` files out of source control.
- Use short-lived or revocable credentials for paired devices.
- Restrict uploaded-file access and avoid exposing private document URLs.
- Review Firestore rules, Storage policies, and Edge Function authentication before every production release.

## Roadmap

The following are ongoing product-quality priorities:

- Complete real-world pairing and printer tests across independent shops.
- Verify end-to-end print-job reliability and recovery from printer disconnection.
- Continue improving owner reporting and customer order tracking.
- Maintain security, deployment, and release documentation.

## Project Links

- **Live application:** https://fast-print-shop.web.app/
- **GitHub repository:** https://github.com/PavanWadile77/fast-print-as
- **Developer profile:** https://github.com/PavanWadile77

## Author

**Pavan Wadile**  
B.Tech — Information Technology

Interested in building practical software products across web development, cloud platforms, automation, and digital workflows.

<div align="center">

---

**FastPrint — Your Printing. Smarter. Faster.**

[Visit FastPrint](https://fast-print-shop.web.app/) · [Explore the Source](https://github.com/PavanWadile77/fast-print-as)

</div>
