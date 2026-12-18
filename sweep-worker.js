// Runs the Design tab's grid sweep off the page (sweep.js does the work).
import { runSweep } from "./sweep.js";

let stop = false;
self.onmessage = (e) => {
  const { id, spec, mechs, cancel } = e.data;
  if (cancel) { stop = true; return; }
  stop = false;
  let last = 0;
  const onProgress = (p) => {
    const now = Date.now();
    if (now - last < 150 && p.done !== p.total) return;
    last = now;
    self.postMessage({ id, progress: p });
  };
  try {
    const res = runSweep(spec, mechs, onProgress, () => stop);
    self.postMessage({ id, result: res }, [res.maxGap.buffer, res.rmsGap.buffer, res.scale.buffer, res.failed.buffer]);
  } catch (err) {
    self.postMessage({ id, error: err && err.message ? err.message : String(err) });
  }
};
