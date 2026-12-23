/*
 * content.js — runs in the page. Two jobs (HANDOFF.md §3):
 *   SCAN     : assign synthetic ids to interactive elements, build a sanitized
 *              element list + screenshot blackout rects, tokenize PII in labels,
 *              the URL and the title.
 *   EXECUTE  : perform a server-returned action, resolving tokens/secrets locally.
 *              Secrets (user-provided values, never leave the browser) come with
 *              every EXECUTE — a navigation reloads this script and would drop them.
 *
 * The id -> element map and the token -> value map stay in this module scope and
 * are never sent anywhere.
 */

const INTERACTIVE = [
  'a[href]', 'button', 'input:not([type=hidden])', 'select', 'textarea',
  '[role=button]', '[role=link]', '[role=checkbox]', '[role=radio]',
  '[role=tab]', '[role=menuitem]', '[role=menuitemradio]', '[role=option]',
  '[role=switch]', '[role=treeitem]', '[contenteditable=true]',
  '[onclick]', '[tabindex]:not([tabindex="-1"])',
].join(',');

const MAX_ELEMENTS = 60; // sent to the planner; list is top-to-bottom so the tail rarely matters
const POINTER_SWEEP_CAP = 40; // extra cursor:pointer elements added when semantics are missing
const elementMap = new Map(); // el_N -> HTMLElement
const tokenState = { map: {}, counters: {} }; // TOKEN -> real value (persistent per task)
let secrets = {}; // key -> real value, refreshed by every EXECUTE

function isVisible(el) {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return false;
  if (r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) return false;
  const s = getComputedStyle(el);
  return s.visibility !== 'hidden' && s.display !== 'none' && +s.opacity !== 0;
}

function labelFor(el) {
  const bits = [];
  bits.push(el.getAttribute('aria-label'));
  if (el.id) {
    const lab = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
    if (lab) bits.push(lab.textContent);
  }
  const wrapLab = el.closest('label');
  if (wrapLab) bits.push(wrapLab.textContent);

  // The element's own visible text — the best signal for nav items, tabs and
  // custom controls (<div role=tab>, <li onclick>, ...), which are everywhere and
  // otherwise reach the planner unlabeled. Capped so a clicked container doesn't
  // contribute a wall of text.
  const ownText = (el.textContent || '').replace(/\s+/g, ' ').trim();
  if (ownText && ownText.length <= 100) bits.push(ownText);

  bits.push(el.getAttribute('placeholder'));
  bits.push(el.getAttribute('name'));
  bits.push(el.getAttribute('title'));
  const raw = bits.find((b) => b && b.trim());
  if (!raw) return '';
  const clean = raw.replace(/\s+/g, ' ').trim().slice(0, 80);
  return tokenizeText(clean, tokenState); // redact PII that shows up in labels too
}

// null | 'full' — 'full' means: hide contents, no token, blackout on screenshot.
function fieldSensitivity(el) {
  if (el.tagName !== 'INPUT') return null;
  const type = (el.getAttribute('type') || 'text').toLowerCase();
  if (type === 'password') return 'full';
  const hay = [
    el.getAttribute('name'), el.getAttribute('id'), el.getAttribute('autocomplete'),
    el.getAttribute('aria-label'), el.getAttribute('placeholder'),
  ].join(' ');
  return isSensitiveFieldName(hay) ? 'full' : null;
}

function cssRect(r) {
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}

// Blackout rects for PII text printed on the page (no OCR — DOM-driven, HANDOFF.md §7).
function textRedactionRects() {
  const rects = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    const text = node.nodeValue;
    if (!text || text.length < 4 || text.length > 4000) continue;
    if (!MAYBE_PII.test(text)) continue; // cheap prefilter, lives next to the patterns in redact.js
    const hits = detectPiiInText(text);
    if (!hits.length) continue;
    const parent = node.parentElement;
    if (!parent || parent.closest('script,style,noscript,[data-agent-ignore]') || !isVisible(parent)) continue;
    for (const h of hits) {
      try {
        const range = document.createRange();
        range.setStart(node, h.start);
        range.setEnd(node, h.end);
        const r = range.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) rects.push({ ...cssRect(r), kind: h.type });
      } catch (_) { /* detached node */ }
    }
  }
  return rects;
}

