// Regenerates vendor/ort-wasm-simd-threaded.wasm.br from the pinned
// onnxruntime-web package. Run it after upgrading onnxruntime-web:
//   node scripts/compress-wasm.mjs
// The compressed file is committed so builds are fast and reproducible on any
// Node version (Node's bundled brotli library differs between releases).
// build.mjs checks that it decompresses to exactly the pinned WASM.
import fs from 'fs';
import zlib from 'zlib';

const src = 'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm';
const out = 'vendor/ort-wasm-simd-threaded.wasm.br';
const wasm = fs.readFileSync(src);
const br = zlib.brotliCompressSync(wasm, {
  params: {
    [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_GENERIC,
    [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
    [zlib.constants.BROTLI_PARAM_LGWIN]: 24,
    [zlib.constants.BROTLI_PARAM_SIZE_HINT]: wasm.length,
  },
});
fs.mkdirSync('vendor', { recursive: true });
fs.writeFileSync(out, br);
console.log(`${out}: ${wasm.length} -> ${br.length} bytes`);
