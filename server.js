import express from 'express';
import cookieParser from 'cookie-parser';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, initDb } from './db.js';
import { sendMail } from './mail.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';
const ADMIN_EMAIL = normEmail(process.env.ADMIN_EMAIL);
const REMINDER_SECRET = process.env.REMINDER_SECRET || '';
const WINDOW_DAYS = Number(process.env.REMINDER_WINDOW_DAYS || 7);

let JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  JWT_SECRET = crypto.randomBytes(32).toString('hex');
  console.warn('JWT_SECRET is not set: a random one is used, so users must log in again after a restart.');
}

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));

// ---------- helpers ----------

function normEmail(v) { return String(v || '').trim().toLowerCase(); }
function today() { return new Date().toISOString().slice(0, 10); }
function addDays(n) { return new Date(Date.now() + n * 86400000).toISOString().slice(0, 10); }
function publicUser(u) { return { id: u.id, email: u.email, name: u.name, role: u.role, status: u.status }; }

async function currentUser(req) {
  const token = req.cookies?.token;
  if (!token) return null;
  try {
    const { uid } = jwt.verify(token, JWT_SECRET);
    const r = await db.execute({ sql: 'SELECT * FROM users WHERE id = ?', args: [uid] });
    return r.rows[0] || null;
  } catch { return null; }
}

async function requireApproved(req, res, next) {
  const u = await currentUser(req);
  if (!u) return res.status(401).json({ error: 'Log in first.' });
  if (u.status !== 'approved') return res.status(403).json({ error: 'Your account is waiting for approval.' });
  req.user = u;
  next();
}

async function requireAdmin(req, res, next) {
  const u = await currentUser(req);
  if (!u || u.role !== 'admin' || u.status !== 'approved') return res.status(403).json({ error: 'Administrators only.' });
  req.user = u;
  next();
}

async function audit(email, text) {
  await db.execute({ sql: 'INSERT INTO audit_log (user_email, text) VALUES (?, ?)', args: [email || 'system', text] });
}

// Wrap async route handlers so errors reach the error handler.
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---------- auth ----------

app.post('/api/register', wrap(async (req, res) => {
  const email = normEmail(req.body.email);
  const name = String(req.body.name || '').trim();
  const password = String(req.body.password || '');
  if (!email || !name || password.length < 8) return res.status(400).json({ error: 'Name, email and a password of at least 8 characters are required.' });
  const hash = await bcrypt.hash(password, 12);
  try {
    await db.execute({ sql: 'INSERT INTO users (email, name, password_hash) VALUES (?, ?, ?)', args: [email, name, hash] });
  } catch { return res.status(409).json({ error: 'An account with this email already exists.' }); }
  await sendMail(ADMIN_EMAIL, 'New registration awaiting approval', `${name} (${email}) has registered.`);
  res.status(201).json({ message: 'Registered. An administrator must approve your account before you can log in.' });
}));

app.post('/api/login', wrap(async (req, res) => {
  const email = normEmail(req.body.email);
  const r = await db.execute({ sql: 'SELECT * FROM users WHERE email = ?', args: [email] });
  const u = r.rows[0];
  if (!u || !(await bcrypt.compare(String(req.body.password || ''), u.password_hash))) {
    return res.status(401).json({ error: 'Wrong email or password.' });
  }
  if (u.status !== 'approved') return res.status(403).json({ error: 'Your account is waiting for approval.' });
  const token = jwt.sign({ uid: u.id }, JWT_SECRET, { expiresIn: '7d' });
  res.cookie('token', token, { httpOnly: true, sameSite: 'lax', secure: IS_PROD, maxAge: 7 * 86400000 });
  res.json({ user: publicUser(u) });
}));

app.post('/api/logout', (req, res) => { res.clearCookie('token'); res.json({ ok: true }); });

app.get('/api/me', wrap(async (req, res) => {
  const u = await currentUser(req);
  res.json({ user: u && u.status === 'approved' ? publicUser(u) : null });
}));

// ---------- circulars ----------

async function circularWithActions(id) {
  const c = (await db.execute({ sql: 'SELECT * FROM circulars WHERE id = ?', args: [id] })).rows[0];
  if (!c) return null;
  const acts = (await db.execute({ sql: 'SELECT * FROM actions WHERE circular_id = ? ORDER BY id', args: [id] })).rows;
  return { ...shapeCircular(c), actions: acts.map(shapeAction) };
}

function shapeCircular(c) {
  return { id: Number(c.id), ref: c.ref, regulator: c.regulator, title: c.title, received: c.received, deadline: c.deadline,
    summary: c.summary, assessed: !!c.assessed, signedBy: c.signed_by, signedAt: c.signed_at };
}
function shapeAction(a) {
  return { id: Number(a.id), action: a.action, owner: a.owner, ownerEmail: a.owner_email, due: a.due, done: !!a.done };
}

app.get('/api/circulars', requireApproved, wrap(async (req, res) => {
  const rows = (await db.execute('SELECT * FROM circulars ORDER BY deadline, id')).rows;
  const acts = (await db.execute('SELECT circular_id, done FROM actions')).rows;
  const out = rows.map(c => {
    const mine = acts.filter(a => Number(a.circular_id) === Number(c.id));
    return { ...shapeCircular(c), openActions: mine.filter(a => !a.done).length, totalActions: mine.length };
  });
  res.json({ circulars: out });
}));

app.post('/api/circulars', requireApproved, wrap(async (req, res) => {
  const b = req.body;
  if (!b.ref || !b.regulator || !b.title || !b.received) return res.status(400).json({ error: 'Reference, regulator, title and received date are required.' });
  try {
    await db.execute({ sql: 'INSERT INTO circulars (ref, regulator, title, received, deadline, summary) VALUES (?, ?, ?, ?, ?, ?)',
      args: [b.ref, b.regulator, b.title, b.received, b.deadline || '', b.summary || ''] });
  } catch { return res.status(409).json({ error: 'A circular with this reference already exists.' }); }
  const created = (await db.execute({ sql: 'SELECT id FROM circulars WHERE ref = ?', args: [b.ref] })).rows[0];
  await audit(req.user.email, `Added circular ${b.ref}`);
  res.status(201).json({ ok: true, id: created ? Number(created.id) : null });
}));

app.get('/api/circulars/:id', requireApproved, wrap(async (req, res) => {
  const c = await circularWithActions(req.params.id);
  if (!c) return res.status(404).json({ error: 'Not found.' });
  res.json({ circular: c });
}));

app.patch('/api/circulars/:id', requireApproved, wrap(async (req, res) => {
  const b = req.body;
  const cur = (await db.execute({ sql: 'SELECT * FROM circulars WHERE id = ?', args: [req.params.id] })).rows[0];
  if (!cur) return res.status(404).json({ error: 'Not found.' });
  const assessed = b.assessed === undefined ? cur.assessed : (b.assessed ? 1 : 0);
  await db.execute({ sql: 'UPDATE circulars SET assessed = ?, deadline = ?, summary = ?, title = ? WHERE id = ?',
    args: [assessed, b.deadline ?? cur.deadline, b.summary ?? cur.summary, b.title ?? cur.title, cur.id] });
  await audit(req.user.email, `Updated circular ${cur.ref}`);
  res.json({ ok: true });
}));

