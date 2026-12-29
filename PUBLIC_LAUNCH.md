# BBK Public Launch Checklist

## Done in app
- Login / Create Account, one-time login per install
- Business profile, items, billing, GST invoice PDF, WhatsApp PDF, PDF link
- Udhar, expenses, dashboard, reports, backup/restore
- Android APK direct install, privacy page, terms page

## Before full public launch (must do)
1. Permanent PostgreSQL database (free: Neon / Supabase) and set DATABASE_URL + JWT_SECRET in Render Environment.
2. Test: register, add item, bill, redeploy server, login again, data still there.
3. Email OTP provider (Resend) keys in Render Environment only.
4. Test with 5-10 shop owners, fix feedback.
5. Play Store (optional): Google developer account $25 one-time, AAB upload, screenshots, privacy URL https://bbk-d33x.onrender.com/privacy

## Pricing idea
- Free: billing, items, udhar, PDF
- Pro ₹299/month: advanced reports, multi-company, priority support
