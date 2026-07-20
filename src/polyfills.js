// === THE iPhone PDF fix (root cause found 2026-07-20 via research) ===
// WebKit/Safari has NEVER implemented async iteration of ReadableStream
// (`for await (const chunk of stream)`) — not even on iOS 18. pdf.js uses that
// construct internally, so on any iPhone it throws "undefined is not a function"
// (the minified "i of e" IS `for await (x of stream)`). Chrome/Firefox support
// it, which is why desktop works. This shim adds it. It MUST load before pdf.js
// in BOTH the main thread and the worker (see main.js and pdf-worker.js).
// Sources: WebKit standards-positions #319; ACP #231; pdf.js iOS reports.
if (typeof ReadableStream !== 'undefined'
    && typeof ReadableStream.prototype[Symbol.asyncIterator] !== 'function') {
  ReadableStream.prototype.values = function ({ preventCancel = false } = {}) {
    const reader = this.getReader();
    return {
      next() { return reader.read(); },
      async return(value) {
        if (!preventCancel) await reader.cancel(value);
        reader.releaseLock();
        return { value, done: true };
      },
      [Symbol.asyncIterator]() { return this; },
    };
  };
  ReadableStream.prototype[Symbol.asyncIterator] = ReadableStream.prototype.values;
}

// Promise.withResolvers — absent before iOS/Safari 17.4. iOS 18.6 already has
// it, but the shim is harmless and helps any older device. (Not the bug above.)
if (typeof Promise.withResolvers !== 'function') {
  Promise.withResolvers = function withResolvers() {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };
}
