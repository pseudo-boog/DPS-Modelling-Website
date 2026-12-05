// Runs the Orders tab's fits off the page's main thread (orders.js does the work).
import { analyseDataSet } from "./orders.js";

self.onmessage = (e) => {
  const { id, jobs } = e.data;
  const out = jobs.map((j) => {
    try { return { key: j.key, res: analyseDataSet(j.files, j.spec) }; } catch (err) { return { key: j.key, error: err.message || String(err) }; }
  });
  self.postMessage({ id, out });
};
