const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
const encoder = new TextEncoder();

function json(data, status = 200, extra = {}) { return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...extra } }); }
function fail(message, status = 400) { return json({ error: message }, status); }
function uuid() { return crypto.randomUUID(); }
function b64(bytes) { return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,''); }
function fromB64(s) { return Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')), c => c.charCodeAt(0)); }
async function sha(text) { return b64(await crypto.subtle.digest('SHA-256', encoder.encode(text))); }
async function passwordHash(password, salt) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: encoder.encode(salt), iterations: 240000, hash: 'SHA-256' }, key, 256);
  return b64(bits);
}
function nowIso() { return new Date().toISOString(); }
function localParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hourCycle:'h23' }).formatToParts(date);
  return Object.fromEntries(parts.filter(p=>p.type!=='literal').map(p=>[p.type, Number(p.value)]));
}
function localToUtc(y, m, d, hour, minute, timeZone) {
  const target = Date.UTC(y, m-1, d, hour, minute, 0);
  let guess = target;
  for (let i=0;i<4;i++) {
    const p = localParts(new Date(guess), timeZone);
    const represented = Date.UTC(p.year, p.month-1, p.day, p.hour, p.minute, 0);
    guess += target - represented;
  }
  return new Date(guess);
}
function nextDelivery(date, timeZone) {
  const p = localParts(date, timeZone);
  const day = new Date(Date.UTC(p.year, p.month-1, p.day));
  if (p.hour >= 7) day.setUTCDate(day.getUTCDate()+1);
  return localToUtc(day.getUTCFullYear(), day.getUTCMonth()+1, day.getUTCDate(), 7, 0, timeZone).toISOString();
}
function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = (env.ALLOWED_ORIGIN || '*').split(',').map(s=>s.trim());
  const allow = allowed.includes('*') ? '*' : (allowed.includes(origin) ? origin : allowed[0]);
  return { 'Access-Control-Allow-Origin': allow, 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,Authorization', 'Vary':'Origin' };
}
async function getUser(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return null;
  const hash = await sha(token);
  const row = await env.DB.prepare(`SELECT m.id,m.username,m.display_name,m.created_at FROM sessions s JOIN members m ON m.id=s.member_id WHERE s.token_hash=? AND s.expires_at>?`).bind(hash, nowIso()).first();
  return row ? { id: row.id, username: row.username, displayName: row.display_name, createdAt: row.created_at } : null;
}
async function issueSession(user, env) {
  const token = b64(crypto.getRandomValues(new Uint8Array(32)));
  const expires = new Date(Date.now()+7*24*60*60*1000).toISOString();
  await env.DB.prepare('INSERT INTO sessions(token_hash,member_id,expires_at,created_at) VALUES(?,?,?,?)').bind(await sha(token), user.id, expires, nowIso()).run();
  return token;
}
function requireText(v, label, max) { if (typeof v !== 'string' || !v.trim() || v.length > max) throw new Error(`${label} is required and must be no more than ${max} characters.`); return v.trim(); }
async function googleAccessToken(env) {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.GOOGLE_REFRESH_TOKEN) throw new Error('Google Docs has not been connected. Complete the Google authorization setup in README.md.');
  const r = await fetch('https://oauth2.googleapis.com/token', { method:'POST', headers:{'Content-Type':'application/x-www-form-urlencoded'}, body:new URLSearchParams({ client_id:env.GOOGLE_CLIENT_ID, client_secret:env.GOOGLE_CLIENT_SECRET, refresh_token:env.GOOGLE_REFRESH_TOKEN, grant_type:'refresh_token' }) });
  const d = await r.json(); if (!r.ok) throw new Error('Google authorization failed: '+(d.error_description||d.error||r.status)); return d.access_token;
}
async function googleRequest(env, path, options={}) {
  const access = await googleAccessToken(env);
  const r = await fetch('https://docs.googleapis.com/v1/'+path, { ...options, headers:{ Authorization:'Bearer '+access, 'Content-Type':'application/json', ...(options.headers||{}) } });
  const data = await r.json(); if (!r.ok) throw new Error('Google Docs API: '+(data.error?.message||r.status)); return data;
}
async function createGoogleDoc(env, subject, text) {
  const doc = await googleRequest(env, 'documents', { method:'POST', body:JSON.stringify({ title: subject.slice(0,120) || 'Untitled Correspondence' }) });
  await googleRequest(env, `documents/${encodeURIComponent(doc.documentId)}:batchUpdate`, { method:'POST', body:JSON.stringify({ requests:[{ insertText:{ location:{ index:1 }, text } }] }) });
  return doc.documentId;
}
function extractText(doc) {
  let out='';
  for (const el of (doc.body?.content||[])) {
    if (el.paragraph) for (const pe of el.paragraph.elements||[]) out += pe.textRun?.content || '';
  }
  return out;
}
async function readGoogleDoc(env, docId) {
  const d=await googleRequest(env, `documents/${encodeURIComponent(docId)}`);
  return extractText(d);
}
async function memberById(env,id){return env.DB.prepare('SELECT id,username,display_name,created_at FROM members WHERE id=?').bind(id).first();}
function dateLabel(iso){return new Intl.DateTimeFormat('en-US',{dateStyle:'medium',timeStyle:'short',timeZone:'America/Los_Angeles'}).format(new Date(iso));}
async function listCopies(env, user, box, fireplace=false) {
  const where = fireplace ? 'c.burned_at IS NOT NULL' : 'c.burned_at IS NULL AND c.delivered_at IS NOT NULL';
  const boxFilter = fireplace ? `c.box IN ('inbox','sent')` : 'c.box=?';
  const stmt = env.DB.prepare(`SELECT c.id AS copy_id,c.box,c.delivery_at,c.delivered_at,c.created_at AS copy_created,l.id AS letter_id,l.sender_id,l.doc_id,l.subject,l.signature,l.created_at,m.display_name AS sender_name FROM copies c JOIN letters l ON l.id=c.letter_id JOIN members m ON m.id=l.sender_id WHERE c.owner_id=? AND ${boxFilter} AND ${where} ORDER BY COALESCE(c.delivered_at,c.created_at) DESC`);
  const rows = fireplace ? await stmt.bind(user.id).all() : await stmt.bind(user.id,box).all();
  const out=[];
  for (const r of rows.results||[]) {
    const rec=await env.DB.prepare(`SELECT m.display_name FROM copies c JOIN members m ON m.id=c.owner_id WHERE c.letter_id=? AND c.box='inbox' ORDER BY m.display_name`).bind(r.letter_id).all();
    const preview='Open to read the full letter.';
    out.push({copyId:r.copy_id,letterId:r.letter_id,subject:r.subject,senderId:r.sender_id,senderName:r.sender_name,recipients:(rec.results||[]).map(x=>x.display_name),dateLabel:dateLabel(r.created_at),deliveryAt:r.delivery_at,preview});
  }
  return out;
}
async function handle(request, env) {
  const url = new URL(request.url), path=url.pathname.replace(/\/$/,'') || '/', method=request.method;
  if (method==='OPTIONS') return new Response(null,{status:204,headers:corsHeaders(request,env)});
  try {
    if (method==='GET' && path==='/api/health') return json({ok:true,service:'Fo Shizzle correspondence service',time:nowIso()});
    if (method==='POST' && path==='/api/auth/register') {
      const body=await request.json(); const username=requireText(body.username,'Username',24); const display=requireText(body.displayName||username,'Display name',50); const password=requireText(body.password,'Password',128); const code=requireText(body.inviteCode,'Invitation code',100);
      if(!/^[A-Za-z0-9_.-]{3,24}$/.test(username))return fail('Usernames must be 3–24 characters and use letters, numbers, periods, underscores, or hyphens.');
      if(password.length<10)return fail('Please choose a password of at least 10 characters.');
      const existing=await env.DB.prepare('SELECT COUNT(*) AS n FROM members').first();
      let invite=null, bootstrap=false;
      if(existing.n===0 && env.BOOTSTRAP_INVITE_CODE && code===env.BOOTSTRAP_INVITE_CODE) bootstrap=true;
      else invite=await env.DB.prepare('SELECT code_hash FROM invites WHERE code_hash=? AND used_at IS NULL AND expires_at>?').bind(await sha(code),nowIso()).first();
      if(!bootstrap&&!invite)return fail('That invitation code is invalid, expired, or already used.',403);
      const id=uuid(), salt=b64(crypto.getRandomValues(new Uint8Array(16))), hash=await passwordHash(password,salt), created=nowIso();
      try{await env.DB.prepare('INSERT INTO members(id,username,display_name,salt,password_hash,created_at) VALUES(?,?,?,?,?,?)').bind(id,username,display,salt,hash,created).run();}catch{return fail('That username is already in use. Please choose another.',409);}
      if(invite)await env.DB.prepare('UPDATE invites SET used_at=? WHERE code_hash=?').bind(created,invite.code_hash).run();
      const user={id,username,displayName:display,createdAt:created}; return json({token:await issueSession(user,env),member:user},201);
    }
    if (method==='POST' && path==='/api/auth/login') {
      const body=await request.json(); const username=requireText(body.username,'Username',24); const password=requireText(body.password,'Password',128);
      const row=await env.DB.prepare('SELECT * FROM members WHERE username=? COLLATE NOCASE').bind(username).first();
      if(!row || await passwordHash(password,row.salt)!==row.password_hash)return fail('The username or password was not recognised.',401);
      const user={id:row.id,username:row.username,displayName:row.display_name,createdAt:row.created_at};return json({token:await issueSession(user,env),member:user});
    }
    const user=await getUser(request,env); if(!user)return fail('Please sign in to continue.',401);
    if (method==='POST' && path==='/api/auth/register') {
  const body=await request.json();
  const username=requireText(body.username,'Username',24);
  const display=requireText(body.displayName||username,'Display name',50);
  const password=requireText(body.password,'Password',128);

  if(!/^[A-Za-z0-9_.-]{3,24}$/.test(username))
    return fail('Usernames must be 3–24 characters and use letters, numbers, periods, underscores, or hyphens.');

  if(password.length<10)
    return fail('Please choose a password of at least 10 characters.');

  const id=uuid();
  const salt=b64(crypto.getRandomValues(new Uint8Array(16)));
  const hash=await passwordHash(password,salt);
  const created=nowIso();

  try {
    await env.DB.prepare('INSERT INTO members(id,username,display_name,salt,password_hash,created_at) VALUES(?,?,?,?,?,?)')
      .bind(id,username,display,salt,hash,created).run();
  } catch {
    return fail('That username is already in use. Please choose another.',409);
  }

  const user={id,username,displayName:display,createdAt:created};
  return json({token:await issueSession(user,env),member:user},201);
}
    if(method==='GET'&&path==='/api/me')return json({member:user});
    if(method==='GET'&&path==='/api/members'){
      const r=await env.DB.prepare('SELECT id,username,display_name,created_at FROM members ORDER BY display_name').all();return json({members:(r.results||[]).map(m=>({id:m.id,username:m.username,displayName:m.display_name,joinedLabel:new Intl.DateTimeFormat('en-US',{month:'short',year:'numeric'}).format(new Date(m.created_at))}))});
    }
    if(method==='POST'&&path==='/api/invites'){
      const code=b64(crypto.getRandomValues(new Uint8Array(12)));const created=nowIso(),expires=new Date(Date.now()+30*86400000).toISOString();await env.DB.prepare('INSERT INTO invites(code_hash,created_by,expires_at,created_at) VALUES(?,?,?,?)').bind(await sha(code),user.id,expires,created).run();return json({code,expiresAt:expires});
    }
    if(method==='POST'&&path==='/api/letters'){
      const body=await request.json();const subject=requireText(body.subject,'Subject',140);const letterBody=requireText(body.body,'Letter',20000);const signature=requireText(body.signature||user.displayName,'Signature',80);const ids=[...new Set((body.recipientIds||[]).filter(x=>typeof x==='string'&&x!==user.id))];if(!ids.length)return fail('Select at least one recipient.');if(ids.length>500)return fail('A letter may have up to 500 recipients.');
      const placeholders=ids.map(()=>'?').join(',');const found=await env.DB.prepare(`SELECT id,display_name FROM members WHERE id IN (${placeholders})`).bind(...ids).all();if(found.results.length!==ids.length)return fail('One or more selected recipients are no longer members.');
      const recipients=found.results.map(x=>x.display_name);const created=nowIso();const fullText=`${subject}\n\nFrom: ${user.displayName}\nTo: ${recipients.join(', ')}\nDate: ${dateLabel(created)}\n\n${letterBody}\n\n${signature}`;
      const docId=await createGoogleDoc(env,subject,fullText);const id=uuid();const deliveryAt=nextDelivery(new Date(),env.TIME_ZONE||'America/Los_Angeles');
      await env.DB.prepare('INSERT INTO letters(id,sender_id,doc_id,subject,signature,reply_to_id,created_at) VALUES(?,?,?,?,?,?,?)').bind(id,user.id,docId,subject,signature,body.replyToId||null,created).run();
      const batch=[];batch.push(env.DB.prepare('INSERT INTO copies(id,letter_id,owner_id,box,delivery_at,delivered_at,created_at) VALUES(?,?,?,?,?,?,?)').bind(uuid(),id,user.id,'sent',created,created,created));
      for(const rid of ids)batch.push(env.DB.prepare('INSERT INTO copies(id,letter_id,owner_id,box,delivery_at,delivered_at,created_at) VALUES(?,?,?,?,?,?,?)').bind(uuid(),id,rid,'inbox',deliveryAt,null,created));
      await env.DB.batch(batch);return json({ok:true,letterId:id,deliveryAt,recipientCount:ids.length},201);
    }
    if(method==='GET'&&['/api/inbox','/api/archive','/api/sent','/api/fireplace'].includes(path)){
      const box=path==='/api/sent'?'sent':'inbox';const fireplace=path==='/api/fireplace';const letters=await listCopies(env,user,box,fireplace);return json({letters});
    }
    const copyMatch=path.match(/^\/api\/copies\/([^/]+)(?:\/(fireplace|burn))?$/);
    if(copyMatch){const copyId=decodeURIComponent(copyMatch[1]),action=copyMatch[2];const copy=await env.DB.prepare('SELECT c.*,l.doc_id,l.subject,l.signature,l.sender_id,l.created_at,m.display_name AS sender_name FROM copies c JOIN letters l ON l.id=c.letter_id JOIN members m ON m.id=l.sender_id WHERE c.id=? AND c.owner_id=?').bind(copyId,user.id).first();if(!copy)return fail('That letter could not be found in your collection.',404);
      if(method==='GET'&&!action){if(copy.box==='inbox'&&!copy.delivered_at)return fail('This letter has not yet arrived.',403);const text=await readGoogleDoc(env,copy.doc_id);const recipientRows=await env.DB.prepare(`SELECT m.id,m.display_name FROM copies c JOIN members m ON m.id=c.owner_id WHERE c.letter_id=? AND c.box='inbox' AND c.burned_at IS NULL`).bind(copy.letter_id).all();const header=`${copy.subject}\n\nFrom: ${copy.sender_name}\nTo: ${(recipientRows.results||[]).map(r=>r.display_name).join(', ')}\nDate: ${dateLabel(copy.created_at)}\n\n`;const body=text.startsWith(header)?text.slice(header.length):text;return json({letter:{subject:copy.subject,senderId:copy.sender_id,senderName:copy.sender_name,recipients:(recipientRows.results||[]).map(r=>r.display_name),body,signature:copy.signature,dateLabel:dateLabel(copy.created_at)}});}
      if(method==='POST'&&action==='fireplace'){if(copy.burned_at)return fail('This letter is already in the Fireplace.');await env.DB.prepare('UPDATE copies SET burned_at=? WHERE id=? AND owner_id=?').bind(nowIso(),copyId,user.id).run();return json({ok:true});}
      if(method==='POST'&&action==='burn'){if(!copy.burned_at)return fail('Move this letter to the Fireplace before permanently disposing of it.');await env.DB.prepare('DELETE FROM copies WHERE id=? AND owner_id=?').bind(copyId,user.id).run();return json({ok:true});}
    }
    return fail('Not found.',404);
  } catch(e) { return fail(e.message||'An unexpected error occurred.',500); }
}
export default {
  async fetch(request, env) {
    const response=await handle(request,env);const headers=corsHeaders(request,env);const h=new Headers(response.headers);for(const [k,v] of Object.entries(headers))h.set(k,v);return new Response(response.body,{status:response.status,statusText:response.statusText,headers:h});
  },
  async scheduled(event,env,ctx) {
    ctx.waitUntil((async()=>{
      const tz=env.TIME_ZONE||'America/Los_Angeles';const p=localParts(new Date(),tz);
      if(p.hour<7)return;
      await env.DB.prepare('UPDATE copies SET delivered_at=? WHERE box=\'inbox\' AND delivered_at IS NULL AND burned_at IS NULL AND delivery_at<=?').bind(nowIso(),nowIso()).run();
      await env.DB.prepare('DELETE FROM sessions WHERE expires_at<?').bind(nowIso()).run();
    })());
  }
};
