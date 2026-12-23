/*
 * background.js — service worker. Owns the iterative loop (HANDOFF.md §3):
 *   scan -> capture -> redact image -> POST /step -> execute action -> settle -> repeat
 * until the server returns done, MAX_STEPS is hit, or the user stops.
 *
 * Secrets ride along with every EXECUTE (a navigation reloads the content script,
 * which would drop them); only their KEYS go into the payload.
 */

const MAX_STEPS = 15;
const MAX_SHOT_WIDTH = 768;       // downscale before upload to cut tokens + latency
const SHOT_FORMAT = 'jpeg';       // ~6x smaller and much faster to encode than png
const SHOT_MEDIA_TYPE = 'image/jpeg';
const SHOT_QUALITY = 0.72;        // plenty for UI text; drop to shrink further

const FACE_DETECT_WIDTH = 320;    // detect on a downscale of the capture; ~5ms/frame. Lower = faster.
const FACE_MIN_QUALITY = 50;      // pico cluster score; raise to cut false positives
const FACE_PAD = 0.18;            // grow each face box by this fraction so hair/chin/ears are covered

importScripts('redact.js'); // toSecrets() — the same pure detectors content.js uses

// pico.js is plain JS (no wasm), so it runs in the worker itself. MV3 only allows
// importScripts during initial evaluation, hence top-level; the try/catch keeps a
// missing vendor file from bricking the whole extension.
let PICO_OK = false;
try {
  // eslint-disable-next-line no-undef
  importScripts('../vendor/pico.js');
  PICO_OK = true;
} catch (e) {
  console.warn('[faces] vendor/pico.js missing — run `node scripts/fetch-model.mjs` to enable face redaction.', e);
}

let session = null; // { stop, done, task, history, log }

function log(entry) {
  if (!session) return;
  const line = typeof entry === 'string' ? entry : JSON.stringify(entry);
  const time = new Date().toLocaleTimeString([], { hour12: false });
  session.log.push(`${time} [${session.history.length}] ${line}`);
}

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

// Frontal-face detection with pico.js (5.5KB, pure JS). The 234KB cascade is data,
// loaded once on first use. Returns boxes in *captured* pixels (redactImage scales
// them to canvas space). ponytail: runs every step — ~5ms, cheaper than gating it.
let faceCascade = null;
let faceCascadeLoad = null;
function ensureFaceCascade() {
  if (faceCascade || !PICO_OK) return Promise.resolve(faceCascade);
  if (!faceCascadeLoad) {
    faceCascadeLoad = fetch(chrome.runtime.getURL('models/facefinder'))
      .then((r) => r.arrayBuffer())
      .then((buf) => { faceCascade = self.pico.unpack_cascade(new Uint8Array(buf)); return faceCascade; })
      .catch((e) => { faceCascadeLoad = null; console.warn('[faces] cascade load failed', e); return null; });
  }
  return faceCascadeLoad;
}

async function detectFaces(bitmap) {
  const classify = await ensureFaceCascade();
  if (!classify) return [];

  const s = Math.min(1, FACE_DETECT_WIDTH / bitmap.width);
  const w = Math.max(1, Math.round(bitmap.width * s));
  const h = Math.max(1, Math.round(bitmap.height * s));
  const cv = new OffscreenCanvas(w, h);
  const cx = cv.getContext('2d', { willReadFrequently: true });
  cx.drawImage(bitmap, 0, 0, w, h);
  const rgba = cx.getImageData(0, 0, w, h).data;

  const gray = new Uint8Array(w * h); // pico wants row-major 8-bit luma
  for (let i = 0, j = 0; j < gray.length; i += 4, j += 1) {
    gray[j] = (rgba[i] * 0.299 + rgba[i + 1] * 0.587 + rgba[i + 2] * 0.114) | 0;
  }

  const raw = self.pico.run_cascade(
    { pixels: gray, nrows: h, ncols: w, ldim: w },
    classify,
    { shiftfactor: 0.1, minsize: Math.max(20, Math.round(h * 0.08)), maxsize: h, scalefactor: 1.1 },
  );

  const inv = 1 / s; // detection px -> captured px
  const out = [];
  for (const [r, c, size, q] of self.pico.cluster_detections(raw, 0.2)) {
    if (q < FACE_MIN_QUALITY) continue;
    const box = size * (1 + 2 * FACE_PAD);
    out.push({
      x: (c - box / 2) * inv, y: (r - box / 2) * inv, w: box * inv, h: box * inv,
    });
  }
  return out;
}

