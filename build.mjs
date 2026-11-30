// Builds a single main.js. Obsidian installs only main.js, manifest.json and
// styles.css from a release, so the embedding worker, the ONNX Runtime glue
// and its WASM binary are all bundled into main.js.
import * as esbuild from 'esbuild';
import fs from 'fs';
import zlib from 'zlib';

const out = process.argv[2] || 'dist';
fs.mkdirSync(out, { recursive: true });

const ort = 'node_modules/onnxruntime-web/dist';

// 1. Worker bundle, kept in memory.
const worker = await esbuild.build({
  entryPoints: ['src/worker.js'], bundle: true, format: 'esm', platform: 'browser', target: 'es2022',
  alias: { 'onnxruntime-web/webgpu': 'onnxruntime-web/wasm' },
  conditions: ['onnxruntime-web-use-extern-wasm'], minify: true, write: false,
  // Obsidian workers expose Node's `process`; hide it so transformers.js and
  // the ONNX WASM glue take their browser code paths.
  banner: { js: "try{Object.defineProperty(globalThis,'process',{value:undefined,configurable:true,writable:true})}catch(e){try{globalThis.process=undefined}catch(_){}}" },
  outfile: 'worker.js', logLevel: 'warning',
});
const workerSrc = worker.outputFiles[0].text;

// The ONNX Runtime glue (Emscripten output) has a Node-only branch that pulls in
// fs, path, worker_threads and so on. It never runs in Obsidian (the worker hides
// `process`, so the glue takes its browser path), but the bare references make the
// plugin look like it touches the filesystem. Replace them with empty stand-ins.
function stripNode(src) {
  const out = src
    .replace(/require\("(?:node:)?(fs|os|path|url|util|worker_threads)"\)/g, '({})')
    .replace(/import\("(?:node:)?(module|worker_threads)"\)/g, 'Promise.resolve({})');
  const left = out.match(/(require|import)\("(?:node:)?(fs|os|path|url|util|module|worker_threads|child_process)"\)/g);
  if (left) throw new Error(`Node module references left in ONNX glue: ${left.join(', ')}`);
  return out;
}

// The 14 MB ONNX Runtime WASM is bundled brotli-compressed (about 2.3 MB) so
// main.js stays under Obsidian Sync's 5 MB file limit; the worker unpacks it in
// memory. The compressed copy is committed (see scripts/compress-wasm.mjs); here
// we prove it is byte-for-byte the pinned onnxruntime-web WASM before using it.
function compressedWasm() {
  const br = fs.readFileSync('vendor/ort-wasm-simd-threaded.wasm.br');
  const expected = fs.readFileSync(`${ort}/ort-wasm-simd-threaded.wasm`);
  const actual = zlib.brotliDecompressSync(br);
  if (!actual.equals(expected)) {
    throw new Error('vendor/ort-wasm-simd-threaded.wasm.br does not match node_modules/onnxruntime-web. Run: node scripts/compress-wasm.mjs');
  }
  return br;
}

// 2. Main bundle, with the assets exposed as virtual modules.
const inline = {
  name: 'inline-assets',
  setup(b) {
    b.onResolve({ filter: /^inline:/ }, (a) => ({ path: a.path, namespace: 'inline' }));
    b.onLoad({ filter: /.*/, namespace: 'inline' }, (a) => {
      if (a.path === 'inline:worker') return { contents: workerSrc, loader: 'text' };
      if (a.path === 'inline:ort-mjs') return { contents: stripNode(fs.readFileSync(`${ort}/ort-wasm-simd-threaded.mjs`, 'utf8')), loader: 'text' };
      if (a.path === 'inline:ort-wasm-br') return { contents: compressedWasm(), loader: 'binary' };
    });
  },
};

await esbuild.build({
  entryPoints: ['src/main.js'], bundle: true, format: 'cjs', platform: 'browser', target: 'es2022',
  external: ['obsidian', 'electron', '@codemirror/*'], outfile: `${out}/main.js`, logLevel: 'warning',
  plugins: [inline],
  banner: { js: '/* Deja Vu. Bundles transformers.js (Apache-2.0) and ONNX Runtime Web (MIT); see README. */' },
});

for (const f of ['manifest.json', 'styles.css']) fs.copyFileSync(f, `${out}/${f}`);
const size = (fs.statSync(`${out}/main.js`).size / 1e6).toFixed(1);
console.log(`built to ${out} (main.js ${size} MB)`);