app.post('/api/circulars/:id/actions', requireApproved, wrap(async (req, res) => {
  const b = req.body;
  if (!b.action || !b.owner || !b.due) return res.status(400).json({ error: 'Action, owner and due date are required.' });
  const cur = (await db.execute({ sql: 'SELECT id, ref FROM circulars WHERE id = ?', args: [req.params.id] })).rows[0];
  if (!cur) return res.status(404).json({ error: 'Not found.' });
  await db.execute({ sql: 'INSERT INTO actions (circular_id, action, owner, owner_email, due) VALUES (?, ?, ?, ?, ?)',
    args: [cur.id, b.action, b.owner, normEmail(b.ownerEmail), b.due] });
  await audit(req.user.email, `Added action on ${cur.ref}: ${b.action}`);
  res.status(201).json({ ok: true });
}));

app.patch('/api/actions/:id', requireApproved, wrap(async (req, res) => {
  const a = (await db.execute({ sql: 'SELECT a.*, c.ref FROM actions a JOIN circulars c ON c.id = a.circular_id WHERE a.id = ?', args: [req.params.id] })).rows[0];
  if (!a) return res.status(404).json({ error: 'Not found.' });
  const done = req.body.done ? 1 : 0;
  await db.execute({ sql: 'UPDATE actions SET done = ? WHERE id = ?', args: [done, a.id] });
  await audit(req.user.email, `${done ? 'Completed' : 'Reopened'} action on ${a.ref}: ${a.action}`);
  res.json({ ok: true });
}));

app.delete('/api/actions/:id', requireApproved, wrap(async (req, res) => {
  const a = (await db.execute({ sql: 'SELECT a.*, c.ref FROM actions a JOIN circulars c ON c.id = a.circular_id WHERE a.id = ?', args: [req.params.id] })).rows[0];
  if (!a) return res.status(404).json({ error: 'Not found.' });
  await db.execute({ sql: 'DELETE FROM actions WHERE id = ?', args: [a.id] });
  await audit(req.user.email, `Removed action on ${a.ref}: ${a.action}`);
  res.json({ ok: true });
}));

// Sign-off: only once the impact is assessed and every action is done.
app.post('/api/circulars/:id/signoff', requireApproved, wrap(async (req, res) => {
  const c = await circularWithActions(req.params.id);
  if (!c) return res.status(404).json({ error: 'Not found.' });
  if (!c.assessed) return res.status(400).json({ error: 'Mark the impact as assessed first.' });
  if (c.actions.some(a => !a.done)) return res.status(400).json({ error: 'Every action must be done first.' });
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Name and role are required.' });
  await db.execute({ sql: 'UPDATE circulars SET signed_by = ?, signed_at = ? WHERE id = ?', args: [name, today(), c.id] });
  await audit(req.user.email, `Signed off ${c.ref} by ${name}`);
  res.json({ ok: true });
}));

// Evidence text for one circular, for copying into a document store.
app.get('/api/circulars/:id/evidence', requireApproved, wrap(async (req, res) => {
  const c = await circularWithActions(req.params.id);
  if (!c) return res.status(404).json({ error: 'Not found.' });
  const logs = (await db.execute({ sql: 'SELECT * FROM audit_log WHERE text LIKE ? ORDER BY id', args: [`%${c.ref}%`] })).rows;
  const lines = [`REGULATORY CHANGE EVIDENCE - ${c.ref}`, `Regulator: ${c.regulator}`, `Title: ${c.title}`,
    `Received: ${c.received}   Deadline: ${c.deadline || 'not set'}`, `Summary: ${c.summary}`, `Impact assessed: ${c.assessed ? 'Yes' : 'No'}`, '', 'Actions:'];
  if (!c.actions.length) lines.push('  (none)');
  c.actions.forEach(a => lines.push(`  - ${a.action} | owner: ${a.owner} | due: ${a.due} | ${a.done ? 'done' : 'OPEN'}`));
  lines.push('', `Sign-off: ${c.signedBy ? `${c.signedBy} on ${c.signedAt}` : 'NOT SIGNED OFF'}`, '', 'Audit entries:');
  if (!logs.length) lines.push('  (none)');
  logs.forEach(l => lines.push(`  ${l.at} ${l.user_email}: ${l.text}`));
  res.type('text/plain').send(lines.join('\n'));
}));

// ---------- reminders ----------

// Overdue and upcoming items, for the dashboard.
// ---- PDF attachments ----
async function extractPdfText(buf) {
  const mod = await import('pdfjs-dist/legacy/build/pdf.js');
  const pdfjs = mod.default?.getDocument ? mod.default : mod;
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), disableWorker: true, useSystemFonts: true }).promise;
  const pages = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const content = await (await doc.getPage(p)).getTextContent();
    pages.push(content.items.map(i => i.str + (i.hasEOL ? '\n' : ' ')).join(''));
  }
  return pages.join('\n\n').replace(/[ \t]+/g, ' ').trim();
}

// Heuristic suggestions only: the user reviews them, nothing is overwritten.
function suggestFromText(text) {
  const ref = (text.match(/CBUAE[-A-Z0-9\/]*\d{4}|Circular\s*(?:No\.?)?\s*\d+\/\d{4}/i) || [])[0] || '';
  const effective = (text.match(/(?:effective|came into effect|take effect|takes effect)[^.\n]{0,40}?(\d{1,2}\s+[A-Za-z]+\s+\d{4}|[A-Za-z]+\s+\d{1,2},?\s+\d{4})/i) || [])[1] || '';
  return { ref, effective };
}

const MONTHS = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };
function isoFromText(d, m, y) {
  const mon = MONTHS[String(m).toLowerCase()];
  if (!mon) return '';
  return `${y}-${String(mon).padStart(2, '0')}-${String(Number(d)).padStart(2, '0')}`;
}
const DATE_RE = /(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})/i;

