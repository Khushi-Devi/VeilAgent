/*
 * redact.js — text-level PII detection + local reversible tokenization.
 * Pure functions, no DOM. Loaded before content.js (shares scope), imported by
 * background.js (toSecrets), and unit-tested via test/redact.test.cjs.
 *
 * Design (see HANDOFF.md §4.2–4.4, §16):
 *  - EMAIL / PHONE / IFSC -> tokenized (EMAIL_1, PHONE_1). Reversible map kept
 *    client-side only so the agent can reference a value across fields without seeing it.
 *  - CARD / SSN / AADHAAR / PAN / GSTIN / BANK and secrets (keys, JWTs, passwords...)
 *    -> replaced with [REDACTED], no token. The agent never needs these to act.
 */

// Ordered by precedence — first match at a position wins (see detectPiiInText).
// Tighter patterns are favoured over greedy digit-grabbing to protect redaction
// precision (a false positive is scored against us, HANDOFF.md §1).
const PII_PATTERNS = [
  // Secrets + Indian IDs ported from Preflight's Layer 1 (HANDOFF.md §16) — only its
  // precise rules; its code / file-name / .env / keyword rules are tuned for chat
  // prompts and would black out ordinary pages. Secrets first: they are the longest
  // spans and would otherwise be split (a DB URL's password@host looks like an email).
  { type: 'PRIVATEKEY', re: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z]+ )*PRIVATE KEY-----|$)/g },
  { type: 'DBURL', re: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?):\/\/[^\s:@/]+:[^\s@/]+@[^\s"'<>]+/gi },
  { type: 'JWT', re: /\beyJ[\w-]+\.[\w-]+\.[\w-]+/g },
  { type: 'APIKEY', re: /\bsk-[\w-]{20,}/g }, // OpenAI (incl. sk-proj-), Anthropic (sk-ant-)
  { type: 'APIKEY', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g }, // AWS access key id
  // The value only, so the "Password:" label stays readable; needs a digit/symbol so
  // UI copy like "Password: Required" is not mistaken for one.
  { type: 'PASSWORD', re: /(?<=\b(?:password|passwd|pwd)\s*[:=]\s*['"]?)(?=[^\s'";,]*[\d!@#$%^&])[^\s'";,]{6,}/gi },
  { type: 'EMAIL', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  { type: 'SSN', re: /\b\d{3}-\d{2}-\d{4}\b/g },
  { type: 'GSTIN', re: /\b(?:0[1-9]|[12]\d|3[0-8])[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/gi },
  { type: 'PAN', re: /\b[A-Z]{5}\d{4}[A-Z]\b/gi },
  { type: 'IFSC', re: /\b[A-Z]{4}0[A-Z0-9]{6}\b/g },
  // Account numbers have no fixed shape: only digits right after an "account no:" /
  // "a/c" label. Before CARD/AADHAAR/PHONE so a labelled number wins an equal-span tie.
  { type: 'BANK', re: /(?<=\b(?:a\/?c|account)(?:\s+(?:number|no\.?))?\s*[:#=-]?\s*)\d[\d -]{7,24}\d\b/gi },
  { type: 'PHONE', re: /\+\d[\d -]{7,14}\d/g }, // international, must start with +
  // 13–19 digit run; Luhn-checked below — stays CARD only if it passes, else dropped
  { type: 'CARD', re: /\b\d(?:[ -]?\d){12,18}\b/g },
  { type: 'AADHAAR', re: /\b\d{4}\s\d{4}\s\d{4}\b/g },
  { type: 'AADHAAR', re: /\b\d{12}\b/g },
  { type: 'PHONE', re: /\b[6-9]\d{4}[\s-]?\d{5}\b/g }, // India mobile, also 98765 43210
  { type: 'PHONE', re: /\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/g }, // US-style separated
];

// Cheap gate run before detectPiiInText on every page text node (content.js), so a
// scan skips ~99% of them. Every pattern above must get through it — a pattern whose
// sample fails here silently never runs on the page (test/redact.test.cjs checks).
const MAYBE_PII = /@|\d{3}|sk-|AKIA|ASIA|eyJ|PRIVATE KEY|[A-Z]{4}0|passw|pwd/i;

// Fully hidden - the agent never needs the value, only that the field exists (§4.3).
// IFSC is tokenized instead: it is a branch code, and a bank form may need it back.
const REDACT_FULL = new Set([
  'CARD', 'SSN', 'AADHAAR', 'PAN', 'GSTIN',
  'PASSWORD', 'PASSPORT', 'LICENSE', 'BANK', 'ITIN', 'IBAN', 'IMEI',
  'APIKEY', 'JWT', 'DBURL', 'PRIVATEKEY',
]);

function luhnValid(value) {
  const d = String(value).replace(/\D/g, '');
  if (d.length < 13 || d.length > 19) return false;
  let sum = 0;
  let alt = false;
  for (let i = d.length - 1; i >= 0; i--) {
    let n = +d[i];
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

// Returns [{type, value, start, end}] sorted by start, non-overlapping (first match wins).
function detectPiiInText(text) {
  if (!text || typeof text !== 'string') return [];
  const hits = [];
  for (const { type, re } of PII_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (type === 'CARD' && !luhnValid(m[0])) continue; // long digit run, not a card
      hits.push({ type, value: m[0], start: m.index, end: m.index + m[0].length });
    }
  }
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const out = [];
  let cursor = -1;
  for (const h of hits) {
    if (h.start >= cursor) {
      out.push(h);
      cursor = h.end;
    }
  }
  return out;
}

/*
 * tokenizeText(text, state) -> redacted string.
 * state = { map: {TOKEN: realValue}, counters: {TYPE: n} } and is mutated in place.
 * Same real value reuses the same token, so EMAIL_1 stays stable across a task.
 */
function tokenizeText(text, state, hits = detectPiiInText(text)) {
  if (!hits.length) return text;
  state.map = state.map || {};
  state.counters = state.counters || {};
  const valueToToken = {};
  for (const [tok, val] of Object.entries(state.map)) valueToToken[val] = tok;

  let out = '';
  let last = 0;
  for (const h of hits) {
    if (!h.value) h.value = text.slice(h.start, h.end);
    out += text.slice(last, h.start);
    if (REDACT_FULL.has(h.type)) {
      out += '[REDACTED]';
    } else if (valueToToken[h.value]) {
      out += valueToToken[h.value];
    } else {
      state.counters[h.type] = (state.counters[h.type] || 0) + 1;
      const tok = `${h.type}_${state.counters[h.type]}`;
      state.map[tok] = h.value;
      valueToToken[h.value] = tok;
      out += tok;
    }
    last = h.end;
  }
  out += text.slice(last);
  return out;
}

// resolveTokens('fill EMAIL_1', map) -> 'fill a@b.com'. Used to turn a server
// action value back into the real value locally, just before typing.
function resolveTokens(value, map) {
  if (!value || !map) return value;
  return String(value).replace(/\b[A-Z]+(?:_[A-Z]+)*_\d+\b/g, (t) => (t in map ? map[t] : t));
}

/*
 * toSecrets(text, secrets) -> text with each PII value swapped for SECRET_<key>.
 * For text the *user* wrote (task, standing instructions): unlike page PII, the
 * user wants the agent to use these values, so they go into the local secrets
 * vault instead of being hidden. `secrets` is mutated; an equal value reuses its key.
 */
function toSecrets(text, secrets) {
  if (!text) return text;
  let out = '';
  let last = 0;
  for (const h of detectPiiInText(text)) {
    let key = Object.keys(secrets).find((k) => secrets[k] === h.value);
    if (!key) {
      let n = 1;
      while (`${h.type.toLowerCase()}_${n}` in secrets) n += 1;
      key = `${h.type.toLowerCase()}_${n}`;
      secrets[key] = h.value;
    }
    out += `${text.slice(last, h.start)}SECRET_${key}`;
    last = h.end;
  }
  return out + text.slice(last);
}

const SENSITIVE_FIELD_RE =
  /pass(word|wd|phrase)?|otp|one[-_ ]?time|\bcvv\b|\bcvc\b|card[-_ ]?(number|num)?|ccnum|\bssn\b|aadhaar|aadhar|passport|\bpin\b|security[-_ ]?code|secret/i;

function isSensitiveFieldName(hay) {
  return !!hay && SENSITIVE_FIELD_RE.test(String(hay));
}

/* ---------------------------------------------------------------------------
 * Local NER (bert-small-pii-detection, run in the offscreen document).
 * Regex catches structured PII; the model catches the contextual classes that
 * no pattern can - names, street addresses, cities.
 * ------------------------------------------------------------------------- */

/*
 * Deliberately a subset of the model's 24 labels. ORGANIZATION / DATE_TIME /
 * URL / TITLE / NRP / IP_ADDRESS / MAC_ADDRESS / COORDINATE fire constantly on
 * ordinary page furniture. Redacting those would tank the precision score AND
 * black out so much of the screenshot that the agent goes blind. Add one back
 * only if you measure that it helps.
 */
const NER_LABEL_MAP = {
  PERSON: 'NAME',
  LOCATION: 'ADDRESS',
  EMAIL_ADDRESS: 'EMAIL',
  PHONE_NUMBER: 'PHONE',
  AGE: 'AGE',
  CREDIT_CARD: 'CARD',
  US_SSN: 'SSN',
  PASSWORD: 'PASSWORD',
  US_PASSPORT: 'PASSPORT',
  US_DRIVER_LICENSE: 'LICENSE',
  US_BANK_NUMBER: 'BANK',
  US_ITIN: 'ITIN',
  IBAN_CODE: 'IBAN',
  IMEI: 'IMEI',
};

const NER_MIN_SCORE = 0.6; // small model, noisy below this

// Model entities -> the same {type,start,end} hit shape detectPiiInText returns.
function nerToHits(entities, text, minScore = NER_MIN_SCORE) {
  const out = [];
  for (const e of entities || []) {
    const label = String(e.entity_group ?? e.entity ?? '').replace(/^[BI]-/, '');
    const type = NER_LABEL_MAP[label];
    if (!type) continue;
    if (typeof e.score === 'number' && e.score < minScore) continue;

    let { start, end } = e;
    if (typeof start !== 'number' || typeof end !== 'number') {
      // Some pipeline configs omit offsets - fall back to locating the word.
      const word = String(e.word || '').replace(/^##/, '').trim();
      if (!word) continue;
      start = text.indexOf(word);
      if (start < 0) continue;
      end = start + word.length;
    }
    if (end > start) out.push({ type, value: '', start, end });
  }
  return out;
}

// Union of regex + NER spans. On overlap regex wins: it is Luhn/format checked,
// so it is the more precise signal for the classes it covers.
function mergeHits(regexHits, nerHits) {
  const all = [
    ...regexHits.map((h) => ({ ...h, pri: 0 })),
    ...nerHits.map((h) => ({ ...h, pri: 1 })),
  ].sort((a, b) => a.start - b.start || a.pri - b.pri || (b.end - b.start) - (a.end - a.start));

  const out = [];
  let cursor = -1;
  for (const h of all) {
    if (h.start >= cursor) {
      out.push(h);
      cursor = h.end;
    }
  }
  return out;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    detectPiiInText,
    tokenizeText,
    resolveTokens,
    toSecrets,
    MAYBE_PII,
    luhnValid,
    isSensitiveFieldName,
    nerToHits,
    mergeHits,
    NER_LABEL_MAP,
    REDACT_FULL,
  };
}
