const $ = (id) => document.getElementById(id);

// ---- tab switching --------------------------------------------------------
document.querySelectorAll('.tab-btn').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((t) => t.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((c) => c.classList.remove('active'));
    tab.classList.add('active');
    const target = $(tab.dataset.tab);
    if (target) target.classList.add('active');
  });
});

// ---- theme management -----------------------------------------------------
async function applyTheme(theme) {
  const active = theme || 'dark';
  document.documentElement.dataset.theme = active;
  if ($('themeSelect')) $('themeSelect').value = active;
}

$('theme-toggle').onclick = async () => {
  const current = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  const next = current === 'light' ? 'dark' : 'light';
  applyTheme(next);
  await chrome.storage.local.set({ theme: next });
};

$('themeSelect').onchange = async () => {
  const selected = $('themeSelect').value;
  applyTheme(selected);
  await chrome.storage.local.set({ theme: selected });
};

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.theme) {
    applyTheme(changes.theme.newValue);
  }
});

// ---- settings (own API key / model) --------------------------------------
async function loadSettings() {
  const s = await chrome.storage.local.get(['apiKey', 'model', 'theme']);
  applyTheme(s.theme);
  $('apiKey').value = s.apiKey || '';
  $('model').value = s.model || '';
}
$('save').onclick = async () => {
  const theme = $('themeSelect').value;
  await chrome.storage.local.set({
    apiKey: $('apiKey').value.trim(),
    model: $('model').value.trim(),
    theme,
  });
  applyTheme(theme);
  $('saved').classList.add('show');
  setTimeout(() => $('saved').classList.remove('show'), 1500);
};

// ---- redaction kinds -------------------------------------------------------
const KIND_LABEL = { field: 'FIELD', face: 'FACE' };
const kindLabel = (k) => KIND_LABEL[k] || String(k).toUpperCase();

function tally(kinds) {
  const t = {};
  for (const k of kinds || []) t[k] = (t[k] || 0) + 1;
  return t;
}

// ---- hero / status pill ----------------------------------------------------
const PILL_LABEL = {
  idle: 'Idle', running: 'Privacy boundary active', done: 'Protected — run complete',
  error: 'Attention needed', stopped: 'Run stopped',
};
const HERO_LABEL = {
  idle: 'No active session', running: 'Privacy boundary active', done: 'Protected — run complete',
  error: 'Run stopped — see last step', stopped: 'Run stopped',
};

function classify(d) {
  const steps = d.steps || [];
  if (!steps.length && !d.running && !d.done) return 'idle';
  if (d.running) return 'running';
  if (d.done) return 'done';
  const last = steps[steps.length - 1];
  const hasError = last && ((last.decision && last.decision.error)
    || (last.exec && last.exec.ok === false));
  return hasError ? 'error' : 'stopped';
}

function renderHero(d) {
  const state = classify(d);
  $('pill').dataset.state = state;
  $('pill-text').textContent = PILL_LABEL[state] || state;
  $('hero-status').dataset.state = state;
  $('hero-status-text').textContent = HERO_LABEL[state] || state;

  $('hero-task').textContent = d.task || 'no task running';
  const steps = d.steps || [];
  if (!steps.length) {
    $('hero-step').textContent = d.running ? 'starting…' : '—';
  } else if (d.done) {
    $('hero-step').textContent = `Completed in ${steps.length} step${steps.length === 1 ? '' : 's'}`;
  } else {
    $('hero-step').textContent = `Step ${steps.length}${d.running ? ' — in progress' : ''}`;
  }
}

// ---- privacy pipeline --------------------------------------------------------
function stageStatuses(d) {
  const steps = d.steps || [];
  const last = steps[steps.length - 1];
  const s = {
    browser: 'pending', detect: 'pending', redact: 'pending', sanitize: 'pending', ai: 'pending', action: 'pending',
  };
  if (!steps.length) {
    if (d.running) s.browser = 'active';
    if (d.done) for (const k of Object.keys(s)) s[k] = 'done';
    return s;
  }

  // A step record only exists once capture + local detection + redaction have run
  s.browser = 'done'; s.detect = 'done'; s.redact = 'done'; s.sanitize = 'done';

  if (!last.decision) {
    s.ai = 'active';
  } else if (last.decision.error) {
    s.ai = 'error';
  } else if (last.decision.done || !last.decision.action) {
    s.ai = 'done'; s.action = 'done';
  } else if (!last.exec) {
    s.ai = 'done'; s.action = 'active';
  } else {
    s.ai = 'done';
    s.action = last.exec.ok ? 'done' : 'error';
  }

  if (d.running && s.action === 'done' && s.ai === 'done') {
    s.browser = 'active'; s.detect = 'pending'; s.redact = 'pending'; s.sanitize = 'pending';
  }
  if (d.done) { for (const k of Object.keys(s)) s[k] = 'done'; }
  return s;
}

