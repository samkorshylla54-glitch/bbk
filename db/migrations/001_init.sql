-- BBK schema v1. Money = integer paise. Dates = ISO text.
PRAGMA foreign_keys=ON;
CREATE TABLE businesses(id INTEGER PRIMARY KEY, name TEXT NOT NULL, address TEXT, phone TEXT,
 email TEXT, gstin TEXT, state_code TEXT DEFAULT '17', upi_id TEXT, city TEXT, district TEXT, pin_code TEXT, landmark TEXT,
 allow_negative_stock INTEGER DEFAULT 0, allow_credit_sale INTEGER DEFAULT 1,
 invoice_prefix TEXT DEFAULT 'INV-', invoice_next INTEGER DEFAULT 1, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE users(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id),
 name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
 role TEXT NOT NULL CHECK(role IN ('owner','staff','accountant')), created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE parties(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id),
 kind TEXT NOT NULL CHECK(kind IN ('customer','supplier','both')), name TEXT NOT NULL,
 phone TEXT, address TEXT, gstin TEXT, state_code TEXT, opening_balance_paise INTEGER DEFAULT 0,
 created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE categories(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), name TEXT NOT NULL);
CREATE TABLE products(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id),
 category_id INTEGER REFERENCES categories(id), name TEXT NOT NULL, sku TEXT, barcode TEXT,
 hsn TEXT, gst_rate REAL DEFAULT 0, purchase_price_paise INTEGER DEFAULT 0,
 sale_price_paise INTEGER DEFAULT 0, mrp_paise INTEGER DEFAULT 0,
 opening_stock REAL DEFAULT 0, min_stock REAL DEFAULT 0, unit TEXT DEFAULT 'pcs',
 avg_cost_paise INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE stock_movements(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL, product_id INTEGER NOT NULL REFERENCES products(id),
 qty REAL NOT NULL, rate_paise INTEGER DEFAULT 0, kind TEXT NOT NULL, ref_type TEXT, ref_id INTEGER,
 note TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE invoices(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id),
 party_id INTEGER REFERENCES parties(id), doc_type TEXT NOT NULL DEFAULT 'sale'
  CHECK(doc_type IN ('sale','purchase','sale_return','purchase_return','estimate','quotation','sale_order','purchase_order','delivery_challan')),
 number TEXT NOT NULL, date TEXT NOT NULL, place_of_supply TEXT, is_gst INTEGER DEFAULT 1,
 subtotal_paise INTEGER DEFAULT 0, discount_paise INTEGER DEFAULT 0, taxable_paise INTEGER DEFAULT 0,
 cgst_paise INTEGER DEFAULT 0, sgst_paise INTEGER DEFAULT 0, igst_paise INTEGER DEFAULT 0,
 round_off_paise INTEGER DEFAULT 0, total_paise INTEGER DEFAULT 0, paid_paise INTEGER DEFAULT 0,
 status TEXT DEFAULT 'open' CHECK(status IN ('open','paid','partial','cancelled')),
 terms TEXT, created_by INTEGER REFERENCES users(id), created_at TEXT DEFAULT CURRENT_TIMESTAMP,
 UNIQUE(business_id, doc_type, number));
CREATE TABLE invoice_items(id INTEGER PRIMARY KEY, invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
 product_id INTEGER REFERENCES products(id), description TEXT NOT NULL, hsn TEXT,
 qty REAL NOT NULL, rate_paise INTEGER NOT NULL, discount_paise INTEGER DEFAULT 0,
 gst_rate REAL DEFAULT 0, taxable_paise INTEGER DEFAULT 0, cgst_paise INTEGER DEFAULT 0,
 sgst_paise INTEGER DEFAULT 0, igst_paise INTEGER DEFAULT 0, amount_paise INTEGER DEFAULT 0);
CREATE TABLE payments(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL, invoice_id INTEGER REFERENCES invoices(id),
 party_id INTEGER REFERENCES parties(id), direction TEXT NOT NULL CHECK(direction IN ('in','out')),
 amount_paise INTEGER NOT NULL, method TEXT DEFAULT 'Cash', date TEXT NOT NULL, note TEXT,
 created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE expenses(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL, category TEXT NOT NULL,
 amount_paise INTEGER NOT NULL, gst_paise INTEGER DEFAULT 0, method TEXT DEFAULT 'Cash',
 date TEXT NOT NULL, note TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE accounts(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL, name TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('cash','bank','income','expense','asset','liability','equity')),
 opening_balance_paise INTEGER DEFAULT 0);
CREATE TABLE journal_entries(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL, date TEXT NOT NULL,
 narration TEXT, ref_type TEXT, ref_id INTEGER, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE journal_lines(id INTEGER PRIMARY KEY, entry_id INTEGER NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
 account_id INTEGER NOT NULL REFERENCES accounts(id), debit_paise INTEGER DEFAULT 0, credit_paise INTEGER DEFAULT 0);
CREATE TABLE vehicles(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL, party_id INTEGER REFERENCES parties(id),
 reg_no TEXT NOT NULL, make TEXT, model TEXT, fuel TEXT, km_reading INTEGER, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE job_cards(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL, vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
 number TEXT NOT NULL, complaint TEXT, inspection TEXT, work_assigned TEXT, mechanic_notes TEXT,
 status TEXT DEFAULT 'received' CHECK(status IN ('received','inspection','estimate','approved','repair','quality_check','invoiced','delivered')),
 labour_paise INTEGER DEFAULT 0, delivery_date TEXT, warranty TEXT, invoice_id INTEGER REFERENCES invoices(id),
 created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE job_card_parts(id INTEGER PRIMARY KEY, job_card_id INTEGER NOT NULL REFERENCES job_cards(id) ON DELETE CASCADE,
 product_id INTEGER REFERENCES products(id), description TEXT NOT NULL, qty REAL NOT NULL, rate_paise INTEGER NOT NULL);
CREATE TABLE audit_logs(id INTEGER PRIMARY KEY, business_id INTEGER, user_id INTEGER, action TEXT NOT NULL,
 ref_type TEXT, ref_id INTEGER, detail TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX idx_inv_biz_date ON invoices(business_id,date);
CREATE INDEX idx_stock_product ON stock_movements(product_id);
CREATE INDEX idx_party_biz ON parties(business_id,kind);
