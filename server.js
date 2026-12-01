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

// Topic library: what a policy should contain for each kind of requirement, how common market practice handles it,
// and the evidence an auditor or the regulator would expect to see. These are general practice patterns, not
// benchmarks taken from any named bank.
const GAP_TOPICS = [
  { key: 'screening', re: /sanction|screen|watch.?list|designated|adverse media|name match/i,
    add: 'the screening scope (customers, beneficial owners, related parties, counterparties), the list sources, how often lists are refreshed, and who clears potential matches',
    practice: 'Banks commonly screen at onboarding and on every list update, with potential matches cleared by a second reviewer and the reason recorded.',
    evidence: 'screening scope document, list-update log with dates, and a sample of cleared alerts with reasons' },
  { key: 'monitoring', re: /transaction monitor|monitor|scenario|threshold|alert/i,
    add: 'the monitoring scenarios and thresholds, who tunes them, and how often they are reviewed',
    practice: 'Common practice is an annual scenario and threshold review, backed by a back-test that shows how many alerts turn into reports.',
    evidence: 'scenario inventory, tuning memo, and alert-to-report conversion figures per scenario' },
  { key: 'str', re: /suspicious|STR|SAR|goAML|financial intelligence|FIU|report to/i,
    add: 'the internal escalation route from alert to MLRO decision, the time allowed at each step, and who files the report',
    practice: 'Banks usually set an internal clock for each step and keep a register that records both filed reports and the reasons for not filing.',
    evidence: 'escalation log with timestamps, the MLRO decision memo, and the filing confirmation' },
  { key: 'cdd', re: /due diligence|beneficial owner|verif|know your customer|KYC|customer risk|identify (the )?customer/i,
    add: 'the verification documents for each customer type, the beneficial-ownership threshold, and the refresh cycle by risk rating',
    practice: 'A typical design refreshes high-risk customer files more often than low-risk ones, and records the refresh date on the file.',
    evidence: 'CDD checklist per customer type, refresh schedule, and a sample of verified files' },
  { key: 'pep', re: /politically exposed|PEP\b|senior management approv/i,
    add: 'the PEP definition and classification, the source-of-wealth evidence required, and the senior management approval step',
    practice: 'Banks commonly require senior management sign-off for PEP onboarding and periodic review, with enhanced monitoring for the relationship.',
    evidence: 'PEP register, approval records, and source-of-wealth files' },
  { key: 'records', re: /retain|retention|record|keep .*years|maintain .*records/i,
    add: 'what is retained, where it is kept, for how long, and how quickly it can be produced for the regulator',
    practice: 'Many banks set a retrieval standard (for example, within a set number of working days) and test it with a sample request each year.',
    evidence: 'retention schedule, system of record for each data type, and the results of a retrieval test' },
  { key: 'risk', re: /risk assessment|risk-based|business-wide|typolog|enterprise.?wide/i,
    add: 'the scope and method of the business-wide risk assessment, its refresh cycle, and senior management sign-off',
    practice: 'It is common to refresh the assessment annually and to re-run it after a material change such as a new product or a new country.',
    evidence: 'signed risk assessment, the change log, and the approval minute' },
  { key: 'training', re: /train|awareness|course|certif/i,
    add: 'the training content by role, the frequency, the assessment at the end, and the completion target',
    practice: 'Typical programmes are role-based, run annually, and track completion for in-scope staff with escalation for overdue staff.',
    evidence: 'training matrix, completion report, and assessment results' },
  { key: 'governance', re: /board|committee|oversight|report(s|ed)? to|compliance officer|MLRO/i,
    add: 'the accountable committee or officer, the reporting frequency to the board, and the minute that records the review',
    practice: 'Banks usually report key AML metrics to the board or a risk committee each quarter and minute the discussion.',
    evidence: 'board or committee pack and minutes' },
  { key: 'timing', re: /within|no later than|days|hours|working day/i,
    add: 'the deadline in the requirement and an internal control that tracks it',
    practice: 'Banks often build the deadline into a workflow tool with reminders before the due date.',
    evidence: 'deadline tracker and evidence of on-time completion' }
];

function gapTopic(text) {
  return GAP_TOPICS.find(t => t.re.test(text)) || null;
}

function recommend(row) {
  const level = row.level, text = row.text || '', id = row.clauseId || '', score = row.score || 0;
  const topic = gapTopic(text);
  const missing = (row.missing || []).slice(0, 5).join(', ');
  const figure = row.note ? ' Check the figure: ' + row.note.replace(/^Figure in the requirement \(/, 'the requirement states ').replace(/\) does not appear.*$/, ' and the matched clause does not show it.') : '';
  if (level === 'Covered') {
    return 'Keep clause ' + id + ' (term match ' + score + '%). Test it once a year: pick a sample and show the control worked in practice.' + figure;
  }
  if (level === 'Partial') {
    const add = topic ? topic.add : (missing ? 'the terms that are missing: ' + missing : 'the requirement as written');
    const practice = topic ? ' ' + topic.practice : '';
    const evidence = topic ? ' Keep as evidence: ' + topic.evidence + '.' : '';
    return 'Amend clause ' + (id || 'the closest clause') + ' (term match ' + score + '%). Add ' + add + '.' + practice + evidence + figure + ' Assign an owner and a due date.';
  }
  const add = topic ? topic.add : (missing ? 'the terms: ' + missing : 'the requirement as written');
  const practice = topic ? ' ' + topic.practice : '';
  const evidence = topic ? ' Keep as evidence: ' + topic.evidence + '.' : '';
  const wording = 'Suggested clause: "The bank shall meet the following requirement: ' + text.replace(/"/g, "'").replace(/[.\s]+$/, "").slice(0, 220) + '. The control owner is [role], reviewed [frequency]."';
  return 'Add a new policy clause for this requirement. It should set out ' + add + '.' + practice + evidence + figure + ' ' + wording + ' Assign an owner and a due date.';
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
