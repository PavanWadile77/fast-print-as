# FastPrint 🖨️

<div align="center">

<img src="https://hits.sh/github.com/PavanWadile77/fast-print-as.svg?style=for-the-badge&label=REPOSITORY%20VIEWS&color=2563eb" alt="Repository views" />

</div>

<div align="center">

**Web Platform • Online Printing • Multi-Shop SaaS**

<img src="https://img.shields.io/badge/JavaScript-F7DF1E?style=for-the-badge&logo=javascript&logoColor=black" alt="JavaScript" />
<img src="https://img.shields.io/badge/Firebase-FFCA28?style=for-the-badge&logo=firebase&logoColor=black" alt="Firebase" />
<img src="https://img.shields.io/badge/Supabase-3FCF8E?style=for-the-badge&logo=supabase&logoColor=white" alt="Supabase" />
<img src="https://img.shields.io/badge/Android-3DDC84?style=for-the-badge&logo=android&logoColor=white" alt="Android" />

</div>

**FastPrint** is an online printing platform that connects customers with nearby print shops. Customers can upload documents, configure print options, see the price, and place orders online. Print shop owners can manage orders, payments, printers, subscriptions, and business reports from one dashboard.

🌐 **Live Application:** https://fast-print-shop.web.app/

## 🎯 Vision

Make document printing simple and accessible by allowing customers to order online while helping local print shops manage their daily operations digitally.

## ✨ Key Features

### For Customers
- Upload PDF and supported document/image files.
- Choose paper size, orientation, page range, copies, and print options.
- Select black-and-white or colour printing.
- Choose single-sided or double-sided printing where supported.
- View the estimated price before submitting an order.
- Pay using shop UPI QR or choose Cash at Counter.
- Track order and print status.

### For Print Shop Owners
- Owner dashboard with orders and business summary.
- Manage incoming orders and payment status.
- View daily, weekly, monthly, and yearly income summaries.
- Export business reports as CSV.
- Manage subscription plans and expiry.
- Configure printer and print queue preferences.
- Manage PDF saving and physical print requests independently.

### Multi-Shop Windows Print Agent
- Pair a Windows computer with a shop using a one-time pairing code.
- Discover installed Windows printers and report printer status.
- Process eligible print jobs for the paired shop.
- Support physical printing and Save as PDF workflows.
- Keep shop devices and print jobs isolated by shop.

## 🔄 How It Works

```text
Customer
   |
   v
Upload Document → Choose Print Settings → View Price
   |
   v
Place Order → UPI Payment / Cash at Counter
   |
   v
Shop Owner Dashboard → Confirm Eligibility
   |
   v
Windows Print Agent → Physical Print / Save as PDF
   |
   v
Order Status Update → Customer Collects Prints
```

## 🛠️ Tech Stack

**Frontend:** HTML5 · CSS3 · JavaScript  
**Backend & Data:** Firebase Authentication · Cloud Firestore · Supabase  
**Storage:** Supabase Storage  
**Payments:** Razorpay integration · UPI workflow  
**Desktop Printing:** Node.js · Windows Print Spooler · PowerShell  
**Android:** Capacitor · Android Gradle  
**Testing:** Node.js test suites · Firebase Emulator Suite

## 🏗️ Repository Structure

```text
fast-print-as/
├── public/                 # Customer website and owner dashboard
│   └── downloads/           # Print Agent distribution bundle
├── print-agent/             # Windows Print Agent and installer
├── supabase/
│   ├── functions/           # Agent Gateway, payment and storage functions
│   └── migrations/          # Supabase database/storage migrations
├── android/                 # Android application wrapper
├── admin/                   # Trusted administrative scripts
├── scripts/                 # Build and packaging scripts
├── tests/                   # Unit and emulator integration tests
├── firestore.rules          # Firestore security rules
├── firestore.indexes.json   # Firestore composite indexes
├── firebase.json            # Firebase project configuration
└── README.md
```

## 🚀 Getting Started

### Prerequisites
- Node.js and npm
- Firebase CLI
- Supabase CLI
- Android Studio and Java (only if building the Android app)

### Install Dependencies

```bash
npm install
cd print-agent && npm install
cd ../tests && npm install
cd ../admin && npm install
```

### Configure Environment

Create local environment files from the provided examples:

```bash
cp .env.example .env
cp print-agent/.env.example print-agent/.env
```

Add your own project configuration and secrets locally or through the relevant provider's secret manager. Never commit real credentials, service-account files, device tokens, or production keys.

For normal shop computers, use the Print Agent pairing workflow from the shop owner's **Print Settings** page. Do not place server-side secrets on customer or shop PCs.

## 🧪 Testing

```bash
# JavaScript and MJS syntax checks
npm run check

# Offline unit tests
npm run test:unit

# Firebase Emulator integration tests
npm test

# Build the Print Agent ZIP bundle
npm run build:agent-zip
```

## 🔐 Security

- Firestore rules enforce shop-scoped access and protect payment-related fields.
- Agent pairing uses short-lived, shop-scoped credentials.
- Supabase Edge Functions handle privileged server-side operations.
- Customer file access is controlled through the configured storage workflow.
- Keep `.env`, service-account JSON, private keys, signing files, and device credentials out of Git.
- Review security rules and environment configuration before deploying any changes.

## 🌐 Links

- 🌐 [Live FastPrint Website](https://fast-print-shop.web.app/)
- 💻 [GitHub Repository](https://github.com/PavanWadile77/fast-print-as)
- 👨‍💻 [Developer GitHub Profile](https://github.com/PavanWadile77)

## 👨‍💻 Author

**Pavan Wadile**  
B.Tech Information Technology Student

## 🔧 Engineering Focus

Online document ordering, multi-tenant shop management, payment workflows, Windows printer integration, automated print queues, and digital business reporting.

---

<div align="center">

**Pavan Wadile · B.Tech Information Technology**

[GitHub](https://github.com/PavanWadile77) · [FastPrint](https://fast-print-shop.web.app/)

</div>
