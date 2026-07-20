// Promise.withResolvers — standardized 2024, but absent before iOS/Safari 17.4.
// pdf.js v6 calls it unconditionally (even in its "legacy" build), so on an
// iPhone that hasn't updated to 17.4+ it throws "undefined is not a function".
// This tiny shim gives older WebKit the function. Loaded FIRST, in both the
// main thread and pdf.js's worker (see pdf-worker.js), before anything uses it.
if (typeof Promise.withResolvers !== 'function') {
  Promise.withResolvers = function withResolvers() {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };
}