// A filled panel with the redaction kind stamped in it, so a viewer (and the
// inspector page) can see *what* was covered — EMAIL, CARD, FIELD, FACE — not
// just an anonymous black box.
function drawRedaction(ctx, x, y, w, h, kind) {
  ctx.save();
  ctx.fillStyle = 'rgba(18,18,18,0.92)';
  ctx.fillRect(x, y, w, h);
  const label = String(kind || 'redacted').toUpperCase();
  if (w > label.length * 7.5 + 8 && h > 11) {
    ctx.fillStyle = '#fff';
    ctx.font = `600 ${Math.max(9, Math.min(13, Math.floor(h * 0.5)))}px -apple-system, system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, x + w / 2, y + h / 2);
  }
  ctx.restore();
}

async function redactImage(dataUrl, cssRects, dpr) {
  const blob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, MAX_SHOT_WIDTH / bitmap.width);
  const canvas = new OffscreenCanvas(
    Math.round(bitmap.width * scale),
    Math.round(bitmap.height * scale),
  );
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);

  // Capture unredacted image before redaction overlays (kept on-device for inspector comparison)
  const rawBlob = await canvas.convertToBlob({ type: SHOT_MEDIA_TYPE, quality: SHOT_QUALITY });
  const rawB64 = toBase64(await rawBlob.arrayBuffer());

  const k = dpr * scale; // CSS px -> captured px -> downscaled px
  const kinds = [];
  for (const r of cssRects) {
    drawRedaction(ctx, r.x * k, r.y * k, r.w * k, r.h * k, r.kind);
    kinds.push(String(r.kind || 'redacted'));
  }
  for (const f of await detectFaces(bitmap)) {
    drawRedaction(ctx, f.x * scale, f.y * scale, f.w * scale, f.h * scale, 'face');
    kinds.push('face');
  }

  const out = await canvas.convertToBlob({ type: SHOT_MEDIA_TYPE, quality: SHOT_QUALITY });
  return { b64: toBase64(await out.arrayBuffer()), rawB64, kinds };
}

// The NER model lives in an offscreen document: one instance for every tab, and
// unlike the service worker it is not killed mid-task.
let offscreenPromise = null;
async function ensureOffscreen() {
  if (!offscreenPromise) {
    offscreenPromise = (async () => {
      const open = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
      if (!open.length) {
        await chrome.offscreen.createDocument({
          url: 'src/offscreen.html',
          reasons: ['WORKERS'],
          justification: 'Runs the local PII detection model off the page and off the worker.',
        });
      }
    })().catch((e) => {
      offscreenPromise = null; // retry next step rather than caching the failure
      throw e;
    });
  }
  return offscreenPromise;
}

// The content script auto-injects only on pages loaded *after* the extension.
// For tabs already open, inject it now. PING first so we never double-inject.
async function attachContentScript(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'PING' });
    return;
  } catch (_) {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['src/redact.js', 'src/content.js'],
    });
  }
}

async function runLoop({ task, context, secrets, serverUrl, tabId }) {
  const cfg = await chrome.storage.local.get(['apiKey', 'model']);
  // PII the user typed into the task or instructions moves into the local secrets
  // vault: the planner sees SECRET_email_1 and the real value is typed in locally.
  secrets = { ...secrets };
  task = toSecrets(task, secrets);
  context = toSecrets(context, secrets);
  session = {
    stop: false, done: false, finished: false, task, phase: 'scan',
    history: [], log: [], steps: [], redactions: 0, faces: 0,
  };
  const secretKeys = Object.keys(secrets);

  try {
    try {
      await attachContentScript(tabId);
    } catch (e) {
      session.phase = 'error';
      log(`can't attach to this tab: ${e.message}. Open a normal http(s) page (not chrome://, the Web Store, or a PDF), reload it, then Start.`);
      return;
    }

    await loopSteps({
      task, context, serverUrl, tabId, secrets, secretKeys,
      apiKey: cfg.apiKey || '', model: cfg.model || '',
    });

    if (!session.done && session.history.length >= MAX_STEPS) {
      session.phase = 'stopped';
      log('stopped: MAX_STEPS reached');
    }
  } catch (e) {
    session.phase = 'error';
    log(`fatal: ${e.message}`);
  } finally {
    session.finished = true;
    if (session.done) session.phase = 'done';
  }
}

