// BBK API Phase 3: auth + business settings. No external deps (Node 24 built-ins).
import http from 'node:http'; import crypto from 'node:crypto'; import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.env.BBK_DB || new URL('../../bbk.db', import.meta.url).pathname);
db.exec(fs.readFileSync(new URL('../../db/migrations/001_init.sql', import.meta.url), 'utf8'));
// Migration for existing hosted DBs: editable invoice style per business.
{
  const cols = db.prepare('PRAGMA table_info(businesses)').all().map(c=>c.name);
  if (!cols.includes('invoice_style')) db.exec('ALTER TABLE businesses ADD COLUMN invoice_style TEXT');
  if (!cols.includes('reminder_settings')) db.exec('ALTER TABLE businesses ADD COLUMN reminder_settings TEXT');
  for(const c of ['city','district','pin_code','landmark','phone2','description','logo'])
    if(!cols.includes(c)) db.exec('ALTER TABLE businesses ADD COLUMN '+c+' TEXT');
  const userCols = db.prepare('PRAGMA table_info(users)').all().map(c=>c.name);
  if (!userCols.includes('phone')) db.exec('ALTER TABLE users ADD COLUMN phone TEXT');
  if (!userCols.includes('recovery_code_hash')) db.exec('ALTER TABLE users ADD COLUMN recovery_code_hash TEXT');
  if (!userCols.includes('recovery_attempts')) db.exec('ALTER TABLE users ADD COLUMN recovery_attempts INTEGER DEFAULT 0');
  db.exec(`CREATE TABLE IF NOT EXISTS bank_accounts(
    id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL,name TEXT NOT NULL,
    account_no TEXT,opening_balance_paise INTEGER DEFAULT 0,created_at INTEGER)`);
  db.exec(`CREATE TABLE IF NOT EXISTS cheques(
    id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL,party_name TEXT,cheque_no TEXT,
    amount_paise INTEGER DEFAULT 0,due_date TEXT,status TEXT DEFAULT 'pending',created_at INTEGER)`);
  db.exec(`CREATE TABLE IF NOT EXISTS reminder_logs(
    id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL, party_id INTEGER,
    channel TEXT, status TEXT, amount_paise INTEGER, created_at INTEGER NOT NULL)`);
  db.exec(`CREATE TABLE IF NOT EXISTS password_resets(
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
    channel TEXT NOT NULL, destination TEXT, otp_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL, attempts INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL, used_at INTEGER)`);
  db.exec(`CREATE TABLE IF NOT EXISTS shared_pdfs(
    id TEXT PRIMARY KEY,business_id INTEGER,filename TEXT,data TEXT,created_at INTEGER)`);
}
// ---- Permanent Neon Postgres backup/restore (optional, via DATABASE_URL) ----
// Local SQLite stays the working DB. When DATABASE_URL is set, a full dump of
// every table is kept in Neon table bbk_state(id=1). On startup, if the local
// DB is empty (e.g. free host disk reset) and Neon has a dump, it is restored.
// After every successful mutating request the dump is re-saved (debounced).
// All Neon errors are logged and swallowed: BBK keeps running on SQLite alone.
const NEON_TABLE_ORDER = ['businesses','users','categories','parties','products',
  'accounts','bank_accounts','invoices','invoice_items','payments','expenses',
  'stock_movements','journal_entries','journal_lines','vehicles','job_cards',
  'job_card_parts','cheques','reminder_logs','shared_pdfs','password_resets',
  'audit_logs'];
let neonSql = null, neonReady = false, neonSaveTimer = null;
let neonSaving = false, neonDirty = false, neonInitAbandoned = false;

function existingTables() {
  return db.prepare(`SELECT name FROM sqlite_master WHERE type='table'
    AND name NOT LIKE 'sqlite_%'`).all().map(r => r.name);
}
function dumpAllTables() {
  const tables = {};
  for (const t of existingTables())
    tables[t] = db.prepare('SELECT * FROM "' + t + '"').all();
  return { version: 1, exportedAt: new Date().toISOString(), tables };
}
function restoreDump(dump) {
  const tables = (dump && dump.tables) || {};
  const have = new Set(existingTables());
  const ordered = [...NEON_TABLE_ORDER.filter(t => have.has(t) && Array.isArray(tables[t])),
    ...Object.keys(tables).filter(t => have.has(t) && !NEON_TABLE_ORDER.includes(t))];
  let rows = 0;
  db.exec('PRAGMA foreign_keys=OFF');
  try {
    db.exec('BEGIN');
    for (const t of ordered) {
      const cols = db.prepare('PRAGMA table_info("' + t + '")').all().map(c => c.name);
      for (const row of tables[t]) {
        const keys = cols.filter(c => Object.prototype.hasOwnProperty.call(row, c));
        if (!keys.length) continue;
        const vals = keys.map(k => {
          const v = row[k];
          if (v === undefined) return null;
          if (typeof v === 'boolean') return v ? 1 : 0;
          if (v !== null && typeof v === 'object') return JSON.stringify(v);
          return v;
        });
        db.prepare('INSERT OR IGNORE INTO "' + t + '"(' + keys.join(',') + ') VALUES(' +
          keys.map(() => '?').join(',') + ')').run(...vals);
        rows++;
      }
    }
    db.exec('COMMIT');
  } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
  finally { db.exec('PRAGMA foreign_keys=ON'); }
  return rows;
}
async function saveNeonState() {
  if (!neonSql) return;
  if (neonSaving) { neonDirty = true; return; }
  neonSaving = true;
  try {
    const dump = JSON.stringify(dumpAllTables());
    await neonSql`INSERT INTO bbk_state(id, data, updated_at)
      VALUES(1, ${dump}::jsonb, now())
      ON CONFLICT(id) DO UPDATE SET data=EXCLUDED.data, updated_at=now()`;
    neonReady = true;
  } catch (e) { console.error('Neon backup save failed:', e.message || e); }
  neonSaving = false;
  if (neonDirty) { neonDirty = false; scheduleNeonSave(); }
}
function scheduleNeonSave() {
  if (!process.env.DATABASE_URL) return;
  clearTimeout(neonSaveTimer);
  neonSaveTimer = setTimeout(() => { saveNeonState(); }, 1500);
  if (neonSaveTimer.unref) neonSaveTimer.unref();
}
async function initNeonBackup() {
  if (!process.env.DATABASE_URL) return;
  try {
    const { neon } = await import('@neondatabase/serverless');
    neonSql = neon(process.env.DATABASE_URL);
    await neonSql`CREATE TABLE IF NOT EXISTS bbk_state(
      id int PRIMARY KEY, data jsonb, updated_at timestamptz)`;
    if (neonInitAbandoned) return;
    const localCount = db.prepare('SELECT COUNT(*) AS c FROM businesses').get().c;
    if (!localCount) {
      const rows = await neonSql`SELECT data FROM bbk_state WHERE id=1`;
      if (neonInitAbandoned) return;
      const data = rows && rows[0] && rows[0].data;
      const dump = typeof data === 'string' ? JSON.parse(data) : data;
      if (dump && dump.tables && (dump.tables.businesses || []).length) {
        const n = restoreDump(dump);
        console.log('Neon backup restored into empty SQLite:', n, 'rows');
      }
    }
    neonReady = true;
    // Make sure Neon holds the current state (first deploy / after restore).
    await saveNeonState();
  } catch (e) {
    console.error('Neon backup init failed (continuing on SQLite):', e.message || e);
  }
}
const SECRET = process.env.JWT_SECRET || 'dev-only-change-me';
const hash = p => { const s = crypto.randomBytes(16).toString('hex');
  return s + ':' + crypto.scryptSync(p, s, 64).toString('hex'); };
const verify = (p, stored) => { const [s, h] = stored.split(':');
  return crypto.timingSafeEqual(Buffer.from(h, 'hex'), crypto.scryptSync(p, s, 64)); };
const token = u => { const body = Buffer.from(JSON.stringify({id:u.id,biz:u.business_id,role:u.role,exp:Date.now()+365*864e5})).toString('base64url');
  return body + '.' + crypto.createHmac('sha256', SECRET).update(body).digest('base64url'); };
const auth = req => { try { const [body, sig] = (req.headers.authorization||'').replace('Bearer ','').split('.');
  if (crypto.createHmac('sha256', SECRET).update(body).digest('base64url') !== sig) return null;
  const u = JSON.parse(Buffer.from(body, 'base64url')); return u.exp > Date.now() ? u : null; } catch { return null; } };
const send = (res, code, obj) => { res.writeHead(code, {'Content-Type':'application/json','Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type,Authorization'}); res.end(JSON.stringify(obj)); };
const normalizePhone = v => String(v||'').replace(/\D/g,'').slice(-10);
const otpHash = (userId, otp) => crypto.createHmac('sha256', SECRET).update(userId+':'+otp).digest('hex');
const recoveryHash = (userId, code) => crypto.createHmac('sha256', SECRET)
  .update(userId+':recovery:'+String(code||'').replace(/[^A-Za-z0-9]/g,'').toUpperCase()).digest('hex');