// Fills blank form fields from the PDF text. Heuristic: the user checks the result before saving.
function extractCircularFields(text) {
  const out = { ref: '', title: '', received: '', deadline: '', summary: '' };
  const num = text.match(/Circular\s*(?:No\.?)?\s*(\d+)\/(\d{4})/i);
  if (num) out.ref = `CBUAE-CIRC-${num[1]}-${num[2]}`;
  const ref2 = text.match(/CBUAE[-A-Z0-9\/]*\d{4}/);
  if (!out.ref && ref2) out.ref = ref2[0];
  const lines = text.split(/\n|\s{2,}/).map(l => l.trim()).filter(Boolean);
  out.title = (lines.find(l => l.length > 12 && l.length < 160 && /(Regulation|Standard|Guidance|Framework|Resolution|Notice|Rules?)\b/i.test(l) && !/^(Central Bank|Circular)/i.test(l)) || '').replace(/\s*\(.*$/, '').trim();
  const dated = text.match(new RegExp('(?:dated|issued|issue date|date of issue)[^\\n.]{0,40}?' + DATE_RE.source, 'i'));
  if (dated) out.received = isoFromText(dated[1], dated[2], dated[3]);
  if (!out.received) { const any = text.match(DATE_RE); if (any) out.received = isoFromText(any[1], any[2], any[3]); }
  const eff = text.match(new RegExp('(?:effective|take effect|takes effect|come into effect|comes into effect|came into effect)[^\\n.]{0,40}?' + DATE_RE.source, 'i'));
  if (eff) out.deadline = isoFromText(eff[1], eff[2], eff[3]);
  out.summary = text.slice(0, 600).replace(/\s+/g, ' ').trim();
  return out;
}

app.post('/api/circulars/extract', requireApproved, express.raw({ type: 'application/pdf', limit: '25mb' }), wrap(async (req, res) => {
  if (!Buffer.isBuffer(req.body) || req.body.subarray(0, 5).toString() !== '%PDF-') return res.status(400).json({ error: 'Please upload a PDF file.' });
  let text = '';
  try { text = await extractPdfText(req.body); } catch { text = ''; }
  res.json({ chars: text.length, fields: extractCircularFields(text) });
}));

app.post('/api/circulars/:id/pdf', requireApproved, express.raw({ type: 'application/pdf', limit: '25mb' }), wrap(async (req, res) => {
  const cur = (await db.execute({ sql: 'SELECT * FROM circulars WHERE id = ?', args: [req.params.id] })).rows[0];
  if (!cur) return res.status(404).json({ error: 'Not found.' });
  if (!Buffer.isBuffer(req.body) || req.body.length < 5 || req.body.subarray(0, 5).toString() !== '%PDF-') {
    return res.status(400).json({ error: 'Please upload a PDF file.' });
  }
  const filename = String(decodeURIComponent(req.get('x-filename') || 'circular.pdf')).replace(/[^\w .()-]/g, '_').slice(0, 200);
  let text = '';
  try { text = await extractPdfText(req.body); } catch { text = ''; }
  const r = await db.execute({ sql: 'INSERT INTO circular_files (circular_id, filename, data, extracted_text) VALUES (?, ?, ?, ?)',
    args: [cur.id, filename, req.body, text] });
  await audit(req.user.email, `Attached PDF ${filename} to ${cur.ref}`);
  res.status(201).json({ ok: true, id: Number(r.lastInsertRowid), chars: text.length, suggestions: suggestFromText(text) });
}));

app.post('/api/circulars/:id/pdf-from-url', requireApproved, wrap(async (req, res) => {
  const cur = (await db.execute({ sql: 'SELECT * FROM circulars WHERE id = ?', args: [req.params.id] })).rows[0];
  if (!cur) return res.status(404).json({ error: 'Not found.' });
  let u;
  try { u = new URL(String(req.body.url || '')); } catch { return res.status(400).json({ error: 'Invalid URL.' }); }
  const allowed = u.protocol === 'https:' && (u.hostname === 'rulebook.centralbank.ae' || u.hostname === 'www.centralbank.ae' || u.hostname === 'centralbank.ae');
  if (!allowed) return res.status(400).json({ error: 'Only CBUAE addresses can be imported.' });
  const r = await fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(60000) });
  if (!r.ok) return res.status(502).json({ error: 'CBUAE returned HTTP ' + r.status + '.' });
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > 25 * 1024 * 1024 || buf.subarray(0, 5).toString() !== '%PDF-') return res.status(400).json({ error: 'The address did not return a PDF.' });
  const filename = decodeURIComponent(u.pathname.split('/').pop() || 'circular.pdf').replace(/[^\w .()-]/g, '_').slice(0, 200);
  let text = '';
  try { text = await extractPdfText(buf); } catch { text = ''; }
  const ins = await db.execute({ sql: 'INSERT INTO circular_files (circular_id, filename, data, extracted_text) VALUES (?, ?, ?, ?)',
    args: [cur.id, filename, buf, text] });
  await audit(req.user.email, `Imported PDF ${filename} for ${cur.ref} from CBUAE`);
  res.status(201).json({ ok: true, id: Number(ins.lastInsertRowid), chars: text.length, suggestions: suggestFromText(text) });
}));

app.get('/api/circulars/:id/files', requireApproved, wrap(async (req, res) => {
  const r = await db.execute({ sql: 'SELECT id, filename, length(extracted_text) AS chars, uploaded_at FROM circular_files WHERE circular_id = ? ORDER BY id', args: [req.params.id] });
  res.json({ files: r.rows.map(f => ({ id: Number(f.id), filename: f.filename, chars: Number(f.chars), uploadedAt: f.uploaded_at })) });
}));

app.get('/api/files/:fileId', requireApproved, wrap(async (req, res) => {
  const f = (await db.execute({ sql: 'SELECT filename, data FROM circular_files WHERE id = ?', args: [req.params.fileId] })).rows[0];
  if (!f) return res.status(404).json({ error: 'Not found.' });
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', 'inline; filename="' + f.filename + '"');
  res.send(Buffer.from(f.data));
}));

app.get('/api/files/:fileId/text', requireApproved, wrap(async (req, res) => {
  const f = (await db.execute({ sql: 'SELECT extracted_text FROM circular_files WHERE id = ?', args: [req.params.fileId] })).rows[0];
  if (!f) return res.status(404).json({ error: 'Not found.' });
  res.json({ text: f.extracted_text });
}));

// ---- Bank policies ----
function extractPolicyFields(text) {
  const out = { name: '', version: '', approved: '', summary: '' };
  const lines = text.split(/\n/).map(l => l.trim()).filter(Boolean).slice(0, 15);
  out.name = (lines.find(l => l.length > 5 && l.length < 120 && !/^[-*\u2022]/.test(l) && !/^Contents/i.test(l) && /(Policy|Framework|Procedure|Standard|Manual)\b/i.test(l)) || '').trim();
  const ver = text.match(/Version\s*:?\s*([\d]+(?:\.[\d]+)*)/i);
  if (ver) out.version = ver[1];
  const dated = text.match(new RegExp('(?:approved|effective|dated|issued)[^\\n.]{0,40}?' + DATE_RE.source, 'i'));
  if (dated) out.approved = isoFromText(dated[1], dated[2], dated[3]);
  out.summary = text.slice(0, 600).replace(/\s+/g, ' ').trim();
  return out;
}

app.get('/api/policies', requireApproved, wrap(async (req, res) => {
  const r = await db.execute(`SELECT p.*, (SELECT COUNT(*) FROM policy_files f WHERE f.policy_id = p.id) AS files
    FROM policies p ORDER BY p.name`);
  res.json({ policies: r.rows.map(p => ({ id: Number(p.id), name: p.name, owner: p.owner, version: p.version,
    approved: p.approved, reviewDue: p.review_due, files: Number(p.files) })) });
}));

app.post('/api/policies', requireApproved, wrap(async (req, res) => {
  const b = req.body;
  if (!b.name) return res.status(400).json({ error: 'Policy name is required.' });
  const r = await db.execute({ sql: 'INSERT INTO policies (name, owner, version, approved, review_due, summary) VALUES (?, ?, ?, ?, ?, ?)',
    args: [b.name, b.owner || '', b.version || '', b.approved || '', b.reviewDue || '', b.summary || ''] });
  await audit(req.user.email, `Added policy ${b.name}`);
  res.status(201).json({ ok: true, id: Number(r.lastInsertRowid) });
}));

app.get('/api/policies/:id', requireApproved, wrap(async (req, res) => {
  const p = (await db.execute({ sql: 'SELECT * FROM policies WHERE id = ?', args: [req.params.id] })).rows[0];
  if (!p) return res.status(404).json({ error: 'Not found.' });
  const files = await db.execute({ sql: 'SELECT id, filename, length(extracted_text) AS chars, uploaded_at FROM policy_files WHERE policy_id = ? ORDER BY id', args: [p.id] });
  res.json({ policy: { id: Number(p.id), name: p.name, owner: p.owner, version: p.version, approved: p.approved, reviewDue: p.review_due, summary: p.summary,
    files: files.rows.map(f => ({ id: Number(f.id), filename: f.filename, chars: Number(f.chars), uploadedAt: f.uploaded_at })) } });
}));

