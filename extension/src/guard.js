/*
 * guard.js — prompt guard for AI chat sites (HANDOFF.md §17), ported from Preflight.
 * A send whose text contains PII (the agent's own detectors, redact.js) is held and
 * the person picks: replace the values with placeholders, send it as it is, or
 * cancel. Nothing is logged, stored or sent anywhere, and the check is synchronous,
 * so a clean prompt goes out with no added delay.
 *
 * Shares the isolated world with redact.js (detectPiiInText, tokenizeText) and
 * content.js (nativeSet, typeContentEditable), which the <all_urls> entry loads.
 */
(() => {
  // Enter-to-send only needs `input` to match, so a stale `send` selector after a
  // site redesign still leaves the most common path guarded.
  const GENERIC = {
    input: 'div[contenteditable="true"], textarea',
    send: 'button[aria-label*="send" i], button[aria-label*="submit" i]',
  };
  const CHATGPT = {
    input: '#prompt-textarea',
    send: 'button[data-testid="send-button"], #composer-submit-button',
  };
  const site = { 'chatgpt.com': CHATGPT, 'chat.openai.com': CHATGPT }[location.hostname] || GENERIC;

  let bypass = false; // true only while we re-send an approved message ourselves
  let host = null; // the open dialog's shadow host

  const textOf = (node) => (!node ? '' : node.value !== undefined ? node.value : node.innerText);

  // preventDefault must run synchronously inside the event, before the site's own
  // handler (Preflight's hard-won rule). Detection is synchronous here, so it does.
  function hold(event, input, sendButton) {
    if (bypass || !input) return;
    const text = textOf(input);
    const hits = text.trim() ? detectPiiInText(text) : [];
    if (!hits.length) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    console.info(`[guard] held a send: ${hits.length} finding(s)`);
    try {
      warn(hits, text, input, sendButton);
    } catch (err) { // fail open: a broken dialog must never trap the message
      console.error('[guard] dialog failed, letting the send through', err);
      close();
      setTimeout(() => resend(input, sendButton), 0);
    }
  }

  // Document-level capture runs before the site's (React) handlers and survives the
  // composer being re-rendered between typing and sending.
  document.addEventListener('click', (e) => {
    const sendButton = e.target instanceof Element ? e.target.closest(site.send) : null;
    if (sendButton) hold(e, document.querySelector(site.input), sendButton);
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    const input = e.composedPath().find((n) => n instanceof Element && n.matches(site.input));
    if (input) hold(e, input, document.querySelector(site.send));
  }, true);
  document.addEventListener('submit', (e) => {
    const input = document.querySelector(site.input);
    if (input && e.target instanceof Element && e.target.contains(input)) {
      hold(e, input, document.querySelector(site.send));
    }
  }, true);

  function resend(input, sendButton) {
    const live = document.querySelector(site.send) || sendButton;
    bypass = true;
    try {
      if (live && live.isConnected) live.click();
      else input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
    } finally {
      bypass = false;
    }
  }

  function close() {
    if (host) host.remove();
    host = null;
    self.promptGuardOpen = false; // read by content.js execute()
  }

  // The dialog: this repo's tokens (docs/design.md), styled via CSSOM so a strict page
  // CSP can't block it, inside a shadow root so page CSS can't restyle it and the
  // agent's scan() (plain querySelectorAll) never lists its buttons — the planner
  // must not be able to approve its own held send.
  const T = {
    paper: '#fbfaf8', ink: '#1c1b19', muted: '#78736c', line: '#e7e3dc', danger: '#a23b2e',
    sans: '-apple-system, "Segoe UI", Roboto, system-ui, sans-serif',
    mono: 'ui-monospace, "SF Mono", "Cascadia Code", Menlo, Consolas, monospace',
  };

  function el(tag, style, text) {
    const n = document.createElement(tag);
    Object.assign(n.style, style);
    if (text) n.textContent = text;
    return n;
  }

  function btn(caption, primary, onClick) {
    const b = el('button', {
      font: `600 12.5px ${T.sans}`, padding: '7px 12px', borderRadius: '5px', cursor: 'pointer',
      border: `1px solid ${primary ? T.ink : T.line}`,
      background: primary ? T.ink : 'transparent', color: primary ? T.paper : T.muted,
    }, caption);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  }

  function warn(hits, text, input, sendButton) {
    close();
    const counts = {};
    for (const h of hits) counts[h.type] = (counts[h.type] || 0) + 1;

    const cancel = () => { close(); input.focus(); };

    // Create shadow host
    host = document.createElement('div');
    host.style.all = 'initial';
    host.style.position = 'fixed';
    host.style.inset = '0';
    host.style.zIndex = '2147483647';
    const shadow = host.attachShadow({ mode: 'open' });

    // Scoped styles inside shadow root
    const style = document.createElement('style');
    style.textContent = `
      * { box-sizing: border-box; margin: 0; padding: 0; }
      .pg-backdrop {
        position: fixed;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        background: rgba(0, 0, 0, 0.65);
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        animation: pgFade 0.15s ease-out;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      }
      .pg-box {
        width: min(440px, 92vw);
        background: #141416;
        border: 1px solid #27272a;
        border-radius: 8px;
        padding: 22px 24px;
        color: #f4f4f5;
        box-shadow: 0 24px 48px -12px rgba(0, 0, 0, 0.65), 0 0 0 1px rgba(255, 255, 255, 0.05);
        animation: pgPop 0.18s cubic-bezier(0.16, 1, 0.3, 1);
      }
      .pg-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: 10px;
      }
      .pg-eyebrow {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        font-size: 11px;
        font-weight: 650;
        letter-spacing: 0.08em;
        text-transform: uppercase;
        color: #a1a1aa;
      }
      .pg-dot {
        width: 7px;
        height: 7px;
        border-radius: 1px;
        background: #ef4444;
        box-shadow: 0 0 6px rgba(239, 68, 68, 0.4);
      }
      .pg-tag {
        font-size: 9.5px;
        font-weight: 700;
        letter-spacing: 0.08em;
        text-transform: uppercase;
        color: #71717a;
        border: 1px solid #27272a;
        background: #18181b;
        padding: 2px 6px;
        border-radius: 3px;
      }
      .pg-title {
        font-size: 16.5px;
        font-weight: 650;
        letter-spacing: -0.015em;
        color: #ffffff;
        margin-bottom: 6px;
      }
      .pg-note {
        font-size: 13px;
        line-height: 1.5;
        color: #a1a1aa;
      }
      .pg-chips {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        margin: 14px 0 20px;
      }
      .pg-chip {
        font-family: ui-monospace, "SF Mono", "Cascadia Code", Menlo, monospace;
        font-size: 11.5px;
        font-weight: 600;
        background: rgba(239, 68, 68, 0.12);
        color: #f87171;
        border: 1px solid rgba(239, 68, 68, 0.3);
        padding: 3px 8px;
        border-radius: 4px;
        line-height: 1.4;
      }
      .pg-actions {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: 8px;
        flex-wrap: wrap;
      }
      .pg-btn {
        font-family: inherit;
        font-size: 13px;
        font-weight: 550;
        padding: 7px 13px;
        border-radius: 4px;
        border: 1px solid transparent;
        cursor: pointer;
        transition: all 0.12s ease;
        outline: none;
        user-select: none;
      }
      .pg-btn:focus-visible {
        outline: 2px solid #ffffff;
        outline-offset: 2px;
      }
      .pg-btn-cancel {
        background: transparent;
        color: #a1a1aa;
        border-color: #27272a;
      }
      .pg-btn-cancel:hover {
        background: rgba(255, 255, 255, 0.05);
        color: #ffffff;
        border-color: #3f3f46;
      }
      .pg-btn-warn {
        background: rgba(239, 68, 68, 0.08);
        color: #ef4444;
        border-color: rgba(239, 68, 68, 0.25);
      }
      .pg-btn-warn:hover {
        background: rgba(239, 68, 68, 0.15);
        border-color: rgba(239, 68, 68, 0.4);
      }
      .pg-btn-primary {
        background: #ffffff;
        color: #000000;
        border-color: #ffffff;
        font-weight: 600;
      }
      .pg-btn-primary:hover {
        background: #e4e4e7;
        border-color: #e4e4e7;
      }
      @keyframes pgFade {
        from { opacity: 0; }
        to { opacity: 1; }
      }
      @keyframes pgPop {
        from { opacity: 0; transform: scale(0.96) translateY(4px); }
        to { opacity: 1; transform: scale(1) translateY(0); }
      }
    `;

    const backdrop = document.createElement('div');
    backdrop.className = 'pg-backdrop';
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) cancel(); });

    const box = document.createElement('div');
    box.className = 'pg-box';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', 'pg-title');
    box.addEventListener('keydown', (e) => { if (e.key === 'Escape') cancel(); });

    // Header with eyebrow
    const header = document.createElement('div');
    header.className = 'pg-header';
    const eyebrow = document.createElement('div');
    eyebrow.className = 'pg-eyebrow';
    const dot = document.createElement('span');
    dot.className = 'pg-dot';
    eyebrow.append(dot, document.createTextNode('Prompt Guard'));
    const tag = document.createElement('span');
    tag.className = 'pg-tag';
    tag.textContent = 'PREFLAG';
    header.append(eyebrow, tag);

    // Title & Note
    const title = document.createElement('div');
    title.className = 'pg-title';
    title.id = 'pg-title';
    title.textContent = 'Personal data in this message';

    const note = document.createElement('div');
    note.className = 'pg-note';
    note.textContent = "It hasn't been sent. Replace the values with placeholders, or send it as it is.";

    // Chips
    const chips = document.createElement('div');
    chips.className = 'pg-chips';
    for (const [type, n] of Object.entries(counts)) {
      const chip = document.createElement('span');
      chip.className = 'pg-chip';
      chip.textContent = n > 1 ? `${type} ×${n}` : type;
      chips.appendChild(chip);
    }

    // Action Buttons
    const actions = document.createElement('div');
    actions.className = 'pg-actions';

    const btnCancel = document.createElement('button');
    btnCancel.type = 'button';
    btnCancel.className = 'pg-btn pg-btn-cancel';
    btnCancel.textContent = 'Cancel';
    btnCancel.onclick = cancel;

    const btnSendAnyway = document.createElement('button');
    btnSendAnyway.type = 'button';
    btnSendAnyway.className = 'pg-btn pg-btn-warn';
    btnSendAnyway.textContent = 'Send anyway';
    btnSendAnyway.onclick = () => { close(); resend(input, sendButton); };

    const btnReplace = document.createElement('button');
    btnReplace.type = 'button';
    btnReplace.className = 'pg-btn pg-btn-primary';
    btnReplace.textContent = 'Replace with placeholders';
    btnReplace.onclick = () => {
      close();
      input.focus();
      const safe = tokenizeText(text, { map: {}, counters: {} });
      if (input.isContentEditable) typeContentEditable(input, safe);
      else nativeSet(input, safe);
    };

    actions.append(btnCancel, btnSendAnyway, btnReplace);
    box.append(header, title, note, chips, actions);
    backdrop.appendChild(box);

    shadow.append(style, backdrop);
    document.body.appendChild(host);
    self.promptGuardOpen = true;
    btnReplace.focus();
  }
})();
