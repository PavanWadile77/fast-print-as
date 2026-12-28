FastPrint targeted printer/manual-queue fix

Copy these files into the matching paths in D:\fastprint-supabase:
- public\app.js
- public\index.html
- print-agent\agent.js

What changed:
- app.js: UPI/Razorpay pending orders remain blocked until payment is confirmed. If payment is eligible but the Agent/printer is offline, the owner can use Queue Print / Queue Retry. The job is marked as manually requested and remains queued for the Agent; it is not marked printed.
- agent.js: removes the blanket AnyDesk-name virtual-printer classification. Windows printer port/status and actual print spooler checks still apply.
- index.html: updates the app.js cache-busting version so the new script is loaded.

Before copying, back up the original three files. Do not copy any .env or credentials. After copying, run the project tests and deploy only after checking the diff.

The patch does not change index.ts or logic.mjs. Backend eligibility already permits a manually requested paid order while auto-print is off, and it continues to block pending UPI and unverified Razorpay payments.
