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
}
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

http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204, {});
  try {
    if (req.url === '/' || req.url === '/index.html') {
      res.writeHead(200,{'Content-Type':'text/html'});
      return res.end(fs.readFileSync(new URL('../web/index.html', import.meta.url),'utf8'));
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
      <p><a href="/">Open BBK Website</a></p>
      <script>
      let deferred=null;
      addEventListener('beforeinstallprompt',e=>{e.preventDefault();deferred=e});
      if('serviceWorker' in navigator)navigator.serviceWorker.register('/sw.js');
      document.getElementById('dl').onclick=async()=>{
        if(deferred){deferred.prompt();await deferred.userChoice;return}
        document.getElementById('msg').textContent=
        'Chrome menu ⋮ tap karo → Install app / Add to Home screen → Install. BBK icon home screen par aa jayega.';
        location.href='/';
      };
      </script></body>`);
    }
    if (req.url === '/manifest.webmanifest') {
      res.writeHead(200,{'Content-Type':'application/manifest+json'});
      return res.end(JSON.stringify({name:'BBK — Business Book Keeper',short_name:'BBK',
        start_url:'/',scope:'/',display:'standalone',orientation:'portrait',
        background_color:'#e9f1fd',theme_color:'#1450b4',
        icons:[{src:'/icon.svg',sizes:'any',type:'image/svg+xml',purpose:'any maskable'}]}));
    }
    if (req.url === '/icon.svg') {
      res.writeHead(200,{'Content-Type':'image/svg+xml','Cache-Control':'public,max-age=86400'});
      return res.end(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="110" fill="#c40f24"/><text x="256" y="325" text-anchor="middle" font-family="Arial,sans-serif" font-size="190" font-weight="900" fill="#fff">BBK</text></svg>`);
    }
    if (req.url === '/sw.js') {
      res.writeHead(200,{'Content-Type':'application/javascript','Cache-Control':'no-cache'});
      return res.end(`self.addEventListener('install',e=>self.skipWaiting());self.addEventListener('activate',e=>e.waitUntil(clients.claim()));self.addEventListener('fetch',e=>{});`);
    }
    if (req.url === '/health') return send(res, 200, {ok:true, app:'BBK'});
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
      const paid = b.paid_paise || 0;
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
      const paid = inv.paid_paise + (b.amount_paise||0);
      db.prepare('INSERT INTO payments(business_id,invoice_id,party_id,direction,amount_paise,method,date) VALUES(?,?,?,?,?,?,?)')
        .run(u.biz,im[1],inv.party_id,inv.doc_type==='purchase'?'out':'in',b.amount_paise||0,b.method||'Cash',new Date().toISOString().slice(0,10));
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
    if (req.url === '/backup' && req.method === 'GET') {
      const tables=['parties','products','invoices','payments','expenses','stock_movements'];
      const out={exportedAt:new Date().toISOString(),businessId:u.biz};
      out.business=db.prepare('SELECT * FROM businesses WHERE id=?').get(u.biz);
      out.account=db.prepare('SELECT name,email,phone,password_hash,role FROM users WHERE id=?').get(u.id);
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
      return send(res,200,{configured:!!process.env.NVIDIA_API_KEY,model:process.env.NVIDIA_MODEL||'moonshotai/kimi-k3.1-pro',
        note:'AI is optional. BBK works fully if AI is down. Key stays on backend only.'});
    return send(res, 404, {error:'Not found'});
  } catch (e) {
    const msg=String(e.message||e);
    if (msg.includes('FOREIGN KEY')) return send(res, 400, {error:'This record belongs to an old/expired account. Please logout, register/login again, then retry.'});
    return send(res, 500, {error: msg});
  }
}).listen(process.env.PORT || 4000, () => console.log('BBK API on :' + (process.env.PORT||4000)));
