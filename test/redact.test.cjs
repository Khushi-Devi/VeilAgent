const test = require('node:test');
const assert = require('node:assert/strict');
const { detectPiiInText, tokenizeText, resolveTokens, luhnValid, isSensitiveFieldName } =
  require('../extension/src/redact.js');

test('luhn accepts a valid card, rejects a bad one', () => {
  assert.equal(luhnValid('4242 4242 4242 4242'), true);
  assert.equal(luhnValid('1234 5678 9012 3456'), false);
});

test('detects email, ssn, indian phone', () => {
  const types = detectPiiInText('mail a.b+x@c.co, SSN 123-45-6789, call +919876543210').map((h) => h.type);
  assert.ok(types.includes('EMAIL'));
  assert.ok(types.includes('SSN'));
  assert.ok(types.includes('PHONE'));
});

test('12-digit non-card group is Aadhaar, not card', () => {
  const hits = detectPiiInText('uid 1234 5678 9012');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].type, 'AADHAAR');
});

test('email tokenizes reversibly and stably; card is fully redacted', () => {
  const state = { map: {}, counters: {} };
  const out = tokenizeText('from a@b.com to a@b.com card 4242424242424242', state);
  assert.match(out, /EMAIL_1.*EMAIL_1/);
  assert.match(out, /\[REDACTED\]/);
  assert.equal(state.map.EMAIL_1, 'a@b.com');
  assert.equal(resolveTokens('reply to EMAIL_1', state.map), 'reply to a@b.com');
});

test('sensitive field name matching', () => {
  assert.equal(isSensitiveFieldName('user_password'), true);
  assert.equal(isSensitiveFieldName('otp-input'), true);
  assert.equal(isSensitiveFieldName('cardNumber'), true);
  assert.equal(isSensitiveFieldName('username'), false);
});

const { nerToHits, mergeHits } = require('../extension/src/redact.js');

test('NER labels map to token types, unmapped ones are dropped', () => {
  const text = 'Rahul Sharma works at Acme Corp in Mumbai';
  const hits = nerToHits([
    { entity_group: 'PERSON', score: 0.95, start: 0, end: 12 },
    { entity_group: 'ORGANIZATION', score: 0.99, start: 22, end: 31 },
    { entity_group: 'LOCATION', score: 0.91, start: 35, end: 41 },
  ], text);
  assert.deepEqual(hits.map((h) => h.type), ['NAME', 'ADDRESS']); // ORG deliberately ignored
});

test('NER hits below the score threshold are dropped', () => {
  assert.equal(nerToHits([{ entity_group: 'PERSON', score: 0.2, start: 0, end: 5 }], 'Rahul').length, 0);
});

test('NER hits without offsets fall back to locating the word', () => {
  const hits = nerToHits([{ entity_group: 'PERSON', score: 0.9, word: 'Sharma' }], 'call Sharma now');
  assert.deepEqual(hits[0], { type: 'NAME', value: '', start: 5, end: 11 });
});

test('regex wins over NER on an overlapping span', () => {
  const text = 'card 4242424242424242 here';
  const regex = detectPiiInText(text);
  const ner = nerToHits([{ entity_group: 'PHONE_NUMBER', score: 0.9, start: 5, end: 21 }], text);
  const merged = mergeHits(regex, ner);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].type, 'CARD');
});

test('non-overlapping regex and NER spans both survive, in order', () => {
  const text = 'Rahul Sharma a@b.com';
  const merged = mergeHits(
    detectPiiInText(text),
    nerToHits([{ entity_group: 'PERSON', score: 0.9, start: 0, end: 12 }], text),
  );
  assert.deepEqual(merged.map((h) => h.type), ['NAME', 'EMAIL']);
});

test('a NER name tokenizes reversibly; a password span is fully redacted', () => {
  const state = { map: {}, counters: {} };
  const text = 'Rahul Sharma / hunter2';
  const hits = mergeHits([], nerToHits([
    { entity_group: 'PERSON', score: 0.9, start: 0, end: 12 },
    { entity_group: 'PASSWORD', score: 0.9, start: 15, end: 22 },
  ], text));
  const out = tokenizeText(text, state, hits);
  assert.equal(out, 'NAME_1 / [REDACTED]');
  assert.equal(state.map.NAME_1, 'Rahul Sharma');
  assert.equal(resolveTokens('mail NAME_1', state.map), 'mail Rahul Sharma');
  assert.equal(Object.values(state.map).includes('hunter2'), false); // never stored
});

// --- Patterns ported from Preflight (HANDOFF.md §16) ------------------------
const { MAYBE_PII, toSecrets } = require('../extension/src/redact.js');

const PORTED = [
  ['PRIVATEKEY', '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----'],
  ['DBURL', 'postgresql://admin:Password123@prod-db.company.com:5432/app'],
  ['JWT', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl'],
  ['APIKEY', 'key sk-proj-Ab3dEf6hIj9kLm2nOp5qRs8t'],
  ['APIKEY', 'AKIAIOSFODNN7EXAMPLE'],
  ['PASSWORD', 'password: hunter2xyz'],
  ['GSTIN', '27ABCDE1234F1Z5'],
  ['PAN', 'pan abcde1234f'],
  ['IFSC', 'HDFC0CAGSBK'],
  ['BANK', 'A/c No: 123456789012'],
  ['PHONE', 'call 98765 43210'],
];

test('each ported pattern fires alone and gets past the page prefilter', () => {
  for (const [type, sample] of PORTED) {
    assert.ok(MAYBE_PII.test(sample), `${type} sample would be skipped by MAYBE_PII`);
    assert.deepEqual(detectPiiInText(sample).map((h) => h.type), [type], sample);
  }
});

test('ported patterns stay quiet on ordinary page copy', () => {
  for (const text of [
    'Password: Required', // UI copy, not a password
    'postgres://localhost:5432/app', // no credentials in it
    'task-management-software-guide-2024',
    'Enter your account number below',
  ]) assert.deepEqual(detectPiiInText(text), [], text);
});

test('a labelled account number or password hides the value, not the label', () => {
  const pairs = (t) => detectPiiInText(t).map(({ type, value }) => [type, value]);
  assert.deepEqual(pairs('Account Number: 1234 5678 9012'), [['BANK', '1234 5678 9012']]);
  assert.deepEqual(pairs('password = "Summer2024!"'), [['PASSWORD', 'Summer2024!']]);
});

test('multi-word token types resolve too', () => {
  assert.equal(resolveTokens('acct BANK_ACCOUNT_1', { BANK_ACCOUNT_1: '42' }), 'acct 42');
});

test('PII the user typed moves into the secrets vault, reusing existing keys', () => {
  const secrets = { mail: 'a@b.com' };
  assert.equal(
    toSecrets('mail a@b.com, PAN ABCDE1234F, call 98765 43210', secrets),
    'mail SECRET_mail, PAN SECRET_pan_1, call SECRET_phone_1',
  );
  assert.deepEqual(secrets, { mail: 'a@b.com', pan_1: 'ABCDE1234F', phone_1: '98765 43210' });
  assert.equal(toSecrets('open the pricing page', {}), 'open the pricing page');
});
