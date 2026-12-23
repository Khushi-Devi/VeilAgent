/*
 * offscreen.js — runs the local PII NER model.
 *
 * Lives in an offscreen document rather than the content script (one model
 * instance for all tabs, not one per tab) or the service worker (which cannot
 * hold WASM reliably and gets killed mid-task).
 *
 * Model: onnx-community/bert-small-pii-detection (prajjwal1/bert-small, 4L/512h,
 * int8 ~29MB). Fetched by scripts/fetch-model.mjs — nothing is loaded remotely.
 */
import { env, pipeline } from '../vendor/transformers.web.min.js';

env.allowRemoteModels = false;
env.allowLocalModels = true;
env.localModelPath = chrome.runtime.getURL('models/');
env.backends.onnx.wasm.wasmPaths = chrome.runtime.getURL('vendor/');
// Extension pages are not cross-origin isolated, so there is no SharedArrayBuffer
// and therefore no threading. Asking for more threads fails at init.
env.backends.onnx.wasm.numThreads = 1;

const MODEL_ID = 'bert-small-pii-detection';
const BATCH = 16;

let nerPromise = null;
let loadMs = 0;

function getNer() {
  if (!nerPromise) {
    const t0 = performance.now();
    nerPromise = pipeline('token-classification', MODEL_ID, { dtype: 'q8' })
      .then((p) => {
        loadMs = Math.round(performance.now() - t0);
        return p;
      })
      .catch((e) => {
        nerPromise = null; // let the next attempt retry rather than cache the failure
        throw e;
      });
  }
  return nerPromise;
}

async function run(texts) {
  const ner = await getNer();
  const out = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const chunk = texts.slice(i, i + BATCH);
    const raw = await ner(chunk, { aggregation_strategy: 'first' });
    // Array input yields array-of-arrays; normalise in case a single-item chunk
    // comes back flat.
    const per = Array.isArray(raw[0]) || raw.length === 0 ? raw : [raw];
    for (let j = 0; j < chunk.length; j++) {
      out.push((per[j] || []).map((e) => ({
        entity_group: e.entity_group ?? e.entity,
        score: e.score,
        start: e.start,
        end: e.end,
        word: e.word,
      })));
    }
  }
  return out;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.target !== 'offscreen' || msg.type !== 'NER') return false;
  (async () => {
    try {
      sendResponse({ ok: true, entities: await run(msg.texts || []), loadMs });
    } catch (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) });
    }
  })();
  return true;
});