function renderPipeline(d) {
  const s = stageStatuses(d);
  for (const key of Object.keys(s)) {
    const el = $(`stage-${key}`);
    if (el) el.dataset.status = s[key];
  }
}

// ---- metrics -----------------------------------------------------------------
function renderMetrics(d) {
  const steps = d.steps || [];
  $('m-redactions').textContent = d.redactions || 0;
  $('m-faces').textContent = d.faces || 0;
  $('m-steps').textContent = steps.length;
  let fields = 0;
  for (const st of steps) fields += (st.kinds || []).filter((k) => k === 'field').length;
  $('m-fields').textContent = fields;

  const countSteps = $('count-steps');
  if (countSteps) countSteps.textContent = steps.length;
}

// ---- session activity timeline ------------------------------------------------
function parseLogLine(line) {
  const m = line.match(/^(\d{2}:\d{2}:\d{2}) \[(\d+)\] (.*)$/s);
  return m ? { time: m[1], idx: Number(m[2]), msg: m[3] } : { time: '', idx: null, msg: line };
}

function classifyLogMsg(msg) {
  let m;
  if (/^scanning page…/.test(msg)) return { kind: 'info', title: 'Page scanned', detail: '' };
  if ((m = msg.match(/^protecting (\d+) sensitive region/))) {
    return {
      kind: 'protect',
      title: 'Data protected locally',
      detail: `${m[1]} region${m[1] === '1' ? '' : 's'} redacted before the screenshot left the browser`,
    };
  }
  if (/^no sensitive regions detected/.test(msg)) {
    return { kind: 'info', title: 'No sensitive data on this view', detail: '' };
  }
  if ((m = msg.match(/^exec failed: (.*)/))) return { kind: 'error', title: 'Action failed', detail: m[1] };
  if (msg.includes('{"type":') || msg.includes('{}')) {
    const i = msg.indexOf('{');
    const reasoning = i > 0 ? msg.slice(0, i).trim() : '';
    let detail = '';
    try {
      const action = JSON.parse(msg.slice(i));
      detail = action.type ? `${action.type} → ${action.target_id || '?'}` : 'no action';
    } catch (_) { detail = msg.slice(i); }
    return { kind: 'info', title: 'AI decision', detail: reasoning ? `${detail} — "${reasoning}"` : detail };
  }
  if ((m = msg.match(/^DONE:\s*(.*)/))) return { kind: 'ok', title: 'Task complete', detail: m[1] };
  if ((m = msg.match(/^stopped: (.*)/))) return { kind: 'error', title: 'Stopped', detail: m[1] };
  if ((m = msg.match(/^fatal: (.*)/))) return { kind: 'error', title: 'Fatal error', detail: m[1] };
  if (/^can't attach/.test(msg)) return { kind: 'error', title: 'Could not attach to tab', detail: msg };
  if ((m = msg.match(/^server (\d+): (.*)/))) {
    return { kind: 'error', title: `Server error ${m[1]}`, detail: m[2] };
  }
  if ((m = msg.match(/^server unreachable: (.*)/))) {
    return { kind: 'error', title: 'Server unreachable', detail: m[1] };
  }
  if (/ms total/.test(msg)) return { kind: 'ok', title: 'Step completed', detail: msg };
  if ((m = msg.match(/^local NER: (.*)/))) return { kind: 'info', title: 'Local NER pass', detail: m[1] };
  return { kind: 'info', title: 'Event', detail: msg };
}

let lastLogLen = -1;
function renderTimeline(log) {
  const countEvents = $('count-events');
  if (countEvents) countEvents.textContent = log.length;

  if (log.length === lastLogLen) return;
  lastLogLen = log.length;

  const host = $('timeline');
  host.textContent = '';
  if (!log.length) {
    const e = document.createElement('div');
    e.className = 'empty-state';
    e.innerHTML = '<span class="eyebrow">No events yet</span><p>Run the agent to begin the audit trail.</p>';
    host.appendChild(e);
    return;
  }

  const recent = log.slice(-50).reverse();
  for (const line of recent) {
    const { time, msg } = parseLogLine(line);
    const c = classifyLogMsg(msg);
    const item = document.createElement('div');
    item.className = 'timeline-item';
    item.dataset.kind = c.kind;
    const t = document.createElement('div');
    t.className = 'timeline-time mono';
    t.textContent = time || '—';
    const title = document.createElement('div');
    title.className = 'timeline-title';
    title.textContent = c.title;
    item.append(t, title);
    if (c.detail) {
      const detail = document.createElement('div');
      detail.className = 'timeline-detail';
      detail.textContent = c.detail;
      item.appendChild(detail);
    }
    host.appendChild(item);
  }
}

// ---- per-step evidence cards ---------------------------------------------------
function fmtAction(dec) {
  if (dec.error) return `error — ${dec.error}`;
  if (dec.done || !dec.action) return `done${dec.summary ? ` — "${dec.summary}"` : ''}`;
  const a = dec.action;
  let s = `${a.type} → ${a.target_id || '?'}`;
  if (a.value != null && a.value !== '') s += ` = ${JSON.stringify(a.value)}`;
  return s;
}

function disclosure(label, obj) {
  const d = document.createElement('details');
  d.className = 'disclosure';
  const s = document.createElement('summary');
  s.textContent = label;
  const pre = document.createElement('pre');
  pre.className = 'code';
  pre.textContent = JSON.stringify(obj, null, 2);
  d.append(s, pre);
  return d;
}

function legendBlock(kinds) {
  const wrap = document.createElement('div');
  const t = tally(kinds);
  const entries = Object.entries(t);

  const cap = document.createElement('div');
  cap.className = 'faint';
  cap.style.fontSize = '10.5px';
  cap.style.marginBottom = '6px';
  if (!entries.length) {
    cap.textContent = 'Nothing to redact on this view';
  } else {
    const faceN = t.face || 0;
    const fieldN = t.field || 0;
    const piiN = kinds.length - faceN - fieldN;
    const bits = [`${kinds.length} redaction${kinds.length === 1 ? '' : 's'}`];
    if (piiN > 0) bits.push(`${piiN} PII`);
    if (faceN > 0) bits.push(`${faceN} face${faceN === 1 ? '' : 's'}`);
    if (fieldN > 0) bits.push(`${fieldN} field${fieldN === 1 ? '' : 's'}`);
    cap.textContent = bits.join(' · ');
  }

  const chips = document.createElement('div');
  chips.className = 'chips';
  if (!entries.length) {
    const c = document.createElement('span');
    c.className = 'chip neutral';
    c.textContent = 'none detected';
    chips.appendChild(c);
  } else {
    for (const [k, n] of entries) {
      const c = document.createElement('span');
      c.className = 'chip';
      c.textContent = n > 1 ? `${kindLabel(k)} ×${n}` : kindLabel(k);
      chips.appendChild(c);
    }
  }
  wrap.append(cap, chips);
  return wrap;
}

function domListBlock(step) {
  const wrap = document.createElement('div');
  const head = document.createElement('div');
  head.className = 'eyebrow';
  head.style.margin = '12px 0 6px';
  head.textContent = `Sanitized DOM sent to the AI — ${(step.elements || []).length} elements`;
  wrap.appendChild(head);

  const list = document.createElement('div');
  list.className = 'dom-list';
  const targetId = step.decision && step.decision.action ? step.decision.action.target_id : null;
  const els = step.elements || [];
  if (!els.length) {
    const e = document.createElement('div');
    e.className = 'dom-empty';
    e.textContent = 'no interactive elements captured';
    list.appendChild(e);
  } else {
    for (const item of els) {
      const row = document.createElement('div');
      row.className = 'dom-row';
      if (item.redacted) row.classList.add('is-redacted');
      if (item.id === targetId) row.classList.add('is-target');
      const id = document.createElement('span');
      id.className = 'dom-id';
      id.textContent = item.id;
      const tag = document.createElement('span');
      tag.className = 'dom-tag';
      tag.textContent = item.role ? `${item.tag}[${item.role}]` : item.tag;
      const label = document.createElement('span');
      label.className = 'dom-label';
      label.textContent = item.redacted ? '[REDACTED]' : (item.label || '(unlabeled)');
      row.append(id, tag, label);
      list.appendChild(row);
    }
  }
  wrap.appendChild(list);
  wrap.appendChild(disclosure('View raw element list JSON', els));
  return wrap;
}

function aiDecisionBlock(step) {
  const wrap = document.createElement('div');
  wrap.className = 'ai-block';
  const dec = step.decision;

  if (!dec) {
    const w = document.createElement('div');
    w.className = 'resp-wait';
    w.textContent = 'waiting for planner…';
    wrap.appendChild(w);
    return wrap;
  }

  if (dec.error) {
    const w = document.createElement('div');
    w.className = 'resp-wait';
    w.style.color = 'var(--danger)';
    w.textContent = `AI planner unreachable — ${dec.error}`;
    wrap.appendChild(w);
    wrap.appendChild(disclosure('View raw planner response', dec));
    return wrap;
  }

  const dl = document.createElement('dl');
  dl.className = 'ai-grid';
  const rows = [];
  if (dec.action) {
    rows.push(['Action', dec.action.type, true]);
    rows.push(['Target', dec.action.target_id || '—', true]);
    if (dec.action.value != null && dec.action.value !== '') {
      rows.push(['Value', JSON.stringify(dec.action.value), true]);
    }
  } else {
    rows.push(['Action', 'done', false]);
  }
  if (dec.reasoning) rows.push(['Reason', dec.reasoning, false, 'reason']);
  if (dec.summary) rows.push(['Summary', dec.summary, false, 'reason']);
  if (step.exec) {
    rows.push(['Result', step.exec.ok ? '✓ executed' : `✕ ${step.exec.error || 'failed'}`, false, step.exec.ok ? 'ok' : 'bad']);
  }
  for (const [k, v, mono, cls] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    if (cls === 'reason') dd.className = 'reason';
    if (cls === 'ok') dd.style.color = 'var(--accent)';
    if (cls === 'bad') dd.style.color = 'var(--danger)';
    if (mono) {
      const code = document.createElement('code');
      code.textContent = v;
      dd.appendChild(code);
    } else {
      dd.textContent = v;
    }
    dl.append(dt, dd);
  }
  wrap.appendChild(dl);
  wrap.appendChild(disclosure('View raw planner response', dec));
  return wrap;
}

function latencyBlock(ms) {
  if (!ms) return null;
  const wrap = document.createElement('div');
  const head = document.createElement('div');
  head.className = 'eyebrow';
  head.style.margin = '12px 0 6px';
  head.textContent = 'Step latency';
  wrap.appendChild(head);

  const box = document.createElement('div');
  box.className = 'latency';
  const rows = [
    ['cap', 'Capture', ms.cap],
    ['redact', 'Redaction', ms.redact],
    ['llm', 'AI planner', ms.llm],
    ['exec', 'Execution', ms.exec],
  ];
  const total = ms.total || rows.reduce((a, [, , v]) => a + (v || 0), 0);
  for (const [phase, label, v] of rows) {
    if (v == null) continue;
    const row = document.createElement('div');
    row.className = 'lat-row';
    row.dataset.phase = phase;
    const l = document.createElement('span');
    l.className = 'lat-label';
    l.textContent = label;
    const track = document.createElement('span');
    track.className = 'lat-track';
    const fill = document.createElement('span');
    fill.className = 'lat-fill';
    fill.style.width = `${total ? Math.min(100, (v / total) * 100) : 0}%`;
    track.appendChild(fill);
    const val = document.createElement('span');
    val.className = 'lat-value mono';
    val.textContent = v < 1000 ? `${Math.round(v)}ms` : `${(v / 1000).toFixed(2)}s`;
    row.append(l, track, val);
    box.appendChild(row);
  }
  wrap.appendChild(box);

  const totalRow = document.createElement('div');
  totalRow.className = 'lat-total';
  const label = document.createElement('span');
  label.textContent = 'Total';
  const val = document.createElement('span');
  val.className = 'val';
  val.textContent = total < 1000 ? `${Math.round(total)}ms` : `${(total / 1000).toFixed(2)}s`;
  totalRow.append(label, val);
  wrap.appendChild(totalRow);
  return wrap;
}

function stepCard(step) {
  const el = document.createElement('div');
  el.className = 'step-card';

  const top = document.createElement('div');
  top.className = 'step-top';
  const title = document.createElement('div');
  title.className = 'step-title';
  const h = document.createElement('h3');
  h.textContent = `Step ${step.n}`;
  title.appendChild(h);
  if (step.decision) {
    const code = document.createElement('code');
    code.textContent = fmtAction(step.decision);
    title.appendChild(code);
  }
  if (step.exec) {
    const badge = document.createElement('span');
    badge.className = `exec-badge ${step.exec.ok ? 'ok' : 'bad'}`;
    badge.textContent = step.exec.ok ? 'executed' : (step.exec.error || 'failed');
    title.appendChild(badge);
  }
  top.appendChild(title);
  if (step.ms && step.ms.total != null) {
    const total = document.createElement('span');
    total.className = 'step-total';
    total.textContent = step.ms.total < 1000 ? `${Math.round(step.ms.total)}ms` : `${(step.ms.total / 1000).toFixed(2)}s`;
    top.appendChild(total);
  }
  el.appendChild(top);

  const url = document.createElement('span');
  url.className = 'step-url';
  url.textContent = step.url || '';
  el.appendChild(url);

  const body = document.createElement('div');
  body.className = 'step-body';

  const shotCol = document.createElement('div');
  shotCol.className = 'shot-col';
  const shotCap = document.createElement('div');
  shotCap.className = 'shot-cap';
  const capLabel = document.createElement('span');
  capLabel.className = 'eyebrow';
  capLabel.textContent = 'Screenshot Evidence';
  shotCap.appendChild(capLabel);

  // Segmented View Switcher: [ 🛡️ Redacted (Sent) ] [ 👁️ Original (Local) ] [ 🔀 Split View ]
  const switcher = document.createElement('div');
  switcher.className = 'view-switcher';

  const btnRedacted = document.createElement('button');
  btnRedacted.className = 'view-btn active';
  btnRedacted.innerHTML = '🛡️ Redacted';
  btnRedacted.title = 'View sanitized screenshot sent to the AI';

  const btnRaw = document.createElement('button');
  btnRaw.className = 'view-btn';
  btnRaw.innerHTML = '👁️ Original';
  btnRaw.title = 'View raw local screenshot (never sent to server)';

  const btnSplit = document.createElement('button');
  btnSplit.className = 'view-btn';
  btnSplit.innerHTML = '🔀 Split View';
  btnSplit.title = 'Side-by-side comparison of local vs redacted';

  switcher.append(btnRedacted, btnRaw, btnSplit);
  shotCap.appendChild(switcher);
  shotCol.appendChild(shotCap);
  shotCol.appendChild(legendBlock(step.kinds));

  // Single figure container (for Redacted / Original single view)
  const singleView = document.createElement('figure');
  singleView.className = 'shot';
  const singleImg = document.createElement('img');
  singleImg.alt = `step ${step.n} screenshot`;
  const singleCap = document.createElement('figcaption');
  singleCap.innerHTML = '<span class="cap-title">🛡️ Redacted payload (Sent to AI)</span><span style="font-weight:600">Click to enlarge</span>';
  if ((step.kinds || []).length) singleCap.classList.add('has-red');
  singleView.append(singleImg, singleCap);

  // Split grid container (for Side-by-Side comparison)
  const splitView = document.createElement('div');
  splitView.className = 'compare-grid';
  splitView.style.display = 'none';

  const p1 = document.createElement('div');
  p1.className = 'compare-panel';
  const h1 = document.createElement('div');
  h1.className = 'compare-header';
  h1.innerHTML = '<span>Original</span><span class="compare-tag raw">Local page</span>';
  const f1 = document.createElement('figure');
  f1.className = 'shot';
  const img1 = document.createElement('img');
  img1.alt = `step ${step.n} original screenshot`;
  f1.appendChild(img1);
  p1.append(h1, f1);

  const p2 = document.createElement('div');
  p2.className = 'compare-panel';
  const h2 = document.createElement('div');
  h2.className = 'compare-header';
  h2.innerHTML = '<span>Redacted</span><span class="compare-tag redacted">Sent to AI</span>';
  const f2 = document.createElement('figure');
  f2.className = 'shot';
  const img2 = document.createElement('img');
  img2.alt = `step ${step.n} redacted screenshot`;
  f2.appendChild(img2);
  p2.append(h2, f2);

  splitView.append(p1, p2);
  shotCol.append(singleView, splitView);

  // Load both thumbnails
  getThumbs(step.n).then((thumbs) => {
    if (thumbs.redacted) {
      singleImg.src = thumbs.redacted;
      img2.src = thumbs.redacted;
    }
    if (thumbs.raw) {
      img1.src = thumbs.raw;
    }
  });

  // Switch handler
  function setMode(mode) {
    btnRedacted.classList.toggle('active', mode === 'redacted');
    btnRaw.classList.toggle('active', mode === 'raw');
    btnSplit.classList.toggle('active', mode === 'split');

    if (mode === 'split') {
      singleView.style.display = 'none';
      splitView.style.display = 'grid';
    } else {
      singleView.style.display = 'block';
      splitView.style.display = 'none';
      getThumbs(step.n).then((thumbs) => {
        if (mode === 'redacted') {
          singleImg.src = thumbs.redacted || '';
          singleCap.querySelector('.cap-title').textContent = '🛡️ Redacted payload (Sent to AI)';
          singleCap.classList.toggle('has-red', (step.kinds || []).length > 0);
        } else {
          singleImg.src = thumbs.raw || thumbs.redacted || '';
          singleCap.querySelector('.cap-title').textContent = '👁️ Original page (Local on-device view)';
          singleCap.classList.remove('has-red');
        }
      });
    }
  }

  btnRedacted.onclick = () => setMode('redacted');
  btnRaw.onclick = () => setMode('raw');
  btnSplit.onclick = () => setMode('split');

  const side = document.createElement('div');
  side.className = 'side-col';
  side.append(
    aiDecisionBlock(step),
    domListBlock(step),
  );
  const lat = latencyBlock(step.ms);
  if (lat) side.appendChild(lat);
  side.appendChild(disclosure('Exact payload sent to the server', step.sent || {}));

  body.append(shotCol, side);
  el.appendChild(body);
  return el;
}

// Thumbnails cache
const thumbCache = new Map();
async function getThumbs(n) {
  if (thumbCache.has(n)) return thumbCache.get(n);
  const r = await chrome.runtime.sendMessage({ type: 'INSPECT_THUMB', n }).catch(() => null);
  const data = {
    redacted: r && r.thumb ? `data:image/jpeg;base64,${r.thumb}` : null,
    raw: r && r.rawThumb ? `data:image/jpeg;base64,${r.rawThumb}` : null,
  };
  thumbCache.set(n, data);
  return data;
}

// ---- lightbox --------------------------------------------------------------
const lightbox = $('lightbox');
const lightboxImg = $('lightbox-img');
document.addEventListener('click', (e) => {
  const img = e.target.closest('figure.shot img');
  if (img) {
    lightboxImg.src = img.src;
    lightbox.hidden = false;
  } else if (e.target === lightbox) {
    lightbox.hidden = true;
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !lightbox.hidden) lightbox.hidden = true;
});

// ---- top-level render --------------------------------------------------------
let lastSig = '';
function renderSteps(steps) {
  const sig = JSON.stringify(steps.map((s) => [s.n, !!s.decision, !!s.exec, (s.kinds || []).length]));
  if (sig === lastSig) return;
  lastSig = sig;

  const host = $('steps');
  host.textContent = '';
  if (!steps.length) {
    const e = document.createElement('div');
    e.className = 'empty-state';
    e.innerHTML = '<span class="eyebrow">No active session</span>'
      + '<p>Start an agent run from the extension popup to inspect the privacy pipeline — '
      + 'each step will appear here with its redacted screenshot, sanitized DOM, and AI decision.</p>';
    host.appendChild(e);
    return;
  }
  for (const step of [...steps].reverse()) host.appendChild(stepCard(step));
}

function render(d) {
  d = d || {};
  const steps = d.steps || [];
  renderHero(d);
  renderPipeline(d);
  renderMetrics(d);
  renderTimeline(d.log || []);
  renderSteps(steps);
}

async function poll() {
  const d = await chrome.runtime.sendMessage({ type: 'INSPECT' }).catch(() => null);
  if (d) render(d);
}

loadSettings();
poll();
setInterval(poll, 1000);
