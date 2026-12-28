# BBK — Business Book Keeper

Original business app for shops and traders: fast GST billing, purchases,
estimates, inventory, parties/udhar, expenses, accounting reports, GST
preparation, WhatsApp sharing, print invoices, CSV export and backup.

## Better-than-basic differentiators
- **Owner Privacy Mode:** staff can bill without seeing purchase price, margin,
  stock value or profit. Owner unlocks with a PIN.
- **BBK Smart:** low-stock reorder list, biggest udhar collection action,
  no-sale and expense alerts on the home screen.
- **Fast multi-item billing:** search/tap items, barcode search/scan where the
  browser supports it, quantity controls, discount, GST, payment mode,
  paid/balance, WhatsApp and print.
- **Offline bill queue:** if the server/network is unavailable, a bill can be
  saved on the phone and synced later.
- **Safer cancellation:** cancelling an invoice reverses its stock movement.
- **Weighted purchase cost:** purchases update average inventory cost.
- **Camera barcode scanning:** scan in Billing to add an item, or in Items to
  save a spare part's barcode. Uses BarcodeDetector where available and ZXing
  fallback for iPhone browsers; camera permission is required.
- **Edit invoices:** change party/items/quantity/discount/paid; stock and
  payments are corrected automatically.
- **Signature:** draw on phone or upload a signature photo; it prints on PDF.
- **BBK AI:** ask what the shop needs, low-stock reorder quantity/cost, udhar
  collection list, profit (owner only), GST, expenses and sales.
- **Owner code:** owner can change the PIN, or reset it with account password.
- **Owner recovery code:** owner can generate a one-time recovery code in More → Owner Code and reset a forgotten password without email/SMS. Code is hashed, shown once, and invalidated after use.
- **Forgot password OTP:** reset by registered email or mobile number. OTP is
  6 digits, hashed in DB, expires in 10 minutes, max 5 wrong attempts and
  3 requests/hour. Delivery needs provider keys in Render Environment:
  email via `RESEND_API_KEY` (+ optional `OTP_FROM_EMAIL`) or SendGrid;
  mobile SMS via MSG91 (`MSG91_AUTH_KEY`, `MSG91_TEMPLATE_ID`) or Twilio.
  Without provider keys the app honestly shows OTP service is not connected.
- **Data preservation:** phone auto-backup saves items/bills and automatically
  restores them into an empty account after a hosting reset/update.
- **Editable PDF invoices:** Classic/Modern/Premium/Thermal themes, custom colour,
  A4/A5/80mm paper, logo letters, title, footer, terms, signature and show/hide
  address, phone, GSTIN, UPI, HSN and amount-in-words. Bills can be shared as a
  real PDF file through the phone share sheet/WhatsApp or downloaded.

## Run
```bash
cp .env.example .env   # set JWT_SECRET; NVIDIA key optional/backend-only
node apps/api/server.mjs
# open http://localhost:4000
```

Windows: install Node.js 24+, use `copy .env.example .env`, then the same
Node command in PowerShell.

## Hosting
The repository includes `render.yaml`, `Dockerfile` and `package.json` for
free/low-cost hosting. Set a strong `JWT_SECRET` in production.

## Backup
Use **More → Full Backup** in the app, or authenticated `GET /backup`.
Exports exclude password hashes.

## Honest limitations
- GST reports are preparation data, not direct GST-portal filing. Verify with a CA.
- Owner PIN hides sensitive fields in the phone UI; a future multi-user release
  should also enforce field-level permissions in the API.
- E-invoice/e-way bill, Tally export, batch/expiry and multi-godown are not yet built.
- SQLite is suitable for the first hosted version; move to PostgreSQL for scale.
  Render free disk can reset on redeploy, so BBK now detects expired old logins,
  keeps a phone-browser auto-backup, and offers restore into an empty account.
  A permanent external PostgreSQL database is still recommended for real records.
- NVIDIA/Kimi AI is optional and backend-only. BBK works without it.