// SPA nav tabs / custom-element menu items often carry no role, href or onclick
// (this page's whole left profile sidebar is invisible to INTERACTIVE). Catch
// them by the near-universal tell: cursor:pointer on a short-text leaf-ish node
// that isn't already inside something interactive. Cheap filters run before the
// getComputedStyle so the style reads stay bounded.
function pointerClickables(already) {
  const out = [];
  for (const el of document.querySelectorAll('div,span,li,a,p')) {
    if (out.length >= POINTER_SWEEP_CAP) break;
    if (already.has(el) || el.children.length > 3) continue;
    const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (t.length < 2 || t.length > 40) continue;
    if (el.closest('a,button,[role=button],[role=tab],[role=menuitem],[onclick]')) continue;
    if (!isVisible(el)) continue;
    if (getComputedStyle(el).cursor !== 'pointer') continue;
    if (out.some((o) => o.contains(el) || el.contains(o))) continue;
    out.push(el);
  }
  return out;
}

function scan() {
  elementMap.clear();
  const matched = [...document.querySelectorAll(INTERACTIVE)].filter(isVisible);
  const els = [...matched, ...pointerClickables(new Set(matched))];
  els.sort((a, b) => {
    const ra = a.getBoundingClientRect();
    const rb = b.getBoundingClientRect();
    return ra.top - rb.top || ra.left - rb.left;
  });

  const redactRects = textRedactionRects();
  const elements = [];
  const seen = new Set(); // drop duplicate nav (desktop + mobile + footer copies)
  let n = 0;
  for (const el of els) {
    if (n >= MAX_ELEMENTS) break;
    const sens = fieldSensitivity(el);
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || undefined;
    const label = sens === 'full' ? undefined : labelFor(el);

    const key = `${tag}|${role || ''}|${label || ''}|${sens || ''}`;
    if (label && seen.has(key)) continue; // labelled dup — skip; unlabelled ones can't be told apart, keep
    if (label) seen.add(key);

    const id = `el_${n + 1}`;
    n += 1;
    el.setAttribute('data-agent-id', id);
    elementMap.set(id, el);
    const item = { id, tag, type: el.getAttribute('type') || undefined, role };
    if (sens === 'full') {
      item.redacted = true;
      redactRects.push({ ...cssRect(el.getBoundingClientRect()), kind: 'field' });
    } else {
      if (label) item.label = label;
      // PII already typed into a field is on the screenshot but is not a DOM text
      // node, so textRedactionRects() misses it — check the value directly.
      if (tag === 'input' || tag === 'textarea') {
        const hit = detectPiiInText(el.value || '')[0];
        if (hit) {
          item.redacted = true;
          redactRects.push({ ...cssRect(el.getBoundingClientRect()), kind: hit.type });
        }
      }
    }
    elements.push(item);
  }

  flashRedactions(redactRects);

  return {
    // Both reach the server: a Gmail title carries an address, a reset link a token.
    url: tokenizeText(location.href, tokenState),
    title: tokenizeText(document.title, tokenState),
    dpr: window.devicePixelRatio || 1,
    viewport: { w: innerWidth, h: innerHeight },
    elements,
    redactRects,
  };
}