function findResetUser(identifier) {
  const id = String(identifier||'').trim().toLowerCase();
  if (!id) return null;
  if (id.includes('@')) return db.prepare(`SELECT users.*,businesses.phone AS business_phone
    FROM users JOIN businesses ON businesses.id=users.business_id WHERE lower(users.email)=?`).get(id) || null;
  const phone = normalizePhone(id);
  if (phone.length !== 10) return null;
  const rows = db.prepare(`SELECT users.*,businesses.phone AS business_phone
    FROM users JOIN businesses ON businesses.id=users.business_id`).all();
  return rows.find(r => normalizePhone(r.phone)===phone || normalizePhone(r.business_phone)===phone) || null;
}
async function sendOtpEmail(to, otp) {
  const subject='BBK password reset OTP';
  const text=`Your BBK password reset OTP is ${otp}. It expires in 10 minutes. Do not share it with anyone.`;
  if (process.env.RESEND_API_KEY) {
    const r=await fetch('https://api.resend.com/emails',{method:'POST',
      headers:{Authorization:'Bearer '+process.env.RESEND_API_KEY,'Content-Type':'application/json'},
      body:JSON.stringify({from:process.env.OTP_FROM_EMAIL||'BBK <onboarding@resend.dev>',to:[to],subject,text})});
    if(!r.ok) throw new Error('Email OTP provider failed');
    return {configured:true,provider:'Resend'};
  }
  if (process.env.SENDGRID_API_KEY && process.env.OTP_FROM_EMAIL) {
    const r=await fetch('https://api.sendgrid.com/v3/mail/send',{method:'POST',
      headers:{Authorization:'Bearer '+process.env.SENDGRID_API_KEY,'Content-Type':'application/json'},
      body:JSON.stringify({personalizations:[{to:[{email:to}]}],from:{email:process.env.OTP_FROM_EMAIL},subject,
        content:[{type:'text/plain',value:text}]})});
    if(!r.ok) throw new Error('Email OTP provider failed');
    return {configured:true,provider:'SendGrid'};
  }
  return {configured:false,provider:null};
}
async function sendOtpSms(phone, otp) {
  const mobile='91'+normalizePhone(phone);
  if (process.env.MSG91_AUTH_KEY && process.env.MSG91_TEMPLATE_ID) {
    const url='https://control.msg91.com/api/v5/otp?template_id='+encodeURIComponent(process.env.MSG91_TEMPLATE_ID)+
      '&mobile='+encodeURIComponent(mobile)+'&authkey='+encodeURIComponent(process.env.MSG91_AUTH_KEY);
    const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({otp})});
    if(!r.ok) throw new Error('SMS OTP provider failed');
    return {configured:true,provider:'MSG91'};
  }
  if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM_NUMBER) {
    const auth64=Buffer.from(process.env.TWILIO_ACCOUNT_SID+':'+process.env.TWILIO_AUTH_TOKEN).toString('base64');
    const form=new URLSearchParams({To:'+'+mobile,From:process.env.TWILIO_FROM_NUMBER,
      Body:`Your BBK password reset OTP is ${otp}. It expires in 10 minutes. Do not share it.`});
    const r=await fetch(`https://api.twilio.com/2010-04-01/Accounts/${process.env.TWILIO_ACCOUNT_SID}/Messages.json`,
      {method:'POST',headers:{Authorization:'Basic '+auth64,'Content-Type':'application/x-www-form-urlencoded'},body:form});
    if(!r.ok) throw new Error('SMS OTP provider failed');
    return {configured:true,provider:'Twilio'};
  }
  return {configured:false,provider:null};
}


function amountWordsServer(num){num=Math.round(num);if(!num)return'Zero Rupees Only';
 const ones=['','One','Two','Three','Four','Five','Six','Seven','Eight','Nine','Ten','Eleven','Twelve','Thirteen','Fourteen','Fifteen','Sixteen','Seventeen','Eighteen','Nineteen'];
 const tens=['','','Twenty','Thirty','Forty','Fifty','Sixty','Seventy','Eighty','Ninety'];
 const two=n=>n<20?ones[n]:tens[Math.floor(n/10)]+(n%10?' '+ones[n%10]:'');
 const three=n=>(Math.floor(n/100)?ones[Math.floor(n/100)]+' Hundred'+(n%100?' ':''):'')+(n%100?two(n%100):'');
 let out='';const crore=Math.floor(num/10000000);num%=10000000;const lakh=Math.floor(num/100000);num%=100000;
 const thousand=Math.floor(num/1000);num%=1000;
 if(crore)out+=three(crore)+' Crore ';if(lakh)out+=two(lakh)+' Lakh ';
 if(thousand)out+=two(thousand)+' Thousand ';if(num)out+=three(num);
 return out.trim()+' Rupees Only'}
const reminderProvider=()=>process.env.TWILIO_ACCOUNT_SID&&process.env.TWILIO_AUTH_TOKEN&&process.env.TWILIO_WHATSAPP_FROM
 ?'WhatsApp API':process.env.TWILIO_ACCOUNT_SID&&process.env.TWILIO_AUTH_TOKEN&&process.env.TWILIO_FROM_NUMBER?'SMS':null;
async function sendCreditMessage(phone,text){
 const mobile='91'+normalizePhone(phone);
 if(!process.env.TWILIO_ACCOUNT_SID||!process.env.TWILIO_AUTH_TOKEN)return{configured:false};
 const from=process.env.TWILIO_WHATSAPP_FROM||process.env.TWILIO_FROM_NUMBER;
 if(!from)return{configured:false};
 const whatsapp=!!process.env.TWILIO_WHATSAPP_FROM;
 const auth64=Buffer.from(process.env.TWILIO_ACCOUNT_SID+':'+process.env.TWILIO_AUTH_TOKEN).toString('base64');
 const form=new URLSearchParams({To:(whatsapp?'whatsapp:':'')+'+'+mobile,
  From:(whatsapp&&!from.startsWith('whatsapp:')?'whatsapp:':'')+from,Body:text});
 const r=await fetch(`https://api.twilio.com/2010-04-01/Accounts/${process.env.TWILIO_ACCOUNT_SID}/Messages.json`,
  {method:'POST',headers:{Authorization:'Basic '+auth64,'Content-Type':'application/x-www-form-urlencoded'},body:form});
 if(!r.ok)throw new Error('Message provider failed');
 return{configured:true,provider:whatsapp?'WhatsApp API':'SMS'}}
function creditCustomers(bizId,minDuePaise=0){return db.prepare(`SELECT p.*,
 COALESCE((SELECT SUM(total_paise-paid_paise) FROM invoices WHERE party_id=p.id
  AND doc_type='sale' AND status IN ('open','partial')),0)+p.opening_balance_paise receivable_paise
 FROM parties p WHERE p.business_id=? AND p.kind IN ('customer','both') AND p.phone IS NOT NULL
 ORDER BY receivable_paise DESC`).all(bizId).filter(p=>p.receivable_paise>Math.max(0,minDuePaise||0)
  &&normalizePhone(p.phone).length===10)}
const body = req => new Promise(r => { let d=''; req.on('data',c=>d+=c); req.on('end',()=>r(JSON.parse(d||'{}'))); });

