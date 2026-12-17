// Runs the Design tab's search off the page's main thread (design.js does the work).
import { runDesign } from "./design.js";

self.onmessage = (e) => {
  const { id, spec } = e.data;
  let last = 0;
  const onProgress = (p) => {
    // the page only needs to move a bar; a few updates a second are plenty
    const now = Date.now();
    if (now - last < 120 && p.done !== p.total) return;
    last = now;
    self.postMessage({ id, progress: p });
  };
  try {
    self.postMessage({ id, result: runDesign(spec, onProgress) });
  } catch (err) {
    self.postMessage({ id, error: err && err.message ? err.message : String(err) });
  }
};
