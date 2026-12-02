(function () {
  const app = document.getElementById('app');
  const nav = document.getElementById('nav');
  const adminTab = document.getElementById('adminTab');
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  let me = null, view = 'dash', openId = null;
  let newsMode = 'ticker', newsCountry = 'All';
  let chatHistory = [];
  let newsPreview = null; // headline open in the reading panel: { url, title, source, country }

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      method: opts.method || 'GET',
      headers: opts.body ? { 'Content-Type': 'application/json' } : {},
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      credentials: 'same-origin'
    });
    const type = res.headers.get('content-type') || '';
    const data = type.includes('json') ? await res.json() : await res.text();
    if (!res.ok) throw new Error(data.error || 'Request failed');
    return data;
  }

  function notice(text, err) {
    return '<div class="msg' + (err ? ' err' : '') + '">' + esc(text) + '</div>';
  }

  /* ---------- login ---------- */
  function loginView(msg, isErr) {
    nav.hidden = true;
    app.innerHTML = '<div class="center card"><h2>Log in</h2>' + (msg ? notice(msg, isErr) : '') +
      '<form id="loginForm"><label>Email<input name="email" type="email" required></label>' +
      '<label>Password<input name="password" type="password" required></label>' +
      '<button class="primary">Log in</button></form>' +
      '<p class="muted">No account? <a class="link" id="showReg">Register</a></p></div>';
    document.getElementById('loginForm').onsubmit = async e => {
      e.preventDefault();
      const d = Object.fromEntries(new FormData(e.target));
      try { const r = await api('/api/login', { method: 'POST', body: d }); me = r.user; start(); }
      catch (err) { loginView(err.message, true); }
    };
    document.getElementById('showReg').onclick = () => registerView();
  }

  function registerView(msg, isErr) {
    app.innerHTML = '<div class="center card"><h2>Register</h2>' + (msg ? notice(msg, isErr) : '') +
      '<form id="regForm"><label>Name<input name="name" required></label>' +
      '<label>Email<input name="email" type="email" required></label>' +
      '<label>Password (8+ characters)<input name="password" type="password" minlength="8" required></label>' +
      '<button class="primary">Register</button></form>' +
      '<p class="muted">An administrator approves each account before you can log in.</p>' +
      '<p><a class="link" id="showLogin">Back to log in</a></p></div>';
    document.getElementById('regForm').onsubmit = async e => {
      e.preventDefault();
      try { const r = await api('/api/register', { method: 'POST', body: Object.fromEntries(new FormData(e.target)) }); loginView(r.message); }
      catch (err) { registerView(err.message, true); }
    };
    document.getElementById('showLogin').onclick = () => loginView();
  }

  /* ---------- dashboard ---------- */
  async function dashboard() {
    const r = await api('/api/reminders');
    const circ = r.circulars.map(c => '<tr><td>' + esc(c.ref) + '</td><td>' + esc(c.title) + '</td><td>' +
      esc(c.deadline) + (c.overdue ? ' <span class="over">overdue</span>' : '') + '</td></tr>').join('');
    const acts = r.actions.map(a => '<tr><td>' + esc(a.circularRef) + '</td><td>' + esc(a.action) + '</td><td>' + esc(a.owner) +
      '</td><td>' + esc(a.due) + (a.overdue ? ' <span class="over">overdue</span>' : '') + '</td></tr>').join('');
    return '<div class="card"><h2>Deadlines within the reminder window</h2>' +
      '<h3>Circulars without sign-off</h3><table><tr><th>Ref</th><th>Title</th><th>Deadline</th></tr>' +
      (circ || '<tr><td colspan=3 class="muted">Nothing due.</td></tr>') + '</table>' +
      '<h3>Open actions</h3><table><tr><th>Circular</th><th>Action</th><th>Owner</th><th>Due</th></tr>' +
      (acts || '<tr><td colspan=4 class="muted">Nothing due.</td></tr>') + '</table></div>';
  }

  /* ---------- circulars ---------- */
  async function circularList(msg, isErr) {
    const r = await api('/api/circulars');
    const rows = r.circulars.map(c => '<tr><td><a class="link" data-open="' + c.id + '">' + esc(c.ref) + '</a></td><td>' +
      esc(c.regulator) + '</td><td>' + esc(c.title) + '</td><td>' + esc(c.deadline || 'not set') + '</td><td>' +
      (c.signedBy ? '<span class="pill ok">Signed off</span>' : c.openActions + ' open action(s)') + '</td></tr>').join('');
    return '<div class="card"><h2>Add a circular</h2>' + (msg ? notice(msg, isErr) : '') +
      '<label>Circular PDF (fills the fields below from the document)<input type="file" id="addPdf" accept="application/pdf"></label>' +
      '<div id="progressBox" style="display:none"></div><div id="addStatus" class="muted" style="margin-bottom:8px"></div>' +
      '<form id="addCirc"><div class="row"><label>Reference<input name="ref" required></label>' +
      '<label>Regulator<input name="regulator" required></label>' +
      '<label>Received<input type="date" name="received" required></label>' +
      '<label>Deadline<input type="date" name="deadline"></label></div>' +
      '<label>Title<input name="title" required></label>' +
      '<label>Summary<textarea name="summary"></textarea></label>' +
      '<button class="primary">Add circular</button></form></div>' +
      '<div class="card"><table><tr><th>Ref</th><th>Regulator</th><th>Title</th><th>Deadline</th><th>Status</th></tr>' +
      (rows || '<tr><td colspan=5 class="muted">No circulars yet.</td></tr>') + '</table></div>';
  }

  async function circularDetail(id, msg, isErr) {
    const { circular: c } = await api('/api/circulars/' + id);
    const acts = c.actions.map(a => '<tr><td>' + esc(a.action) + '</td><td>' + esc(a.owner) + '<br><span class="muted">' +
      esc(a.ownerEmail) + '</span></td><td>' + esc(a.due) + '</td><td><input type="checkbox" data-done="' + a.id + '" ' +
      (a.done ? 'checked' : '') + ' style="width:auto"> ' + (a.done ? 'Done' : 'Open') + '</td>' +
      '<td><button class="danger" data-rmact="' + a.id + '">Remove</button></td></tr>').join('');
    const canSign = c.assessed && c.actions.every(a => a.done);
    const { files } = await api('/api/circulars/' + id + '/files');
    const fileRows = files.map(f => '<tr><td><a class="link" href="/api/files/' + f.id + '" target="_blank">' + esc(f.filename) +
      '</a></td><td>' + f.chars + ' characters extracted</td><td><button class="ghost" data-text="' + f.id + '">View extracted text</button></td></tr>').join('');
    const docs = '<div class="card"><h2>Documents</h2><p class="muted">Upload the circular PDF. Its text is extracted so it can be searched and used for the gap analysis.</p>' +
      '<label>Upload PDF<input type="file" id="pdfUpload" accept="application/pdf"></label>' +
      '<div id="progressBox" style="display:none"></div>' +
      '<table><tr><th>File</th><th>Text</th><th></th></tr>' + (fileRows || '<tr><td colspan=3 class="muted">No documents yet.</td></tr>') + '</table>' +
      files.map(f => '<h3>' + esc(f.filename) + '</h3><iframe title="' + esc(f.filename) + '" src="/api/files/' + f.id +
        '" style="width:100%;height:640px;border:1px solid #e5e7eb;border-radius:8px"></iframe>' +
        '<p><a class="link" href="/api/files/' + f.id + '" target="_blank">Open in a new tab</a></p>').join('') +
      '<div id="pdfText"></div></div>';
    return '<a class="link" data-back="1">&larr; All circulars</a>' +
      '<div class="card"><h2>' + esc(c.ref) + ' - ' + esc(c.title) + '</h2>' +
      '<p class="muted">' + esc(c.regulator) + ' · received ' + esc(c.received) + ' · deadline ' + esc(c.deadline || 'not set') + '</p>' +
      '<p>' + esc(c.summary) + '</p>' + docs +
      '<label><input type="checkbox" id="assessed" ' + (c.assessed ? 'checked' : '') + ' style="width:auto"> Impact assessed</label>' +
      '<label>Deadline<input type="date" id="deadline" value="' + esc(c.deadline) + '"></label></div>' +
      '<div class="card"><h2>Actions</h2>' + (msg ? notice(msg, isErr) : '') +
      '<table><tr><th>Action</th><th>Owner</th><th>Due</th><th>Done</th><th></th></tr>' +
      (acts || '<tr><td colspan=5 class="muted">No actions yet.</td></tr>') + '</table>' +
      '<h3>Add action</h3><form id="addAct"><div class="row"><label>Owner name<input name="owner" required></label>' +
      '<label>Owner email (for reminders)<input name="ownerEmail" type="email"></label>' +
      '<label>Due<input type="date" name="due" required></label></div>' +
      '<label>Action<input name="action" required></label><button class="primary">Add action</button></form></div>' +
      '<div class="card"><h2>Sign-off</h2>' +
      (c.signedBy ? '<p>Signed off by <b>' + esc(c.signedBy) + '</b> on ' + esc(c.signedAt) + '.</p>' :
        (canSign ? '<form id="signoff" class="row"><label>Name and role<input name="name" required></label>' +
          '<button class="primary" style="align-self:end">Sign off</button></form>' :
          '<p class="muted">Sign-off opens once the impact is assessed and every action is done.</p>')) +
      '<h3>Evidence</h3><button class="ghost" data-evidence="' + c.id + '">Generate evidence text</button><div id="evidence"></div></div>';
  }

  /* ---------- admin ---------- */
  async function adminView() {
    const [u, l] = await Promise.all([api('/api/admin/users'), api('/api/admin/log')]);
    const users = u.users.map(x => '<tr><td>' + esc(x.name) + '</td><td>' + esc(x.email) + '</td><td>' + esc(x.status) +
      '</td><td>' + (x.status === 'approved' ? '' : '<button class="ghost" data-approve="' + x.id + '">Approve</button> ') +
      (x.role === 'admin' ? '' : '<button class="danger" data-reject="' + x.id + '">Reject</button>') + '</td></tr>').join('');
    const log = l.log.slice(0, 100).map(x => '<tr><td>' + esc(x.at) + '</td><td>' + esc(x.by) + '</td><td>' + esc(x.text) + '</td></tr>').join('');
    return '<div class="card"><h2>Accounts</h2><table><tr><th>Name</th><th>Email</th><th>Status</th><th></th></tr>' + users + '</table></div>' +
      '<div class="card"><h2>Audit log</h2><table><tr><th>When (UTC)</th><th>By</th><th>Event</th></tr>' + log + '</table></div>';
  }

  /* ---------- bank policies ---------- */
  async function policyList(msg, isErr) {
    const { policies } = await api('/api/policies');
    const rows = policies.map(p => '<tr><td><a class="link" data-popen="' + p.id + '">' + esc(p.name) + '</a></td><td>' +
      esc(p.owner) + '</td><td>' + esc(p.version) + '</td><td>' + esc(p.approved || 'not set') + '</td><td>' +
      esc(p.reviewDue || 'not set') + '</td><td>' + p.files + ' PDF(s)</td></tr>').join('');
    return '<div class="card"><h2>Add a bank policy</h2>' + (msg ? notice(msg, isErr) : '') +
      '<label>Policy PDF (fills the fields below from the document)<input type="file" id="polAddPdf" accept="application/pdf"></label>' +
      '<div id="polProgress" style="display:none"></div><div id="polStatus" class="muted" style="margin-bottom:8px"></div>' +
      '<form id="addPol"><div class="row"><label>Policy name<input name="name" required></label>' +
      '<label>Owner<input name="owner" placeholder="e.g. MLRO"></label></div>' +
      '<div class="row"><label>Version<input name="version"></label>' +
      '<label>Approved<input type="date" name="approved"></label>' +
      '<label>Next review due<input type="date" name="reviewDue"></label></div>' +
      '<label>Summary<textarea name="summary"></textarea></label>' +
      '<button class="primary">Add policy</button></form></div>' +
      '<div class="card"><table><tr><th>Policy</th><th>Owner</th><th>Version</th><th>Approved</th><th>Next review</th><th>Documents</th></tr>' +
      (rows || '<tr><td colspan=6 class="muted">No policies yet.</td></tr>') + '</table></div>';
  }

  async function policyDetail(id, msg, isErr) {
    const { policy: p } = await api('/api/policies/' + id);
    const files = p.files.map(f => '<h3>' + esc(f.filename) + '</h3><iframe title="' + esc(f.filename) + '" src="/api/policy-files/' + f.id +
      '" style="width:100%;height:640px;border:1px solid #e5e7eb;border-radius:8px"></iframe>' +
      '<p><a class="link" href="/api/policy-files/' + f.id + '" target="_blank">Open in a new tab</a> · ' +
      '<button class="ghost" data-ptext="' + f.id + '">View extracted text</button></p>').join('');
    return '<a class="link" data-pback="1">&larr; All policies</a>' +
      '<div class="card"><h2>' + esc(p.name) + '</h2>' + (msg ? notice(msg, isErr) : '') +
      '<form id="polDetailForm"><div class="row"><label>Policy name<input name="name" value="' + esc(p.name) + '" required></label><label>Owner<input name="owner" value="' + esc(p.owner) + '"></label>' +
      '<label>Version<input name="version" value="' + esc(p.version) + '"></label>' +
      '<label>Approved<input type="date" name="approved" value="' + esc(p.approved) + '"></label>' +
      '<label>Next review due<input type="date" name="reviewDue" value="' + esc(p.reviewDue) + '"></label></div>' +
      '<label>Summary<textarea name="summary">' + esc(p.summary) + '</textarea></label>' +
      '<button class="primary">Save details</button></form></div>' +
      '<div class="card"><h2>Documents</h2><p class="muted">Upload the policy PDF. Its text is extracted for the gap analysis.</p>' +
      '<label>Upload PDF<input type="file" id="polUpload" accept="application/pdf"></label>' +
      '<div id="polProgress" style="display:none"></div>' +
      (files || '<p class="muted">No documents yet.</p>') + '<div id="polText"></div></div>';
  }

  /* ---------- overview dashboard ---------- */
  async function overviewView() {
    const [d, news] = await Promise.all([api('/api/overview'), api('/api/news').catch(() => null)]);
    const today = new Date().toISOString().slice(0, 10);
    const overdue = d.circulars.filter(c => !c.signed && c.deadline && c.deadline < today).length;
    const noPdf = d.circulars.filter(c => c.files === 0).length;
    const pending = d.analyses.reduce((n, a) => n + a.pending, 0);
    const actions = d.circulars.reduce((n, c) => n + c.openActions, 0);
    const circRows = d.circulars.map(c => '<tr><td><a class="link" data-open="' + c.id + '">' + esc(c.ref) + '</a></td><td>' + esc(c.title) +
      '</td><td>' + esc(c.deadline || 'not set') + (!c.signed && c.deadline && c.deadline < today ? ' <span class="over">overdue</span>' : '') +
      '</td><td>' + c.files + '</td><td>' + c.openActions + '</td><td><span class="pill ' + (c.signed ? 'SignedOff' : c.assessed ? 'Assessed' : 'New') + '">' +
      (c.signed ? 'Signed off' : c.assessed ? 'Assessed' : 'New') + '</span></td></tr>').join('');
    const polRows = d.policies.map(p => '<tr><td><a class="link" data-popen="' + p.id + '">' + esc(p.name) + '</a></td><td>' + esc(p.owner) +
      '</td><td>' + esc(p.version) + '</td><td>' + esc(p.reviewDue || 'not set') + '</td><td>' + p.files + '</td></tr>').join('');
    const anaCards = d.analyses.map(a => '<div class="card" style="margin-bottom:12px"><div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap">' +
      '<div><b>' + esc(a.name || 'Untitled') + '</b><div class="small">' + esc(a.compareLabel) + ': ' + esc(a.regLabel) + ' vs ' + esc(a.targetLabel) + ' · ' + esc(a.createdAt) + '</div></div>' +
      '<div><span class="pill Covered">' + a.counts.Covered + ' covered</span> <span class="pill Partial">' + a.counts.Partial + ' partial</span> <span class="pill Gap">' + a.counts.Gap + ' gap</span> ' +
      '<span class="pill">' + a.pending + ' awaiting decision</span></div></div>' +
      (a.findings.length ? '<table style="margin-top:10px"><tr><th>Finding</th><th>Result</th><th>Recommendation</th><th>Decision</th></tr>' +
        a.findings.slice(0, 6).map(f => '<tr><td style="max-width:320px">' + esc(f.text) + '</td><td><span class="pill ' + f.level + '">' + f.level + '</span></td>' +
          '<td class="small">' + esc(f.recommendation) + '</td><td>' + (f.decision ? esc(f.decision) : '<span class="over">Pending</span>') + '</td></tr>').join('') + '</table>' +
        (a.findings.length > 6 ? '<p class="small">Showing 6 of ' + a.findings.length + ' findings.</p>' : '') : '<p class="muted">No gaps or partial matches.</p>') +
      '<p><a class="link" data-gopen="' + a.id + '">Open analysis &rarr;</a></p></div>').join('');
    const strip = news && news.items.length ? '<div class="news-strip-head"><h2>Regulatory headlines</h2><a class="link" data-vgo="news">Open News &rarr;</a></div>' + tickerHtml(news.items) : '';
    return strip + '<div class="grid">' +
      '<div class="stat"><b>' + d.circulars.length + '</b><span>Circulars</span></div>' +
      '<div class="stat"><b>' + d.policies.length + '</b><span>Bank policies</span></div>' +
      '<div class="stat"><b class="' + (overdue ? 'over' : '') + '">' + overdue + '</b><span>Circulars past deadline</span></div>' +
      '<div class="stat"><b>' + noPdf + '</b><span>Circulars with no PDF</span></div>' +
      '<div class="stat"><b class="' + (pending ? 'over' : '') + '">' + pending + '</b><span>Findings awaiting decision</span></div>' +
      '<div class="stat"><b>' + actions + '</b><span>Open actions</span></div></div>' +
      '<div class="card"><h2>Circulars</h2><table><tr><th>Ref</th><th>Title</th><th>Deadline</th><th>PDFs</th><th>Open actions</th><th>Status</th></tr>' +
      (circRows || '<tr><td colspan=6 class="muted">No circulars yet.</td></tr>') + '</table></div>' +
      '<div class="card"><h2>Bank policies</h2><table><tr><th>Policy</th><th>Owner</th><th>Version</th><th>Next review</th><th>PDFs</th></tr>' +
      (polRows || '<tr><td colspan=5 class="muted">No policies yet.</td></tr>') + '</table></div>' +
      '<div class="card"><h2>Gap analysis findings</h2>' + (anaCards || '<p class="muted">No gap analysis run yet.</p>') + '</div>';
  }

  /* ---------- gap analysis ---------- */
  let gapTab = 'input', gapCurrent = null;
  function gapTabs() {
    return '<div class="tabs"><button class="ghost' + (gapTab === 'input' ? ' on' : '') + '" data-gtab="input">1. Inputs</button> ' +
      '<button class="ghost' + (gapTab === 'result' ? ' on' : '') + '" data-gtab="result">2. Results</button></div>';
  }
  async function gapView(msg, isErr) {
    const [{ circulars }, { policies }, { analyses }] = await Promise.all([api('/api/circulars'), api('/api/policies'), api('/api/gap-analyses')]);
    if (gapTab === 'input') {
      const cOpts = '<option value="">Paste text instead</option>' + circulars.map(c => '<option value="' + c.id + '">' + esc(c.ref + ' - ' + c.title) + '</option>').join('');
      const pOpts = '<option value="">Paste text instead</option>' + policies.map(p => '<option value="' + p.id + '">' + esc(p.name) + '</option>').join('');
      return gapTabs() + '<div class="card"><h2>Gap analysis: regulation against internal policy</h2>' + (msg ? notice(msg, isErr) : '') +
        '<p class="muted">Pick a circular and a policy. Their extracted PDF text is used. Or upload or paste text. The screen finds requirement sentences (words such as must, shall, retain, verify) and matches each to the closest policy clause. Every finding needs review by a compliance professional.</p>' +
        '<form id="gapForm"><div class="row">' +
        '<label>Analysis name<input name="name" placeholder="e.g. Operational risk vs OPS-POL-01"></label>' +
        '<label>Regulation (circular)<select name="circularId">' + cOpts + '</select></label>' +
        '<label>Compare against<select name="target"><optgroup label="Policy">' + policies.map(p => '<option value="policy:' + p.id + '">' + esc(p.name) + '</option>').join('') +
        '</optgroup><optgroup label="Circular">' + circulars.map(c => '<option value="circular:' + c.id + '">' + esc(c.ref) + '</option>').join('') + '</optgroup></select></label></div>' +
        '<div class="row"><label>Upload regulation text (.txt or .md)<input type="file" accept=".txt,.md,.csv" data-file="reg"></label>' +
        '<label>Upload policy text (.txt or .md)<input type="file" accept=".txt,.md,.csv" data-file="pol"></label></div>' +
        '<label>Regulatory requirements text<textarea name="reg" id="regText"></textarea></label>' +
        '<label>Internal policy text<textarea name="pol" id="polText"></textarea></label>' +
        '<button class="primary">Run gap analysis</button></form></div>';
    }
    const id = gapCurrent || (analyses[0] && analyses[0].id);
    if (!id) return gapTabs() + '<div class="card muted">No analysis run yet. Use step 1 first.</div>';
    const { analysis: g } = await api('/api/gap-analyses/' + id);
    const runs = analyses.map(a => '<option value="' + a.id + '"' + (a.id === id ? ' selected' : '') + '>' + esc(a.name || 'Untitled') + ' · ' + esc(a.createdAt) + '</option>').join('');
    const rows = g.rows.map(r => {
      const decided = r.decision ? '<span class="pill ' + (r.decision === 'Take action' ? 'Partial' : 'Covered') + '">' + esc(r.decision) + '</span>' +
        (r.decisionNote ? '<div class="small">' + esc(r.decisionNote) + '</div>' : '') + '<div class="small">by ' + esc(r.decidedBy) + ' · ' + esc(r.decidedAt) + '</div>' : '';
      const form = r.level === 'Covered' ? '<span class="small">No decision needed</span>' :
        '<div class="decide"><select id="dec-' + esc(r.id) + '">' + ['', 'Take action', 'Accept risk', 'Accept', 'Not applicable'].map(d => '<option' + (d === r.decision ? ' selected' : '') + '>' + esc(d) + '</option>').join('') + '</select>' +
        '<input id="note-' + esc(r.id) + '" placeholder="Reason or owner" value="' + esc(r.decisionNote) + '">' +
        '<button class="ghost" data-decide="' + esc(r.id) + '" data-analysis="' + g.id + '">Save decision</button></div>';
      return '<tr><td>' + esc(r.id) + '</td><td style="max-width:300px">' + esc(r.text) + '</td>' +
        '<td><span class="pill ' + r.level + '">' + r.level + '</span><br><span class="small">' + r.score + '% match</span></td>' +
        '<td class="clause">' + (r.clause ? '<b>' + esc(r.clauseId) + ':</b> ' + esc(r.clause) : '<span class="muted">No related clause found</span>') +
        (r.missing.length && r.level !== 'Covered' ? '<br>Terms not found: ' + esc(r.missing.join(', ')) : '') +
        (r.note ? '<br><span class="over">' + esc(r.note) + '</span>' : '') + '</td>' +
        '<td><div class="rec">' + esc(r.recommendation || '') + '</div></td>' +
        '<td>' + form + (decided ? '<div style="margin-top:6px">' + decided + '</div>' : '') + '</td></tr>';
    }).join('');
    const open = g.rows.filter(r => r.level !== 'Covered');
    const cOpts = circulars.map(c => '<option value="' + c.id + '"' + (c.id === g.circularId ? ' selected' : '') + '>' + esc(c.ref) + '</option>').join('');
    return gapTabs() + (msg ? notice(msg, isErr) : '') +
      '<div class="card"><label>Analysis<select data-gview="1">' + runs + '</select></label></div>' +
      '<div class="grid">' +
      '<div class="stat"><b>' + g.counts.Covered + '</b><span><span class="pill Covered">Covered</span></span></div>' +
      '<div class="stat"><b>' + g.counts.Partial + '</b><span><span class="pill Partial">Partial</span></span></div>' +
      '<div class="stat"><b>' + g.counts.Gap + '</b><span><span class="pill Gap">Gap</span></span></div></div>' +
      '<div class="card"><h2>' + esc(g.name || 'Gap analysis') + '</h2><p class="muted">' + esc(g.compareLabel || '') + ': ' + esc(g.regLabel || '') + ' vs ' + esc(g.targetLabel || '') +
      ' · run ' + esc(g.createdAt) + ' · ' + g.reqCount + ' requirement sentences · ' + g.clauseCount + ' clauses in the comparison text</p>' +
      '<table><tr><th>Req</th><th>Requirement</th><th>Result</th><th>Closest policy clause</th><th>Recommendation</th><th>Decision</th></tr>' +
      (rows || '<tr><td colspan=6 class="muted">No requirement sentences found. Check the text includes words such as must or shall.</td></tr>') + '</table></div>' +
      '<div class="card"><h2>Turn gaps into actions</h2>' +
      (open.length ? '<form id="gapToActions" class="row"><label>Circular to attach to<select name="circularId">' + cOpts + '</select></label>' +
        '<label>Owner<input name="owner" required></label><label>Due<input type="date" name="due" required></label>' +
        '<input type="hidden" name="analysisId" value="' + g.id + '"><button class="primary" style="align-self:end">Add ' + open.length + ' open items</button></form>' :
        '<p class="muted">No open gaps or partial matches.</p>') + '</div>' +
      '<div class="card"><h2>Export text</h2><button class="ghost" data-gaptext="' + g.id + '">Generate gap report text</button><div id="gaptext"></div></div>';
  }

  function gapReportText(g) {
    const out = ['GAP ANALYSIS REPORT - ' + (g.name || 'Untitled'), 'Run: ' + g.createdAt + ' UTC',
      'Covered: ' + g.counts.Covered + '   Partial: ' + g.counts.Partial + '   Gap: ' + g.counts.Gap,
      'Method: keyword screen. Every finding needs review by a compliance professional.', ''];
    g.rows.forEach(r => {
      out.push(r.id + ' [' + r.level + ', ' + r.score + '% match] ' + r.text);
      out.push('   Closest clause: ' + (r.clause ? r.clauseId + ' ' + r.clause : 'none'));
      if (r.missing.length && r.level !== 'Covered') out.push('   Terms not found: ' + r.missing.join(', '));
      if (r.note) out.push('   Note: ' + r.note);
    });
    return out.join('\n');
  }

  /* ---------- regulatory news ---------- */
  async function newsView() {
    const data = await api('/api/news');
    const countries = ['All', ...new Set(data.sources.map(s => s.country))];
    const items = data.items.filter(i => newsCountry === 'All' || i.country === newsCountry);
    const dateOf = iso => iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
    const checked = data.sources.map(s => s.checkedAt).filter(Boolean).sort().pop();
    const modes = [['ticker', 'Ticker'], ['list', 'List']].map(([k, label]) =>
      '<button data-nmode="' + k + '" class="' + (newsMode === k ? 'on' : '') + '">' + label + '</button>').join('');
    const filter = '<label class="small">Country <select data-ncountry>' + countries.map(c =>
      '<option' + (c === newsCountry ? ' selected' : '') + '>' + esc(c) + '</option>').join('') + '</select></label>';
    let body;
    if (!items.length) {
      body = '<div class="card"><p class="muted">No headlines yet. Some sources may be unreachable; see the status list below.</p></div>';
    } else if (newsMode === 'ticker') {
      body = tickerHtml(items);
    } else {
      body = '<div class="card"><ul class="news-list">' + items.map(i => '<li><a href="' + esc(i.url) + '" ' + linkAttrs(i) + '>' +
        esc(i.title) + '</a><div class="small"><b>' + esc(i.country) + '</b> · ' + esc(i.source) + (i.published ? ' · ' + esc(dateOf(i.published)) : '') + '</div></li>').join('') + '</ul></div>';
    }
    const status = '<div class="card"><h2>Sources</h2><table>' + data.sources.map(s => '<tr><td>' + esc(s.name) + ' (' + esc(s.country) + ')</td><td>' +
      (s.ok ? '<span class="pill Covered">' + s.items + ' headlines</span>' : s.ok === false ? '<span class="pill Gap">Not available</span> <span class="small">' + esc(s.error) + '</span>' : '<span class="muted">Not checked yet</span>') +
      '</td><td class="small">' + (s.checkedAt ? 'checked ' + esc(dateOf(s.checkedAt)) : '') + '</td></tr>').join('') + '</table></div>';
    return '<div class="card"><h2>Regulatory news</h2><div class="news-tools"><div class="small">Headlines from regulator feeds. Each one opens the original page.' +
      (checked ? ' Last checked ' + esc(dateOf(checked)) + '.' : '') + '</div><div class="news-controls">' + filter +
      '<div class="seg">' + modes + '</div></div></div></div>' +
      '<div class="news-split"><div class="news-main">' + body + '</div>' + newsPaneHtml() + '</div>' + status;
  }

  // Data attributes that send a headline to the reading panel instead of a new tab.
  function linkAttrs(i) {
    return 'data-nopen="' + esc(i.url) + '" data-ntitle="' + esc(i.title) + '" data-nsource="' + esc(i.source) + '" data-ncountry="' + esc(i.country) + '"';
  }

  function tickerHtml(items) {
    const dateOf = iso => iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
    const group = items.map(i => '<a class="tick" href="' + esc(i.url) + '" ' + linkAttrs(i) + '><b>' + esc(i.country) + '</b> ' +
      esc(i.title) + ' <span>' + esc(i.source) + (i.published ? ' · ' + esc(dateOf(i.published)) : '') + '</span></a>').join('<span class="sep">•</span>');
    return '<div class="ticker" style="--dur:' + Math.max(30, items.length * 6) + 's" aria-label="Regulatory headlines">' +
      '<div class="ticker-track"><div>' + group + '<span class="sep">•</span></div><div aria-hidden="true">' + group + '<span class="sep">•</span></div></div></div>' +
      '<div class="ticker-ctl"><button data-npause>Pause</button> <span class="small">Moves on its own. Hover pauses it; use the button to pause for good.</span></div>';
  }

  function newsPaneHtml() {
    if (!newsPreview) return '<aside class="news-pane"><p class="muted">Select a headline to read it here.</p></aside>';
    const p = newsPreview;
    return '<aside class="news-pane"><b>' + esc(p.title) + '</b><div class="small">' + esc(p.country) + ' · ' + esc(p.source) + '</div>' +
      '<p class="small">If the page stays blank, the site does not allow display here. <a class="link" href="' + esc(p.url) + '" target="_blank" rel="noopener noreferrer">Open the original page</a>.</p>' +
      '<iframe src="' + esc(p.url) + '" title="' + esc(p.title) + '" referrerpolicy="no-referrer" sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"></iframe></aside>';
  }

  /* ---------- chat with the regGap assistant ---------- */
  function mountChat() {
    if (document.getElementById('chat-fab')) return;
    const fab = document.createElement('button');
    fab.id = 'chat-fab';
    fab.type = 'button';
    fab.title = 'Ask the regGap assistant';
    fab.setAttribute('aria-label', 'Open the regGap assistant');
    fab.innerHTML = '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path fill="#ffffff" d="M4 4h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5 4v-4H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z"/></svg>';
    const panel = document.createElement('section');
    panel.id = 'chat-panel';
    panel.hidden = true;
    panel.setAttribute('aria-label', 'regGap assistant');
    panel.innerHTML = '<div class="chat-head"><b>regGap assistant</b><button type="button" id="chat-close" aria-label="Close">&times;</button></div>' +
      '<div id="chat-log" class="chat-log"></div>' +
      '<form id="chat-form" class="chat-form"><input id="chat-input" maxlength="2000" autocomplete="off" placeholder="Ask about a circular, policy or regulation"><button type="submit">Send</button></form>' +
      '<p class="small chat-note">Answers come from an open model. Check the regulator source before acting.</p>';
    document.body.append(fab, panel);
    fab.onclick = () => {
      panel.hidden = !panel.hidden;
      if (!panel.hidden) document.getElementById('chat-input').focus();
    };
    document.getElementById('chat-close').onclick = () => { panel.hidden = true; };
    document.getElementById('chat-form').onsubmit = sendChat;
    renderChat();
  }

  function renderChat() {
    const log = document.getElementById('chat-log');
    if (!log) return;
    log.innerHTML = chatHistory.length
      ? chatHistory.map(m => '<div class="chat-msg ' + m.role + (m.error ? ' error' : '') + '">' + esc(m.content) + '</div>').join('')
      : '<p class="small muted">Ask a question to start.</p>';
    log.scrollTop = log.scrollHeight;
  }

  async function sendChat(e) {
    e.preventDefault();
    const input = document.getElementById('chat-input');
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    const history = chatHistory.filter(m => !m.pending && !m.error);
    chatHistory.push({ role: 'user', content: text });
    chatHistory.push({ role: 'assistant', content: 'Thinking...', pending: true });
    renderChat();
    try {
      const data = await api('/api/chat', { method: 'POST', body: { messages: [...history, { role: 'user', content: text }] } });
      chatHistory[chatHistory.length - 1] = { role: 'assistant', content: data.reply };
    } catch (err) {
      chatHistory[chatHistory.length - 1] = { role: 'assistant', content: err.message || 'The assistant could not answer.', error: true };
    }
    renderChat();
  }

  /* ---------- rendering and events ---------- */
  async function render(msg, isErr) {
    nav.hidden = false;
    mountChat();
    adminTab.hidden = me.role !== 'admin';
    document.querySelectorAll('nav button[data-v]').forEach(b => b.classList.toggle('on', b.dataset.v === view));
    try {
      let html;
      if (view === 'ov') html = await overviewView();
      else if (view === 'dash') html = await dashboard();
      else if (view === 'circ' && openId) html = await circularDetail(openId, msg, isErr);
      else if (view === 'circ') html = await circularList(msg, isErr);
      else if (view === 'pol' && openId) html = await policyDetail(openId, msg, isErr);
      else if (view === 'pol') html = await policyList(msg, isErr);
      else if (view === 'gap') html = await gapView(msg, isErr);
      else if (view === 'news') html = await newsView();
      else html = await adminView();
      app.innerHTML = html;
    } catch (err) {
      app.innerHTML = notice(err.message, true);
    }
  }

  function start() { view = 'ov'; openId = null; render(); }

  nav.addEventListener('click', e => {
    if (e.target.id === 'logout') { api('/api/logout', { method: 'POST' }).then(() => { me = null; loginView('Logged out.'); }); return; }
    if (e.target.dataset.v) { view = e.target.dataset.v; openId = null; render(); }
  });

  app.addEventListener('click', async e => {
    const t = e.target;
    try {
      const nl = t.closest && t.closest('[data-nopen]');
      if (nl && !(e.ctrlKey || e.metaKey || e.shiftKey)) {
        e.preventDefault();
        newsPreview = { url: nl.dataset.nopen, title: nl.dataset.ntitle, source: nl.dataset.nsource, country: nl.dataset.ncountry };
        view = 'news'; openId = null; return render();
      }
      if (t.dataset.vgo) { view = t.dataset.vgo; openId = null; return render(); }
      if (t.dataset.open) { view = 'circ'; openId = t.dataset.open; return render(); }
      if (t.dataset.back) { openId = null; return render(); }
      if (t.dataset.nmode) { newsMode = t.dataset.nmode; return render(); }
      if (t.dataset.npause) { const tk = document.querySelector('.ticker'); if (tk) { tk.classList.toggle('paused'); t.textContent = tk.classList.contains('paused') ? 'Play' : 'Pause'; } return; }
      if (t.dataset.gtab) { gapTab = t.dataset.gtab; return render(); }
      if (t.dataset.gopen) { view = 'gap'; gapTab = 'result'; gapCurrent = t.dataset.gopen; openId = null; return render(); }
      if (t.dataset.decide) {
        const decision = document.getElementById('dec-' + t.dataset.decide).value;
        const note = document.getElementById('note-' + t.dataset.decide).value;
        if (!decision) return render('Choose a decision first.', true);
        await api('/api/gap-analyses/' + t.dataset.analysis + '/rows/' + t.dataset.decide, { method: 'PATCH', body: { decision, note } });
        gapCurrent = t.dataset.analysis;
        return render('Decision saved for ' + t.dataset.decide + '.');
      }
      if (t.dataset.gaptext) {
        const { analysis: g } = await api('/api/gap-analyses/' + t.dataset.gaptext);
        document.getElementById('gaptext').innerHTML = '<pre id="gtxt">' + esc(gapReportText(g)) + '</pre><button class="ghost" data-copy="gtxt">Copy</button> <span class="muted" id="copyMsg"></span>';
        return;
      }
      if (t.dataset.copy) {
        const txt = document.getElementById(t.dataset.copy).textContent;
        try { await navigator.clipboard.writeText(txt); document.getElementById('copyMsg').textContent = 'Copied.'; }
        catch (err) { document.getElementById('copyMsg').textContent = 'Copy blocked here: select the text and copy it.'; }
        return;
      }
      if (t.dataset.popen) { view = 'pol'; openId = t.dataset.popen; return render(); }
      if (t.dataset.pback) { openId = null; return render(); }
      if (t.dataset.ptext) {
        const { text } = await api('/api/policy-files/' + t.dataset.ptext + '/text');
        document.getElementById('polText').innerHTML = '<pre>' + esc(text || 'No text could be extracted from this PDF (it may be a scanned image).') + '</pre>';
        return;
      }
      if (t.dataset.rmact) { await api('/api/actions/' + t.dataset.rmact, { method: 'DELETE' }); return render('Action removed.'); }
      if (t.dataset.approve) { await api('/api/admin/users/' + t.dataset.approve, { method: 'POST', body: { status: 'approved' } }); return render(); }
      if (t.dataset.reject) { await api('/api/admin/users/' + t.dataset.reject, { method: 'POST', body: { status: 'rejected' } }); return render(); }
      if (t.dataset.text) {
        const { text } = await api('/api/files/' + t.dataset.text + '/text');
        document.getElementById('pdfText').innerHTML = '<pre>' + esc(text || 'No text could be extracted from this PDF (it may be a scanned image).') + '</pre>';
      }
      if (t.dataset.evidence) {
        const txt = await api('/api/circulars/' + t.dataset.evidence + '/evidence');
        document.getElementById('evidence').innerHTML = '<pre>' + esc(txt) + '</pre>';
      }
    } catch (err) { render(err.message, true); }
  });

  /* ---------- upload helpers ---------- */
  function xhrUpload(url, file, headers, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', url);
      for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
      xhr.upload.onprogress = e => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
      xhr.onload = () => {
        let body = {};
        try { body = JSON.parse(xhr.responseText); } catch (err) { body = {}; }
        resolve({ ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status, body });
      };
      xhr.onerror = () => reject(new Error('Upload failed. Check your connection and try again.'));
      xhr.send(file);
    });
  }
  function setProgress(id, label, pct) {
    const box = document.getElementById(id);
    if (!box) return;
    const width = pct == null ? 100 : Math.round(pct * 100);
    box.style.display = 'block';
    box.innerHTML = '<div class="muted" style="margin-bottom:4px">' + esc(label) + ' ' + (pct == null ? '' : width + '%') + '</div>' +
      '<div style="background:#e5e7eb;border-radius:6px;height:10px;overflow:hidden"><div style="height:10px;width:' + width +
      '%;background:#2563eb;transition:width .2s;' + (pct == null ? 'opacity:.5' : '') + '"></div></div>';
  }
  function hideProgress(id) {
    const box = document.getElementById(id);
    if (box) { box.style.display = 'none'; box.innerHTML = ''; }
  }
  function setStatus(id, text, isErr) {
    const el = document.getElementById(id);
    if (el) { el.textContent = text; el.style.color = isErr ? '#b91c1c' : ''; }
  }

  app.addEventListener('change', async e => {
    const t = e.target;
    try {
      if (t.dataset.done) { await api('/api/actions/' + t.dataset.done, { method: 'PATCH', body: { done: t.checked } }); return render('Action updated.'); }
      if (t.id === 'addPdf') {
        const file = t.files[0];
        if (!file) return;
        window.__pendingPdf = file;
        setStatus('addStatus', '');
        try {
          setProgress('progressBox', 'Uploading ' + file.name, 0);
          const { ok, body } = await xhrUpload('/api/circulars/extract', file, { 'Content-Type': 'application/pdf' }, p => setProgress('progressBox', 'Uploading ' + file.name, p));
          if (!ok) throw new Error(body.error || 'Could not read the PDF.');
          setProgress('progressBox', 'Reading the PDF text', null);
          const form = document.getElementById('addCirc');
          for (const [k, v] of Object.entries(body.fields)) {
            const input = form.elements[k];
            if (input && v && !input.value) input.value = v;
          }
          hideProgress('progressBox');
          setStatus('addStatus', body.chars ? 'Fields filled from the PDF. Check them, then click Add circular; the PDF is attached when it is saved.' : 'No text could be read from this PDF, so fill the fields yourself. The PDF will still be attached when you save.');
        } catch (err) {
          hideProgress('progressBox');
          setStatus('addStatus', err.message, true);
        }
        return;
      }
      if (t.dataset.gview) { gapCurrent = t.value; return render(); }
      if (t.dataset.ncountry) { newsCountry = t.value; return render(); }
      if (t.dataset.file) {
        const f = t.files && t.files[0];
        if (!f) return;
        const text = await f.text();
        document.getElementById(t.dataset.file === 'reg' ? 'regText' : 'polText').value = text;
        return;
      }
      if (t.id === 'polAddPdf') {
        const file = t.files[0];
        if (!file) return;
        window.__pendingPol = file;
        setStatus('polStatus', '');
        try {
          setProgress('polProgress', 'Uploading ' + file.name, 0);
          const { ok, body } = await xhrUpload('/api/policies/extract', file, { 'Content-Type': 'application/pdf' }, p => setProgress('polProgress', 'Uploading ' + file.name, p));
          if (!ok) throw new Error(body.error || 'Could not read the PDF.');
          setProgress('polProgress', 'Reading the PDF text', null);
          const form = document.getElementById('addPol');
          for (const [k, v] of Object.entries(body.fields)) {
            const input = form.elements[k];
            if (input && v && !input.value) input.value = v;
          }
          hideProgress('polProgress');
          setStatus('polStatus', body.chars ? 'Fields filled from the PDF. Check them, then click Add policy; the PDF is attached when it is saved.' : 'No text could be read from this PDF, so fill the fields yourself. The PDF will still be attached when you save.');
        } catch (err) {
          hideProgress('polProgress');
          setStatus('polStatus', err.message, true);
        }
        return;
      }
      if (t.id === 'polUpload') {
        const file = t.files[0];
        if (!file) return;
        try {
          setProgress('polProgress', 'Uploading ' + file.name, 0);
          const { ok, body } = await xhrUpload('/api/policies/' + openId + '/pdf', file,
            { 'Content-Type': 'application/pdf', 'X-Filename': encodeURIComponent(file.name) }, p => setProgress('polProgress', 'Uploading ' + file.name, p));
          if (!ok) throw new Error(body.error || 'Upload failed.');
          setProgress('polProgress', 'Reading the PDF text', null);
          hideProgress('polProgress');
          return render(body.chars ? 'PDF attached and text extracted (' + body.chars + ' characters).' : 'PDF attached, but no text could be extracted.');
        } catch (err) {
          hideProgress('polProgress');
          return render(err.message, true);
        }
      }
      if (t.id === 'pdfUpload') {
        const file = t.files[0];
        if (!file) return;
        try {
          setProgress('progressBox', 'Uploading ' + file.name, 0);
          const { ok, body } = await xhrUpload('/api/circulars/' + openId + '/pdf', file,
            { 'Content-Type': 'application/pdf', 'X-Filename': encodeURIComponent(file.name) }, p => setProgress('progressBox', 'Uploading ' + file.name, p));
          if (!ok) throw new Error(body.error || 'Upload failed.');
          setProgress('progressBox', 'Reading the PDF text', null);
          const sg = body.suggestions || {};
          const hint = (sg.ref ? ' Detected reference: ' + sg.ref + '.' : '') + (sg.effective ? ' Detected effective date: ' + sg.effective + '.' : '');
          hideProgress('progressBox');
          return render((body.chars ? 'PDF attached and text extracted (' + body.chars + ' characters).' : 'PDF attached, but no text could be extracted.') + hint);
        } catch (err) {
          hideProgress('progressBox');
          setStatus('progressBox', err.message, true);
          return render(err.message, true);
        }
      }
      if (t.id === 'assessed') { await api('/api/circulars/' + openId, { method: 'PATCH', body: { assessed: t.checked } }); return render('Saved.'); }
      if (t.id === 'deadline') { await api('/api/circulars/' + openId, { method: 'PATCH', body: { deadline: t.value } }); return render('Deadline saved.'); }
    } catch (err) { render(err.message, true); }
  });

  app.addEventListener('submit', async e => {
    e.preventDefault();
    const f = e.target;
    const d = Object.fromEntries(new FormData(f));
    try {
      if (f.id === 'addCirc') {
        const file = window.__pendingPdf;
        setStatus('addStatus', '');
        try {
          setProgress('progressBox', 'Saving circular', null);
          const created = await api('/api/circulars', { method: 'POST', body: d });
          if (file && created.id) {
            setProgress('progressBox', 'Attaching ' + file.name, 0);
            const up = await xhrUpload('/api/circulars/' + created.id + '/pdf', file,
              { 'Content-Type': 'application/pdf', 'X-Filename': encodeURIComponent(file.name) }, p => setProgress('progressBox', 'Attaching ' + file.name, p));
            if (!up.ok) throw new Error(up.body.error || 'The circular was saved, but the PDF could not be attached.');
          }
          window.__pendingPdf = null;
          hideProgress('progressBox');
          return circularListAfter('Circular added.');
        } catch (err) {
          hideProgress('progressBox');
          setStatus('addStatus', err.message, true);
          return;
        }
      }
      if (f.id === 'gapForm') {
        const [targetKind, targetId] = String(d.target || 'policy:').split(':');
        const body = { name: d.name, circularId: d.circularId, targetKind, targetId, reg: d.reg, pol: d.pol };
        const created = await api('/api/gap-analyses', { method: 'POST', body });
        gapCurrent = created.id; gapTab = 'result';
        return render('Gap analysis run.');
      }
      if (f.id === 'gapToActions') {
        const { analysis: g } = await api('/api/gap-analyses/' + d.analysisId);
        const items = g.rows.filter(r => r.level !== 'Covered');
        for (const r of items) {
          await api('/api/circulars/' + d.circularId + '/actions', { method: 'POST', body: {
            action: (r.level === 'Gap' ? 'Close gap ' : 'Review partial match ') + r.id + ': ' + r.text.slice(0, 180), owner: d.owner, due: d.due } });
        }
        view = 'circ'; openId = d.circularId;
        return render('Added ' + items.length + ' open items to the circular.');
      }
      if (f.id === 'addPol') {
        const file = window.__pendingPol;
        setStatus('polStatus', '');
        try {
          setProgress('polProgress', 'Saving policy', null);
          const created = await api('/api/policies', { method: 'POST', body: d });
          if (file) {
            setProgress('polProgress', 'Attaching ' + file.name, 0);
            const up = await xhrUpload('/api/policies/' + created.id + '/pdf', file,
              { 'Content-Type': 'application/pdf', 'X-Filename': encodeURIComponent(file.name) }, p => setProgress('polProgress', 'Attaching ' + file.name, p));
            if (!up.ok) throw new Error(up.body.error || 'The policy was saved, but the PDF could not be attached.');
          }
          window.__pendingPol = null;
          hideProgress('polProgress');
          view = 'pol'; openId = created.id;
          return render('Policy added.');
        } catch (err) {
          hideProgress('polProgress');
          setStatus('polStatus', err.message, true);
          return;
        }
      }
      if (f.id === 'polDetailForm') { await api('/api/policies/' + openId, { method: 'PATCH', body: d }); return render('Details saved.'); }
      if (f.id === 'addAct') { await api('/api/circulars/' + openId + '/actions', { method: 'POST', body: d }); return render('Action added.'); }
      if (f.id === 'signoff') { await api('/api/circulars/' + openId + '/signoff', { method: 'POST', body: d }); return render('Signed off.'); }
    } catch (err) { render(err.message, true); }
  });

  function circularListAfter(msg) { view = 'circ'; openId = null; render(msg); }

  /* ---------- boot ---------- */
  (async function boot() {
    try {
      const r = await api('/api/me');
      if (r.user) { me = r.user; start(); } else loginView();
    } catch (err) { loginView(err.message, true); }
  })();
})();