app.patch('/api/policies/:id', requireApproved, wrap(async (req, res) => {
  const b = req.body;
  const cur = (await db.execute({ sql: 'SELECT * FROM policies WHERE id = ?', args: [req.params.id] })).rows[0];
  if (!cur) return res.status(404).json({ error: 'Not found.' });
  await db.execute({ sql: 'UPDATE policies SET name = ?, owner = ?, version = ?, approved = ?, review_due = ?, summary = ? WHERE id = ?',
    args: [(b.name || cur.name), b.owner ?? cur.owner, b.version ?? cur.version, b.approved ?? cur.approved, b.reviewDue ?? cur.review_due, b.summary ?? cur.summary, cur.id] });
  await audit(req.user.email, `Updated policy ${cur.name}`);
  res.json({ ok: true });
}));

app.post('/api/policies/extract', requireApproved, express.raw({ type: 'application/pdf', limit: '25mb' }), wrap(async (req, res) => {
  if (!Buffer.isBuffer(req.body) || req.body.subarray(0, 5).toString() !== '%PDF-') return res.status(400).json({ error: 'Please upload a PDF file.' });
  let text = '';
  try { text = await extractPdfText(req.body); } catch { text = ''; }
  res.json({ chars: text.length, fields: extractPolicyFields(text) });
}));

app.post('/api/policies/:id/pdf', requireApproved, express.raw({ type: 'application/pdf', limit: '25mb' }), wrap(async (req, res) => {
  const p = (await db.execute({ sql: 'SELECT * FROM policies WHERE id = ?', args: [req.params.id] })).rows[0];
  if (!p) return res.status(404).json({ error: 'Not found.' });
  if (!Buffer.isBuffer(req.body) || req.body.subarray(0, 5).toString() !== '%PDF-') return res.status(400).json({ error: 'Please upload a PDF file.' });
  const filename = String(decodeURIComponent(req.get('x-filename') || 'policy.pdf')).replace(/[^\w .()-]/g, '_').slice(0, 200);
  let text = '';
  try { text = await extractPdfText(req.body); } catch { text = ''; }
  const r = await db.execute({ sql: 'INSERT INTO policy_files (policy_id, filename, data, extracted_text) VALUES (?, ?, ?, ?)', args: [p.id, filename, req.body, text] });
  await audit(req.user.email, `Attached PDF ${filename} to policy ${p.name}`);
  res.status(201).json({ ok: true, id: Number(r.lastInsertRowid), chars: text.length });
}));

app.get('/api/policy-files/:fileId', requireApproved, wrap(async (req, res) => {
  const f = (await db.execute({ sql: 'SELECT filename, data FROM policy_files WHERE id = ?', args: [req.params.fileId] })).rows[0];
  if (!f) return res.status(404).json({ error: 'Not found.' });
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', 'inline; filename="' + f.filename + '"');
  res.send(Buffer.from(f.data));
}));

app.get('/api/policy-files/:fileId/text', requireApproved, wrap(async (req, res) => {
  const f = (await db.execute({ sql: 'SELECT extracted_text FROM policy_files WHERE id = ?', args: [req.params.fileId] })).rows[0];
  if (!f) return res.status(404).json({ error: 'Not found.' });
  res.json({ text: f.extracted_text });
}));

// ---- Gap analysis (keyword screen, same method as the prototype) ----
const GAP_STOP = new Set('the a an and or of to in for on by with be is are was were as at from that this it its any all each such which their they them must shall should will may not if than into under within who whom our your been being have has had also'.split(' '));
const GAP_MODAL = /\b(must|shall|required|requires|should|ensure|maintain|retain|report|verify|document|review|within|at least|no later than|provide|monitor)\b/i;
function gapStem(w) {
  if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith('ed')) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s')) return w.slice(0, -1);
  return w;
}
function gapTerms(s) {
  return [...new Set(String(s).toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/)
    .filter(w => w.length > 2 && !GAP_STOP.has(w)).map(gapStem))];
}
function gapSentences(t) {
  return String(t).split(/(?<=[.;:!?])\s+|\n+/).map(x => x.trim()).filter(x => x.length > 15);
}
function gapNumbers(x) { return (String(x).match(/\d+/g) || []); }

