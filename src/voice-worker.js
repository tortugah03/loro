// Voice downloader — runs in a Web Worker so it can use OPFS's
// createSyncAccessHandle(), the write API iOS Safari has supported reliably
// since 2021. (The main thread's createWritable() is newer and flaky on
// Safari — the cause of Dani's "No graph in protobuf" on iPhone, 2026-07-20.)
//
// Message in:  { files: [{ url, name, onnx }] }
// Messages out: {type:'progress',loaded,total} · {type:'done'} · {type:'error',message}

self.onmessage = async (e) => {
  const { files } = e.data;
  try {
    const dir = await (await navigator.storage.getDirectory())
      .getDirectoryHandle('piper', { create: true });

    for (const f of files) {
      const res = await fetch(f.url);
      if (!res.ok) throw new Error(`download failed (HTTP ${res.status}) for ${f.name}`);
      const total = Number(res.headers.get('Content-Length')) || 0;

      const handle = await dir.getFileHandle(f.name, { create: true });
      const written = await writeStream(handle, res.body, total, f.onnx);

      // Verify: a truncated model is exactly what corrupts the engine.
      if (total && written !== total) {
        throw new Error(`incomplete write for ${f.name}: got ${written} of ${total} bytes`);
      }
    }
    self.postMessage({ type: 'done' });
  } catch (err) {
    self.postMessage({ type: 'error', message: err.message });
  }
};

// Write a response stream into an OPFS file. Prefer createSyncAccessHandle
// (reliable on Safari + Chrome); fall back to createWritable only if the
// browser lacks it.
async function writeStream(handle, body, total, reportProgress) {
  const reader = body.getReader();

  if (handle.createSyncAccessHandle) {
    const access = await handle.createSyncAccessHandle();
    try {
      await access.truncate(0);
      let at = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await access.write(value, { at });   // sync in Chrome, async in old Safari — await covers both
        at += value.length;
        if (reportProgress) self.postMessage({ type: 'progress', loaded: at, total });
      }
      await access.flush();
      return await access.getSize();
    } finally {
      await access.close();
    }
  }

  // Fallback: createWritable (Chrome, and Safari where it works)
  const writable = await handle.createWritable();
  let at = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    await writable.write(value);
    at += value.length;
    if (reportProgress) self.postMessage({ type: 'progress', loaded: at, total });
  }
  await writable.close();
  return (await handle.getFile()).size;
}