async function loopSteps({ task, context, serverUrl, tabId, secrets, secretKeys, apiKey, model }) {
  for (let step = 0; step < MAX_STEPS && !session.stop; step++) {
    const t0 = performance.now();
    const ms = {};

    session.phase = 'scan';
    log('scanning page…');

    // Scan and capture are independent — overlap them.
    let scan;
    let shot;
    try {
      [scan, shot] = await Promise.all([
        chrome.tabs.sendMessage(tabId, { type: 'SCAN' }),
        chrome.tabs.captureVisibleTab({ format: SHOT_FORMAT, quality: 70 }),
      ]);
    } catch (e) {
      log(`capture failed: ${e.message} (page not ready, or window not focused?)`);
      return;
    }
    ms.cap = performance.now() - t0;
    session.phase = 'protect';

    // Loop breaker: the planner sometimes repeats one action (usually a scroll)
    // that changes nothing. Count trailing identical actions — nudge it once, then
    // bail before the whole step budget (and API quota) is gone.
    const last = session.history.length
      ? JSON.stringify(session.history[session.history.length - 1].action) : null;
    let streak = 0;
    for (let i = session.history.length - 1; i >= 0 && last
      && JSON.stringify(session.history[i].action) === last; i--) streak += 1;
    if (streak >= 4) {
      session.phase = 'stopped';
      log('stopped: planner repeated one action with no progress — the target is not where it thinks');
      break;
    }
    const loopHint = streak >= 2
      ? ' The previous action(s) had NO visible effect — do not repeat the same action or target; '
        + 'try a different element or approach (e.g. click a nav link directly instead of scrolling).'
      : '';

    let mark = performance.now();
    const { b64: screenshotB64, rawB64: rawScreenshotB64, kinds } = await redactImage(shot, scan.redactRects, scan.dpr);
    ms.redact = performance.now() - mark;
    log(kinds.length
      ? `protecting ${kinds.length} sensitive region${kinds.length === 1 ? '' : 's'} locally…`
      : 'no sensitive regions detected on this view');

    const faceN = kinds.filter((x) => x === 'face').length;
    session.redactions += kinds.length;
    session.faces += faceN;
    const rec = {
      n: step + 1,
      url: scan.url,
      title: scan.title,
      thumb: screenshotB64,
      rawThumb: rawScreenshotB64,
      kinds,
      elements: scan.elements,
      sent: {
        task,
        context: context + loopHint,
        url: scan.url,
        title: scan.title,
        elements: scan.elements,
        secret_keys: secretKeys,
        screenshot_media_type: SHOT_MEDIA_TYPE,
        screenshot_b64: '<redacted image shown above>',
      },
      decision: null, // filled once the planner replies
      exec: null,     // filled once the action runs
    };
    session.steps.push(rec); // read live by the inspector via the INSPECT message

    const payload = {
      task,
      context: context + loopHint,
      url: scan.url,
      title: scan.title,
      elements: scan.elements,
      screenshot_b64: screenshotB64,
      screenshot_media_type: SHOT_MEDIA_TYPE,
      history: session.history,
      secret_keys: secretKeys,
    };
    if (apiKey) payload.api_key = apiKey;
    if (model) payload.model = model;

    session.phase = 'ai';
    mark = performance.now();
    let decision;
    try {
      const res = await fetch(`${serverUrl}/step`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const body = (await res.text()).slice(0, 200);
        log(`server ${res.status}: ${body}`);
        rec.decision = { error: `HTTP ${res.status}`, body };
        session.phase = 'error';
        break;
      }
      decision = await res.json();
    } catch (e) {
      log(`server unreachable: ${e.message}`);
      rec.decision = { error: `unreachable: ${e.message}` };
      session.phase = 'error';
      break;
    }
    rec.decision = decision;

    if (scan.ner && scan.ner !== session.lastNer) {
      session.lastNer = scan.ner;
      log(`local NER: ${scan.ner} — ${scan.nerTexts} strings`);
    }
    ms.llm = performance.now() - mark;
    log(`${decision.reasoning || ''} ${JSON.stringify(decision.action || {})}`.trim());

    if (decision.done || !decision.action) {
      session.done = true;
      session.phase = 'done';
      log(`DONE: ${decision.summary || ''}`);
      break;
    }

    session.phase = 'exec';
    mark = performance.now();
    let exec;
    try {
      exec = await chrome.tabs.sendMessage(tabId, { type: 'EXECUTE', action: decision.action, secrets });
    } catch (e) {
      exec = { ok: false, error: e.message };
    }
    ms.exec = performance.now() - mark;
    rec.ms = {
      cap: ms.cap, redact: ms.redact, llm: ms.llm, exec: ms.exec, total: performance.now() - t0,
    };

    session.history.push({ action: decision.action, result: exec, reasoning: decision.reasoning });
    rec.exec = exec;
    if (exec.error === 'held_by_prompt_guard') {
      session.phase = 'stopped';
      log('stopped: the prompt guard is holding a send with personal data — review it on the page');
      break;
    }
    if (!exec.ok) log(`exec failed: ${exec.error}`);
    log(`${Math.round(performance.now() - t0)}ms total — cap ${Math.round(ms.cap)} · redact `
      + `${Math.round(ms.redact)} · llm ${Math.round(ms.llm)} · exec ${Math.round(ms.exec)} `
      + `· img ${Math.round(screenshotB64.length / 1366)}KB · ${scan.elements.length} els`);
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.target === 'offscreen') return false; // not ours — the offscreen doc answers
  if (msg.type === 'NER') {
    (async () => {
      try {
        await ensureOffscreen();
        const res = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'NER', texts: msg.texts });
        sendResponse(res || { ok: false, error: 'offscreen did not respond' });
      } catch (e) {
        sendResponse({ ok: false, error: e.message });
      }
    })();
    return true;
  }
  if (msg.type === 'START') {
    runLoop(msg).finally(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg.type === 'STOP') {
    if (session) { session.stop = true; session.phase = 'stopped'; }
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === 'STATUS') {
    sendResponse(session
      ? {
        running: !session.finished,
        done: session.done,
        phase: session.finished ? (session.done ? 'done' : 'idle') : (session.phase || 'scan'),
        steps: session.history.length,
        log: session.log,
        redactions: session.redactions,
        faces: session.faces,
        task: session.task,
      }
      : { running: false, done: false, phase: 'idle', steps: 0, log: [], redactions: 0, faces: 0, task: '' });
    return false;
  }
  if (msg.type === 'INSPECT') {
    // Per-step record for the inspector, read live from `session`. Thumbnails are
    // stripped here — 15 base64 screenshots overflow a sendMessage response and
    // Chrome drops it silently; they're fetched one at a time via INSPECT_THUMB.
    sendResponse(session
      ? {
        running: !session.finished, done: session.done, task: session.task, log: session.log,
        redactions: session.redactions, faces: session.faces,
        steps: session.steps.map(({ thumb, rawThumb, ...s }) => s),
      }
      : {
        running: false, task: '', log: [], redactions: 0, faces: 0, steps: [],
      });
    return false;
  }
  if (msg.type === 'INSPECT_THUMB') {
    const s = session && session.steps[msg.n - 1];
    sendResponse({
      thumb: s ? s.thumb : null,
      rawThumb: s ? s.rawThumb : null,
    });
    return false;
  }
  return false;
});
