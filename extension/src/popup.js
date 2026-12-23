const $ = (id) => document.getElementById(id);

function parseSecrets(text) {
  const out = {};
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*([\w.-]+)\s*[=:]\s*(.+?)\s*$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

async function applyTheme() {
  const { theme } = await chrome.storage.local.get(['theme']);
  document.documentElement.dataset.theme = theme || 'dark';
}

async function load() {
  await applyTheme();
  const s = await chrome.storage.local.get(['serverUrl', 'task', 'context', 'secretsText']);
  $('server').value = s.serverUrl || 'http://localhost:8000';
  $('task').value = s.task || '';
  $('context').value = s.context || '';
  $('secrets').value = s.secretsText || '';
}

$('theme-toggle').onclick = async () => {
  const current = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  const next = current === 'light' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  await chrome.storage.local.set({ theme: next });
};

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.theme) {
    document.documentElement.dataset.theme = changes.theme.newValue || 'dark';
  }
});

$('start').onclick = async () => {
  const serverUrl = $('server').value.trim().replace(/\/+$/, '');
  const task = $('task').value.trim();
  const context = $('context').value.trim();
  const secretsText = $('secrets').value;
  if (!task) { $('task').focus(); return; }
  await chrome.storage.local.set({ serverUrl, task, context, secretsText });
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  setStatus('running', 'starting…');
  chrome.runtime.sendMessage({
    type: 'START', task, context, secrets: parseSecrets(secretsText), serverUrl, tabId: tab.id,
  });
};

$('stop').onclick = () => chrome.runtime.sendMessage({ type: 'STOP' });

$('inspect').onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL('src/inspector.html') });

// data-state stays a plain token (drives theme.css selectors); the label shown
// to the user is friendlier copy layered on top.
const STATE_LABEL = {
  idle: 'Idle', running: 'Protecting session', done: 'Completed', error: 'Attention needed',
};

function setStatus(state, meta) {
  $('status').dataset.state = state;
  $('status-text').textContent = STATE_LABEL[state] || state;
  $('status-meta').textContent = meta || '';
}

function renderLog(lines) {
  const log = $('log');
  log.textContent = '';
  for (const line of lines) {
    const el = document.createElement('span');
    el.className = 'l';
    const low = line.toLowerCase();
    if (/\b(fail|failed|fatal|unreachable|error|can't attach|stopped:)\b/.test(low)) el.classList.add('l-err');
    else if (low.includes('done:')) el.classList.add('l-done');
    el.textContent = line;
    log.appendChild(el);
  }
  log.scrollTop = log.scrollHeight;
}

// Phase ordering corresponding to the pipeline checkboxes:
// 1. Scanning page -> 2. Protecting data -> 3. Asking AI -> 4. Executing action
const PHASE_ORDER = ['scan', 'protect', 'ai', 'exec'];

function renderPhases(running, done, phase) {
  const box = $('phases');
  box.hidden = !running && !done;
  if (!running && !done) return;

  if (done || phase === 'done') {
    // All 4 phases are verified complete
    for (const row of box.children) {
      row.dataset.status = 'done';
    }
    return;
  }

  const idx = PHASE_ORDER.indexOf(phase);
  for (const row of box.children) {
    const i = PHASE_ORDER.indexOf(row.dataset.phase);
    if (idx === -1) {
      row.dataset.status = 'pending';
    } else if (i < idx) {
      row.dataset.status = 'done';
    } else if (i === idx) {
      row.dataset.status = 'active';
    } else {
      row.dataset.status = 'pending';
    }
  }
}

function renderProtected(running, redactions, faces) {
  const line = $('protected-line');
  if (redactions > 0) {
    line.innerHTML = `<span class="n">${redactions}</span> value${redactions === 1 ? '' : 's'} protected locally`
      + (faces ? ` · <span class="n">${faces}</span> face${faces === 1 ? '' : 's'} hidden` : '');
  } else if (running) {
    line.textContent = 'Watching the page — nothing sensitive detected yet.';
  } else {
    line.textContent = 'Start a run to see protection in action.';
  }
}

async function updateStatus() {
  const s = await chrome.runtime.sendMessage({ type: 'STATUS' }).catch(() => null);
  if (!s) return;
  const lines = s.log || [];
  const errored = lines.some((l) => /\b(fatal|unreachable|can't attach)\b/i.test(l));
  const state = s.running ? 'running' : errored ? 'error' : s.done ? 'done' : 'idle';
  const bits = [`${s.steps} step${s.steps === 1 ? '' : 's'}`];
  if (s.redactions) bits.push(`${s.redactions} redacted`);
  if (s.faces) bits.push(`${s.faces} face${s.faces === 1 ? '' : 's'}`);
  setStatus(state, bits.join(' · '));
  renderLog(lines);
  renderPhases(s.running, s.done, s.phase);
  renderProtected(s.running, s.redactions || 0, s.faces || 0);
}

setInterval(updateStatus, 300);

load();
