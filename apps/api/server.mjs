// BBK API Phase 3: auth + business settings. No external deps (Node 24 built-ins).
import http from 'node:http'; import crypto from 'node:crypto'; import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.env.BBK_DB || new URL('../../bbk.db', import.meta.url).pathname);
db.exec(fs.readFileSync(new URL('../../db/migrations/001_init.sql', import.meta.url), 'utf8'));
const SECRET = process.env.JWT_SECRET || 'dev-only-change-me';
const hash = p => { const s = crypto.randomBytes(16).toString('hex');
  return s + ':' + crypto.scryptSync(p, s, 64).toString('hex'); };
const verify = (p, stored) => { const [s, h] = stored.split(':');
  return crypto.timingSafeEqual(Buffer.from(h, 'hex'), crypto.scryptSync(p, s, 64)); };
const token = u => { const body = Buffer.from(JSON.stringify({id:u.id,biz:u.business_id,role:u.role,exp:Date.now()+7*864e5})).toString('base64url');
  return body + '.' + crypto.createHmac('sha256', SECRET).update(body).digest('base64url'); };
const auth = req => { try { const [body, sig] = (req.headers.authorization||'').replace('Bearer ','').split('.');
  if (crypto.createHmac('sha256', SECRET).update(body).digest('base64url') !== sig) return null;
  const u = JSON.parse(Buffer.from(body, 'base64url')); return u.exp > Date.now() ? u : null; } catch { return null; } };
const send = (res, code, obj) => { res.writeHead(code, {'Content-Type':'application/json','Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type,Authorization'}); res.end(JSON.stringify(obj)); };
const body = req => new Promise(r => { let d=''; req.on('data',c=>d+=c); req.on('end',()=>r(JSON.parse(d||'{}'))); });