const server = http.createServer(async (req, res) => {
  if (['POST','PUT','DELETE','PATCH'].includes(req.method))
    res.on('finish', () => { if (res.statusCode >= 200 && res.statusCode < 300) scheduleNeonSave(); });
  if (req.method === 'OPTIONS') return send(res, 204, {});
  try {
    if (req.url === '/' || req.url.startsWith('/?') || req.url.startsWith('/index.html')) {
      res.writeHead(200,{'Content-Type':'text/html','Cache-Control':'no-store'});
      return res.end(fs.readFileSync(new URL('../web/index.html', import.meta.url),'utf8'));
    }

    if (req.url === '/.well-known/assetlinks.json') {
      res.writeHead(200,{'Content-Type':'application/json'});
      return res.end(JSON.stringify([{relation:['delegate_permission/common.handle_all_urls'],
       target:{namespace:'android_app',package_name:'com.sam.bbk',
       sha256_cert_fingerprints:['DC:5F:82:0D:D8:9A:DD:B4:24:B8:8C:D6:0A:7C:A3:8C:C0:58:16:A9:A6:A5:09:EC:7E:0D:21:AD:84:E2:E5:17']}}]));
    }
    const pdfM=req.url.match(/^\/p\/([A-Za-z0-9_-]+)$/);
    if (pdfM && req.method==='GET') {
      const row=db.prepare('SELECT filename,data FROM shared_pdfs WHERE id=?').get(pdfM[1]);
      if(!row){res.writeHead(404,{'Content-Type':'text/html'});return res.end('<h2>PDF link expired</h2><p>Ask the shop to send the invoice again.</p>')}
      const buf=Buffer.from(row.data,'base64');
      res.writeHead(200,{'Content-Type':'application/pdf','Content-Disposition':'inline; filename="'+row.filename+'"','Content-Length':buf.length});
      return res.end(buf);
    }
    if (req.url === '/official' || req.url === '/website' || req.url.startsWith('/official?') || req.url.startsWith('/website?')) {
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
      return res.end(fs.readFileSync(new URL('../web/official.html', import.meta.url),'utf8'));
    }
    if (req.url === '/terms') {
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
      return res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>BBK Terms</title><body style="font-family:system-ui;padding:20px;line-height:1.5">
      <h1>BBK Terms of Use</h1><p>BBK helps shops make bills, track stock, udhar, expenses and GST reports.</p>
      <p>You are responsible for checking bills, GST and tax filing with your CA. BBK reports are preparation help, not government filing.</p>
      <p>Keep your password, owner code and backup private. Do not share your account with unknown people.</p>
      <p>Free plan may have limits. Paid plans, if launched, will be shown clearly before payment.</p></body>`);
    }
    if (req.url === '/privacy') {
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
      return res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>BBK Privacy Policy</title><body style="font-family:system-ui;padding:20px;line-height:1.5">
      <h1>BBK Privacy Policy</h1><p>BBK stores business account, profile, items, bills, parties, expenses and settings to provide billing and bookkeeping.</p>
      <p>Camera is used only when you scan barcode or supplier invoice. Invoice photos are read on your device for stock matching.</p>
      <p>We do not sell your business data. Keep your password, owner code and backup file private.</p>
      <p>For account/data help, contact the BBK owner/support email shown in the app profile.</p></body>`);
    }
    if (req.url === '/android' || req.url === '/download') {
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
      return res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
      <link rel="manifest" href="/manifest.webmanifest"><title>Download BBK Android App</title>
      <body style="font-family:system-ui;padding:24px;line-height:1.5;background:#e9f1fd;text-align:center">
      <div style="background:#e11d2e;color:#fff;width:92px;height:92px;border-radius:24px;
      display:flex;align-items:center;justify-content:center;font-size:30px;font-weight:900;margin:20px auto">BBK</div>
      <h1>Download BBK Android App</h1>
      <p>GST billing, stock, udhar, AI scan invoice and owner profit lock.</p>
      <button id="dl" style="background:#e11d2e;color:#fff;border:0;padding:16px 24px;
      border-radius:14px;font-size:18px;font-weight:900;width:100%">⬇ Download / Install BBK</button>
      <p id="msg">Tap download. If Chrome does not show install, tap menu ⋮ → Install app.</p>
      <p><a href="/official">BBK Official Website</a> &nbsp; <a href="/">Open BBK</a></p>
      <script>
      let deferred=null;
      addEventListener('beforeinstallprompt',e=>{e.preventDefault();deferred=e});
      if('serviceWorker' in navigator)navigator.serviceWorker.register('/sw.js');
      document.getElementById('dl').onclick=async()=>{
        if(deferred){deferred.prompt();await deferred.userChoice;return}
        document.getElementById('msg').innerHTML=
        '<b>Install popup not ready.</b><br>1. Chrome menu ⋮ tap karo<br>2. Install app / Add to Home screen<br>3. Install tap karo<br>BBK icon home screen par aa jayega.';
        window.scrollTo({top:0,behavior:'smooth'});
      };
      </script></body>`);
    }
    if (req.url === '/manifest.webmanifest') {
      res.writeHead(200,{'Content-Type':'application/manifest+json'});
      return res.end(JSON.stringify({name:'BBK — Business Book Keeper',short_name:'BBK',
        start_url:'/',scope:'/',display:'standalone',orientation:'portrait',
        background_color:'#e9f1fd',theme_color:'#1450b4',
        icons:[{src:'/icon-192.png',sizes:'192x192',type:'image/png',purpose:'any maskable'},{src:'/icon-512.png',sizes:'512x512',type:'image/png',purpose:'any maskable'}]}));
    }
    if (req.url === '/icon.svg') {
      res.writeHead(200,{'Content-Type':'image/svg+xml','Cache-Control':'public,max-age=86400'});
      return res.end(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="110" fill="#c40f24"/><text x="256" y="325" text-anchor="middle" font-family="Arial,sans-serif" font-size="190" font-weight="900" fill="#fff">BBK</text></svg>`);
    }
    if (req.url === '/icon-192.png' || req.url === '/icon-512.png') {
      const data=req.url.includes('192')?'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':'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IBQBAAChCAAACEUAAEAoAgAAQhEAABCKAACAUAQAAIQiAAAgFAEAAKEIAAAIRQAAQCgCAABCEQAAEIoAAIBQBAAAhCIAACAUAQAAoQgAAAhFAABAKAIAAEIRAAAQigAAgFAEAACEIgAAIBQBAAChCAAACEUAAEAoAgAAQhEAABCKAACAUAQAAIQiAAAgFAEAAKEIAAAIRQAAQCgCAABCEQAAEIoAAIBQBAAAhCIAACAUAQAAoQgAAAhFAABAKAIAAEIRAAAQigAAgFAEAACEIgAAIBQBAAChCAAACEUAAEAoAgAAQhEAABCKAACAUAQAAIQiAAAgFAEAAKEIAAAIRQAAQCgCAABCEQAAEIoAAIBQBAAAhCIAACAUAQAAoQgAAAhFAABAKAIAAEIRAAAQigAAgFAEAACEIgAAIBQBAAChCAAACEUAAEAoAgAAQhEAABCKAACAUAQAAIQiAAAgFAEAAKEIAAAIRQAAQCgCAABCEQAAEIoAAIBQBAAAhCIAACAUAQAAoQgAAAhFAABAKAIAAEIRAAAQigAAgFAEAACEIgAAIBQBAAChCAAACEUAAEAoAgAAQhEAABCKAACAUAQAAIQiAAAgFAEAAKEIAAAIRQAAQCgCAABCEQAAEIoAAIBQBAAAhCIAACAUAQAAoQgAAAhFAABAKAIAAEIRAAAQigAAgFAEAACEIgAAIBQBAAChCAAACEUAAEAoAgAAQhEAABCKAACAUAQAAIQiAAAgFAEAAKEIAAAIRQAAQCgCAABCEQAAEIoAAIBQBAAAhCIAACAUAQAAoQgAAAhFAABAKAIAAEIRAAAQigAAgFAEAACEIgAAIBQBAAChCAAACEUAAEAoAgAAQhEAABCKAACAUAQAAIQiAAAgFAEAAKEIAAAIRQAAQCgCAABCEQAAEIoAAIBQBAAAhCIAACAUAQAAoQgAAAhFAABAKAIAAEIRAAAQigAAgFAEAACEIgAAIBQBAAChCAAACEUAAEAoAgAAQhEAABCKAACAUAQAAIQiAAAgFAEAAKEIAAAIRQAAQCgCAABCEQAAEIoAAIBQBAAAhCIAACAUAQAAoQgAAAhFAABAqP8HHzGTWQWFLAwAAAAASUVORK5CYII=';
      res.writeHead(200,{'Content-Type':'image/png','Cache-Control':'public,max-age=86400'});
      return res.end(Buffer.from(data,'base64'));
    }
    if (req.url === '/sw.js') {
      res.writeHead(200,{'Content-Type':'application/javascript','Cache-Control':'no-cache'});
      return res.end(`self.addEventListener('install',e=>{self.skipWaiting();e.waitUntil(caches.open('bbk-v4').then(c=>c.addAll(['/','/manifest.webmanifest','/icon-192.png','/icon-512.png'])))});self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!=='bbk-v4').map(k=>caches.delete(k)))).then(()=>clients.claim())));self.addEventListener('fetch',e=>{e.respondWith(fetch(e.request).catch(()=>caches.match(e.request)))});`);
    }
    if (req.url === '/health') return send(res, 200, {ok:true, app:'BBK', db: process.env.DATABASE_URL ? 'neon-backup' : 'sqlite-only', neonReady});
    if (req.url === '/auth/register' && req.method === 'POST') {
      const b = await body(req);
      if (!b.businessName || !b.name || !b.email || !b.password || b.password.length < 6)
        return send(res, 400, {error:'Business name, your name, email and password (6+ chars) required'});
      const phone=normalizePhone(b.phone||'');
      if (phone.length!==10) return send(res,400,{error:'Enter 10-digit business phone / WhatsApp number'});
      if (!String(b.address||'').trim()) return send(res,400,{error:'Enter business address'});
      if (!String(b.district||'').trim()) return send(res,400,{error:'Enter district'});
      if (!/^[1-9][0-9]{5}$/.test(String(b.pin_code||b.pinCode||'').trim()))
        return send(res,400,{error:'Enter 6-digit PIN code'});
      const gstin=String(b.gstin||'').trim().toUpperCase();
      if (gstin && !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin))
        return send(res,400,{error:'GSTIN looks wrong. Check 15-digit GSTIN or leave blank.'});
      const upi=String(b.upi_id||b.upiId||'').trim();
      if (upi && !/^[A-Za-z0-9._-]{2,}@[A-Za-z]{2,}$/.test(upi))
        return send(res,400,{error:'UPI ID looks wrong. Example: name@okhdfcbank or leave blank.'});
      const existing=db.prepare('SELECT id FROM users WHERE email=?').get(String(b.email).trim().toLowerCase());
      if (existing) return send(res,409,{error:'Account already exists. Tap Login tab and login with email/mobile + password.',code:'ACCOUNT_EXISTS'});
      const biz = db.prepare('INSERT INTO businesses(name,address,city,district,pin_code,landmark,phone,email,gstin,upi_id,state_code) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(String(b.businessName).trim(),String(b.address).trim(),String(b.city||'').trim()||null,String(b.district).trim(),String(b.pin_code||b.pinCode).trim(),String(b.landmark||'').trim()||null,phone,String(b.email).trim().toLowerCase(),
             gstin||null,upi||null,b.stateCode||(gstin?gstin.slice(0,2):'17'));
      const user = db.prepare('INSERT INTO users(business_id,name,email,phone,password_hash,role) VALUES(?,?,?,?,?,?)')
        .run(biz.lastInsertRowid, b.name, String(b.email).trim().toLowerCase(), phone, hash(b.password), 'owner');
      for (const [n,k] of [['Cash','cash'],['Bank','bank'],['Sales','income'],['Purchases','expense'],['Expenses','expense']])
        db.prepare('INSERT INTO accounts(business_id,name,kind) VALUES(?,?,?)').run(biz.lastInsertRowid,n,k);
      db.prepare('INSERT INTO audit_logs(business_id,user_id,action) VALUES(?,?,?)').run(biz.lastInsertRowid,user.lastInsertRowid,'register');
      return send(res, 201, {token: token({id:Number(user.lastInsertRowid),business_id:Number(biz.lastInsertRowid),role:'owner'})});
    }
    if (req.url === '/auth/login' && req.method === 'POST') {
      const b = await body(req);
      const identifier=String(b.identifier||b.email||b.phone||'').trim();
      if (!identifier || !b.password) return send(res,400,{error:'Enter email/mobile and password'});
      const u = findResetUser(identifier);
      if (!u) return send(res,401,{error:'Account not found. Check email/mobile, or tap New Account and register with same email to restore spare parts.',code:'ACCOUNT_NOT_FOUND'});
      if (!verify(b.password||'', u.password_hash)) return send(res, 401, {error:'Wrong password. Tap Show password and check, or use Forgot Password.'});
      return send(res, 200, {token: token(u), role: u.role});
    }

    
    
    
    if (req.url === '/auth/login-or-create' && req.method === 'POST') {
      const b=await body(req);const email=String(b.identifier||'').trim().toLowerCase();
      if(!email.includes('@')||!b.password||b.password.length<6)
        return send(res,400,{error:'Enter email and password (6+ characters)'});
      const existing=db.prepare('SELECT * FROM users WHERE email=?').get(email);
      if(existing){
        if(!verify(b.password,existing.password_hash))
          return send(res,401,{error:'Wrong password. Tap Show password and check.'});
        return send(res,200,{token:token(existing),role:existing.role,created:false});
      }
      db.exec('BEGIN');
      try{
        const biz=db.prepare("INSERT INTO businesses(name,email,state_code) VALUES('My Shop',?,'17')").run(email);
        const user=db.prepare('INSERT INTO users(business_id,name,email,password_hash,role) VALUES(?,?,?,?,?)')
         .run(biz.lastInsertRowid,'Owner',email,hash(b.password),'owner');
        for(const a of [['Cash','cash'],['Bank','bank'],['Sales','income'],['Purchases','expense'],['Expenses','expense']])
         db.prepare('INSERT INTO accounts(business_id,name,kind) VALUES(?,?,?)').run(biz.lastInsertRowid,a[0],a[1]);
        db.exec('COMMIT');
        const u=db.prepare('SELECT * FROM users WHERE id=?').get(user.lastInsertRowid);
        return send(res,200,{token:token(u),role:u.role,created:true});
      }catch(e){db.exec('ROLLBACK');return send(res,500,{error:e.message})}
    }
    if (req.url === '/auth/restore-session' && req.method === 'POST') {
      const b=await body(req);const backup=b.backup||{};const acct=backup.account||{};const bizx=backup.business||{};
      try{const [tbody,sig]=String(b.oldToken||'').split('.');
       if(crypto.createHmac('sha256',SECRET).update(tbody).digest('base64url')!==sig)
        return send(res,401,{error:'Session expired. Login once again.'});
      }catch{return send(res,401,{error:'Session expired. Login once again.'})}
      const email=String(acct.email||bizx.email||'').trim().toLowerCase();
      if(!email||!acct.password_hash)return send(res,400,{error:'Backup account missing'});
      const existing=db.prepare('SELECT * FROM users WHERE email=?').get(email);
      if(existing)return send(res,200,{token:token(existing),role:existing.role,restored:false});
      const phone=normalizePhone(acct.phone||bizx.phone||'');
      db.exec('BEGIN');
      try{
        const biz=db.prepare(`INSERT INTO businesses(name,address,city,district,pin_code,landmark,phone,phone2,description,logo,email,gstin,state_code,upi_id,allow_negative_stock,allow_credit_sale,invoice_prefix,invoice_next,invoice_style)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(bizx.name||'My Shop',bizx.address||null,bizx.city||null,bizx.district||null,bizx.pin_code||null,bizx.landmark||null,phone||null,bizx.phone2||null,bizx.description||null,bizx.logo||null,email,bizx.gstin||null,bizx.state_code||'17',bizx.upi_id||null,bizx.allow_negative_stock?1:0,bizx.allow_credit_sale===0?0:1,bizx.invoice_prefix||'INV-',bizx.invoice_next||1,bizx.invoice_style||null);
        const user=db.prepare('INSERT INTO users(business_id,name,email,phone,password_hash,role) VALUES(?,?,?,?,?,?)')
         .run(biz.lastInsertRowid,acct.name||bizx.name||'Owner',email,phone||null,acct.password_hash,acct.role||'owner');
        for(const a of [['Cash','cash'],['Bank','bank'],['Sales','income'],['Purchases','expense'],['Expenses','expense']])
         db.prepare('INSERT INTO accounts(business_id,name,kind) VALUES(?,?,?)').run(biz.lastInsertRowid,a[0],a[1]);
        db.exec('COMMIT');
        const u=db.prepare('SELECT * FROM users WHERE id=?').get(user.lastInsertRowid);
        return send(res,200,{token:token(u),role:u.role,restored:true});
      }catch(e){db.exec('ROLLBACK');return send(res,500,{error:e.message})}
    }
    if (req.url === '/auth/login-restore' && req.method === 'POST') {
      const b=await body(req);const identifier=String(b.identifier||'').trim();
      const backup=b.backup||{};const acct=backup.account||{};const bizx=backup.business||{};
      const email=String(acct.email||bizx.email||(identifier.includes('@')?identifier:'')).trim().toLowerCase();
      const phone=normalizePhone(acct.phone||bizx.phone||identifier);
      const idMatches=(identifier.includes('@')&&identifier.toLowerCase()===email)||
        (normalizePhone(identifier).length===10&&normalizePhone(identifier)===phone);
      if(!email||!idMatches||!b.password||b.password.length<6)
        return send(res,400,{error:'Phone backup does not match this email/mobile'});
      if(acct.password_hash && !verify(b.password,acct.password_hash))
        return send(res,401,{error:'Wrong password. Tap Show password and check.'});
      const existing=db.prepare('SELECT * FROM users WHERE email=?').get(email);
      if(existing){
        if(!verify(b.password,existing.password_hash))
          return send(res,401,{error:'Wrong password. Tap Show password and check.'});
        return send(res,200,{token:token(existing),role:existing.role,restored:false});
      }
      db.exec('BEGIN');
      try{
        const biz=db.prepare(`INSERT INTO businesses(name,address,city,district,pin_code,landmark,phone,email,gstin,state_code,upi_id,
          allow_negative_stock,allow_credit_sale,invoice_prefix,invoice_next,invoice_style)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(bizx.name||'My Shop',bizx.address||null,bizx.city||null,bizx.district||null,bizx.pin_code||null,bizx.landmark||null,phone||null,email,
          bizx.gstin||null,bizx.state_code||'17',bizx.upi_id||null,bizx.allow_negative_stock?1:0,
          bizx.allow_credit_sale===0?0:1,bizx.invoice_prefix||'INV-',bizx.invoice_next||1,bizx.invoice_style||null);
        const user=db.prepare('INSERT INTO users(business_id,name,email,phone,password_hash,role) VALUES(?,?,?,?,?,?)')
          .run(biz.lastInsertRowid,acct.name||bizx.name||'Owner',email,phone||null,
               acct.password_hash||hash(b.password),'owner');
        for(const [n,k] of [['Cash','cash'],['Bank','bank'],['Sales','income'],['Purchases','expense'],['Expenses','expense']])
          db.prepare('INSERT INTO accounts(business_id,name,kind) VALUES(?,?,?)').run(biz.lastInsertRowid,n,k);
        db.prepare('INSERT INTO audit_logs(business_id,user_id,action) VALUES(?,?,?)')
          .run(biz.lastInsertRowid,user.lastInsertRowid,'login_restore_account');
        db.exec('COMMIT');
        return send(res,200,{token:token({id:Number(user.lastInsertRowid),business_id:Number(biz.lastInsertRowid),role:'owner'}),
          role:'owner',restored:true,message:'Account restored. Login successful ✅'});
      }catch(e){db.exec('ROLLBACK');throw e}
    }
    if (req.url === '/auth/otp-status' && req.method === 'GET') {
      return send(res,200,{
        emailConfigured:!!(process.env.RESEND_API_KEY||(process.env.SENDGRID_API_KEY&&process.env.OTP_FROM_EMAIL)),
        smsConfigured:!!((process.env.MSG91_AUTH_KEY&&process.env.MSG91_TEMPLATE_ID)||
          (process.env.TWILIO_ACCOUNT_SID&&process.env.TWILIO_AUTH_TOKEN&&process.env.TWILIO_FROM_NUMBER))
      });
    }
    if (req.url === '/auth/forgot-password' && req.method === 'POST') {
      const b=await body(req);
      const identifier=String(b.identifier||'').trim();
      const channel=b.channel==='phone'||(!identifier.includes('@')&&normalizePhone(identifier).length===10)?'phone':'email';
      const user=findResetUser(identifier);
      // Generic response prevents account discovery.
      if (!user) return send(res,200,{ok:true,channel,message:'If this account exists, an OTP will be sent.'});
      const recent=db.prepare('SELECT COUNT(*) c FROM password_resets WHERE user_id=? AND created_at>?')
        .get(user.id,Date.now()-60*60*1000).c;
      if (recent>=3) return send(res,429,{error:'Too many OTP requests. Try again after 1 hour.'});
      const otp=String(crypto.randomInt(100000,1000000));
      db.prepare('DELETE FROM password_resets WHERE user_id=? AND channel=? AND used_at IS NULL').run(user.id,channel);
      db.prepare(`INSERT INTO password_resets(user_id,channel,destination,otp_hash,expires_at,attempts,created_at)
        VALUES(?,?,?,?,?,0,?)`).run(user.id,channel,channel==='email'?user.email:normalizePhone(user.phone||user.business_phone),
        otpHash(user.id,otp),Date.now()+10*60*1000,Date.now());
      let delivery;
      try {
        delivery=channel==='email'?await sendOtpEmail(user.email,otp)
          :await sendOtpSms(user.phone||user.business_phone,otp);
      } catch(e) {
        return send(res,502,{error:'OTP could not be sent. Check email/SMS provider setup.'});
      }
      const out={ok:true,channel,deliveryConfigured:delivery.configured,
        message:delivery.configured?`OTP sent to your ${channel}. It expires in 10 minutes.`
          :`OTP service is not connected yet. Add ${channel==='email'?'email':'SMS'} provider keys in Render environment.`};
      if (!delivery.configured && process.env.OTP_TEST_MODE==='1') out.devOtp=otp;
      return send(res,200,out);
    }
    if (req.url === '/auth/reset-password' && req.method === 'POST') {
      const b=await body(req);
      if (!b.newPassword || b.newPassword.length<6)
        return send(res,400,{error:'New password must be at least 6 characters'});
      const user=findResetUser(b.identifier);
      if (!user) return send(res,400,{error:'Invalid OTP or account'});
      const reset=db.prepare(`SELECT * FROM password_resets WHERE user_id=? AND used_at IS NULL
        ORDER BY id DESC LIMIT 1`).get(user.id);
      if (!reset || reset.expires_at<Date.now())
        return send(res,400,{error:'OTP expired. Request a new OTP.'});
      if (reset.attempts>=5)
        return send(res,429,{error:'Too many wrong OTP attempts. Request a new OTP.'});
      const given=otpHash(user.id,String(b.otp||'').trim());
      const ok=crypto.timingSafeEqual(Buffer.from(given),Buffer.from(reset.otp_hash));
      if (!ok) {
        db.prepare('UPDATE password_resets SET attempts=attempts+1 WHERE id=?').run(reset.id);
        return send(res,400,{error:'Wrong OTP. Check and try again.'});
      }
      db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hash(b.newPassword),user.id);
      db.prepare('UPDATE password_resets SET used_at=? WHERE id=?').run(Date.now(),reset.id);
      db.prepare('INSERT INTO audit_logs(business_id,user_id,action) VALUES(?,?,?)')
        .run(user.business_id,user.id,'password_reset_otp');
      return send(res,200,{ok:true,message:'Password reset successful. Login with your new password.'});
    }

    if (req.url === '/auth/reset-with-recovery' && req.method === 'POST') {
      const b=await body(req);
      if (!b.newPassword || b.newPassword.length<6)
        return send(res,400,{error:'New password must be at least 6 characters'});
      const user=findResetUser(b.identifier);
      if (!user || !user.recovery_code_hash)
        return send(res,400,{error:'Recovery code not set for this account. Use email/mobile OTP or login and generate a recovery code.'});
      if ((user.recovery_attempts||0)>=5)
        return send(res,429,{error:'Too many wrong recovery code attempts. Use OTP or login and generate a new recovery code.'});
      const given=recoveryHash(user.id,b.recoveryCode);
      const ok=crypto.timingSafeEqual(Buffer.from(given),Buffer.from(user.recovery_code_hash));
      if (!ok) {
        db.prepare('UPDATE users SET recovery_attempts=COALESCE(recovery_attempts,0)+1 WHERE id=?').run(user.id);
        return send(res,400,{error:'Wrong recovery code. Check and try again.'});
      }
      db.prepare('UPDATE users SET password_hash=?,recovery_code_hash=NULL,recovery_attempts=0 WHERE id=?')
        .run(hash(b.newPassword),user.id);
      db.prepare('INSERT INTO audit_logs(business_id,user_id,action) VALUES(?,?,?)')
        .run(user.business_id,user.id,'password_reset_recovery_code');
      return send(res,200,{ok:true,message:'Password reset successful. Recovery code used. Login and generate a new recovery code.'});
    }
    const u = auth(req); if (!u) return send(res, 401, {error:'Login required'});
    // Render free disk can reset on redeploy. A signed old token must not pass
    // when its user/business no longer exists (that caused FK errors on save).
    const account = db.prepare(`SELECT users.id FROM users JOIN businesses ON businesses.id=users.business_id
      WHERE users.id=? AND users.business_id=?`).get(u.id,u.biz);
    if (!account) return send(res, 401, {error:'Server updated and old login expired. Please register/login again.',code:'SESSION_RESET'});
    if (req.url === '/business' && req.method === 'GET')
      return send(res, 200, db.prepare('SELECT * FROM businesses WHERE id=?').get(u.biz));

    if (req.url === '/auth/recovery-code' && req.method === 'POST') {
      if (u.role !== 'owner') return send(res,403,{error:'Owner only'});
      const alphabet='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      let raw='';for(let i=0;i<12;i++)raw+=alphabet[crypto.randomInt(alphabet.length)];
      const code=raw.slice(0,4)+'-'+raw.slice(4,8)+'-'+raw.slice(8,12);
      db.prepare('UPDATE users SET recovery_code_hash=?,recovery_attempts=0 WHERE id=?')
        .run(recoveryHash(u.id,code),u.id);
      db.prepare('INSERT INTO audit_logs(business_id,user_id,action) VALUES(?,?,?)')
        .run(u.biz,u.id,'recovery_code_generated');
      return send(res,200,{ok:true,recoveryCode:code,
        message:'Save this recovery code safely. It works one time if you forget password.'});
    }
    if (req.url === '/business' && req.method === 'PUT') {
      if (u.role !== 'owner') return send(res, 403, {error:'Owner only'});
      const b = await body(req);
      const phone=normalizePhone(b.phone||'');
      if(!String(b.name||'').trim()) return send(res,400,{error:'Enter business name'});
      if(phone.length!==10) return send(res,400,{error:'Enter 10-digit phone / WhatsApp number'});
      if(!String(b.address||'').trim()) return send(res,400,{error:'Enter business address'});
      if(!String(b.district||'').trim()) return send(res,400,{error:'Enter district'});
      if(!/^[1-9][0-9]{5}$/.test(String(b.pin_code||'').trim())) return send(res,400,{error:'Enter 6-digit PIN code'});
      const gstin=String(b.gstin||'').trim().toUpperCase();
      if(gstin && !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin))
        return send(res,400,{error:'GSTIN looks wrong. Check 15-digit GSTIN or leave blank.'});
      const upi=String(b.upi_id||'').trim();
      if(upi && !/^[A-Za-z0-9._-]{2,}@[A-Za-z]{2,}$/.test(upi))
        return send(res,400,{error:'UPI ID looks wrong. Example: name@okhdfcbank or leave blank.'});
      db.prepare(`UPDATE businesses SET name=?,address=?,city=?,district=?,pin_code=?,landmark=?,phone=?,email=?,gstin=?,state_code=?,upi_id=?,
        allow_negative_stock=?,allow_credit_sale=?,invoice_prefix=?,invoice_style=?,phone2=?,description=?,logo=? WHERE id=?`)
        .run(String(b.name).trim(),String(b.address).trim(),String(b.city||'').trim()||null,String(b.district).trim(),String(b.pin_code).trim(),String(b.landmark||'').trim()||null,phone,b.email||null,gstin||null,b.state_code||(gstin?gstin.slice(0,2):'17'),upi||null,
             b.allow_negative_stock?1:0,b.allow_credit_sale?1:0,b.invoice_prefix||'INV-',b.invoice_style?JSON.stringify(b.invoice_style):null,normalizePhone(b.phone2||'')||null,String(b.description||'').trim()||null,b.logo||null,u.biz);
      db.prepare('UPDATE users SET phone=? WHERE id=?').run(phone,u.id);
      return send(res, 200, db.prepare('SELECT * FROM businesses WHERE id=?').get(u.biz));
    }
    if (req.url === '/products' && req.method === 'GET') {
      const rows = db.prepare(`SELECT p.*, COALESCE((SELECT SUM(qty) FROM stock_movements WHERE product_id=p.id),0)+p.opening_stock AS stock
        FROM products p WHERE p.business_id=? ORDER BY p.name`).all(u.biz);
      return send(res, 200, rows);
    }
    if (req.url === '/products' && req.method === 'POST') {
      const b = await body(req);
      if (!b.name || !String(b.name).trim()) return send(res, 400, {error:'Item name required'});
      if ([b.sale_price_paise,b.purchase_price_paise,b.mrp_paise].some(v=>Number(v||0)<0))
        return send(res, 400, {error:'Item price cannot be less than ₹0. Check price.'});
      if ([b.opening_stock,b.min_stock].some(v=>Number(v||0)<0))
        return send(res, 400, {error:'Stock cannot be less than 0. Check stock.'});
      if (Number(b.gst_rate||0)<0 || Number(b.gst_rate||0)>100)
        return send(res, 400, {error:'GST % must be between 0 and 100. Check GST.'});
      const r = db.prepare(`INSERT INTO products(business_id,name,sku,barcode,hsn,gst_rate,purchase_price_paise,
        sale_price_paise,mrp_paise,opening_stock,min_stock,unit,avg_cost_paise) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(u.biz,b.name,b.sku||null,b.barcode||null,b.hsn||null,b.gst_rate||0,b.purchase_price_paise||0,
             b.sale_price_paise||0,b.mrp_paise||0,b.opening_stock||0,b.min_stock||0,b.unit||'pcs',b.purchase_price_paise||0);
      return send(res, 201, {id:Number(r.lastInsertRowid)});
    }
    const pm = req.url.match(/^\/products\/(\d+)(\/adjust)?$/);
    if (pm && req.method === 'PUT' && !pm[2]) {
      const b = await body(req);
      if (!b.name || !String(b.name).trim()) return send(res, 400, {error:'Item name required'});
      if ([b.sale_price_paise,b.purchase_price_paise,b.mrp_paise].some(v=>Number(v||0)<0))
        return send(res, 400, {error:'Item price cannot be less than ₹0. Check price.'});
      if (Number(b.min_stock||0)<0)
        return send(res, 400, {error:'Stock cannot be less than 0. Check stock.'});
      if (Number(b.gst_rate||0)<0 || Number(b.gst_rate||0)>100)
        return send(res, 400, {error:'GST % must be between 0 and 100. Check GST.'});
      db.prepare(`UPDATE products SET name=?,sku=?,barcode=?,hsn=?,gst_rate=?,purchase_price_paise=?,sale_price_paise=?,mrp_paise=?,min_stock=?,unit=? WHERE id=? AND business_id=?`)
        .run(b.name,b.sku||null,b.barcode||null,b.hsn||null,b.gst_rate||0,b.purchase_price_paise||0,b.sale_price_paise||0,b.mrp_paise||0,b.min_stock||0,b.unit||'pcs',pm[1],u.biz);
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
      const stock = db.prepare(`SELECT p.id,p.name,p.min_stock,p.avg_cost_paise,p.purchase_price_paise,p.sale_price_paise,
        COALESCE((SELECT SUM(qty) FROM stock_movements WHERE product_id=p.id),0)+p.opening_stock AS stock
        FROM products p WHERE p.business_id=?`).all(u.biz);
      return send(res, 200, {
        todaySalesPaise: one("SELECT COALESCE(SUM(total_paise),0) FROM invoices WHERE business_id=? AND doc_type='sale' AND date=? AND status!='cancelled'",u.biz,today),
        todayPurchasesPaise: one("SELECT COALESCE(SUM(total_paise),0) FROM invoices WHERE business_id=? AND doc_type='purchase' AND date=? AND status!='cancelled'",u.biz,today),
        todayExpensesPaise: one("SELECT COALESCE(SUM(amount_paise),0) FROM expenses WHERE business_id=? AND date=?",u.biz,today),
        monthSalesPaise: one("SELECT COALESCE(SUM(total_paise),0) FROM invoices WHERE business_id=? AND doc_type='sale' AND substr(date,1,7)=? AND status!='cancelled'",u.biz,month),
        monthExpensesPaise: one("SELECT COALESCE(SUM(amount_paise),0) FROM expenses WHERE business_id=? AND substr(date,1,7)=?",u.biz,month),
        monthPurchasesPaise: one("SELECT COALESCE(SUM(total_paise),0) FROM invoices WHERE business_id=? AND doc_type='purchase' AND substr(date,1,7)=? AND status!='cancelled'",u.biz,month),
        cashInPaise: one("SELECT COALESCE(SUM(p.amount_paise),0) FROM payments p LEFT JOIN invoices i ON i.id=p.invoice_id WHERE p.business_id=? AND p.direction='in' AND COALESCE(i.status,'open')!='cancelled'",u.biz),
        cashOutPaise: one("SELECT COALESCE(SUM(p.amount_paise),0) FROM payments p LEFT JOIN invoices i ON i.id=p.invoice_id WHERE p.business_id=? AND p.direction='out' AND COALESCE(i.status,'open')!='cancelled'",u.biz)
          + one("SELECT COALESCE(SUM(amount_paise),0) FROM expenses WHERE business_id=?",u.biz),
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
      const paid = Math.round(b.paid_paise || 0);
      if (total < 0) return send(res, 400, {error:'Bill total cannot be less than ₹0. Check discount.'});
      if (paid < 0) return send(res, 400, {error:'Paid amount cannot be less than ₹0'});
      if (paid > total) return send(res, 400, {error:'Too much paid. Bill total is only ₹' + (total/100) + '. Enter ₹' + (total/100) + ' or less.'});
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
          if (l.product_id && type==='purchase') {
            const prod = db.prepare('SELECT opening_stock,avg_cost_paise FROM products WHERE id=? AND business_id=?').get(l.product_id,u.biz);
            const mv = db.prepare('SELECT COALESCE(SUM(qty),0) s FROM stock_movements WHERE product_id=?').get(l.product_id).s;
            const before = Math.max(0,(prod?.opening_stock||0)+mv);
            const avg = before+l.qty>0 ? Math.round(((before*(prod?.avg_cost_paise||0))+(l.qty*l.rate_paise))/(before+l.qty)) : l.rate_paise;
            db.prepare('UPDATE products SET purchase_price_paise=?,avg_cost_paise=? WHERE id=? AND business_id=?').run(l.rate_paise,avg,l.product_id,u.biz);
          }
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
    if (im && req.method === 'PUT' && !im[2]) {
      const b = await body(req);
      const old = db.prepare('SELECT * FROM invoices WHERE id=? AND business_id=?').get(im[1],u.biz);
      if (!old) return send(res, 404, {error:'Invoice not found'});
      if (old.status === 'cancelled') return send(res, 400, {error:'Cancelled invoice cannot be edited'});
      if (!Array.isArray(b.items) || !b.items.length) return send(res, 400, {error:'At least one item required'});
      const biz = db.prepare('SELECT * FROM businesses WHERE id=?').get(u.biz);
      const type = b.doc_type || old.doc_type;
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
      const paid = Math.round(b.paid_paise || 0);
      if (total < 0) return send(res, 400, {error:'Bill total cannot be less than ₹0. Check discount.'});
      if (paid < 0) return send(res, 400, {error:'Paid amount cannot be less than ₹0'});
      if (paid > total) return send(res, 400, {error:'Too much paid. Bill total is only ₹' + (total/100) + '. Enter ₹' + (total/100) + ' or less.'});
      if (type === 'sale' && paid < total && !biz.allow_credit_sale)
        return send(res, 400, {error:'Credit sale is off in business settings'});
      // Stock available after reversing this invoice's old movements.
      if (type === 'sale' && !biz.allow_negative_stock) {
        const wanted = new Map();
        for (const l of lines) if (l.product_id) wanted.set(l.product_id,(wanted.get(l.product_id)||0)+l.qty);
        for (const [productId,qty] of wanted) {
          const p = db.prepare('SELECT opening_stock,name FROM products WHERE id=? AND business_id=?').get(productId,u.biz);
          if (!p) return send(res, 400, {error:'Item not found in this business'});
          const mv = db.prepare('SELECT COALESCE(SUM(qty),0) s FROM stock_movements WHERE product_id=?').get(productId).s;
          const oldMove = db.prepare("SELECT COALESCE(SUM(qty),0) s FROM stock_movements WHERE business_id=? AND ref_type='invoice' AND ref_id=? AND product_id=?").get(u.biz,im[1],productId).s;
          if ((p.opening_stock||0) + mv - oldMove < qty)
            return send(res, 400, {error:'Not enough stock for ' + p.name});
        }
      }
      db.exec('BEGIN');
      try {
        const moves = db.prepare("SELECT * FROM stock_movements WHERE business_id=? AND ref_type='invoice' AND ref_id=?").all(u.biz,im[1]);
        // Net old movement per product, then reverse it once.
        const net = new Map();
        for (const m of moves) net.set(m.product_id,(net.get(m.product_id)||0)+m.qty);
        for (const [productId,qty] of net) if (qty)
          db.prepare('INSERT INTO stock_movements(business_id,product_id,qty,rate_paise,kind,ref_type,ref_id,note) VALUES(?,?,?,?,?,?,?,?)')
            .run(u.biz,productId,-qty,0,'edit_reversal','invoice',im[1],'Invoice edited');
        db.prepare('DELETE FROM invoice_items WHERE invoice_id=?').run(im[1]);
        db.prepare('DELETE FROM payments WHERE business_id=? AND invoice_id=?').run(u.biz,im[1]);
        db.prepare(`UPDATE invoices SET party_id=?,doc_type=?,date=?,place_of_supply=?,is_gst=?,subtotal_paise=?,
          discount_paise=?,taxable_paise=?,cgst_paise=?,sgst_paise=?,igst_paise=?,total_paise=?,paid_paise=?,status=?,terms=?
          WHERE id=? AND business_id=?`)
          .run(b.party_id||null,type,b.date||old.date,b.place_of_supply||biz.state_code,b.is_gst===false?0:1,
               subtotal,discount,subtotal-discount,cgst,sgst,igst,total,paid,
               paid>=total?'paid':paid>0?'partial':'open',b.terms||old.terms||null,im[1],u.biz);
        for (const l of lines) {
          db.prepare(`INSERT INTO invoice_items(invoice_id,product_id,description,hsn,qty,rate_paise,discount_paise,
            gst_rate,taxable_paise,cgst_paise,sgst_paise,igst_paise,amount_paise) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(im[1],l.product_id||null,l.description,l.hsn||null,l.qty,l.rate_paise,l.discount_paise||0,
                 l.gst_rate||0,l.taxable,l.cgst,l.sgst,l.igst,l.amount);
          if (l.product_id && (type==='sale'||type==='purchase'||type==='sale_return'||type==='purchase_return')) {
            const dir = (type==='sale'||type==='purchase_return') ? -1 : 1;
            db.prepare('INSERT INTO stock_movements(business_id,product_id,qty,rate_paise,kind,ref_type,ref_id,note) VALUES(?,?,?,?,?,?,?,?)')
              .run(u.biz,l.product_id,dir*l.qty,l.rate_paise,type,'invoice',im[1],'Invoice edited');
          }
        }
        if (paid > 0) db.prepare('INSERT INTO payments(business_id,invoice_id,party_id,direction,amount_paise,method,date) VALUES(?,?,?,?,?,?,?)')
          .run(u.biz,im[1],b.party_id||null,type==='purchase'?'out':'in',paid,b.method||'Cash',b.date||old.date);
        db.prepare('INSERT INTO audit_logs(business_id,user_id,action,ref_type,ref_id) VALUES(?,?,?,?,?)')
          .run(u.biz,u.id,'invoice_edit','invoice',im[1]);
        db.exec('COMMIT');
        const inv = db.prepare('SELECT * FROM invoices WHERE id=?').get(im[1]);
        inv.items = db.prepare('SELECT * FROM invoice_items WHERE invoice_id=?').all(im[1]);
        return send(res, 200, inv);
      } catch(e) { db.exec('ROLLBACK'); throw e; }
    }
    if (im && req.method === 'POST' && im[2] === '/pay') {
      const b = await body(req);
      const inv = db.prepare('SELECT * FROM invoices WHERE id=? AND business_id=?').get(im[1],u.biz);
      if (!inv) return send(res, 404, {error:'Invoice not found'});
      if (inv.status === 'cancelled') return send(res, 400, {error:'This bill is cancelled. Payment not taken.'});
      const amount = Math.round(+b.amount_paise || 0);
      const balance = inv.total_paise - inv.paid_paise;
      if (amount <= 0) return send(res, 400, {error:'Enter payment amount more than ₹0'});
      if (balance <= 0) return send(res, 400, {error:'This bill is already fully paid ✅'});
      if (amount > balance) return send(res, 400, {error:'Too much. Left to pay is only ₹' + (balance/100) + '. Enter ₹' + (balance/100) + ' or less.'});
      const paid = inv.paid_paise + amount;
      db.prepare('INSERT INTO payments(business_id,invoice_id,party_id,direction,amount_paise,method,date) VALUES(?,?,?,?,?,?,?)')
        .run(u.biz,im[1],inv.party_id,inv.doc_type==='purchase'?'out':'in',amount,b.method||'Cash',new Date().toISOString().slice(0,10));
      db.prepare('UPDATE invoices SET paid_paise=?,status=? WHERE id=?')
        .run(paid,paid>=inv.total_paise?'paid':'partial',im[1]);
      return send(res, 200, db.prepare('SELECT * FROM invoices WHERE id=?').get(im[1]));
    }
    if (im && req.method === 'POST' && im[2] === '/cancel') {
      const inv = db.prepare('SELECT * FROM invoices WHERE id=? AND business_id=?').get(im[1],u.biz);
      if (!inv) return send(res, 404, {error:'Invoice not found'});
      if (inv.status === 'cancelled') return send(res, 200, {ok:true,alreadyCancelled:true});
      db.exec('BEGIN');
      try {
        const moves = db.prepare("SELECT * FROM stock_movements WHERE business_id=? AND ref_type='invoice' AND ref_id=?").all(u.biz,im[1]);
        for (const m of moves) db.prepare('INSERT INTO stock_movements(business_id,product_id,qty,rate_paise,kind,ref_type,ref_id,note) VALUES(?,?,?,?,?,?,?,?)')
          .run(u.biz,m.product_id,-m.qty,m.rate_paise,'cancel_reversal','invoice',im[1],'Invoice cancelled');
        db.prepare("UPDATE invoices SET status='cancelled' WHERE id=? AND business_id=?").run(im[1],u.biz);
        db.prepare('INSERT INTO audit_logs(business_id,user_id,action,ref_type,ref_id) VALUES(?,?,?,?,?)')
          .run(u.biz,u.id,'invoice_cancel','invoice',im[1]);
        db.exec('COMMIT');
      } catch(e) { db.exec('ROLLBACK'); throw e; }
      return send(res, 200, {ok:true});
    }
    if (req.url === '/expenses' && req.method === 'GET')
      return send(res, 200, db.prepare('SELECT * FROM expenses WHERE business_id=? ORDER BY date DESC,id DESC LIMIT 100').all(u.biz));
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

    if (req.url === '/reminders/settings' && req.method === 'GET') {
      const biz=db.prepare('SELECT reminder_settings FROM businesses WHERE id=?').get(u.biz);
      let settings={enabled:true,everyDays:1,minDueRupees:1,
        template:'Namaste {name}, your credit balance with {shop} is {amount} ({amountWords}). Please pay when possible. Thank you!'};
      try{settings={...settings,...JSON.parse(biz?.reminder_settings||'{}')}}catch{}
      return send(res,200,{settings,provider:reminderProvider(),
        dueCount:creditCustomers(u.biz,(settings.minDueRupees||0)*100).length});
    }
    if (req.url === '/reminders/settings' && req.method === 'PUT') {
      if(u.role!=='owner')return send(res,403,{error:'Owner only'});
      const b=await body(req);
      const settings={enabled:!!b.enabled,everyDays:Math.min(30,Math.max(1,+b.everyDays||1)),
        minDueRupees:Math.max(0,+b.minDueRupees||0),
        template:String(b.template||'').slice(0,500)||'Namaste {name}, your credit balance with {shop} is {amount}. Please pay when possible. Thank you!',
        lastAutoAt:b.lastAutoAt||null};
      db.prepare('UPDATE businesses SET reminder_settings=? WHERE id=?').run(JSON.stringify(settings),u.biz);
      return send(res,200,{settings,provider:reminderProvider()});
    }
    if (req.url === '/reminders/send-credit' && req.method === 'POST') {
      const biz=db.prepare('SELECT * FROM businesses WHERE id=?').get(u.biz);
      let settings={enabled:true,everyDays:1,minDueRupees:1,
        template:'Namaste {name}, your credit balance with {shop} is {amount} ({amountWords}). Please pay when possible. Thank you!'};
      try{settings={...settings,...JSON.parse(biz?.reminder_settings||'{}')}}catch{}
      const due=creditCustomers(u.biz,(settings.minDueRupees||0)*100);
      const results=[];
      for(const party of due){
        const amount='Rs.'+(party.receivable_paise/100).toFixed(2);
        const text=settings.template.replaceAll('{name}',party.name)
          .replaceAll('{shop}',biz.name).replaceAll('{amount}',amount).replaceAll('{amountWords}',amountWordsServer(party.receivable_paise/100));
        const phone='91'+normalizePhone(party.phone);
        let status='queued',provider=reminderProvider();
        if(provider){try{await sendCreditMessage(party.phone,text);status='sent'}
          catch{status='failed'}}
        db.prepare('INSERT INTO reminder_logs(business_id,party_id,channel,status,amount_paise,created_at) VALUES(?,?,?,?,?,?)')
          .run(u.biz,party.id,provider||'WhatsApp link',status,party.receivable_paise,Date.now());
        results.push({partyId:party.id,name:party.name,phone:party.phone,
          amountPaise:party.receivable_paise,amountWords:amountWordsServer(party.receivable_paise/100),status,text,
          whatsappUrl:'https://wa.me/'+phone+'?text='+encodeURIComponent(text)});
      }
      settings.lastAutoAt=Date.now();
      db.prepare('UPDATE businesses SET reminder_settings=? WHERE id=?').run(JSON.stringify(settings),u.biz);
      return send(res,200,{provider:reminderProvider(),sent:results.filter(r=>r.status==='sent').length,
        queued:results.filter(r=>r.status==='queued').length,failed:results.filter(r=>r.status==='failed').length,results});
    }

    if(req.url==='/cash-bank'&&req.method==='GET'){
      const one=(sql,...a)=>Object.values(db.prepare(sql).get(...a))[0]||0;
      const cashIn=one(`SELECT COALESCE(SUM(p.amount_paise),0) FROM payments p JOIN invoices i ON i.id=p.invoice_id
        WHERE p.business_id=? AND p.direction='in' AND i.status!='cancelled'`,u.biz);
      const cashOut=one(`SELECT COALESCE(SUM(p.amount_paise),0) FROM payments p JOIN invoices i ON i.id=p.invoice_id
        WHERE p.business_id=? AND p.direction='out' AND i.status!='cancelled'`,u.biz)
        +one('SELECT COALESCE(SUM(amount_paise),0) FROM expenses WHERE business_id=?',u.biz);
      return send(res,200,{cashInPaise:cashIn,cashOutPaise:cashOut,cashInHandPaise:cashIn-cashOut,
        bankAccounts:db.prepare('SELECT * FROM bank_accounts WHERE business_id=? ORDER BY id').all(u.biz),
        cheques:db.prepare('SELECT * FROM cheques WHERE business_id=? ORDER BY due_date,id').all(u.biz)});
    }
    if(req.url==='/bank-accounts'&&req.method==='POST'){
      const b=await body(req);if(!b.name)return send(res,400,{error:'Bank name required'});
      const r=db.prepare('INSERT INTO bank_accounts(business_id,name,account_no,opening_balance_paise,created_at) VALUES(?,?,?,?,?)')
        .run(u.biz,b.name,b.account_no||null,b.opening_balance_paise||0,Date.now());
      return send(res,201,{id:Number(r.lastInsertRowid)});
    }
    if(req.url==='/cheques'&&req.method==='POST'){
      const b=await body(req);if(!b.cheque_no||!b.amount_paise)return send(res,400,{error:'Cheque number and amount required'});
      const r=db.prepare('INSERT INTO cheques(business_id,party_name,cheque_no,amount_paise,due_date,status,created_at) VALUES(?,?,?,?,?,?,?)')
        .run(u.biz,b.party_name||null,b.cheque_no,b.amount_paise,b.due_date||null,'pending',Date.now());
      return send(res,201,{id:Number(r.lastInsertRowid)});
    }
    const chequeM=req.url.match(/^\/cheques\/(\d+)$/);
    if(chequeM&&req.method==='PUT'){const b=await body(req);
      db.prepare('UPDATE cheques SET status=? WHERE id=? AND business_id=?')
        .run(['pending','cleared','bounced'].includes(b.status)?b.status:'pending',chequeM[1],u.biz);
      return send(res,200,{ok:true});
    }
    if (req.url === '/parties' && req.method === 'GET') {
      const rows=db.prepare(`SELECT p.*,
        COALESCE((SELECT SUM(total_paise-paid_paise) FROM invoices WHERE party_id=p.id AND doc_type='sale' AND status IN ('open','partial')),0)+CASE WHEN p.kind IN ('customer','both') THEN p.opening_balance_paise ELSE 0 END receivable_paise,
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
    if (req.url === '/reports/summary') {
      const one=(sql,...a)=>Object.values(db.prepare(sql).get(...a))[0]||0;
      return send(res,200,{
        salesPaise:one("SELECT COALESCE(SUM(total_paise),0) FROM invoices WHERE business_id=? AND doc_type='sale' AND status!='cancelled'",u.biz),
        purchasesPaise:one("SELECT COALESCE(SUM(total_paise),0) FROM invoices WHERE business_id=? AND doc_type='purchase' AND status!='cancelled'",u.biz),
        expensesPaise:one("SELECT COALESCE(SUM(amount_paise),0) FROM expenses WHERE business_id=?",u.biz)});
    }
    if (req.url === '/share-pdf' && req.method === 'POST') {
      const b=await body(req);
      if(!b.data||String(b.data).length>8000000)return send(res,400,{error:'PDF too large'});
      const id=crypto.randomBytes(9).toString('base64url');
      db.prepare('INSERT INTO shared_pdfs(id,business_id,filename,data,created_at) VALUES(?,?,?,?,?)')
        .run(id,u.biz,String(b.filename||'invoice.pdf').replace(/[^A-Za-z0-9._-]/g,'_'),String(b.data),Date.now());
      return send(res,200,{ok:true,url:'/p/'+id});
    }
    if (req.url === '/backup' && req.method === 'GET') {
      const tables=['parties','products','invoices','payments','expenses','stock_movements'];
      const out={exportedAt:new Date().toISOString(),businessId:u.biz};
      out.business=db.prepare('SELECT * FROM businesses WHERE id=?').get(u.biz);
      out.account=db.prepare('SELECT name,email,phone,role FROM users WHERE id=?').get(u.id);
      out.invoice_items=db.prepare(`SELECT ii.* FROM invoice_items ii JOIN invoices i ON i.id=ii.invoice_id WHERE i.business_id=?`).all(u.biz);
      for(const t of tables){ try{ out[t]=db.prepare(`SELECT * FROM ${t} WHERE business_id=?`).all(u.biz)
        .map(r=>{const c={...r}; delete c.password_hash; return c;}); }catch{ out[t]=[]; } }
      return send(res,200,out);
    }
    if (req.url === '/restore' && req.method === 'POST') {
      if (u.role !== 'owner') return send(res, 403, {error:'Owner only'});
      const b = await body(req);
      const existing = db.prepare('SELECT (SELECT COUNT(*) FROM products WHERE business_id=?) AS products,(SELECT COUNT(*) FROM invoices WHERE business_id=?) AS invoices').get(u.biz,u.biz);
      if (existing.products || existing.invoices)
        return send(res, 409, {error:'Restore is only for an empty business account.'});
      const partyMap=new Map(), productMap=new Map(), invoiceMap=new Map();
      db.exec('BEGIN');
      try {
        if (b.business) {
          const x=b.business;
          db.prepare(`UPDATE businesses SET name=?,address=?,city=?,district=?,pin_code=?,landmark=?,phone=?,email=?,gstin=?,state_code=?,upi_id=?,
            allow_negative_stock=?,allow_credit_sale=?,invoice_prefix=?,invoice_next=?,invoice_style=? WHERE id=?`)
            .run(x.name||'My Shop',x.address||null,x.city||null,x.district||null,x.pin_code||null,x.landmark||null,x.phone||null,x.email||null,x.gstin||null,x.state_code||'17',x.upi_id||null,
                 x.allow_negative_stock?1:0,x.allow_credit_sale===0?0:1,x.invoice_prefix||'INV-',x.invoice_next||1,
                 x.invoice_style||null,u.biz);
        }
        for (const x of b.parties||[]) {
          const r=db.prepare(`INSERT INTO parties(business_id,kind,name,phone,address,gstin,state_code,opening_balance_paise)
            VALUES(?,?,?,?,?,?,?,?)`).run(u.biz,x.kind||'customer',x.name,x.phone||null,x.address||null,x.gstin||null,x.state_code||null,x.opening_balance_paise||0);
          partyMap.set(x.id,Number(r.lastInsertRowid));
        }
        for (const x of b.products||[]) {
          const r=db.prepare(`INSERT INTO products(business_id,name,sku,barcode,hsn,gst_rate,purchase_price_paise,
            sale_price_paise,mrp_paise,opening_stock,min_stock,unit,avg_cost_paise) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(u.biz,x.name,x.sku||null,x.barcode||null,x.hsn||null,x.gst_rate||0,x.purchase_price_paise||0,
                 x.sale_price_paise||0,x.mrp_paise||0,x.opening_stock||0,x.min_stock||0,x.unit||'pcs',x.avg_cost_paise||x.purchase_price_paise||0);
          productMap.set(x.id,Number(r.lastInsertRowid));
        }
        for (const x of b.invoices||[]) {
          const r=db.prepare(`INSERT INTO invoices(business_id,party_id,doc_type,number,date,place_of_supply,is_gst,
            subtotal_paise,discount_paise,taxable_paise,cgst_paise,sgst_paise,igst_paise,round_off_paise,
            total_paise,paid_paise,status,terms,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(u.biz,x.party_id?partyMap.get(x.party_id)||null:null,x.doc_type||'sale',x.number,x.date,x.place_of_supply||'17',
                 x.is_gst===0?0:1,x.subtotal_paise||0,x.discount_paise||0,x.taxable_paise||0,x.cgst_paise||0,x.sgst_paise||0,
                 x.igst_paise||0,x.round_off_paise||0,x.total_paise||0,x.paid_paise||0,x.status||'open',x.terms||null,u.id);
          invoiceMap.set(x.id,Number(r.lastInsertRowid));
        }
        for (const x of b.invoice_items||[]) {
          if (!invoiceMap.has(x.invoice_id)) continue;
          db.prepare(`INSERT INTO invoice_items(invoice_id,product_id,description,hsn,qty,rate_paise,discount_paise,
            gst_rate,taxable_paise,cgst_paise,sgst_paise,igst_paise,amount_paise) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(invoiceMap.get(x.invoice_id),x.product_id?productMap.get(x.product_id)||null:null,x.description,x.hsn||null,
                 x.qty||0,x.rate_paise||0,x.discount_paise||0,x.gst_rate||0,x.taxable_paise||0,x.cgst_paise||0,
                 x.sgst_paise||0,x.igst_paise||0,x.amount_paise||0);
        }
        for (const x of b.payments||[]) {
          db.prepare(`INSERT INTO payments(business_id,invoice_id,party_id,direction,amount_paise,method,date,note)
            VALUES(?,?,?,?,?,?,?,?)`).run(u.biz,x.invoice_id?invoiceMap.get(x.invoice_id)||null:null,
            x.party_id?partyMap.get(x.party_id)||null:null,x.direction||'in',x.amount_paise||0,x.method||'Cash',x.date,x.note||null);
        }
        for (const x of b.expenses||[]) {
          db.prepare(`INSERT INTO expenses(business_id,category,amount_paise,gst_paise,method,date,note)
            VALUES(?,?,?,?,?,?,?)`).run(u.biz,x.category||'Other',x.amount_paise||0,x.gst_paise||0,x.method||'Cash',x.date,x.note||null);
        }
        for (const x of b.stock_movements||[]) {
          if (!productMap.has(x.product_id)) continue;
          db.prepare(`INSERT INTO stock_movements(business_id,product_id,qty,rate_paise,kind,ref_type,ref_id,note)
            VALUES(?,?,?,?,?,?,?,?)`).run(u.biz,productMap.get(x.product_id),x.qty||0,x.rate_paise||0,x.kind||'adjust',
            x.ref_type||null,x.ref_id?invoiceMap.get(x.ref_id)||null:null,x.note||null);
        }
        db.prepare('INSERT INTO audit_logs(business_id,user_id,action) VALUES(?,?,?)').run(u.biz,u.id,'restore-backup');
        db.exec('COMMIT');
      } catch(e) { db.exec('ROLLBACK'); throw e; }
      return send(res,200,{ok:true,products:productMap.size,invoices:invoiceMap.size,parties:partyMap.size});
    }
    if (req.url === '/ai/status')
      return send(res,200,{configured:!!(process.env.QWEN_API_KEY||process.env.DASHSCOPE_API_KEY),
        model:process.env.QWEN_MODEL||'qwen-turbo',
        note:'Qwen AI optional. BBK works fully if AI is down. Key stays on backend only.'});
    if (req.url === '/ai/chat' && req.method === 'POST') {
      const key=process.env.QWEN_API_KEY||process.env.DASHSCOPE_API_KEY;
      if(!key)return send(res,200,{configured:false,answer:''});
      const b=await body(req);
      const r=await fetch('https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions',{
        method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},
        body:JSON.stringify({model:process.env.QWEN_MODEL||'qwen-turbo',messages:[
          {role:'system',content:'You are BBK AI for a small shop in India. Answer in simple short English. Use only shop numbers given. Never invent prices.'},
          {role:'user',content:String(b.question||'What does my shop need?')+'\nShop summary: '+String(b.context||'').slice(0,3000)}]})});
      const d=await r.json().catch(()=>({}));
      if(!r.ok)return send(res,200,{configured:true,answer:'',error:d.error?.message||'Qwen AI busy'});
      return send(res,200,{configured:true,answer:d.choices?.[0]?.message?.content||''});
    }
    return send(res, 404, {error:'Not found'});
  } catch (e) {
    const msg=String(e.message||e);
    if (msg.includes('FOREIGN KEY')) return send(res, 400, {error:'This record belongs to an old/expired account. Please logout, register/login again, then retry.'});
    return send(res, 500, {error: msg});
  }
});
// Restore from Neon (if local DB empty) before accepting requests; cap the
// wait so an unreachable Neon can never block startup.
await Promise.race([initNeonBackup(),
  new Promise(r => setTimeout(() => { neonInitAbandoned = true; r(); }, 10000))]);
server.listen(process.env.PORT || 4000, () => console.log('BBK API on :' + (process.env.PORT||4000)));