// Briefly show, on the live page, what the screenshot compositor is about to
// black out. Purely cosmetic — the background stays the source of truth for
// what actually leaves the browser. Styles are set via CSSOM so page CSP
// (style-src) can't block them.
const OVERLAY_ID = '__pab_redact_overlay';
function flashRedactions(rects) {
  document.getElementById(OVERLAY_ID)?.remove();
  if (!rects.length || !document.body) return;

  const box = document.createElement('div');
  box.id = OVERLAY_ID;
  box.setAttribute('data-agent-ignore', '');
  Object.assign(box.style, {
    position: 'fixed', left: '0', top: '0', width: '100%', height: '100%',
    pointerEvents: 'none', zIndex: '2147483647', margin: '0', padding: '0', border: '0',
  });

  for (const r of rects) {
    const cell = document.createElement('div');
    Object.assign(cell.style, {
      position: 'absolute',
      left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px`,
      background: 'rgba(18,18,18,0.4)',
      backdropFilter: 'blur(7px)', WebkitBackdropFilter: 'blur(7px)',
      border: '1px solid rgba(255,255,255,0.4)', borderRadius: '3px',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      font: '600 10px/1 -apple-system, system-ui, sans-serif',
      color: '#fff', letterSpacing: '0.08em', textTransform: 'uppercase',
      overflow: 'hidden', whiteSpace: 'nowrap',
      opacity: '0', transform: 'scale(0.97)',
      transition: 'opacity .18s ease, transform .18s ease',
    });
    if (r.w > 36 && r.h > 12) cell.textContent = r.kind || 'redacted';
    box.appendChild(cell);
  }
  document.body.appendChild(box);

  requestAnimationFrame(() => {
    for (const c of box.children) { c.style.opacity = '1'; c.style.transform = 'scale(1)'; }
  });
  setTimeout(() => {
    if (!box.isConnected) return;
    for (const c of box.children) c.style.opacity = '0';
    setTimeout(() => box.remove(), 240);
  }, 1100);
}

function nativeSet(el, value) {
  const proto = el instanceof HTMLTextAreaElement
    ? HTMLTextAreaElement.prototype
    : HTMLInputElement.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, 'value');
  if (desc && desc.set) desc.set.call(el, value);
  else el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

// contentEditable rich-text boxes (Instagram DM, most chat/comment widgets)
// run their own editor (Draft.js/Lexical-style) with an internal model that a
// direct `textContent =` write never reaches - the DOM looks right but the
// editor still thinks it's empty, so a "Send" button gated on that state does
// nothing while execute() still reports ok. execCommand('insertText', ...)
// goes through the real beforeinput/input pipeline those editors listen to,
// same as nativeSet() does for <input>/<textarea> via the property setter.
function typeContentEditable(el, value) {
  const sel = window.getSelection();
  sel.removeAllRanges();
  const range = document.createRange();
  range.selectNodeContents(el);
  sel.addRange(range);
  const ok = document.execCommand('insertText', false, value);
  if (!ok) {
    el.textContent = value;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
  }
}

function resolveValue(value) {
  if (value == null) return value;
  let v = String(value);
  v = v.replace(/\bSECRET_([\w.-]+)\b/g, (m, k) => (k in secrets ? secrets[k] : m));
  v = resolveTokens(v, tokenState.map);
  return v;
}

// Walk up from `el` to the first ancestor that actually scrolls vertically.
// Falls back to the document scroller. This is what makes "scroll the sidebar"
// work when the sidebar is an independently-scrolling pane, not the window.
function nearestScrollable(el) {
  for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
    const oy = getComputedStyle(n).overflowY;
    if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay')
        && n.scrollHeight - n.clientHeight > 2) return n;
  }
  return document.scrollingElement || document.body;
}

function resolveEl(id) {
  let el = elementMap.get(id);
  if (el && !document.contains(el)) el = null;
  // A framework re-render can kill our JS reference while an equivalent node with
  // our data-agent-id is still in the DOM — re-grab it before giving up.
  if (!el && id) {
    el = document.querySelector(`[data-agent-id="${CSS.escape(id)}"]`);
    if (el && !document.contains(el)) el = null;
  }
  return el;
}

async function execute(action) {
  const el = resolveEl(action.target_id);

  // scroll tolerates a stale/absent target — it just scrolls the window then.
  if (action.type === 'scroll') {
    const px = action.value ? Number(action.value) : null;
    const box = el ? nearestScrollable(el) : (document.scrollingElement || document.body);
    box.scrollBy(0, px != null ? px : (box.clientHeight || innerHeight) * 0.8);
    return { ok: true };
  }

  if (!el) return { ok: false, error: 'stale_element' };
  try {
    el.scrollIntoView({ block: 'center', inline: 'center' });
  } catch (_) { /* jsdom-less environments */ }

  const editable = (e) => e instanceof HTMLInputElement || e instanceof HTMLTextAreaElement;

  try {
    switch (action.type) {
      case 'click':
        el.click();
        // On an AI chat site guard.js may have just held this send for the person to
        // review; report that instead of a click that did nothing (HANDOFF.md §17).
        if (self.promptGuardOpen) return { ok: false, error: 'held_by_prompt_guard' };
        return { ok: true };
      case 'type': {
        el.focus();
        const v = resolveValue(action.value);
        if (el.isContentEditable) {
          typeContentEditable(el, v);
          // Some editors reconcile their DOM from an internal model *asynchronously*
          // after the input event - checking with zero delay turns real successes into
          // false negatives, which sends the planner back for a whole extra multi-second
          // retry round trip on something that already worked. One short adaptive
          // settle window first, then verify instead of assuming.
          await waitSettle(180, 50);
          if (v && !(el.textContent || '').includes(v)) {
            return { ok: false, error: 'contenteditable_write_did_not_stick' };
          }
        } else if (editable(el)) {
          nativeSet(el, v);
        } else {
          return { ok: false, error: 'not_a_text_field' };
        }
        return { ok: true };
      }
      case 'select': {
        const want = resolveValue(action.value);
        if (el.tagName === 'SELECT') {
          const opt = [...el.options].find(
            (o) => o.value === want || o.textContent.trim() === want,
          );
          el.value = opt ? opt.value : want;
          el.dispatchEvent(new Event('change', { bubbles: true }));
        } else if (editable(el)) {
          nativeSet(el, want);
        } else {
          return { ok: false, error: 'not_a_text_field' };
        }
        return { ok: true };
      }
      default:
        return { ok: false, error: 'unknown_action' };
    }
  } catch (e) {
    // nativeSet() (or anything else here) throwing used to kill the message
    // channel silently - sendResponse never fired, so EXECUTE just vanished
    // with no error anywhere. Surface it instead.
    return { ok: false, error: `exec_threw: ${e.message}` };
  }
}

// Pick a settle budget from what the action can do. Most steps are 'type', which
// changes almost nothing - waiting 1.2s on those was pure dead time.
function settleFor(action, urlBefore) {
  if (action.type === 'type') return waitSettle(150, 80);
  if (action.type === 'scroll') return waitSettle(350, 120);
  // click / select: only a real navigation needs the long wait.
  return new Promise((resolve) => {
    setTimeout(() => {
      const navigated = location.href !== urlBefore;
      resolve(waitSettle(navigated ? 1800 : 500, navigated ? 350 : 150));
    }, 50);
  });
}

// Resolve once the DOM stops mutating (quiet window) or after a hard cap.
function waitSettle(timeout = 1200, quiet = 250) {
  return new Promise((resolve) => {
    let timer = setTimeout(finish, quiet);
    const obs = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(finish, quiet);
    });
    obs.observe(document.body, { childList: true, subtree: true });
    const cap = setTimeout(finish, timeout);
    function finish() {
      clearTimeout(timer);
      clearTimeout(cap);
      obs.disconnect();
      resolve();
    }
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg.type === 'PING') {
      sendResponse({ ok: true });
    } else if (msg.type === 'SCAN') {
      sendResponse(scan());
    } else if (msg.type === 'EXECUTE') {
      secrets = msg.secrets || {};
      const urlBefore = location.href;
      const result = await execute(msg.action);
      await settleFor(msg.action, urlBefore);
      sendResponse(result);
    }
  })();
  return true; // async sendResponse
});
