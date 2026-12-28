# BBK — Business Book Keeper: Architecture & Plan

## Phase 1 inspection (done 2026-12-28)
- Existing app: workspace/munafalock/index.html (847 lines, single file, localStorage)
  - Working: billing, GST invoice PDF + WhatsApp share, purchase, expense, items,
    dashboard, reports, estimates/sale orders, Munafa AI (offline), owner PIN profit lock
  - Limits: localStorage only, no backend/auth, no double-entry, no garage module
- GitHub: connected as samkorshylla54-glitch; repo creation blocked (403) until
  Sam creates/selects a repo for the Muse GitHub App. No repo to inspect yet.
- NVIDIA Kimi: key accepted via secure connector (custom.nvidia-shop);
  model moonshotai/kimi-k3.1-pro confirmed in catalog; free queue times out >100s.
- MiniMax: key accepted, insufficient balance (402). Not usable free.
- Tools here: Node v24, npm 10, Python 3.12, Git 2.43

## Proposed architecture
- Monorepo: apps/web (React+TS+Vite+Tailwind PWA), apps/api (Node+TS REST),
  packages/shared (types, GST calc, money)
- DB: SQLite via Prisma/Drizzle for local; PostgreSQL same schema for production
- Auth: email+password (bcrypt), JWT sessions, roles owner/staff/accountant
- Money: integer paise everywhere; GST CGST/SGST vs IGST by place of supply
- Inventory: stock_movements ledger, weighted average cost, no negative stock
  unless owner setting allows
- Accounting: journal_entries + journal_lines (double-entry), ledgers derived
- Offline: IndexedDB queue in PWA, sync to API with conflict log
- PDF/Excel: server-side pdfkit + exceljs; invoice share via Web Share API
- AI: backend-only NVIDIA Kimi call, timeout+retry, status endpoint, never
  mutates financial records; app works fully if AI down
- Secrets: .env (never committed), .env.example provided

## Phases (one module tested before next)
1 Inspect (done) 2 Schema+migrations 3 Auth+settings 4 Dashboard+inventory
5 Sales/purchase/invoice 6 Accounting+GST 7 Parties 8 Garage job cards
9 Reports+backup 10 AI support 11 Full tests 12 Responsive polish 13 Deploy docs

## Honest limits
- Full spec is weeks of work; will deliver in tested phases, not fake-complete
- GST reports = preparation data, not portal filing
- Permanent hosting needs Sam's GitHub repo step or another host choice