http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204, {});
  try {
    if (req.url === '/' || req.url === '/index.html') {
      res.writeHead(200,{'Content-Type':'text/html'});
      return res.end(fs.readFileSync(new URL('../web/index.html', import.meta.url),'utf8'));
    }
    if (req.url === '/health') return send(res, 200, {ok:true, app:'BBK'});
    if (req.url === '/auth/register' && req.method === 'POST') {
      const b = await body(req);
      if (!b.businessName || !b.name || !b.email || !b.password || b.password.length < 6)
        return send(res, 400, {error:'businessName, name, email and password (6+ chars) required'});
      const biz = db.prepare('INSERT INTO businesses(name,gstin,state_code) VALUES(?,?,?)')
        .run(b.businessName, b.gstin||null, b.stateCode||'17');
      const user = db.prepare('INSERT INTO users(business_id,name,email,password_hash,role) VALUES(?,?,?,?,?)')
        .run(biz.lastInsertRowid, b.name, b.email.toLowerCase(), hash(b.password), 'owner');
      for (const [n,k] of [['Cash','cash'],['Bank','bank'],['Sales','income'],['Purchases','expense'],['Expenses','expense']])
        db.prepare('INSERT INTO accounts(business_id,name,kind) VALUES(?,?,?)').run(biz.lastInsertRowid,n,k);
      db.prepare('INSERT INTO audit_logs(business_id,user_id,action) VALUES(?,?,?)').run(biz.lastInsertRowid,user.lastInsertRowid,'register');
      return send(res, 201, {token: token({id:Number(user.lastInsertRowid),business_id:Number(biz.lastInsertRowid),role:'owner'})});
    }
    if (req.url === '/auth/login' && req.method === 'POST') {
      const b = await body(req);
      const u = db.prepare('SELECT * FROM users WHERE email=?').get((b.email||'').toLowerCase());
      if (!u || !verify(b.password||'', u.password_hash)) return send(res, 401, {error:'Invalid email or password'});
      return send(res, 200, {token: token(u), role: u.role});
    }
    const u = auth(req); if (!u) return send(res, 401, {error:'Login required'});
    if (req.url === '/business' && req.method === 'GET')
      return send(res, 200, db.prepare('SELECT * FROM businesses WHERE id=?').get(u.biz));
    if (req.url === '/business' && req.method === 'PUT') {
      if (u.role !== 'owner') return send(res, 403, {error:'Owner only'});
      const b = await body(req);
      db.prepare(`UPDATE businesses SET name=?,address=?,phone=?,email=?,gstin=?,state_code=?,upi_id=?,
        allow_negative_stock=?,allow_credit_sale=?,invoice_prefix=? WHERE id=?`)
        .run(b.name,b.address||null,b.phone||null,b.email||null,b.gstin||null,b.state_code||'17',b.upi_id||null,
             b.allow_negative_stock?1:0,b.allow_credit_sale?1:0,b.invoice_prefix||'INV-',u.biz);
      return send(res, 200, db.prepare('SELECT * FROM businesses WHERE id=?').get(u.biz));
    }
    if (req.url === '/products' && req.method === 'GET') {
      const rows = db.prepare(`SELECT p.*, COALESCE((SELECT SUM(qty) FROM stock_movements WHERE product_id=p.id),0)+p.opening_stock AS stock
        FROM products p WHERE p.business_id=? ORDER BY p.name`).all(u.biz);
      return send(res, 200, rows);
    }
    if (req.url === '/products' && req.method === 'POST') {
      const b = await body(req);
      if (!b.name) return send(res, 400, {error:'Product name required'});
      const r = db.prepare(`INSERT INTO products(business_id,name,sku,barcode,hsn,gst_rate,purchase_price_paise,
        sale_price_paise,mrp_paise,opening_stock,min_stock,unit,avg_cost_paise) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(u.biz,b.name,b.sku||null,b.barcode||null,b.hsn||null,b.gst_rate||0,b.purchase_price_paise||0,
             b.sale_price_paise||0,b.mrp_paise||0,b.opening_stock||0,b.min_stock||0,b.unit||'pcs',b.purchase_price_paise||0);
      return send(res, 201, {id:Number(r.lastInsertRowid)});
    }
    const pm = req.url.match(/^\/products\/(\d+)(\/adjust)?$/);
    if (pm && req.method === 'PUT' && !pm[2]) {
      const b = await body(req);
      db.prepare(`UPDATE products SET name=?,hsn=?,gst_rate=?,purchase_price_paise=?,sale_price_paise=?,min_stock=? WHERE id=? AND business_id=?`)
        .run(b.name,b.hsn||null,b.gst_rate||0,b.purchase_price_paise||0,b.sale_price_paise||0,b.min_stock||0,pm[1],u.biz);
      return send(res, 200, {ok:true});
    }
    if (pm && req.method === 'DELETE' && !pm[2]) {
      db.prepare('DELETE FROM products WHERE id=? AND business_id=?').run(pm[1],u.biz);
      return send(res, 200, {ok:true});
    }
    if (pm && req.method === 'POST' && pm[2]) {
      const b = await body(req);
      db.prepare('INSERT INTO stock_movements(business_id,product_id,qty,kind,note) VALUES(?,?,?,?,?)')
        .run(u.biz,pm[1],b.qty||0,'adjustment',b.note||null);
      return send(res, 200, {ok:true});
    }
    if (req.url === '/dashboard' && req.method === 'GET') {
      const today = new Date().toISOString().slice(0,10), month = today.slice(0,7);
      const one = (sql,...a) => Object.values(db.prepare(sql).get(...a))[0] || 0;
      const stock = db.prepare(`SELECT p.name,p.min_stock,p.avg_cost_paise,
        COALESCE((SELECT SUM(qty) FROM stock_movements WHERE product_id=p.id),0)+p.opening_stock AS stock
        FROM products p WHERE p.business_id=?`).all(u.biz);
      return send(res, 200, {
        todaySalesPaise: one("SELECT COALESCE(SUM(total_paise),0) FROM invoices WHERE business_id=? AND doc_type='sale' AND date=? AND status!='cancelled'",u.biz,today),
        todayPurchasesPaise: one("SELECT COALESCE(SUM(total_paise),0) FROM invoices WHERE business_id=? AND doc_type='purchase' AND date=? AND status!='cancelled'",u.biz,today),
        todayExpensesPaise: one("SELECT COALESCE(SUM(amount_paise),0) FROM expenses WHERE business_id=? AND date=?",u.biz,today),
        monthSalesPaise: one("SELECT COALESCE(SUM(total_paise),0) FROM invoices WHERE business_id=? AND doc_type='sale' AND substr(date,1,7)=? AND status!='cancelled'",u.biz,month),
        monthExpensesPaise: one("SELECT COALESCE(SUM(amount_paise),0) FROM expenses WHERE business_id=? AND substr(date,1,7)=?",u.biz,month),
        receivablesPaise: one("SELECT COALESCE(SUM(total_paise-paid_paise),0) FROM invoices WHERE business_id=? AND doc_type='sale' AND status IN ('open','partial')",u.biz),
        payablesPaise: one("SELECT COALESCE(SUM(total_paise-paid_paise),0) FROM invoices WHERE business_id=? AND doc_type='purchase' AND status IN ('open','partial')",u.biz),
        inventoryValuePaise: Math.round(stock.reduce((s,p)=>s+p.stock*p.avg_cost_paise,0)),
        lowStock: stock.filter(p=>p.stock<=p.min_stock),
        recent: db.prepare("SELECT id,doc_type,number,date,total_paise,status FROM invoices WHERE business_id=? ORDER BY id DESC LIMIT 10").all(u.biz)
      });
    }
    if (req.url === '/invoices' && req.method === 'GET')
      return send(res, 200, db.prepare('SELECT * FROM invoices WHERE business_id=? ORDER BY id DESC').all(u.biz));
    if (req.url === '/invoices' && req.method === 'POST') {
      const b = await body(req);
      const biz = db.prepare('SELECT * FROM businesses WHERE id=?').get(u.biz);
      const type = b.doc_type || 'sale';
      if (!Array.isArray(b.items) || !b.items.length) return send(res, 400, {error:'At least one item required'});
      const intra = (b.place_of_supply || biz.state_code) === biz.state_code;
      let subtotal=0, cgst=0, sgst=0, igst=0;
      const lines = b.items.map(it => {
        const taxable = Math.round(it.qty * it.rate_paise) - (it.discount_paise||0);
        const tax = b.is_gst === false ? 0 : Math.round(taxable * (it.gst_rate||0) / 100);
        const line = {...it, taxable, cgst: intra?Math.round(tax/2):0, sgst: intra?tax-Math.round(tax/2):0,
                      igst: intra?0:tax, amount: taxable + tax};
        subtotal += taxable; cgst += line.cgst; sgst += line.sgst; igst += line.igst; return line;
      });
      const discount = b.discount_paise || 0;
      const total = subtotal - discount + cgst + sgst + igst;
      const paid = b.paid_paise || 0;
      if (type === 'sale' && paid < total && !biz.allow_credit_sale)
        return send(res, 400, {error:'Credit sale is off in business settings'});
      // stock check for sales
      if (type === 'sale' && !biz.allow_negative_stock) for (const l of lines) if (l.product_id) {
        const p = db.prepare('SELECT opening_stock FROM products WHERE id=?').get(l.product_id);
        const mv = db.prepare('SELECT COALESCE(SUM(qty),0) s FROM stock_movements WHERE product_id=?').get(l.product_id).s;
        if ((p?.opening_stock||0) + mv < l.qty) return send(res, 400, {error:'Not enough stock for ' + l.description});
      }
      const number = (biz.invoice_prefix||'INV-') + biz.invoice_next;
      db.exec('BEGIN');
      try {
        const inv = db.prepare(`INSERT INTO invoices(business_id,party_id,doc_type,number,date,place_of_supply,is_gst,
          subtotal_paise,discount_paise,taxable_paise,cgst_paise,sgst_paise,igst_paise,total_paise,paid_paise,status,terms,created_by)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(u.biz,b.party_id||null,type,number,b.date||new Date().toISOString().slice(0,10),
               b.place_of_supply||biz.state_code,b.is_gst===false?0:1,subtotal,discount,subtotal-discount,
               cgst,sgst,igst,total,paid,paid>=total?'paid':paid>0?'partial':'open',b.terms||null,u.id);
        const invId = Number(inv.lastInsertRowid);
        for (const l of lines) {
          db.prepare(`INSERT INTO invoice_items(invoice_id,product_id,description,hsn,qty,rate_paise,discount_paise,
            gst_rate,taxable_paise,cgst_paise,sgst_paise,igst_paise,amount_paise) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(invId,l.product_id||null,l.description,l.hsn||null,l.qty,l.rate_paise,l.discount_paise||0,
                 l.gst_rate||0,l.taxable,l.cgst,l.sgst,l.igst,l.amount);
          if (l.product_id && (type==='sale'||type==='purchase'||type==='sale_return'||type==='purchase_return')) {
            const dir = (type==='sale'||type==='purchase_return') ? -1 : 1;
            db.prepare('INSERT INTO stock_movements(business_id,product_id,qty,rate_paise,kind,ref_type,ref_id) VALUES(?,?,?,?,?,?,?)')
              .run(u.biz,l.product_id,dir*l.qty,l.rate_paise,type,'invoice',invId);
          }
        }
        if (paid > 0) db.prepare('INSERT INTO payments(business_id,invoice_id,party_id,direction,amount_paise,method,date) VALUES(?,?,?,?,?,?,?)')
          .run(u.biz,invId,b.party_id||null,type==='purchase'?'out':'in',paid,b.method||'Cash',b.date||new Date().toISOString().slice(0,10));
        db.prepare('UPDATE businesses SET invoice_next=invoice_next+1 WHERE id=?').run(u.biz);
        db.exec('COMMIT');
        return send(res, 201, db.prepare('SELECT * FROM invoices WHERE id=?').get(invId));
      } catch(e) { db.exec('ROLLBACK'); throw e; }
    }
    const im = req.url.match(/^\/invoices\/(\d+)(\/pay|\/cancel)?$/);
    if (im && req.method === 'GET' && !im[2]) {
      const inv = db.prepare('SELECT * FROM invoices WHERE id=? AND business_id=?').get(im[1],u.biz);
      if (!inv) return send(res, 404, {error:'Invoice not found'});
      inv.items = db.prepare('SELECT * FROM invoice_items WHERE invoice_id=?').all(im[1]);
      return send(res, 200, inv);
    }
    if (im && req.method === 'POST' && im[2] === '/pay') {
      const b = await body(req);
      const inv = db.prepare('SELECT * FROM invoices WHERE id=? AND business_id=?').get(im[1],u.biz);
      if (!inv) return send(res, 404, {error:'Invoice not found'});
      const paid = inv.paid_paise + (b.amount_paise||0);
      db.prepare('INSERT INTO payments(business_id,invoice_id,party_id,direction,amount_paise,method,date) VALUES(?,?,?,?,?,?,?)')
        .run(u.biz,im[1],inv.party_id,inv.doc_type==='purchase'?'out':'in',b.amount_paise||0,b.method||'Cash',new Date().toISOString().slice(0,10));
      db.prepare('UPDATE invoices SET paid_paise=?,status=? WHERE id=?')
        .run(paid,paid>=inv.total_paise?'paid':'partial',im[1]);
      return send(res, 200, db.prepare('SELECT * FROM invoices WHERE id=?').get(im[1]));
    }
    if (im && req.method === 'POST' && im[2] === '/cancel') {
      db.prepare("UPDATE invoices SET status='cancelled' WHERE id=? AND business_id=?").run(im[1],u.biz);
      db.prepare('INSERT INTO audit_logs(business_id,user_id,action,ref_type,ref_id) VALUES(?,?,?,?,?)')
        .run(u.biz,u.id,'invoice_cancel','invoice',im[1]);
      return send(res, 200, {ok:true});
    }
    if (req.url === '/expenses' && req.method === 'POST') {
      const b = await body(req);
      const r = db.prepare('INSERT INTO expenses(business_id,category,amount_paise,gst_paise,method,date,note) VALUES(?,?,?,?,?,?,?)')
        .run(u.biz,b.category||'Other',b.amount_paise||0,b.gst_paise||0,b.method||'Cash',b.date||new Date().toISOString().slice(0,10),b.note||null);
      return send(res, 201, {id:Number(r.lastInsertRowid)});
    }
    if (req.url === '/reports/profit-loss') {
      const one=(sql,...a)=>Object.values(db.prepare(sql).get(...a))[0]||0;
      const sales=one("SELECT COALESCE(SUM(taxable_paise),0) FROM invoices WHERE business_id=? AND doc_type='sale' AND status!='cancelled'",u.biz);
      const purchases=one("SELECT COALESCE(SUM(taxable_paise),0) FROM invoices WHERE business_id=? AND doc_type='purchase' AND status!='cancelled'",u.biz);
      const expenses=one("SELECT COALESCE(SUM(amount_paise),0) FROM expenses WHERE business_id=?",u.biz);
      const stock=db.prepare(`SELECT p.avg_cost_paise,p.opening_stock,
        COALESCE((SELECT SUM(qty) FROM stock_movements WHERE product_id=p.id),0) mv FROM products p WHERE business_id=?`).all(u.biz);
      const closing=Math.round(stock.reduce((s,p)=>s+(p.opening_stock+p.mv)*p.avg_cost_paise,0));
      const opening=Math.round(stock.reduce((s,p)=>s+p.opening_stock*p.avg_cost_paise,0));
      const cogs=opening+purchases-closing;
      return send(res,200,{salesPaise:sales,purchasesPaise:purchases,openingStockPaise:opening,
        closingStockPaise:closing,cogsPaise:cogs,grossProfitPaise:sales-cogs,
        expensesPaise:expenses,netProfitPaise:sales-cogs-expenses});
    }
    if (req.url === '/reports/gst') {
      const agg=t=>db.prepare(`SELECT COALESCE(SUM(taxable_paise),0) taxable,COALESCE(SUM(cgst_paise),0) cgst,
        COALESCE(SUM(sgst_paise),0) sgst,COALESCE(SUM(igst_paise),0) igst,COUNT(*) docs
        FROM invoices WHERE business_id=? AND doc_type=? AND status!='cancelled' AND is_gst=1`).get(u.biz,t);
      const out=agg('sale'), inp=agg('purchase');
      return send(res,200,{gstr1Preparation:out,gstr3bPreparation:{output:out,input:inp,
        netPayablePaise:(out.cgst+out.sgst+out.igst)-(inp.cgst+inp.sgst+inp.igst)},
        note:'Preparation data only. Verify with CA before filing. Not filed on GST portal.'});
    }
    if (req.url === '/reports/trial-balance') {
      const rows=db.prepare(`SELECT a.name,a.kind,COALESCE(SUM(l.debit_paise),0) debit,COALESCE(SUM(l.credit_paise),0) credit
        FROM accounts a LEFT JOIN journal_lines l ON l.account_id=a.id WHERE a.business_id=? GROUP BY a.id`).all(u.biz);
      return send(res,200,{accounts:rows,totalDebit:rows.reduce((s,r)=>s+r.debit,0),totalCredit:rows.reduce((s,r)=>s+r.credit,0)});
    }
    if (req.url === '/journal' && req.method === 'POST') {
      const b=await body(req);
      const d=(b.lines||[]).reduce((s,l)=>s+(l.debit_paise||0),0), c=(b.lines||[]).reduce((s,l)=>s+(l.credit_paise||0),0);
      if (!b.lines?.length || d!==c) return send(res,400,{error:'Journal debit must equal credit'});
      const e=db.prepare('INSERT INTO journal_entries(business_id,date,narration) VALUES(?,?,?)')
        .run(u.biz,b.date||new Date().toISOString().slice(0,10),b.narration||null);
      for (const l of b.lines) db.prepare('INSERT INTO journal_lines(entry_id,account_id,debit_paise,credit_paise) VALUES(?,?,?,?)')
        .run(e.lastInsertRowid,l.account_id,l.debit_paise||0,l.credit_paise||0);
      return send(res,201,{id:Number(e.lastInsertRowid)});
    }
    if (req.url === '/parties' && req.method === 'GET') {
      const rows=db.prepare(`SELECT p.*,
        COALESCE((SELECT SUM(total_paise-paid_paise) FROM invoices WHERE party_id=p.id AND doc_type='sale' AND status IN ('open','partial')),0) receivable_paise,
        COALESCE((SELECT SUM(total_paise-paid_paise) FROM invoices WHERE party_id=p.id AND doc_type='purchase' AND status IN ('open','partial')),0) payable_paise
        FROM parties p WHERE p.business_id=? ORDER BY p.name`).all(u.biz);
      return send(res,200,rows);
    }
    if (req.url === '/parties' && req.method === 'POST') {
      const b=await body(req); if(!b.name) return send(res,400,{error:'Party name required'});
      const r=db.prepare('INSERT INTO parties(business_id,kind,name,phone,address,gstin,state_code,opening_balance_paise) VALUES(?,?,?,?,?,?,?,?)')
        .run(u.biz,b.kind||'customer',b.name,b.phone||null,b.address||null,b.gstin||null,b.state_code||null,b.opening_balance_paise||0);
      return send(res,201,{id:Number(r.lastInsertRowid)});
    }
    const partyM=req.url.match(/^\/parties\/(\d+)(\/ledger)?$/);
    if (partyM && req.method==='GET' && partyM[2]) {
      const party=db.prepare('SELECT * FROM parties WHERE id=? AND business_id=?').get(partyM[1],u.biz);
      if(!party) return send(res,404,{error:'Party not found'});
      const invoices=db.prepare('SELECT id,doc_type,number,date,total_paise,paid_paise,status FROM invoices WHERE party_id=? ORDER BY date,id').all(partyM[1]);
      const payments=db.prepare('SELECT * FROM payments WHERE party_id=? ORDER BY date,id').all(partyM[1]);
      const balance=party.opening_balance_paise
        + invoices.filter(i=>i.doc_type==='sale').reduce((s,i)=>s+i.total_paise-i.paid_paise,0)
        - invoices.filter(i=>i.doc_type==='purchase').reduce((s,i)=>s+i.total_paise-i.paid_paise,0);
      return send(res,200,{party,invoices,payments,balancePaise:balance,
        reminderText: balance>0 && party.phone ? `Namaste ${party.name}, your balance is Rs.${(balance/100).toFixed(2)}. Please pay when possible. Thank you!` : null});
    }
    if (partyM && req.method==='PUT' && !partyM[2]) {
      const b=await body(req);
      db.prepare('UPDATE parties SET kind=?,name=?,phone=?,address=?,gstin=?,state_code=? WHERE id=? AND business_id=?')
        .run(b.kind||'customer',b.name,b.phone||null,b.address||null,b.gstin||null,b.state_code||null,partyM[1],u.biz);
      return send(res,200,{ok:true});
    }
    if (partyM && req.method==='DELETE' && !partyM[2]) {
      db.prepare('DELETE FROM parties WHERE id=? AND business_id=?').run(partyM[1],u.biz);
      return send(res,200,{ok:true});
    }
    if (req.url === '/vehicles' && req.method === 'POST') {
      const b=await body(req); if(!b.reg_no) return send(res,400,{error:'Vehicle number required'});
      const r=db.prepare('INSERT INTO vehicles(business_id,party_id,reg_no,make,model,fuel,km_reading) VALUES(?,?,?,?,?,?,?)')
        .run(u.biz,b.party_id||null,b.reg_no,b.make||null,b.model||null,b.fuel||null,b.km_reading||null);
      return send(res,201,{id:Number(r.lastInsertRowid)});
    }
    if (req.url === '/job-cards' && req.method === 'GET')
      return send(res,200,db.prepare(`SELECT j.*,v.reg_no,v.make,v.model FROM job_cards j
        JOIN vehicles v ON v.id=j.vehicle_id WHERE j.business_id=? ORDER BY j.id DESC`).all(u.biz));
    if (req.url === '/job-cards' && req.method === 'POST') {
      const b=await body(req); if(!b.vehicle_id) return send(res,400,{error:'vehicle_id required'});
      const n=db.prepare('SELECT COUNT(*) c FROM job_cards WHERE business_id=?').get(u.biz).c+1;
      const r=db.prepare(`INSERT INTO job_cards(business_id,vehicle_id,number,complaint,inspection,work_assigned,labour_paise,delivery_date,warranty)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(u.biz,b.vehicle_id,'JC-'+n,b.complaint||null,b.inspection||null,
        b.work_assigned||null,b.labour_paise||0,b.delivery_date||null,b.warranty||null);
      return send(res,201,{id:Number(r.lastInsertRowid),number:'JC-'+n});
    }
    const jm=req.url.match(/^\/job-cards\/(\d+)(\/status|\/parts|\/invoice)?$/);
    if (jm && req.method==='POST' && jm[2]==='/status') {
      const b=await body(req);
      const order=['received','inspection','estimate','approved','repair','quality_check','invoiced','delivered'];
      if(!order.includes(b.status)) return send(res,400,{error:'Invalid status'});
      db.prepare('UPDATE job_cards SET status=? WHERE id=? AND business_id=?').run(b.status,jm[1],u.biz);
      return send(res,200,{ok:true,status:b.status});
    }
    if (jm && req.method==='POST' && jm[2]==='/parts') {
      const b=await body(req);
      db.exec('BEGIN');
      try{
        const r=db.prepare('INSERT INTO job_card_parts(job_card_id,product_id,description,qty,rate_paise) VALUES(?,?,?,?,?)')
          .run(jm[1],b.product_id||null,b.description,b.qty||1,b.rate_paise||0);
        if(b.product_id) db.prepare('INSERT INTO stock_movements(business_id,product_id,qty,rate_paise,kind,ref_type,ref_id) VALUES(?,?,?,?,?,?,?)')
          .run(u.biz,b.product_id,-(b.qty||1),b.rate_paise||0,'job_card','job_card',jm[1]);
        db.exec('COMMIT'); return send(res,201,{id:Number(r.lastInsertRowid)});
      }catch(e){db.exec('ROLLBACK');throw e;}
    }
    if (jm && req.method==='GET' && !jm[2]) {
      const job=db.prepare(`SELECT j.*,v.reg_no,v.make,v.model,v.km_reading FROM job_cards j
        JOIN vehicles v ON v.id=j.vehicle_id WHERE j.id=? AND j.business_id=?`).get(jm[1],u.biz);
      if(!job) return send(res,404,{error:'Job card not found'});
      job.parts=db.prepare('SELECT * FROM job_card_parts WHERE job_card_id=?').all(jm[1]);
      job.partsTotalPaise=job.parts.reduce((s,p)=>s+Math.round(p.qty*p.rate_paise),0);
      job.grandTotalPaise=job.partsTotalPaise+job.labour_paise;
      return send(res,200,job);
    }
    if (req.url === '/reports/summary') {
      const one=(sql,...a)=>Object.values(db.prepare(sql).get(...a))[0]||0;
      return send(res,200,{
        salesPaise:one("SELECT COALESCE(SUM(total_paise),0) FROM invoices WHERE business_id=? AND doc_type='sale' AND status!='cancelled'",u.biz),
        purchasesPaise:one("SELECT COALESCE(SUM(total_paise),0) FROM invoices WHERE business_id=? AND doc_type='purchase' AND status!='cancelled'",u.biz),
        expensesPaise:one("SELECT COALESCE(SUM(amount_paise),0) FROM expenses WHERE business_id=?",u.biz),
        jobCards:one("SELECT COUNT(*) FROM job_cards WHERE business_id=?",u.biz),
        openJobCards:one("SELECT COUNT(*) FROM job_cards WHERE business_id=? AND status!='delivered'",u.biz)});
    }
    if (req.url === '/backup' && req.method === 'GET') {
      const tables=['businesses','users','parties','products','invoices','invoice_items','payments','expenses','vehicles','job_cards','job_card_parts','stock_movements'];
      const out={exportedAt:new Date().toISOString(),businessId:u.biz};
      for(const t of tables){ try{ out[t]=db.prepare(`SELECT * FROM ${t}`).all()
        .map(r=>{const c={...r}; delete c.password_hash; return c;}); }catch{ out[t]=[]; } }
      return send(res,200,out);
    }
    if (req.url === '/ai/status')
      return send(res,200,{configured:!!process.env.NVIDIA_API_KEY,model:process.env.NVIDIA_MODEL||'moonshotai/kimi-k3.1-pro',
        note:'AI is optional. BBK works fully if AI is down. Key stays on backend only.'});
    return send(res, 404, {error:'Not found'});
  } catch (e) { return send(res, 500, {error: String(e.message||e)}); }
}).listen(process.env.PORT || 4000, () => console.log('BBK API on :' + (process.env.PORT||4000)));
