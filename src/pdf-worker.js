// Loro's pdf.js worker entry. The ONLY reason this file exists: to load the
// polyfill BEFORE pdf.js's worker code runs, so older iPhone Safari (< 17.4,
// which lacks Promise.withResolvers) doesn't crash the moment the worker boots.
// Import order is load order — polyfill first, worker second.
import './polyfills.js';
import 'pdfjs-dist/legacy/build/pdf.worker.min.mjs';
