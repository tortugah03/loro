import { defineConfig } from 'vite';

// Piper's TTS library does `import("onnxruntime-web")`, whose default bundle
// pulls the 26 MB WebGPU/JSEP wasm — over Cloudflare Pages' 25 MiB/file cap,
// and useless to us since we run single-threaded CPU (no WebGPU on this path).
// Alias that bare import to ONNX's CPU-only build, which loads the 13 MB
// `ort-wasm-simd-threaded.wasm`. The `^…$` keeps sub-path imports untouched.
export default defineConfig({
  resolve: {
    alias: [
      { find: /^onnxruntime-web$/, replacement: 'onnxruntime-web/wasm' },
    ],
  },
});