// ---- Gap recommendations ----
// Each finding is matched to a topic below by keywords in the requirement text (first match wins).
// A topic gives: add (what the clause should cover), practice (how UAE guidance or common practice handles it),
// evidence (what to keep for audit), and src (the documents the practice text is based on).
// Practice text is paraphrased from the sources listed in src. Topics with no UAE source say so in the text.
// recommend() is run when an analysis is saved and again each time it is read, so the wording always
// follows the current topic library.
const GAP_TOPICS = [
  { key: 'screening', re: /sanction|screen|watch.?list|designated|adverse media|name match/i,
    add: 'the screening scope (customers, beneficial owners, related parties, counterparties), the list sources, how often lists are refreshed, and who clears potential matches',
    practice: 'CBUAE guidance on transaction monitoring and sanctions screening expects payments to be screened before they complete, so that a payment can still be stopped (CBUAE TM and Sanctions Screening Guidance, 2021). A May 2026 CBUAE thematic review tested screening against the UAE local list and the UNSC list in banks.',
    evidence: 'screening scope and risk appetite approved by senior management, list-update log with dates, and a sample of cleared alerts with reasons',
    src: ['CBUAE Guidance on Transaction Monitoring and Sanctions Screening (2021): https://cbuae.thomsonreuters.com/node/949', 'CBUAE Thematic Review on Screening against UAE Local List and UNSC Sanctions List (May 2026): https://centralbank.ae/media/vzbe24pd/thematic-review-on-compliance-with-screening-against-uae-local-list-and-unsc-sanctions-list-in-the-banking-sector.pdf'] },
  { key: 'monitoring', re: /transaction monitor|monitor|scenario|threshold|alert/i,
    add: 'the monitoring scenarios and thresholds, who tunes them, and how often they are reviewed',
    practice: 'CBUAE guidance expects transaction monitoring to be reassessed on a periodic and event-driven basis, including whether scenarios and calibration are still relevant (CBUAE TM and Sanctions Screening Guidance, 2021). It also says banks should not rely only on monitoring systems to find unusual activity.',
    evidence: 'scenario inventory, tuning memo, and alert-to-report conversion figures per scenario',
    src: ['CBUAE Guidance on Transaction Monitoring and Sanctions Screening (2021), TM post-implementation testing: https://cbuae.thomsonreuters.com/node/983', 'CBUAE Guidance on Transaction Monitoring, purpose of monitoring: https://cbuae.thomsonreuters.com/en/entiresection/455'] },
  { key: 'str', re: /suspicious|STR|SAR|goAML|financial intelligence|FIU|report to/i,
    add: 'the internal escalation route from alert to MLRO decision, the time allowed at each step, and who files the report',
    practice: 'Suspicious reports go to the FIU through goAML without delay (CBUAE STR guidance). The 2021 guidance set a 35-calendar-day limit from detection, and a case investigator decision within the first 20 days from alert generation (Squire Patton Boggs summary of the 2021 CBUAE guidance). Check the current rulebook for any later change.',
    evidence: 'escalation log with timestamps, the MLRO decision memo, and the goAML filing confirmation',
    src: ['CBUAE AML/CFT Guidance for LFIs on Suspicious Transaction Reporting: https://www.centralbank.ae/media/hrgcmalf/amlcft-guidance-for-licensed-financial-institutions-on-suspicious-transaction-reporting.pdf', 'CBUAE STR guidance, timelines table: https://cbuae.thomsonreuters.com/en/entiresection/481', 'Squire Patton Boggs summary of the 2021 CBUAE guidance (35 days, 20 days): https://squirepattonboggs.com/-/media/files/insights/publications/2021/08/new-central-bank-guidance-for-uae-financial-institutions-on-suspicious-activity-transaction-reporting/uae_fin_inst.pdf'] },
  { key: 'cdd', re: /due diligence|beneficial owner|verif|know your customer|KYC|customer risk|identify (the )?customer/i,
    add: 'the verification documents for each customer type, the beneficial-ownership threshold, and the refresh cycle by risk rating',
    practice: 'For UAE legal persons, banks must identify and verify the individuals with controlling ownership. A company registry beneficial-ownership report can be requested, but it does not replace independent identification (CBUAE Rulebook, customer due diligence). For higher-risk customers, the rulebook suggests an ownership chart that names everyone with at least 5% (CBUAE Rulebook, section 4.3.2).',
    evidence: 'CDD checklist per customer type, ownership chart for higher-risk customers, refresh schedule, and a sample of verified files',
    src: ['CBUAE Rulebook, Customer Due Diligence and Enhanced Due Diligence: https://rulebook.centralbank.ae/en/entiresection/940', 'CBUAE Rulebook, beneficial ownership and registry report: https://cbuae.thomsonreuters.com/node/901', 'CBUAE Rulebook, identification of beneficial owners (5% threshold): https://cbuae.thomsonreuters.com/en/entiresection/902'] },
  { key: 'pep', re: /politically exposed|PEP\b|senior management approv/i,
    add: 'the PEP definition and classification, the source-of-wealth evidence required, and the senior management approval step',
    practice: 'A customer can need PEP treatment where a beneficial owner or senior manager is a PEP, depending on the PEP ownership and control (CBUAE Rulebook, legal persons and arrangements).',
    evidence: 'PEP register, approval records, and source-of-wealth files',
    src: ['CBUAE Rulebook, legal persons and arrangements (PEP as beneficial owner or senior manager): https://rulebook.centralbank.ae/en/entiresection/895'] },
  { key: 'records', re: /retain|retention|record|keep .*years|maintain .*records/i,
    add: 'what is retained, where it is kept, for how long, and how quickly it can be produced for the regulator',
    practice: 'CBUAE guidance requires records of transaction monitoring and suspicious reporting to be kept for at least five years, as set out in Article 24 of the AML-CFT Decision (CBUAE TM guidance, 2021).',
    evidence: 'retention schedule, system of record for each data type, and the results of a retrieval test',
    src: ['CBUAE Guidance on Transaction Monitoring (record retention, Article 24 of the AML-CFT Decision): https://cbuae.thomsonreuters.com/en/entiresection/455'] },
  { key: 'risk', re: /risk assessment|risk-based|business-wide|typolog|enterprise.?wide/i,
    add: 'the scope and method of the business-wide risk assessment, its refresh cycle, and senior management sign-off',
    practice: 'The CBUAE TM guidance says a TM risk assessment should cover at least customers, products and services, delivery channels and geographic exposure (CBUAE TM guidance, 2021).',
    evidence: 'signed risk assessment, the change log, and the approval minute',
    src: ['CBUAE Guidance on Transaction Monitoring and Sanctions Screening (2021), TM risk assessment: https://cbuae.thomsonreuters.com/node/983'] },
  { key: 'training', re: /train|awareness|course|certif/i,
    add: 'the training content by role, the frequency, the assessment at the end, and the completion target',
    practice: 'No UAE source was found for this point. A common approach is role-based training, run annually, with completion tracked for in-scope staff.',
    evidence: 'training matrix, completion report, and assessment results',
    src: [] },
  { key: 'governance', re: /board|committee|oversight|report(s|ed)? to|compliance officer|MLRO/i,
    add: 'the accountable committee or officer, the reporting frequency to the board, and the minute that records the review',
    practice: 'No UAE source was found for this point. A common approach is quarterly AML reporting to the board or risk committee, with the discussion minuted.',
    evidence: 'board or committee pack and minutes',
    src: [] },
  { key: 'timing', re: /within|no later than|days|hours|working day/i,
    add: 'the deadline in the requirement and an internal control that tracks it',
    practice: 'No UAE source was found for this point. A common approach is a workflow tool that sends reminders before each deadline.',
    evidence: 'deadline tracker and evidence of on-time completion',
    src: [] }
];

// Returns the first topic whose keywords match the requirement text, or null.
function gapTopic(text) {
  return GAP_TOPICS.find(t => t.re.test(text)) || null;
}

