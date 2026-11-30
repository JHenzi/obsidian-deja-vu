// Runs inside a Web Worker. Loads a small sentence-embedding model with
// transformers.js (WASM backend, single thread) and embeds batches of text.
import { pipeline, env } from '@huggingface/transformers';
import { decompress } from 'brotli/decompress';

let extractor = null;

function post(msg, transfer) {
  self.postMessage(msg, transfer || []);
}

async function init(m) {
  env.allowLocalModels = false;
  env.allowRemoteModels = true;
  env.useWasmCache = false;
  try {
    await caches.open('deja-vu-probe');
    env.useBrowserCache = true;
  } catch (e) {
    env.useBrowserCache = false;
  }
  const wasm = env.backends.onnx.wasm;
  wasm.numThreads = 1;
  wasm.proxy = false;
  // The ONNX Runtime WASM arrives brotli-compressed; unpack it here, off the UI thread.
  const t0 = performance.now();
  wasm.wasmBinary = decompress(new Uint8Array(m.wasmBr));
  post({ type: 'timing', unpackMs: Math.round(performance.now() - t0) });
  wasm.wasmPaths = { mjs: m.mjsUrl };

  extractor = await pipeline('feature-extraction', m.model, {
    device: 'wasm',
    dtype: m.dtype || 'q8',
    progress_callback: (p) => {
      if (p && p.status === 'progress') {
        post({ type: 'progress', file: p.file, loaded: p.loaded, total: p.total });
      }
    },
  });
  // Warm up once so the first real query is fast.
  const out = await extractor(['hello world'], { pooling: 'mean', normalize: true });
  post({ type: 'ready', dims: out.dims[out.dims.length - 1] });
}

async function embed(m) {
  const out = await extractor(m.texts, { pooling: 'mean', normalize: true });
  const data = out.data instanceof Float32Array ? out.data : Float32Array.from(out.data);
  const dims = out.dims[out.dims.length - 1];
  post({ type: 'result', id: m.id, dims, data }, [data.buffer]);
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'init') await init(m);
    else if (m.type === 'embed') await embed(m);
  } catch (err) {
    post({ type: 'error', id: m.id, message: String((err && err.stack) || err) });
  }
};
