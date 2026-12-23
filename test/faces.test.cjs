/*
 * pico.js face-detector smoke test. Exercises the exact calls background.js makes
 * (unpack_cascade -> run_cascade -> cluster_detections) against the real vendored
 * cascade. Skips when the vendor files aren't fetched yet.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const picoPath = path.join(__dirname, '..', 'extension', 'vendor', 'pico.js');
const cascPath = path.join(__dirname, '..', 'extension', 'models', 'facefinder');
const ready = fs.existsSync(picoPath) && fs.existsSync(cascPath);

test('pico unpacks the real cascade and finds no face in a flat image', { skip: ready ? false : 'run scripts/fetch-model.mjs' }, () => {
  const ctx = {};
  vm.runInNewContext(fs.readFileSync(picoPath, 'utf8'), ctx); // pico.js assigns a bare `pico`

  assert.equal(typeof ctx.pico.unpack_cascade, 'function');
  const classify = ctx.pico.unpack_cascade(new Uint8Array(fs.readFileSync(cascPath)));
  assert.equal(typeof classify, 'function');

  const w = 128;
  const h = 96;
  const pixels = new Uint8Array(w * h).fill(128);
  const raw = ctx.pico.run_cascade(
    { pixels, nrows: h, ncols: w, ldim: w },
    classify,
    { shiftfactor: 0.1, minsize: 20, maxsize: h, scalefactor: 1.1 },
  );
  assert.ok(Array.isArray(raw));

  const clustered = ctx.pico.cluster_detections(raw, 0.2);
  assert.ok(Array.isArray(clustered));
  assert.equal(clustered.filter((d) => d[3] >= 50).length, 0, 'flat grey should yield no faces');
});