// Builds the recommendation text for one finding from its level, requirement text, matched clause and figures.
// Covered: keep and test. Partial: amend the matched clause. Gap: add a new clause with a draft wording.
function recommend(row) {
  const level = row.level, text = row.text || '', id = row.clauseId || '', score = row.score || 0;
  const topic = gapTopic(text);
  const missing = (row.missing || []).slice(0, 5).join(', ');
  const figure = row.note ? ' Check the figure: ' + row.note.replace(/^Figure in the requirement \(/, 'the requirement states ').replace(/\) does not appear.*$/, ' and the matched clause does not show it.') : '';
  const sources = topic && topic.src.length ? ' Sources: ' + topic.src.join('; ') + '.' : (topic ? ' Sources: none found; general practice.' : '');
  if (level === 'Covered') {
    return 'Keep clause ' + id + ' (term match ' + score + '%). Test it once a year: pick a sample and show the control worked in practice.' + figure;
  }
  if (level === 'Partial') {
    const add = topic ? topic.add : (missing ? 'the terms that are missing: ' + missing : 'the requirement as written');
    const practice = topic ? ' ' + topic.practice : '';
    const evidence = topic ? ' Keep as evidence: ' + topic.evidence + '.' : '';
    return 'Amend clause ' + (id || 'the closest clause') + ' (term match ' + score + '%). Add ' + add + '.' + practice + evidence + figure + sources + ' Assign an owner and a due date.';
  }
  const add = topic ? topic.add : (missing ? 'the terms: ' + missing : 'the requirement as written');
  const practice = topic ? ' ' + topic.practice : '';
  const evidence = topic ? ' Keep as evidence: ' + topic.evidence + '.' : '';
  const wording = 'Suggested clause: "The bank shall meet the following requirement: ' + text.replace(/"/g, "'").replace(/[.\s]+$/, '').slice(0, 220) + '. The control owner is [role], reviewed [frequency]."';
  return 'Add a new policy clause for this requirement. It should set out ' + add + '.' + practice + evidence + figure + sources + ' ' + wording + ' Assign an owner and a due date.';
}

function analyseGap(regText, polText) {
  const reqs = gapSentences(regText).filter(x => GAP_MODAL.test(x)).map((text, i) => ({ id: 'R' + (i + 1), text, t: gapTerms(text) })).filter(r => r.t.length);
  const clauses = gapSentences(polText).map((text, i) => ({ id: 'P' + (i + 1), text, t: new Set(gapTerms(text)) }));
  const rows = reqs.map(r => {
    let best = null, bestScore = 0;
    clauses.forEach(c => {
      const hit = r.t.filter(w => c.t.has(w)).length;
      const score = hit / r.t.length;
      if (score > bestScore) { bestScore = score; best = c; }
    });
    let level = bestScore >= 0.6 ? 'Covered' : bestScore >= 0.3 ? 'Partial' : 'Gap';
    const note = [];
    const reqNums = gapNumbers(r.text);
    if (best && reqNums.length && !reqNums.some(n => gapNumbers(best.text).includes(n))) {
      if (level === 'Covered') level = 'Partial';
      note.push('Figure in the requirement (' + reqNums.join(', ') + ') does not appear in the matched clause: check the value.');
    }
    const missing = best ? r.t.filter(w => !best.t.has(w)).slice(0, 8) : r.t.slice(0, 8);
    const row = { id: r.id, text: r.text, level, score: Math.round(bestScore * 100), clauseId: best ? best.id : '', clause: best ? best.text : '', missing, note: note.join(' ') };
    return { ...row, recommendation: recommend(row), decision: '', decisionNote: '', decidedBy: '', decidedAt: '' };
  });
  const counts = { Covered: 0, Partial: 0, Gap: 0 };
  rows.forEach(r => counts[r.level]++);
  return { at: new Date().toISOString().slice(0, 16).replace('T', ' '), rows, counts, reqCount: reqs.length, clauseCount: clauses.length };
}

async function documentText(table, fileTable, ownerCol, id) {
  const r = await db.execute({ sql: `SELECT extracted_text FROM ${fileTable} WHERE ${ownerCol} = ? ORDER BY id`, args: [id] });
  return r.rows.map(x => x.extracted_text).filter(Boolean).join('\n\n');
}
app.get('/api/circulars/:id/text', requireApproved, wrap(async (req, res) => {
  res.json({ text: await documentText('circulars', 'circular_files', 'circular_id', req.params.id) });
}));
app.get('/api/policies/:id/text', requireApproved, wrap(async (req, res) => {
  res.json({ text: await documentText('policies', 'policy_files', 'policy_id', req.params.id) });
}));

app.post('/api/gap-analyses', requireApproved, wrap(async (req, res) => {
  const b = req.body;
  const kind = b.targetKind === 'circular' ? 'circular' : 'policy';
  const regCirc = (await db.execute({ sql: 'SELECT ref, title FROM circulars WHERE id = ?', args: [b.circularId || 0] })).rows[0];
  let reg = String(b.reg || '');
  let pol = String(b.pol || '');
  if (!reg.trim() && regCirc) reg = await documentText('circulars', 'circular_files', 'circular_id', b.circularId);
  if (!pol.trim() && b.targetId) pol = await documentText(kind, kind === 'circular' ? 'circular_files' : 'policy_files', kind === 'circular' ? 'circular_id' : 'policy_id', b.targetId);
  if (!reg.trim() || !pol.trim()) return res.status(400).json({ error: 'Both sides need text: attach a PDF to each, or paste or upload the text.' });
  let targetLabel = 'Pasted text';
  if (b.targetId) {
    const t = kind === 'circular'
      ? (await db.execute({ sql: 'SELECT ref, title FROM circulars WHERE id = ?', args: [b.targetId] })).rows[0]
      : (await db.execute({ sql: 'SELECT name FROM policies WHERE id = ?', args: [b.targetId] })).rows[0];
    if (t) targetLabel = kind === 'circular' ? t.ref : t.name;
  }
  const regLabel = regCirc ? regCirc.ref : 'Pasted regulation text';
  const result = analyseGap(reg, pol);
  Object.assign(result, { targetKind: kind, targetId: b.targetId ? Number(b.targetId) : null, targetLabel, regLabel,
    compareLabel: (kind === 'circular' ? 'Circular vs circular' : 'Circular vs policy') });
  const r = await db.execute({ sql: 'INSERT INTO gap_analyses (name, circular_id, policy_id, result) VALUES (?, ?, ?, ?)',
    args: [b.name || '', b.circularId ? Number(b.circularId) : null, kind === 'policy' && b.targetId ? Number(b.targetId) : null, JSON.stringify(result)] });
  await audit(req.user.email, `Ran gap analysis: ${b.name || 'untitled'} (${result.counts.Gap} gaps, ${result.counts.Partial} partial)`);
  res.status(201).json({ ok: true, id: Number(r.lastInsertRowid) });
}));

app.get('/api/gap-analyses', requireApproved, wrap(async (req, res) => {
  const r = await db.execute('SELECT id, name, created_at, result FROM gap_analyses ORDER BY id DESC');
  res.json({ analyses: r.rows.map(x => ({ id: Number(x.id), name: x.name, createdAt: x.created_at, counts: JSON.parse(x.result).counts })) });
}));

app.get('/api/gap-analyses/:id', requireApproved, wrap(async (req, res) => {
  const x = (await db.execute({ sql: 'SELECT * FROM gap_analyses WHERE id = ?', args: [req.params.id] })).rows[0];
  if (!x) return res.status(404).json({ error: 'Not found.' });
  const parsed = JSON.parse(x.result);
  parsed.rows = parsed.rows.map(r => ({ decision: '', decisionNote: '', decidedBy: '', decidedAt: '', ...r,
    recommendation: recommend(r) }));
  res.json({ analysis: { id: Number(x.id), name: x.name, circularId: x.circular_id, policyId: x.policy_id, createdAt: x.created_at, ...parsed } });
}));

const DECISIONS = ['Accept', 'Take action', 'Accept risk', 'Not applicable'];
app.patch('/api/gap-analyses/:id/rows/:rowId', requireApproved, wrap(async (req, res) => {
  const b = req.body;
  if (!DECISIONS.includes(b.decision)) return res.status(400).json({ error: 'Choose a decision.' });
  const x = (await db.execute({ sql: 'SELECT * FROM gap_analyses WHERE id = ?', args: [req.params.id] })).rows[0];
  if (!x) return res.status(404).json({ error: 'Not found.' });
  const result = JSON.parse(x.result);
  const row = result.rows.find(r => r.id === req.params.rowId);
  if (!row) return res.status(404).json({ error: 'Finding not found.' });
  Object.assign(row, { decision: b.decision, decisionNote: String(b.note || '').slice(0, 1000), decidedBy: req.user.email, decidedAt: new Date().toISOString().slice(0, 16).replace('T', ' ') });
  await db.execute({ sql: 'UPDATE gap_analyses SET result = ? WHERE id = ?', args: [JSON.stringify(result), x.id] });
  await audit(req.user.email, `Decided ${row.id} in ${x.name || 'gap analysis'}: ${b.decision}`);
  res.json({ ok: true });
}));

// ---- Regulatory news feed ----
// Headlines come from regulator RSS or Atom feeds. The page refreshes them on request when the stored
// headlines are older than NEWS_MAX_AGE_MS. There is no background timer, because the free Render plan sleeps.
// Each source that fails is recorded in news_status and shown on the News page, and the others still load.
const NEWS_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const NEWS_KEEP_DAYS = 120;
const NEWS_PER_SOURCE = 50;
// Sources with a confirmed feed. The FCA address comes from a third-party feed directory and has not been
// opened from the FCA site, so a wrong address appears as an error on the News page.
// Still to confirm: CBUAE, FinCEN, FATF. OFAC retired its RSS feed in February 2025.
const NEWS_SOURCES = [
  { id: 'fca', name: 'FCA', country: 'UK', url: 'https://www.fca.org.uk/news/rss.xml', format: 'feed' },
  // K2 Integrity has no feed, so its newsroom page is read for article links. Its items are firm news and
  // appearances, not only regulatory updates.
  { id: 'k2', name: 'K2 Integrity', country: 'Global', url: 'https://www.k2integrity.com/en/newsroom/', format: 'page' },
  // CBUAE news comes from an rss.app feed, since its own site blocks automated reads.
  { id: 'cbuae', name: 'CBUAE', country: 'UAE', url: 'https://rss.app/feeds/o07lrL8trZj1NrGX.xml', format: 'feed' },
  // DFSA and ADGM news come from rss.app feeds, since their own sites block automated reads.
  { id: 'dfsa', name: 'DFSA', country: 'UAE', url: 'https://rss.app/feeds/w9cBTcg0AVrtQFD2.xml', format: 'feed' },
  { id: 'fsra', name: 'ADGM FSRA', country: 'UAE', url: 'https://rss.app/feeds/4yWcXXkyrgCZ59RO.xml', format: 'feed' }
];

function newsDecode(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ').trim();
}

// Reads <item> (RSS) and <entry> (Atom) blocks. Keeps only items with a title and an http(s) link.
function parseNewsFeed(xml) {
  const blocks = String(xml).match(/<(item|entry)[\s>][\s\S]*?<\/(item|entry)>/g) || [];
  const out = [];
  for (const b of blocks) {
    const field = name => {
      const m = b.match(new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + name + '>', 'i'));
      return m ? m[1] : '';
    };
    const title = newsDecode(field('title'));
    let link = newsDecode(field('link'));
    if (!link) { const h = b.match(/<link[^>]*\shref="([^"]+)"/i); if (h) link = newsDecode(h[1]); }
    const published = newsDecode(field('pubDate') || field('published') || field('updated') || field('dc:date'));
    if (!title || !/^https?:\/\//i.test(link)) continue;
    const t = Date.parse(published);
    out.push({ title: title.slice(0, 300), url: link.slice(0, 1000), published: Number.isNaN(t) ? '' : new Date(t).toISOString() });
    if (out.length >= NEWS_PER_SOURCE) break;
  }
  return out;
}

// Reads article links from a news listing page. Keeps links under the listing path with a headline of 20+ characters.
function parseNewsPage(html, baseUrl) {
  const base = new URL(baseUrl);
  const out = [], seen = new Set();
  const re = /<a\s[^>]*href="([^"#?]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html))) !== null) {
    let href;
    try { href = new URL(m[1].replace(/&amp;/g, '&'), base).href; } catch { continue; }
    const title = newsDecode(m[2]);
    if (!/^https?:\/\//i.test(href) || title.length < 20 || seen.has(href)) continue;
    const path = new URL(href).pathname;
    if (href === base.href || !path.startsWith(base.pathname)) continue;
    seen.add(href);
    out.push({ title: title.slice(0, 300), url: href.slice(0, 1000), published: '' });
    if (out.length >= NEWS_PER_SOURCE) break;
  }
  return out;
}

let newsRefreshing = null;
const NEWS_BOOT = Date.now();
async function refreshNews(force) {
  // Refresh when a source has never been checked, when its last check predates this server start (so a deploy
  // picks up changed source addresses), or when the oldest check is past the limit.
  const st = (await db.execute('SELECT COUNT(*) AS n, MIN(checked_at) AS c FROM news_status')).rows[0];
  const oldest = st.c ? Date.parse(st.c) : 0;
  if (!force && Number(st.n) >= NEWS_SOURCES.length && oldest >= NEWS_BOOT && Date.now() - oldest < NEWS_MAX_AGE_MS) return;
  if (!newsRefreshing) {
    newsRefreshing = (async () => {
      const now = new Date().toISOString();
      await Promise.all(NEWS_SOURCES.map(async s => {
        try {
          const res = await fetch(s.url, {
            headers: { 'User-Agent': 'regGap/1.0 (regulatory news reader)', Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9' },
            signal: AbortSignal.timeout(10000)
          });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const text = (await res.text()).slice(0, 2000000);
          const items = s.format === 'page' ? parseNewsPage(text, s.url) : parseNewsFeed(text);
          if (!items.length) throw new Error('no headlines found in the feed');
          for (const it of items) {
            await db.execute({ sql: 'INSERT OR IGNORE INTO news_items (source, country, title, url, published, fetched_at) VALUES (?, ?, ?, ?, ?, ?)',
              args: [s.id, s.country, it.title, it.url, it.published, now] });
          }
          await db.execute({ sql: `INSERT INTO news_status (source, checked_at, ok, error, items) VALUES (?, ?, 1, '', ?)
            ON CONFLICT(source) DO UPDATE SET checked_at = excluded.checked_at, ok = 1, error = '', items = excluded.items`,
            args: [s.id, now, items.length] });
        } catch (err) {
          await db.execute({ sql: `INSERT INTO news_status (source, checked_at, ok, error, items) VALUES (?, ?, 0, ?, 0)
            ON CONFLICT(source) DO UPDATE SET checked_at = excluded.checked_at, ok = 0, error = excluded.error`,
            args: [s.id, now, String(err.message || err).slice(0, 200)] });
        }
      }));
      await db.execute({ sql: 'DELETE FROM news_items WHERE fetched_at < ?', args: [new Date(Date.now() - NEWS_KEEP_DAYS * 86400000).toISOString()] });
    })().finally(() => { newsRefreshing = null; });
  }
  return newsRefreshing;
}

app.get('/api/news', requireApproved, wrap(async (req, res) => {
  try { await refreshNews(false); } catch (err) { console.error('News refresh failed:', err); }
  const items = await db.execute(`SELECT id, source, country, title, url, published FROM news_items
    ORDER BY COALESCE(NULLIF(published, ''), fetched_at) DESC LIMIT 200`);
  const status = await db.execute('SELECT source, checked_at, ok, error, items FROM news_status');
  const st = Object.fromEntries(status.rows.map(r => [r.source, r]));
  res.json({
    items: items.rows.map(r => ({ id: Number(r.id), source: r.source, country: r.country, title: r.title, url: r.url, published: r.published })),
    sources: NEWS_SOURCES.map(s => ({ id: s.id, name: s.name, country: s.country,
      checkedAt: st[s.id] ? st[s.id].checked_at : '', ok: st[s.id] ? !!st[s.id].ok : null,
      error: st[s.id] ? st[s.id].error : '', items: st[s.id] ? Number(st[s.id].items) : 0 }))
  });
}));

// Chat with an open model hosted on its own server (see docs/oracle-llm-setup.md).
// LLM_URL is the model server's HTTPS address; LLM_API_KEY is the key it checks.
const LLM_URL = (process.env.LLM_URL || '').replace(/\/+$/, '');
const LLM_API_KEY = process.env.LLM_API_KEY || '';
const LLM_SYSTEM = 'You are the regGap assistant for compliance teams at small UAE and UK financial institutions. ' +
  'Answer briefly and plainly. Say when you are not sure, and tell the user to check the regulator source before acting.';
app.post('/api/chat', requireApproved, wrap(async (req, res) => {
  if (!LLM_URL) return res.status(503).json({ error: 'The chat assistant is not set up yet.' });
  const incoming = Array.isArray(req.body && req.body.messages) ? req.body.messages : [];
  const messages = incoming.slice(-12)
    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .map(m => ({ role: m.role, content: m.content.slice(0, 4000) }));
  if (!messages.length || messages[messages.length - 1].role !== 'user') return res.status(400).json({ error: 'Send a question first.' });
  let upstream;
  try {
    upstream = await fetch(LLM_URL + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(LLM_API_KEY ? { Authorization: 'Bearer ' + LLM_API_KEY } : {}) },
      body: JSON.stringify({ messages: [{ role: 'system', content: LLM_SYSTEM }, ...messages], max_tokens: 400, temperature: 0.3, stream: false }),
      signal: AbortSignal.timeout(120000)
    });
  } catch {
    return res.status(502).json({ error: 'The assistant did not respond. It may be starting up or offline.' });
  }
  if (!upstream.ok) return res.status(502).json({ error: 'The assistant returned an error (HTTP ' + upstream.status + ').' });
  const data = await upstream.json();
  const reply = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  res.json({ reply: String(reply || '').trim() || 'No answer was returned.' });
}));

