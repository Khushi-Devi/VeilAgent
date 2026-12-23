/*
 * Downloads everything the offscreen NER needs into extension/vendor and
 * extension/models. Run once after cloning:  node scripts/fetch-model.mjs
 *
 * MV3 forbids remote code, so Transformers.js and the ONNX runtime wasm must be
 * vendored locally rather than pulled from a CDN at runtime. Model weights are
 * data, not code, but we bundle those too so the agent works with no network.
 */
import { mkdir, writeFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PKG = '@huggingface/transformers';
const MODEL_REPO = 'onnx-community/bert-small-pii-detection-ONNX';
const MODEL_DIR = 'bert-small-pii-detection'; // the id offscreen.js asks for

const MODEL_FILES = [
  'config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'special_tokens_map.json',
  'vocab.txt',
  'onnx/model_quantized.onnx',
];

// The names the transformers bundle actually looks for at runtime. Verified by
// grepping transformers.web.min.js for '*.wasm'; re-check if you bump the version.
const ORT_WASM = [
  'ort-wasm-simd-threaded.wasm',
  'ort-wasm-simd-threaded.asyncify.wasm',
];

const json = async (url) => (await fetch(url)).json();

async function save(url, dest) {
  try {
    const s = await stat(dest);
    if (s.size > 0) return console.log(`  skip  ${dest.slice(ROOT.length)} (${(s.size / 1e6).toFixed(1)}MB)`);
  } catch { /* not downloaded yet */ }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  await mkdir(dirname(dest), { recursive: true });
  await writeFile(dest, buf);
  console.log(`  got   ${dest.slice(ROOT.length)} (${(buf.length / 1e6).toFixed(1)}MB)`);
}

const vendor = (f) => join(ROOT, 'extension', 'vendor', f);

console.log('vendor:');
const { version } = await json(`https://data.jsdelivr.com/v1/packages/npm/${PKG}/resolved`);
console.log(`  transformers.js ${version}`);
await save(`https://cdn.jsdelivr.net/npm/${PKG}@${version}/dist/transformers.web.min.js`,
           vendor('transformers.web.min.js'));

// Pin the runtime to whatever this transformers release depends on - a mismatched
// wasm against its JS loader fails at model load with an unhelpful error.
const pkgJson = await json(`https://cdn.jsdelivr.net/npm/${PKG}@${version}/package.json`);
const ortVersion = pkgJson.dependencies['onnxruntime-web'];
console.log(`  onnxruntime-web ${ortVersion}`);
for (const f of ORT_WASM) {
  await save(`https://cdn.jsdelivr.net/npm/onnxruntime-web@${ortVersion}/dist/${f}`, vendor(f));
}

console.log(`model: ${MODEL_REPO}`);
for (const f of MODEL_FILES) {
  await save(`https://huggingface.co/${MODEL_REPO}/resolve/main/${f}`,
             join(ROOT, 'extension', 'models', MODEL_DIR, f));
}

// Face detection: pico.js (5.5KB pure JS, no wasm) + its frontal-face cascade.
// pico.js is code -> vendored per MV3; the cascade is data. Neither has been
// versioned upstream in years; pin to a commit if that ever changes.
console.log('face detector: picojs');
await save('https://raw.githubusercontent.com/tehnokv/picojs/master/pico.js', vendor('pico.js'));
await save('https://raw.githubusercontent.com/nenadmarkus/pico/master/rnt/cascades/facefinder',
           join(ROOT, 'extension', 'models', 'facefinder'));

console.log('\nready.');
