# BBK — Business Book Keeper
Production business management: billing, inventory, accounting, GST, garage job cards.
See ARCHITECTURE.md for plan and phases.

## Status
- Phase 1 inspection: done
- Phase 2 schema: db/migrations/001_init.sql (17 tables, tested on SQLite)
- Next: Phase 3 auth + business settings (Node/TypeScript API)

## Run (current)
Schema test: `sqlite3 bbk.db < db/migrations/001_init.sql`
Copy `.env.example` to `.env` and set real secrets. Never commit `.env`.

## Completed phases
3 Auth+settings, 4 Dashboard+inventory, 5 Sales/purchase/invoicing GST,
6 Accounting+GST reports, 7 Parties+ledgers, 8 Garage job cards,
9 Reports+backup export, 10 AI status (backend-only, optional),
11 API tests (manual curl suites per phase), 12 Responsive web UI
(sidebar desktop / bottom nav mobile), 13 This README.

## Run
```
cd bbk
cp .env.example .env   # set JWT_SECRET, optional NVIDIA_API_KEY
node apps/api/server.mjs
# open http://localhost:4000
```
Windows: install Node.js 24+, same commands in PowerShell (`copy .env.example .env`).
Production: set PORT, JWT_SECRET, DATABASE_URL; put behind HTTPS reverse proxy;
move SQLite file to PostgreSQL using same schema when multi-device scale needed.

## Backup / restore
GET /backup (login required) exports JSON without password hashes.
Restore: re-import tables into a fresh DB created from db/migrations/001_init.sql.

## Limitations (honest)
- Web UI is functional core, not yet full React/Tailwind PWA from spec
- PDF/Excel export, barcode printing, offline sync queue: not yet built
- GST = preparation data, not portal filing; verify with CA
- NVIDIA Kimi: key accepted, free queue timed out repeatedly (tested 2026-12-28);
  AI optional, BBK works without it
- Permanent hosting needs a host choice / GitHub repo selection by owner