app.get('/api/overview', requireApproved, wrap(async (req, res) => {
  const circ = await db.execute(`SELECT c.*,
    (SELECT COUNT(*) FROM circular_files f WHERE f.circular_id = c.id) AS files,
    (SELECT COUNT(*) FROM actions a WHERE a.circular_id = c.id AND a.done = 0) AS open_actions
    FROM circulars c ORDER BY c.received DESC`);
  const pol = await db.execute(`SELECT p.*, (SELECT COUNT(*) FROM policy_files f WHERE f.policy_id = p.id) AS files FROM policies p ORDER BY p.name`);
  const ana = await db.execute('SELECT id, name, created_at, result FROM gap_analyses ORDER BY id DESC');
  const analyses = ana.rows.map(x => {
    const r = JSON.parse(x.result);
    r.rows = r.rows.map(f => ({ decision: '', ...f, recommendation: recommend(f) }));
    const findings = r.rows.filter(f => f.level !== 'Covered');
    const pending = findings.filter(f => !f.decision);
    return { id: Number(x.id), name: x.name, createdAt: x.created_at, compareLabel: r.compareLabel || '', regLabel: r.regLabel || '', targetLabel: r.targetLabel || '',
      counts: r.counts, pending: pending.length, findings: findings.map(f => ({ id: f.id, level: f.level, text: f.text, recommendation: f.recommendation, decision: f.decision })) };
  });
  res.json({
    circulars: circ.rows.map(c => ({ id: Number(c.id), ref: c.ref, title: c.title, regulator: c.regulator, received: c.received, deadline: c.deadline,
      signed: !!c.signed_by, assessed: !!c.assessed, files: Number(c.files), openActions: Number(c.open_actions) })),
    policies: pol.rows.map(p => ({ id: Number(p.id), name: p.name, owner: p.owner, version: p.version, approved: p.approved, reviewDue: p.review_due, files: Number(p.files) })),
    analyses
  });
}));

app.get('/api/reminders', requireApproved, wrap(async (req, res) => {
  const soon = addDays(WINDOW_DAYS);
  const now = today();
  const circs = (await db.execute({ sql: "SELECT * FROM circulars WHERE signed_by = '' AND deadline <> '' AND deadline <= ? ORDER BY deadline", args: [soon] })).rows;
  const acts = (await db.execute({ sql: 'SELECT a.*, c.ref FROM actions a JOIN circulars c ON c.id = a.circular_id WHERE a.done = 0 AND a.due <> \'\' AND a.due <= ? ORDER BY a.due', args: [soon] })).rows;
  res.json({
    today: now,
    circulars: circs.map(c => ({ ...shapeCircular(c), overdue: c.deadline < now })),
    actions: acts.map(a => ({ ...shapeAction(a), circularRef: a.ref, overdue: a.due < now }))
  });
}));

// Scheduled job calls this once a day. Emails each owner of an open action that is
// overdue or due within the window, at most once per day per action.
app.post('/api/reminders/run', wrap(async (req, res) => {
  if (!REMINDER_SECRET || req.get('x-reminder-secret') !== REMINDER_SECRET) return res.status(401).json({ error: 'Not allowed.' });
  const soon = addDays(WINDOW_DAYS);
  const now = today();
  const acts = (await db.execute({ sql: "SELECT a.*, c.ref, c.title FROM actions a JOIN circulars c ON c.id = a.circular_id WHERE a.done = 0 AND a.due <> '' AND a.due <= ? AND a.last_reminded <> ? AND a.owner_email <> ''", args: [soon, now] })).rows;
  let sent = 0;
  for (const a of acts) {
    const state = a.due < now ? 'OVERDUE' : `due ${a.due}`;
    await sendMail(a.owner_email, `[${a.ref}] Action ${state}`,
      `Hello ${a.owner},\n\nThis action is ${state}:\n${a.action}\n\nCircular: ${a.ref} - ${a.title}\n\nPlease update it in the regulatory tracker.`);
    await db.execute({ sql: 'UPDATE actions SET last_reminded = ? WHERE id = ?', args: [now, a.id] });
    sent++;
  }
  await audit('system', `Reminder run: ${sent} action reminder(s) sent`);
  res.json({ sent });
}));

// ---------- admin ----------

app.get('/api/admin/users', requireAdmin, wrap(async (req, res) => {
  const rows = (await db.execute('SELECT id, email, name, role, status, created_at FROM users ORDER BY created_at DESC')).rows;
  res.json({ users: rows.map(r => ({ id: Number(r.id), email: r.email, name: r.name, role: r.role, status: r.status, createdAt: r.created_at })) });
}));

app.post('/api/admin/users/:id', requireAdmin, wrap(async (req, res) => {
  const status = req.body.status === 'approved' ? 'approved' : req.body.status === 'rejected' ? 'rejected' : null;
  if (!status) return res.status(400).json({ error: 'Status must be approved or rejected.' });
  const u = (await db.execute({ sql: 'SELECT * FROM users WHERE id = ?', args: [req.params.id] })).rows[0];
  if (!u) return res.status(404).json({ error: 'Not found.' });
  await db.execute({ sql: 'UPDATE users SET status = ? WHERE id = ?', args: [status, u.id] });
  await audit(req.user.email, `${status === 'approved' ? 'Approved' : 'Rejected'} user ${u.email}`);
  if (status === 'approved') await sendMail(u.email, 'Your account is approved', 'You can now log in to the regulatory tracker.');
  res.json({ ok: true });
}));

app.get('/api/admin/log', requireAdmin, wrap(async (req, res) => {
  const rows = (await db.execute('SELECT * FROM audit_log ORDER BY id DESC LIMIT 300')).rows;
  res.json({ log: rows.map(r => ({ at: r.at, by: r.user_email, text: r.text })) });
}));

// ---------- startup ----------

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

async function start() {
  await initDb();
  if (ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
    const hash = await bcrypt.hash(process.env.ADMIN_PASSWORD, 12);
    await db.execute({
      sql: `INSERT INTO users (email, name, password_hash, role, status) VALUES (?, 'Administrator', ?, 'admin', 'approved')
            ON CONFLICT(email) DO UPDATE SET password_hash = excluded.password_hash, role = 'admin', status = 'approved'`,
      args: [ADMIN_EMAIL, hash]
    });
  }
  app.listen(PORT, () => console.log(`regGap listening on port ${PORT}`));
}

start().catch(err => { console.error('Startup failed:', err); process.exit(1); });
