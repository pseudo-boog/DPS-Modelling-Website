// RE-ADD Modeler (web) - user interface. Mirrors the desktop GUI's Data, Model and Results tabs.
import * as E from "./engine.js";
import * as O from "./orders.js";
import * as D from "./design.js";
import { EXAMPLE } from "./example.js";
import { METHODS, PARAMS, paramDefault, evaluationsPerRun, methodById, loadCopasiModule } from "./copasi.js";
import { runJob } from "./runner.js";

const { html, render, useState, useEffect, useRef, useMemo, useCallback } = window.htmPreact;
/** Where this site's source code lives. */
const SOURCE_URL = "https://github.com/pseudo-boog/DPS-Modelling-Website";
const Plotly = window.Plotly;
const JSZip = window.JSZip;

// ---------------------------------------------------------------- small helpers

let _uid = 0;
const uid = () => `f${Date.now().toString(36)}${(_uid++).toString(36)}`;
const lower = (s) => String(s).toLowerCase();
const byName = (a, b) => (lower(a) < lower(b) ? -1 : lower(a) > lower(b) ? 1 : 0); // Python sorted(key=str.lower)
const fmt = (x, d = 6) => (x === null || x === undefined || Number.isNaN(x) ? "nan" : !Number.isFinite(x) ? String(x) : Math.abs(x) !== 0 && (Math.abs(x) < 1e-3 || Math.abs(x) >= 1e6) ? x.toExponential(d - 1) : String(Number(x.toPrecision(d))));
const sig6 = (x) => Number(Number(x).toPrecision(6));
const stem = (name) => name.replace(/\.(csv|txt)$/i, "");
const isEventCol = (c) => c.startsWith("event");
const plural = (n, w, p = w + "s") => `${n} ${n === 1 ? w : p}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function timeStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}
function duration(s) {
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  const m = Math.floor(s / 60);
  return `${m} min ${Math.round(s - m * 60)} s`;
}
const readText = (file) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = () => rej(r.error); r.readAsText(file); });

/** Species check boxes of the Data tab / statistics: not time, cat*, event*, and measured at row 3. */
function dataSpecies(table) {
  return table.columns.filter((c) => c !== "time" && !c.startsWith("cat") && !isEventCol(c) && !Number.isNaN(table.data[c][Math.min(3, table.nrows - 1)]));
}
/** Species check boxes of the Results plot: not time, cat*, event*. */
function plotSpecies(table) {
  return table.columns.filter((c) => c !== "time" && !c.startsWith("cat") && !isEventCol(c));
}
/** "Species COPASI uses": from the last file, columns other than time/event_/cat* measured at row 3. */
function defaultToMatch(files) {
  if (!files.length) return [];
  const last = [...files].sort((a, b) => byName(a.name, b.name)).at(-1);
  return dataSpecies(last.table);
}

// ---------------------------------------------------------------- session model

// Defaults are the desktop GUI's (py_copasi user_settings.txt). `mp` holds method options the user changed.
const DEFAULT_SETTINGS = {
  method: "genetic_algorithm", mp: {}, copies: "3", peNumber: "10",
  lower: "1e-06", upper: "1000000", seed: "", randomizeStart: true, startValue: "0.1",
};
const methodOf = (st) => methodById(st.method) || methodById("genetic_algorithm");
/** The value (as typed) of COPASI option `name` of the selected method. */
const optionText = (st, method, name) => { const v = st.mp && st.mp[method.id] && st.mp[method.id][name]; return v !== undefined ? v : String(paramDefault(method, name)); };
const TABS = ["data", "model", "results", "orders", "design"];
const DEFAULT_REACTIONS = ["A + cat -> cat1", "cat1 + B -> cat2", "cat2 -> P + cat"];
/** Orders tab settings; null / {} mean "the default for the loaded files". */
const DEFAULT_ORDERS = { rate: null, roles: {}, selfDecay: false, each: null, pool: null, ...O.ORDER_DEFAULTS, sel: null, view: "" };
const emptyRows = (rx = DEFAULT_REACTIONS, n = 5) => {
  const rows = rx.map((r) => ({ rct: r, k: "", kN: "" }));
  while (rows.length < n) rows.push({ rct: "", k: "", kN: "" });
  return rows;
};

function newSession() {
  return {
    files: [], selectedFile: null, additions: [], mechanisms: [], fits: {},
    settings: { ...DEFAULT_SETTINGS }, toMatch: null, trainOff: [],
    editor: { name: "base", rows: emptyRows() },
    results: { model: null, file: null, errorPct: "2", sigma: "0.1", bicSigma: "", plotOff: [], statOff: [] },
    plotOff: [], example: false, stamp: timeStamp(), orders: { ...DEFAULT_ORDERS }, design: { ...DESIGN_DEFAULTS },
  };
}

function exampleSession() {
  const S = newSession();
  S.example = true;
  S.files = EXAMPLE.files.map((f) => ({ id: uid(), name: f.name, table: E.parseCsv(f.csv, f.name), deleted: [] }));
  S.selectedFile = S.files[0].id;
  S.additions = EXAMPLE.additions.map((a) => ({ fileId: S.files.find((f) => f.name === a.file).id, events: E.parsePyJson(a.json) }));
  S.mechanisms = Object.entries(EXAMPLE.editorRows).map(([n, rows]) => E.makeMechanism(n, rows));
  S.fits = JSON.parse(JSON.stringify(EXAMPLE.fits));
  for (const m of S.mechanisms) S.fits[m.name].fingerprint = fingerprint(S, m);
  S.editor = { name: "", rows: emptyRows(EXAMPLE.editorRows.Inhibition.map((r) => r.rct)) };
  EXAMPLE.editorRows.Inhibition.forEach((r, i) => { S.editor.rows[i].k = r.k; S.editor.rows[i].kN = r.kN; });
  S.results.model = "Inhibition";
  S.results.file = S.files[0].id;
  return S;
}

/** Re-additions in the GUI's internal form ({file, events with event_index}), in the order added. */
function reAddsOf(S) {
  let idx = 0;
  const out = [];
  for (const a of S.additions) {
    const f = S.files.find((x) => x.id === a.fileId);
    if (!f || !a.events.length) continue;
    const p = E.prepareReAdditions(a.events, idx);
    idx = p.nextIndex;
    out.push({ file: f.name, fileId: f.id, events: p.events });
  }
  return out;
}
const sortedFiles = (S) => [...S.files].sort((a, b) => byName(a.name, b.name));
const sortedMechs = (S) => [...S.mechanisms].sort((a, b) => byName(a.name, b.name));
const toMatchOf = (S) => (S.toMatch ?? defaultToMatch(S.files)).filter((s) => S.files.some((f) => f.table.columns.includes(s)));
const trainingFiles = (S) => sortedFiles(S).filter((f) => !S.trainOff.includes(f.id));
function nanCount(table) { let n = 0; for (const c of table.columns) for (const v of table.data[c]) if (Number.isNaN(v)) n++; return n; }
/** Changes when anything that the fit of mechanism m depends on changes. */
function fingerprint(S, m) {
  return JSON.stringify([E.buildSbString(m, reAddsOf(S)), toMatchOf(S), trainingFiles(S).map((f) => [f.name, f.table.nrows, nanCount(f.table)])]);
}

/** Full parameter vector (problem order) for a mechanism from its best fit row. */
function bestParams(problem, fit) {
  const row = fit && fit.rows[0];
  return problem.paramNames.map((k, i) => (row && k in row.k ? row.k[k] : problem.values[i]));
}

/** Simulate mechanism m for one file; returns {atData: {species: []}, dense: {...}, failed}. */
function simulateFile(S, m, file, fit, dense = true) {
  const prob = E.buildProblem(m, [{ name: file.name, table: file.table }], reAddsOf(S), []);
  const exp = prob.experiments[0];
  const params = bestParams(prob, fit);
  const sim = E.createSimulator(prob);
  const n = prob.species.length;
  const pack = (times, out) => {
    const res = { time: times };
    prob.species.forEach((s, i) => { res[s] = out ? times.map((_, ti) => out[ti * n + i]) : times.map(() => NaN); });
    return res;
  };
  const outData = sim.simulate(exp, params);
  const atData = pack(exp.times, outData);
  let denseRes = null;
  if (dense && exp.times.length) {
    const t0 = exp.times[0], t1 = exp.times[exp.times.length - 1];
    const grid = new Set();
    for (let i = 0; i <= 400; i++) grid.add(t0 + (t1 - t0) * i / 400);
    exp.times.forEach((t) => grid.add(t));
    exp.events.forEach((ev) => { if (ev.t > t0 && ev.t <= t1) { grid.add(ev.t - Math.max(1e-9, Math.abs(ev.t) * 1e-9)); grid.add(ev.t); } });
    const times = [...grid].sort((a, b) => a - b);
    denseRes = pack(times, sim.simulate({ ...exp, times }, params));
  }
  return { atData, dense: denseRes, failed: !outData, species: prob.species, order: speciesOrder(m) };
}
/** Species in order of first appearance in the reactions (roadrunner's column order). */
function speciesOrder(m) {
  const seen = [];
  for (const s of m.m_steps) { const p = E.parseReaction(s); if (p.ok) for (const c of [...p.educts, ...p.products]) if (!seen.includes(c.name)) seen.push(c.name); }
  return seen;
}

// ---------------------------------------------------------------- serialisation (autosave + session zip)

function serialize(S) {
  return E.stringifyPy({
    v: 1, example: S.example, stamp: S.stamp, selectedFile: S.selectedFile,
    files: S.files.map((f) => ({ id: f.id, name: f.name, csv: E.toCsv(f.table), deleted: f.deleted })),
    additions: S.additions, mechanisms: S.mechanisms, fits: S.fits, settings: S.settings, toMatch: S.toMatch, trainOff: S.trainOff,
    editor: S.editor, results: S.results, plotOff: S.plotOff, orders: S.orders, design: S.design,
  }, 0);
}
function deserialize(text) {
  const o = E.parsePyJson(text);
  const num = (v) => (v && typeof v === "object" && "isFloat" in v ? Number(v) : v);
  const plain = (v) => JSON.parse(JSON.stringify(v, (k, x) => (x && typeof x === "object" && "isFloat" in x ? Number(x) : x)));
  const S = newSession();
  S.example = !!o.example; S.stamp = o.stamp || S.stamp; S.selectedFile = o.selectedFile;
  S.files = o.files.map((f) => ({ id: f.id, name: f.name, table: E.parseCsv(f.csv, f.name), deleted: plain(f.deleted || []).map((d) => ({ ...d, value: num(d.value) })) }));
  S.additions = o.additions; // keeps PyNum numbers (int vs float matters for the sb string)
  S.mechanisms = o.mechanisms.map((m) => E.completeMechanism(plain(m)));
  S.fits = plain(o.fits || {});
  const old = plain(o.settings || {});
  S.settings = { ...DEFAULT_SETTINGS, ...old, mp: old.mp || {} };
  if (!old.method && (old.generations || old.population)) { // sessions saved before the method choice: the genetic algorithm
    S.settings.mp = { genetic_algorithm: { "Number of Generations": String(old.generations ?? 50), "Population Size": String(old.population ?? 50), "Mutation Variance": String(old.mutationVariance ?? 0.1), "Stop after # Stalled Generations": String(old.stopAfterStalled ?? 0) } };
  }
  for (const k of ["generations", "population", "mutationVariance", "stopAfterStalled"]) delete S.settings[k];
  for (const k of ["copies", "peNumber", "lower", "upper", "seed", "startValue"]) S.settings[k] = String(S.settings[k]);
  S.toMatch = o.toMatch ? plain(o.toMatch) : null;
  S.trainOff = plain(o.trainOff || []);
  S.editor = plain(o.editor || S.editor);
  S.design = { ...DESIGN_DEFAULTS, ...plain(o.design || {}) };
  S.results = { ...S.results, ...plain(o.results || {}) };
  S.results.errorPct = String(S.results.errorPct); S.results.sigma = String(S.results.sigma); S.results.bicSigma = String(S.results.bicSigma ?? "");
  S.plotOff = plain(o.plotOff || []);
  S.orders = { ...DEFAULT_ORDERS, ...plain(o.orders || {}) };
  for (const k of ["minRate", "minConc", "minInhib", "window", "fitTo"]) S.orders[k] = String(S.orders[k] ?? DEFAULT_ORDERS[k]);
  // the first version's fixed thresholds (M and min) become automatic ones
  if (S.orders.minRate === "2e-5" && S.orders.minConc === "2e-3" && S.orders.minInhib === "1e-3") Object.assign(S.orders, { minRate: "", minConc: "", minInhib: "" });
  return S;
}

const IDB = {
  open() {
    return new Promise((res) => {
      try {
        const rq = indexedDB.open("re-add-modeler", 1);
        rq.onupgradeneeded = () => rq.result.createObjectStore("kv");
        rq.onsuccess = () => res(rq.result);
        rq.onerror = () => res(null);
      } catch { res(null); }
    });
  },
  async get(key) {
    try {
      const db = await this.open(); if (!db) return null;
      return await new Promise((res) => { const rq = db.transaction("kv").objectStore("kv").get(key); rq.onsuccess = () => res(rq.result ?? null); rq.onerror = () => res(null); });
    } catch { return null; }
  },
  async set(key, value) {
    try {
      const db = await this.open(); if (!db) return;
      await new Promise((res) => { const tx = db.transaction("kv", "readwrite"); tx.objectStore("kv").put(value, key); tx.oncomplete = res; tx.onerror = res; });
    } catch { /* storage unavailable: nothing to do */ }
  },
};

/** The desktop GUI's output/<time stamp> folder, as a zip. */
async function buildSessionZip(S, resultsInfo) {
  const zip = new JSZip();
  const stamp = timeStamp();
  const root = zip.folder(stamp);
  const ras = reAddsOf(S);
  const tc = root.folder("time_courses");
  const desktopPath = (f) => `./output/${stamp}/time_courses/${stem(f.name)}_data_.csv`;
  for (const f of sortedFiles(S)) {
    const extra = {};
    ras.forEach((ra, n) => { if (ra.fileId === f.id) extra[`event_${n + 1}`] = 1; });
    const cols = f.table.columns.filter((c) => !isEventCol(c));
    tc.file(`${stem(f.name)}_data_.csv`, E.toCsv({ ...f.table, columns: cols }, extra));
  }
  if (ras.length) tc.file("re_add.json", E.stringifyPy(ras.map((ra) => ({ [desktopPath(S.files.find((f) => f.id === ra.fileId))]: ra.events }))));
  const models = root.folder("models");
  for (const m of sortedMechs(S)) {
    const dir = models.folder(m.name);
    dir.file("model.json", E.stringifyPy(m));
    dir.file("sb_string.txt", E.buildSbString(m, ras));
    const fit = S.fits[m.name];
    if (fit) dir.file("k_result.csv", kResultCsv(m, fit));
  }
  if (resultsInfo) {
    const res = root.folder("results");
    for (const [name, curve] of Object.entries(resultsInfo.curves)) res.file(`${name}_data.csv`, curveCsv(curve));
    if (resultsInfo.errors) res.file("errors.json", JSON.stringify(resultsInfo.errors, null, 4));
    if (resultsInfo.ftests) res.file("F_tests.json", JSON.stringify(resultsInfo.ftests, null, 4));
    if (resultsInfo.modelSelection) res.file("model_selection.json", JSON.stringify(resultsInfo.modelSelection, null, 4));
    if (resultsInfo.orderRegression) res.file("order_regression.csv", resultsInfo.orderRegression);
    if (resultsInfo.rateIntervals) res.file("rate_intervals.csv", resultsInfo.rateIntervals);
  }
  root.file("web_session.json", serialize(S));
  return { blob: await zip.generateAsync({ type: "blob", compression: "DEFLATE" }), name: `re-add-session_${stamp}.zip` };
}
function kResultCsv(m, fit) {
  const keys = fit.keys || Object.keys(fit.rows[0]?.k || {});
  const lines = [[...keys, "RSS"].join(",")];
  for (const r of fit.rows) lines.push([...keys.map((k) => E.pyFloat(r.k[k])), E.pyFloat(r.RSS)].join(","));
  return lines.join("\n") + "\n";
}
function curveCsv(curve) {
  const cols = ["time", ...curve.order.filter((s) => s in curve.atData)];
  const lines = [cols.join(",")];
  for (let i = 0; i < curve.atData.time.length; i++) lines.push(cols.map((c) => E.pyFloat(curve.atData[c][i])).join(","));
  return lines.join("\n") + "\n";
}

/** Load a session zip written by this page or a zipped desktop output/<time stamp> folder. */
async function loadSessionZip(blob) {
  const zip = await JSZip.loadAsync(blob);
  const entries = Object.values(zip.files).filter((e) => !e.dir && !e.name.includes("__MACOSX"));
  const web = entries.find((e) => /(^|\/)web_session\.json$/.test(e.name));
  if (web) return deserialize(await web.async("string"));
  const tcFiles = entries.filter((e) => /(^|\/)time_courses\/[^/]+\.(csv|txt)$/i.test(e.name));
  if (!tcFiles.length) throw new Error("this zip has no time_courses folder - choose a session saved here or a desktop output/<date> folder");
  const S = newSession();
  for (const e of tcFiles.sort((a, b) => byName(a.name.split("/").pop(), b.name.split("/").pop()))) {
    const base = e.name.split("/").pop();
    const name = base.replace(/_data_\.(csv|txt)$/i, "") + ".csv";
    const table = E.parseCsv(await e.async("string"), base);
    const cols = table.columns.filter((c) => !isEventCol(c));
    const data = {}; cols.forEach((c) => { data[c] = table.data[c]; });
    S.files.push({ id: uid(), name, table: { columns: cols, nrows: table.nrows, data }, deleted: [], base });
  }
  S.selectedFile = S.files[0].id;
  const ra = entries.find((e) => /(^|\/)time_courses\/re_add\.json$/.test(e.name));
  if (ra) {
    const list = E.parsePyJson(await ra.async("string"));
    for (const entry of list) {
      for (const [path, events] of Object.entries(entry)) {
        const base = path.split(/[\\/]/).pop();
        const f = S.files.find((x) => x.base === base);
        if (!f) continue;
        const existing = S.additions.find((a) => a.fileId === f.id);
        const clean = events.map((ev) => ev.map(({ event_index, ...rest }) => rest));
        if (existing) existing.events.push(...clean); else S.additions.push({ fileId: f.id, events: clean });
      }
    }
  }
  for (const e of entries.filter((x) => /(^|\/)models\/[^/]+\/model\.json$/.test(x.name))) {
    const m = E.completeMechanism(JSON.parse(await e.async("string")));
    S.mechanisms.push(m);
    const kr = entries.find((x) => x.name === e.name.replace(/model\.json$/, "k_result.csv"));
    if (kr) {
      const t = E.parseCsv(await kr.async("string"), "k_result.csv", { requireTime: false });
      const keys = t.columns.filter((c) => c !== "RSS");
      const rows = [];
      for (let i = 0; i < t.nrows; i++) rows.push({ k: Object.fromEntries(keys.map((k) => [k, t.data[k][i]])), RSS: t.data.RSS[i] });
      S.fits[m.name] = { rows, keys, imported: true };
    }
  }
  S.files.forEach((f) => delete f.base);
  for (const m of S.mechanisms) if (S.fits[m.name]) S.fits[m.name].fingerprint = fingerprint(S, m);
  const names = S.mechanisms.map((m) => m.name);
  S.results.model = names.find((n) => S.fits[n]) || null;
  S.results.file = S.selectedFile;
  return S;
}

// ---------------------------------------------------------------- downloads

const downloadsReady = (async () => {
  try { return window.claude && window.claude.use ? await window.claude.use("downloads") : null; } catch { return null; }
})();
async function saveFile(filename, data, toast) {
  const dl = await downloadsReady;
  if (dl) {
    try { await dl.save({ filename, data }); toast(`Saved ${filename}`); }
    catch (e) {
      if (e && e.code === "declined") return;
      if (e && e.code === "rate_limited") toast("Another save is still waiting for your answer.", "bad");
      else toast(`Could not save ${filename} here (${e && e.code || "unavailable"}).`, "bad");
    }
    return;
  }
  if (!window.claude) { // opened outside the Claude viewer: a normal browser download
    const url = URL.createObjectURL(data instanceof Blob ? data : new Blob([data]));
    const a = document.createElement("a"); a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    return;
  }
  toast("Saving files isn't available in this view.", "bad");
}

// ---------------------------------------------------------------- fitting (worker pool)

let pageCopasiModule;
/** The COPASI module for runs on the page itself (no workers). */
function pageCopasi() {
  if (!pageCopasiModule) pageCopasiModule = loadCopasiModule(new URL("./copasi-opt.wasm", import.meta.url)).catch(() => null);
  return pageCopasiModule;
}

function spawnWorker() {
  return new Promise((resolve) => {
    let w;
    try { w = new Worker(new URL("./worker.js", import.meta.url), { type: "module" }); } catch { resolve(null); return; }
    const timer = setTimeout(() => { w.terminate(); resolve(null); }, 8000);
    w.onmessage = (e) => { if (e.data && e.data.type === "ready") { clearTimeout(timer); w.onmessage = null; resolve(w); } };
    w.onerror = (e) => { e.preventDefault && e.preventDefault(); clearTimeout(timer); w.terminate(); resolve(null); };
  });
}

/** Runs parameter-estimation jobs on a pool of workers (or on the page itself if workers are unavailable). */
function runJobs(jobs, { onStart = () => {}, onProgress, onDone, onError }) {
  let cancelled = false;
  const workers = [];
  const finished = (async () => {
    const want = Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 4) - 1, jobs.length));
    const spawned = await Promise.all(Array.from({ length: want }, spawnWorker));
    workers.push(...spawned.filter(Boolean));
    if (cancelled) { workers.forEach((w) => w.terminate()); return { mode: "cancelled" }; }
    const queue = jobs.slice();
    onStart(workers.length || 1, workers.length ? "workers" : "page");
    if (!workers.length) { // page-thread fallback, sliced so the page stays responsive
      for (const job of queue) {
        if (cancelled) break;
        try {
          const out = runJob(job, await pageCopasi(), (m) => onProgress(m.id, m.frac, m.best));
          if (!cancelled) onDone(job.id, out.history, out.evals);
        } catch (e) { onError(job.id, e.message || String(e)); }
        await sleep(0); // one run at a time, letting the page repaint in between
      }
      return { mode: "page", threads: 1 };
    }
    await Promise.all(workers.map((w) => new Promise((resolve) => {
      const next = () => {
        if (cancelled || !queue.length) { resolve(); return; }
        const job = queue.shift();
        w.onmessage = (e) => {
          const m = e.data;
          if (m.type === "progress") onProgress(m.id, m.frac, m.best);
          else if (m.type === "done") { onDone(m.id, m.history, m.evals); next(); }
          else if (m.type === "error") { onError(m.id, m.message); next(); }
        };
        w.onerror = (e) => { e.preventDefault && e.preventDefault(); onError(job.id, e.message || "worker crashed"); resolve(); };
        w.postMessage({ type: "run", job });
      };
      next();
    })));
    workers.forEach((w) => w.terminate());
    return { mode: "workers", threads: workers.length };
  })();
  return { finished, cancel() { cancelled = true; workers.forEach((w) => w.terminate()); } };
}

function parseSettings(st) {
  const errs = [];
  const int = (v, name, min) => { const n = Number(String(v).trim()); if (!Number.isInteger(n) || n < min) errs.push(`${name} must be a whole number of at least ${min}`); return n; };
  const num = (v, name) => { const n = Number(String(v).trim()); if (String(v).trim() === "" || !Number.isFinite(n)) errs.push(`${name} must be a number`); return n; };
  const method = methodOf(st);
  const params = {};
  for (const name of [...method.params, ...method.extra]) {
    const spec = PARAMS[name], text = optionText(st, method, name);
    const v = spec.int ? int(text, name, spec.min ?? 0) : num(text, name);
    if (!spec.int && Number.isFinite(v) && ((spec.min !== undefined && v < spec.min) || (spec.max !== undefined && v > spec.max))) errs.push(`${name} must be between ${spec.min ?? "-∞"} and ${spec.max ?? "∞"}`);
    params[name] = v;
  }
  const s = {
    method, params,
    copies: int(st.copies, "Copies", 1), peNumber: int(st.peNumber, "Runs per copy", 1),
    lower: num(st.lower, "Lower bound"), upper: num(st.upper, "Upper bound"),
    randomizeStart: !!st.randomizeStart, startValue: num(st.startValue, "Start value"),
    seed: String(st.seed).trim() === "" ? null : int(st.seed, "Random seed", 0),
  };
  if (!errs.length && !(s.lower < s.upper)) errs.push("the lower bound must be smaller than the upper bound");
  return { s, errs };
}
/** A one-line description of a fit's method and settings. */
function methodSummary(fs) {
  if (!fs) return "";
  const m = methodById(fs.method || "genetic_algorithm");
  const p = fs.params || { "Number of Generations": fs.generations, "Population Size": fs.population };
  const shown = (m ? m.params : []).filter((n) => p[n] !== undefined).map((n) => `${n} ${p[n]}`);
  return `${m ? m.name : fs.method}${shown.length ? ` (${shown.join(", ")})` : ""}, ${fs.copies * fs.peNumber} runs`;
}

// ---------------------------------------------------------------- theme + plots

function useThemeTick() {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const bump = () => setTick((t) => t + 1);
    mq.addEventListener ? mq.addEventListener("change", bump) : mq.addListener(bump);
    const mo = new MutationObserver(bump);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
    return () => { mo.disconnect(); mq.removeEventListener ? mq.removeEventListener("change", bump) : mq.removeListener(bump); };
  }, []);
  return tick;
}
function tokens() {
  const cs = getComputedStyle(document.documentElement);
  const g = (n) => cs.getPropertyValue(n).trim();
  return { surface: g("--chart-surface"), grid: g("--chart-grid"), axis: g("--chart-axis"), ink: g("--ink"), ink2: g("--ink-2"), muted: g("--muted"), rule: g("--rule"), accent: g("--accent"), series: [1, 2, 3, 4, 5, 6, 7, 8].map((i) => g(`--s${i}`)) };
}
function rgba(hex, a) {
  const h = hex.replace("#", "");
  const n = parseInt(h.length === 3 ? h.split("").map((c) => c + c).join("") : h, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
/** Colour follows the species: slot by first appearance across all loaded files. */
function speciesColors(S, t) {
  const order = [];
  for (const f of S.files) for (const c of f.table.columns) if (c !== "time" && !isEventCol(c) && !order.includes(c)) order.push(c);
  const map = {};
  order.forEach((s, i) => { map[s] = i < 8 ? t.series[i] : t.muted; });
  return (s) => map[s] || t.muted;
}
function baseLayout(t, extra = {}) {
  const axis = { gridcolor: t.grid, linecolor: t.axis, showline: true, zeroline: false, tickcolor: t.axis, ticks: "outside", ticklen: 4, color: t.ink2, automargin: true, exponentformat: "e" };
  return {
    paper_bgcolor: t.surface, plot_bgcolor: t.surface,
    font: { family: '"IBM Plex Sans", system-ui, sans-serif', size: 12, color: t.ink2 },
    margin: { l: 56, r: 12, t: 12, b: 44 },
    xaxis: { ...axis, title: { text: "Time", standoff: 6 } }, yaxis: { ...axis, title: { text: "Value", standoff: 6 } },
    legend: { orientation: "h", x: 0, y: 1.02, yanchor: "bottom", font: { color: t.ink2 }, bgcolor: "rgba(0,0,0,0)" },
    hovermode: "closest", dragmode: "zoom", hoverlabel: { bgcolor: t.surface, bordercolor: t.rule, font: { color: t.ink, family: '"IBM Plex Mono", monospace', size: 12 } },
    ...extra,
  };
}
const PLOT_CONFIG = { displaylogo: false, responsive: true, modeBarButtonsToRemove: ["select2d", "lasso2d", "autoScale2d", "toggleSpikelines", "hoverClosestCartesian", "hoverCompareCartesian"], toImageButtonOptions: { format: "png", scale: 2 } };

function Plot({ traces, layout, onClick, onReset, label }) {
  const ref = useRef(null);
  const handlers = useRef({});
  handlers.current = { onClick, onReset };
  useEffect(() => {
    const el = ref.current;
    Plotly.newPlot(el, traces, layout, PLOT_CONFIG);
    el.on("plotly_click", (ev) => handlers.current.onClick && handlers.current.onClick(ev));
    return () => Plotly.purge(el);
  }, []);
  useEffect(() => { Plotly.react(ref.current, traces, layout, PLOT_CONFIG); }, [traces, layout]);
  return html`<div class="plot" ref=${ref} role="img" aria-label=${label}></div>`;
}

// ---------------------------------------------------------------- components

function Chip({ on, color, label, onToggle }) {
  return html`<label class=${"chip" + (on ? "" : " off")}>
    <input type="checkbox" checked=${on} onChange=${onToggle} />
    ${color && html`<i class="sw" style=${{ background: color }}></i>`}${label}
  </label>`;
}

function Modal({ title, onClose, children, hint, wide }) {
  const ref = useRef(null);
  useEffect(() => {
    const k = (e) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", k);
    const first = ref.current && ref.current.querySelector("button, input, select, textarea");
    first && first.focus();
    return () => document.removeEventListener("keydown", k);
  }, []);
  return html`<div class="scrim" onClick=${(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <div class="modal" role="dialog" aria-modal="true" aria-label=${title} ref=${ref} style=${wide ? { width: "min(920px, 100%)" } : null}>
      <div class="panel-h"><h2>${title}</h2>${hint && html`<span class="hint">${hint}</span>`}<span class="spacer"></span><button class="btn ghost small" onClick=${onClose}>Close</button></div>
      <div class="panel-b">${children}</div>
    </div>
  </div>`;
}

function Confirm({ text, yes, onYes, onClose }) {
  return html`<${Modal} title="Please confirm" onClose=${onClose}>
    <p style=${{ margin: 0 }}>${text}</p>
    <div class="row" style=${{ justifyContent: "flex-end" }}>
      <button class="btn" onClick=${onClose}>Cancel</button>
      <button class="btn primary" onClick=${() => { onClose(); onYes(); }}>${yes}</button>
    </div>
  <//>`;
}

// ---- Data tab -----------------------------------------------------------------

function DropZone({ onFiles, children, accept }) {
  const [over, setOver] = useState(false);
  const input = useRef(null);
  return html`<div class=${"drop" + (over ? " over" : "")}
      onDragOver=${(e) => { e.preventDefault(); setOver(true); }} onDragLeave=${() => setOver(false)}
      onDrop=${(e) => { e.preventDefault(); setOver(false); onFiles([...e.dataTransfer.files]); }}>
    ${children}
    <button class="btn small" onClick=${() => input.current.click()}>Choose files</button>
    <input type="file" multiple accept=${accept} hidden ref=${input} onChange=${(e) => { onFiles([...e.target.files]); e.target.value = ""; }} />
  </div>`;
}

function FilesPanel({ S, act }) {
  const ras = reAddsOf(S);
  return html`<section class="panel">
    <div class="panel-h"><h2>Time courses</h2><span class="hint">.csv or .txt with a “time” column</span></div>
    <div class="panel-b">
      <${DropZone} onFiles=${act.addFiles} accept=".csv,.txt,.json,.zip,.cdxml">
        <div><strong>Drop time courses here</strong></div>
        <div class="small muted">Also takes a re-addition .json, a model.json or a saved session .zip</div>
      <//>
      ${S.files.length > 0 && html`<div class="list" role="listbox" aria-label="Time courses">
        ${sortedFiles(S).map((f) => {
          const n = ras.find((r) => r.fileId === f.id)?.events.length || 0;
          return html`<div class="item" key=${f.id} role="option" aria-selected=${S.selectedFile === f.id} onClick=${() => act.set({ selectedFile: f.id })}>
            <div class="grow"><span class="name">${f.name}</span><span class="meta">${f.table.nrows} rows · ${f.table.columns.filter((c) => c !== "time").join(", ")}</span></div>
            <button class=${"btn small" + (n ? " on" : "")} onClick=${(e) => { e.stopPropagation(); act.openAdditions(f.id); }} title="Re-additions for this file">${n ? `Additions · ${n}` : "Addition"}</button>
            <button class="btn ghost small danger" aria-label=${"Remove " + f.name} onClick=${(e) => { e.stopPropagation(); act.confirm(`Remove ${f.name} and its additions from the session?`, "Remove", () => act.removeFile(f.id)); }}>✕</button>
          </div>`;
        })}
      </div>`}
    </div>
  </section>`;
}

function ReactionEditor({ S, act }) {
  const ed = S.editor;
  const [bad, setBad] = useState({});
  const setRow = (i, key, value) => act.setEditor({ rows: ed.rows.map((r, j) => (j === i ? { ...r, [key]: value } : r)) });
  const blurRct = (i) => {
    const v = ed.rows[i].rct;
    const ok = !v.trim() || E.parseReaction(v).ok;
    setBad((b) => ({ ...b, [`r${i}`]: !ok }));
  };
  const blurK = (i, key) => {
    const v = ed.rows[i][key];
    const n = E.normalizeK(v);
    if (n.ok && n.text !== v) setRow(i, key, n.text);
    setBad((b) => ({ ...b, [`${key}${i}`]: !n.ok }));
  };
  let step = 0;
  const jsonIn = useRef(null);
  return html`<section class="panel">
    <div class="panel-h"><h2>Reactions</h2><span class="hint">one step per line · <code>$</code> fixes a value, e.g. <code>$0</code></span></div>
    <div class="panel-b">
      <div class="rx rx-head"><span></span><span>Reaction</span><span>k</span><span>kN (reverse)</span><span></span></div>
      ${ed.rows.map((r, i) => {
        const valid = r.rct.trim() && E.parseReaction(r.rct).ok;
        if (valid) step++;
        return html`<div class="rx" key=${i}>
          <span class="idx">${valid ? step : ""}</span>
          <input id=${"rct" + i} class=${"input mono" + (bad["r" + i] ? " invalid" : "")} value=${r.rct} placeholder="A + B -> C" aria-label=${"Reaction " + (i + 1)} onInput=${(e) => setRow(i, "rct", e.target.value)} onBlur=${() => blurRct(i)} />
          <input id=${"k" + i} class=${"input mono" + (bad["k" + i] ? " invalid" : "")} value=${r.k} placeholder=${valid ? `k${step}` : ""} aria-label=${"k of reaction " + (i + 1)} onInput=${(e) => setRow(i, "k", e.target.value)} onBlur=${() => blurK(i, "k")} />
          <input id=${"kN" + i} class=${"input mono" + (bad["kN" + i] ? " invalid" : "")} value=${r.kN} placeholder=${valid ? `kN${step}` : ""} aria-label=${"kN of reaction " + (i + 1)} onInput=${(e) => setRow(i, "kN", e.target.value)} onBlur=${() => blurK(i, "kN")} />
          <button class="btn ghost small" aria-label=${"Clear row " + (i + 1)} onClick=${() => act.setEditor({ rows: ed.rows.length > 1 ? ed.rows.filter((_, j) => j !== i) : [{ rct: "", k: "", kN: "" }] })}>✕</button>
        </div>`;
      })}
      <div class="row">
        <button class="btn small" onClick=${() => act.setEditor({ rows: [...ed.rows, { rct: "", k: "", kN: "" }] })}>Add row</button>
        <span class="small muted">Empty k means “fit it”; reverse steps are fitted too unless fixed.</span>
      </div>
      <div class="row" style=${{ alignItems: "end" }}>
        <label class="field" style=${{ flex: "1 1 160px" }}><span>Mechanism name</span>
          <input id="mech-name" class="input" value=${ed.name} placeholder="e.g. base" onInput=${(e) => act.setEditor({ name: e.target.value })} onKeyDown=${(e) => { if (e.key === "Enter") act.addMechanism(); }} /></label>
        <button class="btn primary" onClick=${act.addMechanism}>Add mechanism</button>
        <button class="btn" onClick=${() => jsonIn.current.click()}>Open model.json</button>
        <input type="file" accept=".json,.cdxml" hidden ref=${jsonIn} onChange=${(e) => { act.addFiles([...e.target.files]); e.target.value = ""; }} />
      </div>
      <div class="small muted">Name one mechanism <b>base</b>: the Results tab compares every other mechanism with it (F-test).</div>
    </div>
  </section>`;
}

function DataPlot({ S, act, tick }) {
  const f = S.files.find((x) => x.id === S.selectedFile);
  const [sel, setSel] = useState(null); // {col, row}
  useEffect(() => setSel(null), [S.selectedFile]);
  const species = f ? dataSpecies(f.table) : [];
  const visible = species.filter((s) => !S.plotOff.includes(s));
  const t = useMemo(() => tokens(), [tick]);
  const color = speciesColors(S, t);
  const traces = useMemo(() => {
    if (!f) return [];
    const x = Array.from(f.table.data.time);
    const tr = visible.map((s) => ({
      type: "scatter", mode: "markers", name: s, x, y: Array.from(f.table.data[s]).map((v) => (Number.isNaN(v) ? null : v)),
      customdata: x.map((_, i) => i), meta: s,
      marker: { size: 8, color: color(s), line: { color: t.surface, width: 1.5 } },
      hovertemplate: `${s}<br>t = %{x}<br>%{y:.6g}<extra></extra>`,
    }));
    if (sel && visible.includes(sel.col) && !Number.isNaN(f.table.data[sel.col][sel.row])) {
      tr.push({ type: "scatter", mode: "markers", name: "Selected point", x: [f.table.data.time[sel.row]], y: [f.table.data[sel.col][sel.row]], hoverinfo: "skip", showlegend: false,
        marker: { size: 16, color: "rgba(0,0,0,0)", line: { color: t.ink, width: 2 } } });
    }
    return tr;
  }, [f, S.plotOff.join(), sel, t]);
  const layout = useMemo(() => baseLayout(t, { uirevision: f ? f.id : "none", showlegend: false }), [t, f && f.id]); // the chips above are the legend
  const del = () => { if (sel) { act.deletePoint(f.id, sel.col, sel.row); setSel(null); } };
  useEffect(() => {
    const k = (e) => {
      if (!sel || !["Delete", "Backspace"].includes(e.key)) return;
      if (e.target.closest && e.target.closest("input, textarea, select, [contenteditable]")) return;
      e.preventDefault(); del();
    };
    document.addEventListener("keydown", k);
    return () => document.removeEventListener("keydown", k);
  });
  if (!f) return html`<section class="panel"><div class="plot-empty">Load a time course to see it here.</div></section>`;
  const onClick = (ev) => {
    const p = ev.points && ev.points[0];
    if (!p || p.data.meta === undefined || p.data.name === "Selected point") return;
    setSel({ col: p.data.meta, row: p.customdata });
  };
  return html`<section class="panel">
    <div class="panel-h"><h2>${f.name}</h2><span class="hint">click a point, then Delete to drop it from the fit · drag to zoom, double-click to reset</span></div>
    <div class="panel-b">
      <div class="chips">${species.map((s) => html`<${Chip} key=${s} label=${s} color=${color(s)} on=${!S.plotOff.includes(s)} onToggle=${() => act.set({ plotOff: S.plotOff.includes(s) ? S.plotOff.filter((x) => x !== s) : [...S.plotOff, s] })} />`)}</div>
      <${Plot} traces=${traces} layout=${layout} onClick=${onClick} label=${`Time course ${f.name}`} />
      <div class="row">
        <button class="btn" disabled=${!sel} onClick=${del}>${sel ? `Delete ${sel.col} at t = ${fmt(f.table.data.time[sel.row])}` : "Delete point"}</button>
        <button class="btn" disabled=${!f.deleted.length} onClick=${() => act.undoDelete(f.id)}>Undo delete${f.deleted.length ? ` (${f.deleted.length})` : ""}</button>
        <span class="spacer"></span>
        <span class="small muted">${nanCount(f.table)} empty cells</span>
      </div>
    </div>
  </section>`;
}

function AdditionsModal({ S, act, fileId, staged, onClose }) {
  const f = S.files.find((x) => x.id === fileId);
  const entry = S.additions.find((a) => a.fileId === fileId);
  const events = entry ? entry.events : [];
  const ras = reAddsOf(S);
  const prepared = ras.find((r) => r.fileId === fileId);
  const cols = f ? f.table.columns.filter((c) => c !== "time" && !isEventCol(c)) : [];
  const [form, setForm] = useState({ time: "5000", rct: "10", species: [{ s: cols[0] || "", mmol: "1", vol: "2" }] });
  const [err, setErr] = useState("");
  const jsonIn = useRef(null);
  if (!f) return null;
  const addManual = () => {
    const t = Number(form.time), rct = Number(form.rct);
    if (!Number.isFinite(t) || t <= 0) return setErr("The time must be a number above 0 (in the units of the time column).");
    if (!(rct > 0)) return setErr("The reaction volume must be a number above 0 mL.");
    const sp = [];
    for (const r of form.species) {
      const mmol = Number(r.mmol), vol = Number(r.vol);
      if (!r.s) return setErr("Pick a species for every row.");
      if (!Number.isFinite(mmol) || mmol < 0) return setErr(`mmol of ${r.s} must be a number of at least 0.`);
      if (!Number.isFinite(vol) || vol < 0) return setErr(`Added volume of ${r.s} must be a number of at least 0 mL.`);
      sp.push({ species: r.s, rct_volume_ml: E.pyFloatNum(rct), added_vol_ml: E.pyFloatNum(vol), mmol: E.pyFloatNum(mmol), time_re_add: E.pyFloatNum(t) });
    }
    setErr("");
    act.addEvents(fileId, [sp]);
  };
  const fromJson = async (file) => {
    try {
      const raw = E.parsePyJson(await readText(file));
      E.prepareReAdditions(raw, 0); // validates
      act.addEvents(fileId, raw);
      setErr("");
    } catch (e) { setErr(`${file.name}: ${e.message}`); }
  };
  return html`<${Modal} title=${`Additions · ${f.name}`} hint="species added during the run (re-additions)" onClose=${onClose} wide>
    ${staged && html`<div class="note">
      <b>${staged.name}</b> has ${plural(staged.events.length, "addition event")}. Add them to ${f.name}?
      <div class="row" style=${{ marginTop: "8px" }}><button class="btn primary small" onClick=${() => { act.addEvents(fileId, staged.events); act.clearStaged(); }}>Add to ${f.name}</button><button class="btn small" onClick=${act.clearStaged}>Discard</button></div>
    </div>`}
    ${events.length ? html`<div class="tablewrap"><table>
      <thead><tr><th>#</th><th class="n">time</th><th>species</th><th class="n">mmol</th><th class="n">reactor mL</th><th class="n">added mL</th><th></th></tr></thead>
      <tbody>${events.map((ev, i) => {
        const p = prepared && prepared.events[i];
        return ev.map((ra, j) => html`<tr key=${i + "-" + j}>
          <td>${j === 0 ? html`<span class="pill">event ${p ? p[0].event_index : i + 1}</span>` : ""}</td>
          <td class="n">${j === 0 ? E.pyStr(ra.time_re_add) : ""}</td>
          <td>${E.pyStr(ra.species)}</td><td class="n">${E.pyStr(ra.mmol)}</td>
          <td class="n">${j === 0 ? E.pyStr(ra.rct_volume_ml) : ""}</td><td class="n">${p ? E.pyStr(p[j].added_vol_ml) : E.pyStr(ra.added_vol_ml)}</td>
          <td>${j === 0 ? html`<button class="btn ghost small danger" onClick=${() => act.removeEvent(fileId, i)}>Remove</button>` : ""}</td>
        </tr>`);
      })}</tbody></table></div>` : html`<div class="note">No additions yet. The simulation of ${f.name} then runs without events.</div>`}
    <div class="grid2" style=${{ alignItems: "start" }}>
      <div class="panel"><div class="panel-b">
        <div class="eyebrow">From JSON</div>
        <div class="small muted">A list of events; each event is a list of the species added at that moment, e.g.</div>
        <pre class="sb" style=${{ maxHeight: "150px", fontSize: "11.5px" }}>[[{"species": "A", "rct_volume_ml": 30.0,
  "added_vol_ml": 0.5, "mmol": 1.5, "time_re_add": "60"}]]</pre>
        <button class="btn" onClick=${() => jsonIn.current.click()}>Choose JSON file</button>
        <input type="file" accept=".json" hidden ref=${jsonIn} onChange=${(e) => { if (e.target.files[0]) fromJson(e.target.files[0]); e.target.value = ""; }} />
      </div></div>
      <div class="panel"><div class="panel-b">
        <div class="eyebrow">Add by hand</div>
        <div class="grid2">
          <label class="field"><span>Time</span><input id="ad-time" class="input mono" inputmode="decimal" value=${form.time} onInput=${(e) => setForm({ ...form, time: e.target.value })} /></label>
          <label class="field"><span>Reactor volume (mL)</span><input id="ad-rct" class="input mono" inputmode="decimal" value=${form.rct} onInput=${(e) => setForm({ ...form, rct: e.target.value })} /></label>
        </div>
        ${form.species.map((r, i) => html`<div class="grid3" key=${i} style=${{ alignItems: "end" }}>
          <label class="field"><span>Species</span><select id=${"ad-s" + i} class="input" value=${r.s} onChange=${(e) => setForm({ ...form, species: form.species.map((x, j) => (j === i ? { ...x, s: e.target.value } : x)) })}>${cols.map((c) => html`<option value=${c}>${c}</option>`)}</select></label>
          <label class="field"><span>mmol</span><input id=${"ad-m" + i} class="input mono" inputmode="decimal" value=${r.mmol} onInput=${(e) => setForm({ ...form, species: form.species.map((x, j) => (j === i ? { ...x, mmol: e.target.value } : x)) })} /></label>
          <label class="field"><span>Added mL</span><input id=${"ad-v" + i} class="input mono" inputmode="decimal" value=${r.vol} onInput=${(e) => setForm({ ...form, species: form.species.map((x, j) => (j === i ? { ...x, vol: e.target.value } : x)) })} /></label>
        </div>`)}
        <div class="row">
          <button class="btn small" onClick=${() => setForm({ ...form, species: [...form.species, { s: cols[0] || "", mmol: "1", vol: "0" }] })}>Add species to this event</button>
          ${form.species.length > 1 && html`<button class="btn small ghost" onClick=${() => setForm({ ...form, species: form.species.slice(0, -1) })}>Remove last</button>`}
        </div>
        <button class="btn primary" onClick=${addManual}>Add event</button>
      </div></div>
    </div>
    ${err && html`<div class="note bad">${err}</div>`}
    <div class="small muted">Each event dilutes every species by reactor/(reactor + added) volume and adds mmol/(new volume) of the species added. When several species go in together, the GUI books the whole added volume on the first one.</div>
  <//>`;
}

// ---- Model tab ----------------------------------------------------------------

function SbView({ text }) {
  const lines = text.split("\n");
  return html`<pre class="sb" aria-label="Antimony model">${lines.map((l, i) => html`<span key=${i} class=${/^(at\(|event_|rct_vol|add_vol|new_vol|ratio|\S+_added_mmol_)/.test(l) || /^\t\S+=/.test(l) ? "ev" : l.startsWith("$") ? "fx" : ""}>${l}${i < lines.length - 1 ? "\n" : ""}</span>`)}</pre>`;
}

function MechanismsPanel({ S, act, run }) {
  const mechs = sortedMechs(S);
  const [sel, setSel] = useState(null);
  const current = mechs.find((m) => m.name === sel) || mechs[0];
  const ras = reAddsOf(S);
  const copy = async (text) => { try { await navigator.clipboard.writeText(text); act.toast("Copied the Antimony model"); } catch { act.toast("Copy isn't available here; select the text instead.", "bad"); } };
  return html`<section class="panel">
    <div class="panel-h"><h2>Mechanisms</h2><span class="hint">all of these are fitted, in this order</span></div>
    <div class="panel-b">
      ${!mechs.length && html`<div class="note">No mechanisms yet. Write the reactions on the Data tab and press “Add mechanism”.</div>`}
      <div class="list" role="listbox" aria-label="Mechanisms">
        ${mechs.map((m) => {
          const fit = S.fits[m.name];
          const stale = fit && fit.fingerprint && fit.fingerprint !== fingerprint(S, m);
          const r = run && run.mechs[m.name];
          return html`<div class="item" key=${m.name} role="option" aria-selected=${current && current.name === m.name} onClick=${() => setSel(m.name)}>
            <div class="grow"><span class="name">${m.name}</span><span class="meta">${plural(m.m_steps.length, "step")} · fits ${m.k_to_fit.length ? m.k_to_fit.join(", ") : "nothing"}</span></div>
            ${r && !r.done ? html`<span class="pill run">${r.runsDone}/${r.runs} runs</span>`
              : fit ? html`<span class=${"pill " + (stale ? "warn" : "good")} title=${stale ? "Data, additions or settings changed since this fit" : "Best RSS"}>${stale ? "inputs changed · " : ""}RSS ${fmt(fit.rows[0]?.RSS, 4)}</span>` : html`<span class="pill">not fitted</span>`}
          </div>`;
        })}
      </div>
      ${current && html`<div class="row">
        <button class="btn small" onClick=${() => act.editMechanism(current.name)}>Edit in Reactions</button>
        <button class="btn small" onClick=${() => act.showJson(current)}>View model.json</button>
        <button class="btn small" onClick=${() => copy(E.buildSbString(current, ras))}>Copy model</button>
        <span class="spacer"></span>
        <button class="btn small danger" disabled=${!!run} onClick=${() => act.confirm(`Delete mechanism “${current.name}” and its fit results?`, "Delete", () => act.deleteMechanism(current.name))}>Delete</button>
      </div>`}
      ${current && html`<div class="field"><span>Antimony model of “${current.name}” (what COPASI receives)</span><${SbView} text=${E.buildSbString(current, ras)} /></div>`}
    </div>
  </section>`;
}

function FitPanel({ S, act, run }) {
  const st = S.settings;
  const set = (k, v) => act.set({ settings: { ...st, [k]: v } });
  const method = methodOf(st);
  const setOption = (name, v) => act.set({ settings: { ...st, mp: { ...st.mp, [method.id]: { ...(st.mp[method.id] || {}), [name]: v } } } });
  const candidates = [...new Set(S.files.flatMap((f) => f.table.columns.filter((c) => c !== "time" && !isEventCol(c))))];
  const toMatch = toMatchOf(S);
  const { s, errs } = parseSettings(st);
  const mechs = sortedMechs(S);
  const runsPer = errs.length ? 0 : s.copies * s.peNumber;
  const evalsPer = errs.length ? null : evaluationsPerRun(method, s.params);
  const num = (k, label, help) => html`<label class="field"><span>${label}</span><input id=${"st-" + k} class=${"input mono"} inputmode="decimal" value=${st[k]} onInput=${(e) => set(k, e.target.value)} />${help && html`<span class="small muted" style=${{ fontWeight: 400 }}>${help}</span>`}</label>`;
  const option = (name) => {
    const changed = st.mp[method.id] && st.mp[method.id][name] !== undefined && Number(st.mp[method.id][name]) !== paramDefault(method, name);
    return html`<label class="field" key=${method.id + name}><span>${name}${changed ? html` <span class="muted" style=${{ fontWeight: 400 }}>(default ${paramDefault(method, name)})</span>` : ""}</span>
      <input id=${"opt-" + name.replace(/[^A-Za-z0-9]+/g, "-")} class="input mono" inputmode="decimal" value=${optionText(st, method, name)} onInput=${(e) => setOption(name, e.target.value)} /></label>`;
  };
  const groups = ["Global", "Local", "No optimization"];
  return html`<section class="panel">
    <div class="panel-h"><h2>Fit</h2><span class="hint">COPASI's optimizers, run in your browser</span></div>
    <div class="panel-b">
      <div class="field"><span>Training files</span>
        <div class="chips">${sortedFiles(S).map((f) => html`<${Chip} key=${f.id} label=${f.name} on=${!S.trainOff.includes(f.id)} onToggle=${() => act.set({ trainOff: S.trainOff.includes(f.id) ? S.trainOff.filter((x) => x !== f.id) : [...S.trainOff, f.id] })} />`)}</div>
      </div>
      <div class="field"><span>Species COPASI uses</span>
        <div class="chips">${candidates.map((c) => html`<${Chip} key=${c} label=${c} on=${toMatch.includes(c)} onToggle=${() => act.set({ toMatch: toMatch.includes(c) ? toMatch.filter((x) => x !== c) : [...toMatch, c] })} />`)}</div>
        <span class="small muted" style=${{ fontWeight: 400 }}>Fitted over all time points. The other columns only set the starting amounts (first row).</span>
      </div>
      <label class="field"><span>Method</span>
        <select id="st-method" class="input" value=${method.id} onChange=${(e) => set("method", e.target.value)}>
          ${groups.map((g) => html`<optgroup label=${g === "Global" ? "Global (population / stochastic)" : g === "Local" ? "Local (from the start values)" : g}>${METHODS.filter((m) => m.group === g).map((m) => html`<option value=${m.id}>${m.name}</option>`)}</optgroup>`)}
        </select>
        <span class="small muted" style=${{ fontWeight: 400 }}>${method.group === "Local" ? (st.randomizeStart ? "A local method: each run starts from random start values, so the runs together act as a multistart." : "A local method: every run starts from the same start values, so the runs give the same result.") : method.group === "No optimization" ? "Evaluates the objective at the start values only." : "A global method: each run explores the whole range between the bounds."}</span>
      </label>
      ${method.params.length > 0 && html`<div class="grid2">${method.params.map(option)}</div>`}
      <details>
        <summary>Full COPASI settings</summary>
        <div class="panel-b" style=${{ padding: "10px 0 0" }}>
          ${method.extra.length > 0 && html`<div class="eyebrow">Other ${method.name} options</div><div class="grid2">${method.extra.map(option)}</div>`}
          <div class="eyebrow">Parameter estimation</div>
          <div class="grid2">
            ${num("copies", "Copies (copy_number)")}${num("peNumber", "Runs per copy (pe_number)")}
            ${num("lower", "Lower bound")}${num("upper", "Upper bound")}
            ${num("startValue", "Start value")}${num("seed", "Random seed", "empty = new each time")}
          </div>
          <label class="check"><input id="st-rand" type="checkbox" checked=${st.randomizeStart} onChange=${(e) => set("randomizeStart", e.target.checked)} /> Randomize start values</label>
          <div class="small muted">method ${method.id} · weight_method mean_squared · quantity_type concentration. Each mechanism is fitted ${runsPer || "–"} times independently; every row COPASI reports (each improvement) goes into the results table, best first (k_result.csv).</div>
          <button class="btn small" onClick=${() => act.set({ settings: { ...DEFAULT_SETTINGS, method: st.method } })}>Reset to defaults</button>
        </div>
      </details>
      ${errs.length > 0 && html`<div class="note bad">${errs.map((e) => html`<div>${e[0].toUpperCase() + e.slice(1)}.</div>`)}</div>`}
      ${!run ? html`<button class="btn primary big" disabled=${!mechs.length || !S.files.length || errs.length > 0} onClick=${act.runFits}>Run evaluation</button>
        <div class="small muted">${mechs.length ? `${method.name}: ${plural(mechs.length, "mechanism")} × ${runsPer} runs${evalsPer ? ` × ${evalsPer.toLocaleString()} simulations each` : ""}` : "Add a mechanism first."}</div>`
      : html`<${RunProgress} run=${run} onCancel=${act.cancelRun} />`}
    </div>
  </section>`;
}

function RunProgress({ run, onCancel }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 500); return () => clearInterval(t); }, []);
  const total = Object.values(run.mechs).reduce((a, m) => a + m.runs, 0);
  const done = Object.values(run.mechs).reduce((a, m) => a + m.runsDone + Object.values(m.partial).reduce((x, y) => x + y, 0), 0);
  return html`<div class="field" aria-live="polite">
    <div class="row"><b>Fitting…</b><span class="muted small">${duration((now - run.started) / 1000)} · ${run.threads ? `${plural(run.threads, "thread")}` : "starting workers"}</span><span class="spacer"></span><button class="btn small danger" onClick=${onCancel}>Cancel</button></div>
    <div class="bar"><i style=${{ width: `${(100 * done / Math.max(1, total)).toFixed(1)}%` }}></i></div>
    ${Object.entries(run.mechs).map(([name, m]) => html`<div class="row small" key=${name}>
      <span style=${{ minWidth: "110px", fontWeight: 500 }}>${name}</span>
      <span class="muted">${m.runsDone}/${m.runs} runs</span><span class="spacer"></span>
      <span class="mono">${Number.isFinite(m.best) ? `best RSS ${fmt(m.best, 4)}` : m.done ? "" : "…"}</span>
    </div>`)}
  </div>`;
}

// ---- Results tab --------------------------------------------------------------

function useResults(S) {
  const deps = S ? [S.files, S.additions, S.mechanisms, S.fits, S.results.file, S.results.statOff.join(), S.results.sigma, S.results.bicSigma, S.trainOff.join()] : [0, 0, 0, 0, 0, 0, 0, 0, 0];
  return useMemo(() => {
    if (!S) return null;
    const fitted = sortedMechs(S).filter((m) => S.fits[m.name] && S.fits[m.name].rows.length);
    const file = S.files.find((f) => f.id === S.results.file) || sortedFiles(S)[0];
    const sigma = Number(S.results.sigma);
    if (!file || !fitted.length) return null;
    const curves = {};
    for (const m of fitted) curves[m.name] = simulateFile(S, m, file, S.fits[m.name]);
    // statistics (utils/statistics.py), every model on the selected file
    const selection = dataSpecies(file.table).filter((s) => !S.results.statOff.includes(s));
    const yData = Object.fromEntries(file.table.columns.map((c) => [c, Array.from(file.table.data[c])]));
    const errors = {}, missing = {};
    if (selection.length && Number.isFinite(sigma)) {
      for (const m of fitted) {
        const yModel = Object.fromEntries(Object.entries(curves[m.name].atData).filter(([c]) => c !== "time" && !c.startsWith("cat")));
        const res = E.getMetrics(yData, yModel, m.k_to_fit.length, sigma, selection);
        if (res) errors[m.name] = res; else missing[m.name] = selection.filter((s) => !(s in yModel));
      }
    }
    let ftests = null;
    const base = fitted.find((m) => m.name === "base");
    if (base && selection.length) {
      ftests = {};
      const F = {}, P = {};
      for (const m of fitted) {
        if (m.name === "base") continue;
        const ok = selection.every((s) => s in curves.base.atData && s in curves[m.name].atData);
        if (!ok) continue;
        const r = E.fTest(yData, curves.base.atData, curves[m.name].atData, base.k_to_fit.length, m.k_to_fit.length, selection);
        F[m.name] = r.F; P[`p_${m.name}`] = r.p;
      }
      ftests = { ...F, ...P };
    }
    // model selection (BIC): every fitted model on all training files, the selected species, constants counted once
    let bic = null;
    const bicFiles = trainingFiles(S);
    const bicText = String(S.results.bicSigma ?? "").trim();
    const bicSigma = bicText === "" ? null : Number(bicText);
    if (selection.length && bicFiles.length && (bicSigma === null || (Number.isFinite(bicSigma) && bicSigma > 0))) {
      const entries = fitted.map((m) => {
        const perSpecies = {};
        for (const f of bicFiles) {
          const sim = f.id === file.id ? curves[m.name] : simulateFile(S, m, f, S.fits[m.name], false);
          if (sim.failed) return { name: m.name, k: m.k_to_fit.length, problem: `the simulation failed on ${f.name}`, bic: NaN };
          for (const sp of selection) {
            if (!f.table.columns.includes(sp)) continue;
            if (!(sp in sim.atData)) return { name: m.name, k: m.k_to_fit.length, problem: `has no ${sp}`, bic: NaN };
            const d = f.table.data[sp], y = sim.atData[sp];
            const acc = perSpecies[sp] || (perSpecies[sp] = { sse: 0, n: 0 });
            for (let i = 0; i < d.length; i++) if (!Number.isNaN(d[i]) && Number.isFinite(y[i])) { acc.sse += (d[i] - y[i]) ** 2; acc.n++; }
          }
        }
        return { name: m.name, perSpecies, ...E.bicFromResiduals(perSpecies, m.k_to_fit.length, bicSigma) };
      });
      bic = { files: bicFiles.map((f) => f.name), species: selection, sigma: bicSigma, models: E.compareBic(entries) };
    }
    return { file, curves, errors, missing, ftests, selection, fitted, bic };
  }, deps);
}

/** model_selection.json: the BIC table as numbers. */
function modelSelectionJson(bic) {
  if (!bic) return null;
  return {
    method: "BIC = k ln N - 2 ln L; " + (bic.sigma === null ? "noise estimated per species from the residuals (sigma_s^2 = SSE_s/n_s)" : `known noise sigma = ${bic.sigma}`),
    files: bic.files, species: bic.species,
    models: Object.fromEntries(bic.models.map((m) => [m.name, m.problem ? { error: m.problem } : {
      k: m.k, N: m.N, sse: Object.fromEntries(Object.entries(m.perSpecies).map(([sp, v]) => [sp, v.sse])), ln_likelihood: m.lnL, bic: m.bic, delta_bic: m.delta, weight: m.weight, evidence_against: m.evidence,
    }])),
  };
}

function BicTable({ R, S, act, current }) {
  const bic = R.bic;
  const text = S.results.bicSigma ?? "";
  const bad = String(text).trim() !== "" && !(Number(text) > 0);
  const pct = (w) => (!Number.isFinite(w) ? "" : w < 0.001 ? "<0.1%" : `${(100 * w).toFixed(1)}%`);
  const usable = bic ? bic.models.filter((m) => !m.problem) : [];
  return html`
    <div class="row" style=${{ alignItems: "end" }}>
      <div style=${{ flex: "1 1 240px", display: "grid", gap: "2px" }}>
        <div class="eyebrow">Model selection (BIC)</div>
        <span class="small muted">${bic ? `${bic.files.join(", ")} · ${bic.species.join(", ")} · lower BIC wins` : ""}</span>
      </div>
      <label class="field" style=${{ width: "150px" }}><span>Noise σ</span><input id="res-bic-sigma" class=${"input mono" + (bad ? " invalid" : "")} inputmode="decimal" placeholder="estimate" value=${text} onInput=${(e) => act.setResults({ bicSigma: e.target.value })} /></label>
    </div>
    ${bad ? html`<div class="note bad">Noise σ must be a number above 0, or empty to estimate it from the residuals.</div>`
    : !bic ? html`<div class="note">Pick at least one training file on the Model tab.</div>` : html`
    <div class="tablewrap"><table>
      <thead><tr><th>Model</th><th class="n">constants k</th><th class="n">data points N</th><th class="n">ln L</th><th class="n">BIC</th><th class="n">ΔBIC</th><th class="n">weight</th><th>evidence against</th></tr></thead>
      <tbody>${bic.models.map((m) => m.problem ? html`<tr key=${m.name}><td>${m.name}</td><td colspan="7" class="muted">${m.problem}</td></tr>`
        : html`<tr key=${m.name} class=${m.evidence === "best" ? "best" : ""}><td>${m.name}</td><td class="n">${m.k}</td><td class="n">${m.N}</td><td class="n">${m.lnL.toFixed(1)}</td><td class="n">${m.bic.toFixed(1)}</td><td class="n">${m.delta.toFixed(1)}</td><td class="n">${pct(m.weight)}</td>
          <td>${m.evidence === "best" ? html`<span class="pill good">lowest BIC</span>` : m.evidence}</td></tr>`)}</tbody>
    </table></div>
    <div class="small muted">BIC = k·ln N − 2·ln L over every data point of the training files, each mechanism's constants counted once. ${bic.sigma === null ? "The noise of each species is estimated from its residuals, so BIC ≈ Σ n·ln(SSE/n) + k·ln N: an extra step pays for itself only if it lowers the SSE enough." : `Noise fixed at σ = ${bic.sigma} for every species (same units as the data); a σ far above the real noise makes BIC favour the fewest constants.`} ΔBIC 0–2: weak, 2–6: positive, 6–10: strong, over 10: very strong evidence against that mechanism. ${usable.length < 2 ? "Fit a second mechanism to compare." : ""}</div>`}`;
}

function ResultsTab({ S, act, tick, R }) {
  const fitted = sortedMechs(S).filter((m) => S.fits[m.name] && S.fits[m.name].rows.length);
  if (!fitted.length) return html`<section class="panel"><div class="plot-empty"><div><p>No fitted mechanisms yet.</p><button class="btn primary" onClick=${() => act.tab("model")}>Go to the Model tab</button></div></div></section>`;
  if (!R || !R.curves[(fitted.find((m) => m.name === S.results.model) || fitted[0]).name]) return html`<section class="panel"><div class="plot-empty">Load a time course to compare the models with.</div></section>`;
  return html`<${ResultsView} S=${S} act=${act} tick=${tick} R=${R} fitted=${fitted} />`;
}

function ResultsView({ S, act, tick, R, fitted }) {
  const t = useMemo(() => tokens(), [tick]);
  const [showRows, setShowRows] = useState(25);
  const model = fitted.find((m) => m.name === S.results.model) || fitted[0];
  const fit = S.fits[model.name];
  const file = R.file;
  const curve = R.curves[model.name];
  const color = speciesColors(S, t);
  const species = plotSpecies(file.table);
  const shown = species.filter((s) => !S.results.plotOff.includes(s));
  const pctRaw = Number(S.results.errorPct);
  const pct = Number.isFinite(pctRaw) ? Math.round(pctRaw / 100 * 1000) / 1000 : 0;
  const totalErr = shown.reduce((a, s) => a + (s in curve.atData ? file.table.data[s].reduce((x, v, i) => (Number.isNaN(v) || Number.isNaN(curve.atData[s][i]) ? x : x + Math.abs(v - curve.atData[s][i])), 0) : NaN), 0);
  const stale = fit.fingerprint && fit.fingerprint !== fingerprint(S, model);
  const traces = useMemo(() => {
    const x = Array.from(file.table.data.time);
    const out = [];
    for (const s of shown) {
      const y = Array.from(file.table.data[s]).map((v) => (Number.isNaN(v) ? null : v));
      const c = color(s);
      if (pct) {
        out.push({ type: "scatter", mode: "lines", x, y: y.map((v) => (v === null ? null : v + v * pct)), line: { width: 0 }, hoverinfo: "skip", showlegend: false, connectgaps: true });
        out.push({ type: "scatter", mode: "lines", x, y: y.map((v) => (v === null ? null : v - v * pct)), line: { width: 0 }, fill: "tonexty", fillcolor: rgba(c, 0.14), hoverinfo: "skip", showlegend: false, connectgaps: true, name: `${s} ±${(pct * 100).toFixed(1)}%` });
      }
      out.push({ type: "scatter", mode: "markers", name: s, x, y, marker: { size: 8, color: c, line: { color: t.surface, width: 1.5 } }, hovertemplate: `${s} data<br>t = %{x}<br>%{y:.6g}<extra></extra>`, legendgroup: s });
      if (curve.dense && s in curve.dense) out.push({ type: "scatter", mode: "lines", name: `${s} model`, x: curve.dense.time, y: curve.dense[s], line: { color: c, width: 2 }, hovertemplate: `${s} model<br>t = %{x:.4g}<br>%{y:.6g}<extra></extra>`, legendgroup: s });
    }
    return out;
  }, [curve, shown.join(), pct, t]);
  const layout = useMemo(() => baseLayout(t, { uirevision: file.id + model.name }), [t, file.id, model.name]);
  const pdict = Object.fromEntries(Object.entries(model.k_dict).map(([k, v]) => [k, { fixed: v.includes("$"), value: fit.rows[0].k[k] ?? Number(v.replace("$", "")) }]));
  const ftKeys = R.ftests ? Object.keys(R.ftests).filter((k) => !k.startsWith("p_")) : [];
  const metricRows = [["sse", "SSE"], ["r2", "R²"], ["r2_adj", "adj. R²"], ["chi2", "χ²"], ["red_chi2", "reduced χ²"]];
  const keys = fit.keys || Object.keys(fit.rows[0].k);
  return html`<div class="bench results">
    <div class="col">
      <section class="panel">
        <div class="panel-h"><h2>Model</h2></div>
        <div class="panel-b">
          <div class="list" role="listbox" aria-label="Fitted mechanisms">${fitted.map((m) => html`<div class="item" key=${m.name} role="option" aria-selected=${m.name === model.name} onClick=${() => act.setResults({ model: m.name })}>
            <div class="grow"><span class="name">${m.name}</span><span class="meta">RSS ${fmt(S.fits[m.name].rows[0].RSS, 4)} · ${plural(m.k_to_fit.length, "parameter")}</span></div>
          </div>`)}</div>
        </div>
      </section>
      <section class="panel">
        <div class="panel-h"><h2>Time course</h2></div>
        <div class="panel-b"><div class="list" role="listbox" aria-label="Time course for results">${sortedFiles(S).map((f) => html`<div class="item" key=${f.id} role="option" aria-selected=${f.id === file.id} onClick=${() => act.setResults({ file: f.id })}><div class="grow"><span class="name">${f.name}</span></div></div>`)}</div></div>
      </section>
      <section class="panel">
        <div class="panel-h"><h2>Fitted constants</h2><span class="hint">best of ${fit.rows.length} results</span></div>
        <div class="panel-b">
          <div class="kgrid">${Object.entries(pdict).map(([k, p]) => html`<div class="kcell" key=${k}><span class="kn"><span>${k}</span>${p.fixed ? html`<span class="pill">fixed</span>` : ""}</span><span class="kv">${fmt(p.value)}</span></div>`)}</div>
          ${stale && html`<div class="note warn">The data, additions or species changed after this fit. Run the evaluation again to refresh it.</div>`}
          ${fit.settings && html`<div class="small muted">${methodSummary(fit.settings)}${fit.seconds ? `, ${duration(fit.seconds)}` : ""}</div>`}
        </div>
      </section>
    </div>
    <div class="col">
      <section class="panel">
        <div class="panel-h"><h2>${model.name} on ${file.name}</h2><span class="hint num">error: ${Number.isFinite(totalErr) ? Number(totalErr.toFixed(6)) : "nan"}</span></div>
        <div class="panel-b">
          <div class="row" style=${{ alignItems: "end" }}>
            <div class="chips" style=${{ flex: "1 1 240px" }}>${species.map((s) => html`<${Chip} key=${s} label=${s} color=${color(s)} on=${!S.results.plotOff.includes(s)} onToggle=${() => act.setResults({ plotOff: S.results.plotOff.includes(s) ? S.results.plotOff.filter((x) => x !== s) : [...S.results.plotOff, s] })} />`)}</div>
            <label class="field" style=${{ width: "100px" }}><span>Error %</span><input id="res-err" class="input mono" inputmode="decimal" value=${S.results.errorPct} onInput=${(e) => act.setResults({ errorPct: e.target.value })} /></label>
          </div>
          ${curve.failed && html`<div class="note bad">The simulation of ${model.name} failed for these constants (the solver could not integrate it).</div>`}
          <${Plot} traces=${traces} layout=${layout} label=${`${model.name} fitted to ${file.name}`} />
          <div class="small muted">Dots: data · line: model at the best constants · band: ±${(pct * 100).toFixed(1)}% of the data</div>
        </div>
      </section>
      <section class="panel">
        <div class="panel-h"><h2>Statistics</h2><span class="hint">all fitted models</span></div>
        <div class="panel-b">
          <div class="chips">${dataSpecies(file.table).map((s) => html`<${Chip} key=${s} label=${s} color=${color(s)} on=${!S.results.statOff.includes(s)} onToggle=${() => act.setResults({ statOff: S.results.statOff.includes(s) ? S.results.statOff.filter((x) => x !== s) : [...S.results.statOff, s] })} />`)}</div>
          ${!R.selection.length ? html`<div class="note">Pick at least one species.</div>` : html`
          <${BicTable} R=${R} S=${S} act=${act} current=${model.name} />
          <div class="row" style=${{ alignItems: "end", marginTop: "6px" }}>
            <div class="eyebrow" style=${{ flex: "1 1 200px" }}>Fit statistics on ${file.name}</div>
            <label class="field" style=${{ width: "120px" }}><span>σ for χ²</span><input id="res-sigma" class="input mono" inputmode="decimal" value=${S.results.sigma} onInput=${(e) => act.setResults({ sigma: e.target.value })} /></label>
          </div>
          <div class="tablewrap"><table>
            <thead><tr><th>Model</th>${metricRows.map(([, l]) => html`<th class="n">${l}</th>`)}</tr></thead>
            <tbody>${R.fitted.map((m) => R.errors[m.name] ? html`<tr key=${m.name} class=${m.name === model.name ? "best" : ""}><td>${m.name}</td>${metricRows.map(([k]) => html`<td class="n" title=${R.selection.map((s) => `${s}: ${E.formatSci(R.errors[m.name][k][s])}`).join("\n")}>${E.formatSci(R.errors[m.name][k].total)}</td>`)}</tr>`
              : html`<tr key=${m.name}><td>${m.name}</td><td colspan=${metricRows.length} class="muted">${R.missing[m.name] ? `has no ${R.missing[m.name].join(", ")}` : "σ must be a number"}</td></tr>`)}</tbody>
          </table></div>
          <details><summary>Per species</summary>
            <div class="tablewrap" style=${{ marginTop: "8px" }}><table>
              <thead><tr><th>Model</th><th>Species</th>${metricRows.map(([, l]) => html`<th class="n">${l}</th>`)}</tr></thead>
              <tbody>${R.fitted.filter((m) => R.errors[m.name]).flatMap((m) => R.selection.map((s) => html`<tr key=${m.name + s}><td>${m.name}</td><td>${s}</td>${metricRows.map(([k]) => html`<td class="n">${E.formatSci(R.errors[m.name][k][s])}</td>`)}</tr>`))}</tbody>
            </table></div>
          </details>
          <div class="small muted">Totals add up the species, as the desktop GUI does (so R² totals can exceed 1). Hover a total for the per-species values. SSE always falls when a mechanism gains steps, so use the BIC above, not SSE, to choose between mechanisms with different numbers of constants.</div>
          <div class="eyebrow">F-test against “base”</div>
          ${!R.fitted.some((m) => m.name === "base") ? html`<div class="note">Name a fitted mechanism “base” to compare the others with it.</div>`
            : !ftKeys.length ? html`<div class="note">Fit a second mechanism to compare it with base.</div>`
            : html`<div class="tablewrap"><table>
              <thead><tr><th>Model</th>${[...R.selection, "global"].map((s) => html`<th class="n">F ${s}</th><th class="n">p ${s}</th>`)}</tr></thead>
              <tbody>${ftKeys.map((m) => html`<tr key=${m}><td>${m}</td>${[...R.selection, "global"].map((s) => html`<td class="n">${E.formatSci(R.ftests[m][`F_${s}`])}</td><td class="n">${E.formatSci(R.ftests[`p_${m}`][`p_${s}`])}</td>`)}</tr>`)}</tbody>
            </table></div>
            <div class="small muted">F = ((SSE<sub>base</sub> − SSE<sub>model</sub>)/Δparameters) / (SSE<sub>model</sub>/(n − parameters)); a small p means the extra steps improve the fit more than chance would.</div>`}
          `}
        </div>
      </section>
      <section class="panel">
        <div class="panel-h"><h2>All fit results · ${model.name}</h2><span class="hint">every improvement of every run, best first</span><span class="spacer"></span>
          <button class="btn small" onClick=${() => act.save(`${model.name}_k_result.csv`, kResultCsv(model, fit))}>Download k_result.csv</button></div>
        <div class="panel-b">
          <div class="tablewrap" style=${{ maxHeight: "420px" }}><table>
            <thead><tr><th class="n">#</th>${keys.map((k) => html`<th class="n">${k}</th>`)}<th class="n">RSS</th></tr></thead>
            <tbody>${fit.rows.slice(0, showRows).map((r, i) => html`<tr key=${i} class=${i === 0 ? "best" : ""}><td class="n">${i}</td>${keys.map((k) => html`<td class="n">${fmt(r.k[k])}</td>`)}<td class="n">${fmt(r.RSS)}</td></tr>`)}</tbody>
          </table></div>
          ${fit.rows.length > showRows && html`<button class="btn small" onClick=${() => setShowRows(showRows + 100)}>Show more (${fit.rows.length - showRows} left)</button>`}
          <div class="row">
            <button class="btn small" onClick=${() => act.save(`${model.name}_data.csv`, curveCsv(curve))}>Model curve (${model.name}_data.csv)</button>
            <button class="btn small" disabled=${!Object.keys(R.errors).length} onClick=${() => act.save("errors.json", JSON.stringify(R.errors, null, 4))}>errors.json</button>
            <button class="btn small" disabled=${!R.ftests || !ftKeys.length} onClick=${() => act.save("F_tests.json", JSON.stringify(R.ftests, null, 4))}>F_tests.json</button>
            <button class="btn small" disabled=${!R.bic} onClick=${() => act.save("model_selection.json", JSON.stringify(modelSelectionJson(R.bic), null, 4))}>model_selection.json</button>
          </div>
        </div>
      </section>
    </div>
  </div>`;
}

// ---- Orders tab ---------------------------------------------------------------

/** The Orders tab's inputs: files with their additions, the species and their roles, the rate law and the data sets. */
function orderSetup(S) {
  const o = S.orders || DEFAULT_ORDERS;
  const ras = reAddsOf(S);
  const files = sortedFiles(S).map((f) => ({ id: f.id, name: f.name, table: f.table, events: O.additionEvents(ras.find((r) => r.fileId === f.id)?.events || []) }));
  const cands = O.orderCandidates(files);
  const measured = cands.filter((c) => c.measured);
  const rate = o.rate && measured.some((c) => c.species === o.rate.species) ? o.rate : O.defaultRateSpecies(cands);
  const mostFormed = [...measured].sort((a, b) => b.trend - a.trend)[0];
  const roles = cands.map((c) => {
    const isRate = !!rate && c.species === rate.species;
    const formed = c.measured && c.trend > 0;
    const catalyst = O.isCatalyst(c);
    const ov = { ...(o.roles[c.species] || {}) };
    if (ov.inhib !== undefined && ov.bind === undefined) ov.bind = ov.inhib; // sessions saved before "binds catalyst"
    const r = {
      // the catalyst defaults to its charged amount (a measured cat column is usually the free catalyst)
      source: catalyst || !c.measured ? "charged" : "measured",
      // orders by default: species present at the start that the reaction doesn't form (a consumed rate species
      // included), and the catalyst
      order: isRate ? rate.sign < 0 : c.column && (catalyst || (c.start > 0 && !formed)),
      // may bind the catalyst by default: the product the rate is taken from (or the main product)
      bind: isRate ? rate.sign > 0 : !!rate && rate.sign < 0 && !!mostFormed && c.species === mostFormed.species && formed,
      ...ov,
    };
    if (!c.measured) r.source = "charged";
    if (isRate) r.source = "measured";
    // its part in losing the catalyst: "by" deactivates it, "via" competes with the loss, "rev" reverses it
    const off = ["by", "via", "rev"].includes(r.off) ? r.off : r.off === undefined && r.deact ? "by" : "";
    return { ...c, order: r.order, bind: r.bind, off, source: r.source, isRate, catalyst };
  });
  const bad = ["minRate", "minConc", "minInhib"].filter((k) => String(o[k] ?? "").trim() !== "" && !Number.isFinite(Number(o[k])));
  const thr = (k) => (String(o[k] ?? "").trim() === "" ? "" : Number(o[k]));
  const spec = rate && {
    rate,
    terms: roles.filter((r) => r.order).map((r) => ({ species: r.species, source: r.source })),
    binders: roles.filter((r) => r.bind).map((r) => ({ species: r.species, source: r.source })),
    deactivators: roles.filter((r) => r.off === "by").map((r) => ({ species: r.species, source: r.source })),
    selfDecay: !!o.selfDecay,
    competitors: roles.filter((r) => r.off === "via").map((r) => ({ species: r.species, source: r.source })),
    reversers: roles.filter((r) => r.off === "rev").map((r) => ({ species: r.species, source: r.source })),
    catalyst: (roles.find((r) => r.catalyst && r.order && r.source === "charged") || roles.find((r) => r.catalyst) || {}).species || null,
    minRate: thr("minRate"), minConc: thr("minConc"), minInhib: thr("minInhib"), window: Number(o.window) || 2,
    fitTo: o.fitTo === "rates" ? "rates" : "curves",
  };
  // default data sets: runs with additions (DPS) each on their own, runs without (OFAT) pooled
  const ids = new Set(files.map((f) => f.id));
  const without = files.filter((f) => !f.events.length);
  const defEach = files.filter((f) => f.events.length || without.length === 1).map((f) => f.id);
  const defPool = without.length >= 2 ? without.map((f) => f.id) : [];
  const each = (o.each ?? defEach).filter((id) => ids.has(id));
  const pool = (o.pool ?? defPool).filter((id) => ids.has(id));
  const sets = [
    ...files.filter((f) => each.includes(f.id)).map((f) => ({ key: f.id, name: stem(f.name), files: [f] })),
    ...(pool.length >= 2 ? [{ key: "pool", name: `Pooled (${pool.length} files)`, files: files.filter((f) => pool.includes(f.id)) }] : []),
  ];
  return { o, files, cands, measured, rate, roles, spec, bad, each, pool, sets };
}

function computeOrders(S) {
  const setup = orderSetup(S);
  if (!setup.spec || setup.bad.length) return { setup, sets: [] };
  const sets = setup.sets.map((ds) => {
    try { return { ...ds, res: O.analyseDataSet(ds.files, setup.spec) }; } catch (e) { return { ...ds, error: e.message }; }
  });
  return { setup, sets };
}

// The fits run in a module worker (orders-worker.js) so the page stays responsive; without workers, in the page.
let ordersWorker = null, ordersJob = 0;
const ordersWaiting = new Map();
function ordersInWorker(jobs) {
  if (ordersWorker === null) {
    try {
      ordersWorker = new Worker(new URL("./orders-worker.js", import.meta.url), { type: "module" });
      ordersWorker.onmessage = (e) => { const cb = ordersWaiting.get(e.data.id); ordersWaiting.delete(e.data.id); if (cb) cb.resolve(e.data.out); };
      ordersWorker.onerror = (e) => { for (const cb of ordersWaiting.values()) cb.reject(e); ordersWaiting.clear(); ordersWorker = false; };
    } catch { ordersWorker = false; }
  }
  if (!ordersWorker) return Promise.reject(new Error("no worker"));
  const id = ++ordersJob;
  return new Promise((resolve, reject) => { ordersWaiting.set(id, { resolve, reject }); ordersWorker.postMessage({ id, jobs }); });
}
/** Stops fits that are no longer wanted (the settings changed), so the new ones start at once. */
function cancelOrders() {
  if (!ordersWorker || !ordersWaiting.size) return;
  ordersWorker.terminate(); ordersWorker = null; ordersWaiting.clear();
}
function useOrders(S, active) {
  // the plot selection (sel, view) doesn't change the fits
  const o = S && S.orders;
  const key = o ? JSON.stringify([o.rate, o.roles, o.selfDecay, o.each, o.pool, o.minRate, o.minConc, o.minInhib, o.window, o.fitTo]) : "";
  const setup = useMemo(() => (S && active ? orderSetup(S) : null), [S && S.files, S && S.additions, key, active]);
  const [state, setState] = useState({ setup: null, sets: [], busy: false });
  useEffect(() => {
    if (!setup) return;
    if (!setup.spec || setup.bad.length) { setState({ setup, sets: [], busy: false }); return; }
    let live = true;
    setState((st) => ({ ...st, busy: true }));
    const strip = (f) => ({ name: f.name, table: f.table, events: f.events });
    const jobs = setup.sets.map((ds) => ({ key: ds.key, files: ds.files.map(strip), spec: setup.spec }));
    let finished = false;
    const done = (out) => {
      finished = true;
      if (!live) return;
      setState({ setup, busy: false, sets: setup.sets.map((ds) => { const r = out.find((x) => x.key === ds.key); return r && r.res ? { ...ds, res: r.res } : { ...ds, error: r ? r.error : "not fitted" }; }) });
    };
    ordersInWorker(jobs).then(done).catch(() => {
      // no worker: fit here, after the page has drawn
      setTimeout(() => done(jobs.map((j) => { try { return { key: j.key, res: O.analyseDataSet(j.files, j.spec) }; } catch (e) { return { key: j.key, error: e.message }; } })), 0);
    });
    return () => { live = false; if (!finished) cancelOrders(); };
  }, [setup]);
  if (!setup) return null;
  // the species panel follows the settings at once; the results show the last finished fits until the new ones are in
  const shown = state.setup || setup;
  return { setup, shown: { setup: shown, sets: state.setup ? state.sets : [] }, busy: state.setup !== setup || state.busy };
}

const pm = (v, se, d = 2) => (!Number.isFinite(v) ? "—" : `${v.toFixed(d)}${Number.isFinite(se) ? ` ± ${se.toFixed(d)}` : ""}`);
const sup = (x) => String(x).replace(/[-0-9.]/g, (c) => ({ "-": "⁻", ".": "·", 0: "⁰", 1: "¹", 2: "²", 3: "³", 4: "⁴", 5: "⁵", 6: "⁶", 7: "⁷", 8: "⁸", 9: "⁹" })[c]);
const modelOf = (ds, f) => ds.res.models.find((m) => m.id === f.model);
/** The catalyst-binding column of a fit: K's (or the order d of a power-law term), kd's, κ and the K of a reversal. */
function bindText(f, spec) {
  const binders = spec.binders, loss = O.lossList(spec);
  const val = (name, v, se) => `${name} = ${fmt(v, 3)}${Number.isFinite(se) ? ` ± ${fmt(se, 2)}` : ""}`;
  const kd = (f.deactivation || []).flatMap((b) => {
    const x = loss[b.j] || { species: "?" }, name = x.self || x.via ? "kd" : `kd[${x.species}]`;
    if (b.limit) return [`${name} → ${b.limit === "zero" ? "0" : "∞"}`];
    if (x.via) return [Number.isFinite(b.kappa) ? val(`κ[${x.species}]`, b.kappa, b.kappaSe) : "", val("mean kd", b.value, b.se)].filter(Boolean);
    return [val(name, b.value, b.se)];
  });
  for (const b of f.reversal || []) { const n = `Krev[${spec.reversers[b.j].species}]`; kd.push(b.limit ? `${n} → ${b.limit === "zero" ? "0" : "∞"}` : val(n, b.value, b.se)); }
  return [...f.binding.map((b) => {
    const s = binders[b.j].species;
    if (b.kind === "d") return `d[${s}] = ${pm(b.value, b.se)}`;
    if (b.limit === "zero") return `K[${s}] → 0`;
    if (b.limit === "infinite") return `K[${s}] → ∞`;
    if (b.rel) return `K[${s}]/K[${binders[b.rel.to].species}] = ${fmt(b.rel.value, 3)}${Number.isFinite(b.rel.se) ? ` ± ${fmt(b.rel.se, 2)}` : ""}`;
    return `K[${s}] = ${fmt(b.value, 3)}${Number.isFinite(b.se) ? ` ± ${fmt(b.se, 2)}` : ""}`;
  }), ...kd].join(" · ");
}
/** The rate law being fitted, as text. */
function rateLawText(spec) {
  const R = `${spec.rate.sign > 0 ? "" : "−"}d[${spec.rate.species}]/dt`;
  const prod = spec.terms.map((t, i) => `[${t.species}]ⁿ${sup(i + 1)}`).join(" ");
  const den = spec.binders.map((x) => `K[${x.species}]`).join(" + ");
  const c = spec.catalyst ? `[${spec.catalyst}]` : "active", rev = spec.reversers.map((x) => `Krev[${x.species}]`).join(" + ");
  const ways = [
    spec.deactivators.length && (spec.deactivators.length > 1 ? `(${spec.deactivators.map((x) => `kd[${x.species}]`).join(" + ")})` : `kd[${spec.deactivators[0].species}]`) + c,
    spec.selfDecay && `kd${c}`,
    ...spec.competitors.map((x) => `κ R/[${x.species}]`),
  ].filter(Boolean);
  return { R, prod, den, ways, rev, cat: spec.catalyst };
}
const csvCell = (v) => { const t = v === null || v === undefined ? "" : typeof v === "number" ? (Number.isFinite(v) ? String(v) : Number.isNaN(v) ? "" : String(v)) : String(v); return /[",\n]/.test(t) ? `"${t.replaceAll('"', '""')}"` : t; };
const csvText = (rows) => rows.map((r) => r.map(csvCell).join(",")).join("\n") + "\n";

/** order_regression.csv: every data set and model (plus the rate-ratio solution). */
function orderResultsCsv(OR) {
  const spec = OR.setup.spec;
  const terms = spec ? spec.terms.map((t) => t.species) : [];
  const binders = spec ? spec.binders.map((t) => t.species) : [];
  const loss = spec ? O.lossList(spec) : [], revs = spec ? spec.reversers.map((t) => t.species) : [];
  const lossName = loss.map((x) => (x.self ? "kd_spontaneous" : x.via ? `kd_competing_${x.species}` : `kd_${x.species}`));
  const lossCols = loss.flatMap((x, j) => [lossName[j], `${lossName[j]} SE`, ...(x.via ? [`kappa_${x.species}`, `kappa_${x.species} SE`] : [])]);
  const mode = spec && spec.fitTo === "curves" ? `curve of ${spec.rate.species}` : "rates (ln R)";
  const blank = (n) => Array(n).fill("");
  const width = 2 * terms.length + 4 * binders.length + lossCols.length + 2 * revs.length;
  const rows = [["data set", "files", "fitted to", "model", "n", ...terms.map((s) => `${s} order`), ...terms.map((s) => `${s} SE`), ...binders.flatMap((s) => [`K_${s}`, `K_${s} SE`, `d_${s}`, `d_${s} SE`]), ...lossCols, ...revs.flatMap((s) => [`Krev_${s}`, `Krev_${s} SE`]), "SSE", "BIC", "delta BIC", "note"]];
  for (const ds of OR.sets) {
    const files = ds.files.map((f) => f.name).join("; ");
    if (ds.error) { rows.push([ds.name, files, mode, "", "", ...blank(width), "", "", "", ds.error]); continue; }
    const rr = ds.res.rateRatio;
    if (rr) rows.push([ds.name, files, "rates (ln R)", "rate ratio", rr.nEq, ...rr.orders, ...blank(width - terms.length), "", "", "", rr.problem || (rr.nEq > terms.length ? `least squares over ${rr.nEq} additions` : "")]);
    for (const f of ds.res.fits) {
      const cells = [...binders.flatMap((_, j) => {
        const b = f.binding.find((x) => x.j === j);
        if (!b) return blank(4);
        return b.kind === "K" ? [b.value, b.se, "", ""] : ["", "", b.value, b.se];
      }), ...loss.flatMap((x, j) => { const b = (f.deactivation || []).find((q) => q.j === j); return b ? [b.value, b.se, ...(x.via ? [b.kappa, b.kappaSe] : [])] : blank(x.via ? 4 : 2); }),
      ...revs.flatMap((_, j) => { const b = (f.reversal || []).find((q) => q.j === j); return b ? [b.value, b.se] : blank(2); })];
      const note = [f.problem, f.dropped.length ? `not determined (constant): ${f.dropped.map((j) => terms[j]).join(", ")}` : "",
        ...f.binding.filter((b) => b.limit).map((b) => `K_${binders[b.j]} -> ${b.limit === "zero" ? "0" : "infinity"}`),
        ...f.binding.filter((b) => b.rel).map((b) => `K_${binders[b.j]}/K_${binders[b.rel.to]} = ${b.rel.value}`),
        ...(f.deactivation || []).filter((b) => b.limit).map((b) => `${lossName[b.j]} -> ${b.limit === "zero" ? "0" : "infinity"}`),
        ...(f.reversal || []).filter((b) => b.limit).map((b) => `Krev_${revs[b.j]} -> ${b.limit === "zero" ? "0" : "infinity"}`)].filter(Boolean).join("; ");
      rows.push([ds.name, files, mode, O.modelLabel(modelOf(ds, f), spec.binders, true), f.n, ...f.orders, ...f.se, ...cells, f.sse, f.bic, f.delta, note]);
    }
  }
  return csvText(rows);
}
/** rate_intervals.csv: every rate window of every file in a data set, used or not. */
function orderIntervalsCsv(OR) {
  const spec = OR.setup.spec;
  if (!spec) return "";
  const extra = spec.binders.map((x, j) => ({ x, j })).filter(({ x }) => !spec.terms.some((t) => t.species === x.species));
  const rows = [["file", "t0", "t1", "t mean", "samples", `rate (${spec.rate.sign > 0 ? "+" : "-"}d${spec.rate.species}/dt)`, ...spec.terms.map((t) => `${t.species} (${t.source})`), ...extra.map(({ x }) => `${x.species} (${x.source})`), "used", "left out because"]];
  const done = new Set();
  for (const ds of OR.sets) {
    if (!ds.res) continue;
    for (const iv of ds.res.intervals) {
      if (done.has(iv.file)) continue;
      done.add(iv.file);
      for (const r of iv.rows) rows.push([iv.file, r.t0, r.t1, r.t, r.n, r.R, ...spec.terms.map((_, j) => r.x[j]), ...extra.map(({ j }) => r.b[j]), r.used ? "yes" : "no", r.reason]);
    }
  }
  return csvText(rows);
}

function OrderRolesPanel({ act, setup }) {
  const { o, roles, rate, measured, bad, spec } = setup;
  const setRole = (sp, patch) => act.setOrders({ roles: { ...o.roles, [sp]: { ...(o.roles[sp] || {}), ...patch } } });
  const law = spec && rateLawText(spec);
  const thr = (k, label, help) => html`<label class="field"><span>${label}</span><input id=${"ord-" + k} class=${"input mono" + (bad.includes(k) ? " invalid" : "")} inputmode="decimal" placeholder="auto" value=${o[k] ?? ""} onInput=${(e) => act.setOrders({ [k]: e.target.value })} /><span class="small muted" style=${{ fontWeight: 400 }}>${help}</span></label>`;
  return html`<section class="panel">
    <div class="panel-h"><h2>Rate law</h2><span class="hint">which species enter it, and how</span></div>
    <div class="panel-b">
      ${!rate ? html`<div class="note">None of the columns is a time course (numbers after the first row), so there is no rate to take.</div>` : html`
      <div class="grid2">
        <label class="field"><span>Rate from</span>
          <select id="ord-rate" class="input" value=${rate.species} onChange=${(e) => { const c = measured.find((x) => x.species === e.target.value); act.setOrders({ rate: { species: e.target.value, sign: c && c.trend < 0 ? -1 : 1 } }); }}>
            ${measured.map((c) => html`<option value=${c.species}>${c.species}</option>`)}
          </select></label>
        <label class="field"><span>Direction</span>
          <select id="ord-sign" class="input" value=${String(rate.sign)} onChange=${(e) => act.setOrders({ rate: { ...rate, sign: Number(e.target.value) } })}>
            <option value="1">formed: +d[${rate.species}]/dt</option><option value="-1">consumed: −d[${rate.species}]/dt</option>
          </select></label>
      </div>
      <div class="tablewrap"><table class="roles">
        <thead><tr><th>Species</th><th>Conc.</th><th class="cbh" title="Fit an order n in this species">Order</th><th class="cbh" title="The species may bind (inhibit or saturate) the catalyst reversibly: fit 1/(1 + K[X])">Binds<br />cat.</th><th title="The species' part in losing the catalyst over time">Catalyst loss</th></tr></thead>
        <tbody>${roles.map((r) => html`<tr key=${r.species}>
          <td>${r.species}${r.isRate ? html` <span class="pill">rate</span>` : r.catalyst ? html` <span class="pill">catalyst</span>` : ""}</td>
          <td>${r.isRate || !r.measured ? html`<span class="small">${r.isRate || r.source === "measured" ? "measured" : "charged"}</span>`
            : html`<select class="input small-input" aria-label=${"Concentration of " + r.species} value=${r.source} onChange=${(e) => setRole(r.species, { source: e.target.value })}><option value="measured">measured</option><option value="charged">charged</option></select>`}</td>
          <td><input type="checkbox" class="cb" aria-label=${"Fit an order in " + r.species} checked=${r.order} onChange=${(e) => setRole(r.species, { order: e.target.checked })} /></td>
          <td><input type="checkbox" class="cb" aria-label=${r.species + " may bind the catalyst"} checked=${r.bind} onChange=${(e) => setRole(r.species, { bind: e.target.checked, inhib: undefined })} /></td>
          <td><select class="input small-input" aria-label=${"Part of " + r.species + " in losing the catalyst"} value=${r.off} onChange=${(e) => setRole(r.species, { off: e.target.value, deact: undefined })}><option value="">–</option><option value="by">causes it</option><option value="via">competes</option><option value="rev">reverses it</option></select></td>
        </tr>`)}</tbody>
      </table></div>
      <label class="check"><input id="ord-self" type="checkbox" class="cb" checked=${!!o.selfDecay} onChange=${(e) => act.setOrders({ selfDecay: e.target.checked })} /> <span>The catalyst may also be lost on its own (first order)</span></label>
      ${spec.reversers.length > 0 && !law.ways.length && html`<div class="note warn">${spec.reversers.map((x) => x.species).join(", ")} reverses a loss, but no loss is picked: set a species to "causes it" or "competes", or tick the box above.</div>`}
      ${spec.fitTo === "rates" && (spec.competitors.length > 0 || spec.reversers.length > 0) && html`<div class="note warn">"Competes" and "reverses it" need <b>Fit to: the curve</b>.</div>`}
      <div class="note mono" style=${{ fontSize: "12px" }}>${law.R} = k${law.prod ? " · " + law.prod : ""}${law.den ? html`<br/>÷ (1 + ${law.den})` : ""}${law.ways.length ? html`<br/>${law.cat ? `[${law.cat}] = active catalyst` : "× active fraction"}, lost at${law.ways.map((w, i) => html`<br/>${i ? "or " : "   "}${w}`)}${law.rev ? html`<br/>÷ (1 + ${law.rev})` : ""}` : ""}</div>
      <label class="field"><span>Fit to</span>
        <select id="ord-fit" class="input" value=${o.fitTo === "rates" ? "rates" : "curves"} onChange=${(e) => act.setOrders({ fitTo: e.target.value })}>
          <option value="curves">the [${rate.species}] curve (integrated rate law)</option>
          <option value="rates">rates between samples (ln R)</option>
        </select></label>
      <div class="grid2">
        <label class="field"><span>Samples per rate</span>
          <select id="ord-window" class="input" value=${String(o.window || 2)} onChange=${(e) => act.setOrders({ window: e.target.value })}>
            ${[2, 3, 4, 5, 7].map((w) => html`<option value=${String(w)}>${w === 2 ? "2 (consecutive samples)" : `${w} (straight-line slope)`}</option>`)}
          </select></label>
        ${thr("minRate", "Min rate", "empty: 2% of the largest")}
      </div>
      <div class="grid2">
        ${thr("minConc", "Min conc. (orders)", "empty: 2% of each one's largest")}
        ${thr("minInhib", "Min conc. (binders)", "empty: 1% of each one's largest")}
      </div>
      ${bad.length > 0 && html`<div class="note bad">The thresholds must be numbers, or empty for automatic ones.</div>`}
      <div class="small muted"><b>Order</b>: the rate goes as [X]ⁿ. <b>Binds cat.</b>: X ties up the catalyst reversibly and quickly (product inhibition, a substrate that saturates it, an additive): the free catalyst is a fraction 1/(1 + K[X]) of the total. Each binder is tested alone and all of them together, and a species can have both. <b>Catalyst loss</b>: catalyst leaves the cycle gradually, so the effect grows with time, not just with concentrations. <i>Causes it</i>: X deactivates the catalyst, −kd[X][cat]. <i>Competes</i>: the loss is from the intermediate that X turns over (in cat1 + X → cat + P, cat1 can also lose a ligand and die), so more X means less loss: −κ R/[X], κ = k(loss)/k(X). <i>Reverses it</i>: X brings lost catalyst back (free ligand re-binding), which divides the loss by 1 + Krev[X]; a charged X also counts the ligand the catalyst has released (one per catalyst). Each way is tested as its own model. <b>Charged</b>: the first-row value (e.g. the catalyst loading) taken through each addition's dilution and added amount. <b>Fit to the curve</b> integrates the rate law between samples and fits it to the measured [${rate.species}] of each segment between additions: it uses every sample, so slow effects late in a run still count. <b>Fit to rates</b> uses ln R from the slope over the samples per rate (the reference script's method); the rate table, rate ratios and the thresholds (in the data's units) are about these rates.</div>`}
    </div>
  </section>`;
}

function OrderSetsPanel({ act, setup }) {
  const { files, each, pool } = setup;
  const toggle = (key, list, id) => act.setOrders({ [key]: list.includes(id) ? list.filter((x) => x !== id) : [...list, id] });
  const label = (f) => `${f.name}${f.events.length ? ` · ${plural(f.events.length, "addition")}` : ""}`;
  return html`<section class="panel">
    <div class="panel-h"><h2>Data sets</h2><span class="hint">uses the files and additions of the Data tab</span></div>
    <div class="panel-b">
      <div class="field"><span>Fit each on its own</span>
        <div class="chips">${files.map((f) => html`<${Chip} key=${f.id} label=${label(f)} on=${each.includes(f.id)} onToggle=${() => toggle("each", each, f.id)} />`)}</div></div>
      <div class="field"><span>Pool into one fit (one k)</span>
        <div class="chips">${files.map((f) => html`<${Chip} key=${f.id} label=${label(f)} on=${pool.includes(f.id)} onToggle=${() => toggle("pool", pool, f.id)} />`)}</div>
        ${pool.length === 1 && html`<span class="small muted" style=${{ fontWeight: 400 }}>Pick two or more files to pool.</span>`}</div>
      <div class="small muted">By default runs with additions (DPS) are fitted on their own and runs without additions (OFAT) are pooled. In a run without additions the concentrations move together (substrates fall as products rise), so their effects are hard to tell apart and a constant one (usually the catalyst) can't be separated from k: it shows as n/a. Additions, or pooling runs with different starting amounts, move them independently.</div>
    </div>
  </section>`;
}

function OrderResultsPanel({ act, OR, o, busy }) {
  const { setup, sets } = OR;
  const spec = setup.spec;
  const terms = spec ? spec.terms : [];
  const hasBind = spec && (spec.binders.length > 0 || O.lossList(spec).length > 0);
  const curves = spec && spec.fitTo === "curves";
  const sel = orderSelection(o, sets);
  const cols = 5 + terms.length + (hasBind ? 1 : 0);
  const auto = sets.find((d) => d.res)?.res.intervals[0]?.thresholds;
  // with many models, show those within ΔBIC 10 of the best, the power law and the one in the plot
  const [all, setAll] = useState(false);
  const near = (ds, f) => ds.res.fits.length <= 12 || f.delta <= 10 || f.model === "power" || !!(sel && sel.set === ds.key && sel.model === f.model);
  const hidden = sets.reduce((a, ds) => a + (ds.res ? ds.res.fits.filter((f) => !near(ds, f)).length : 0), 0);
  return html`<section class="panel">
    <div class="panel-h"><h2>Orders</h2><span class="hint">${curves ? `fitted to the [${spec.rate.species}] curve` : "ln R fitted over every rate"} · ± one standard error</span>${busy ? html`<span class="pill" style=${{ marginLeft: "8px" }}>fitting…</span>` : ""}<span class="spacer"></span>
      <button class="btn small" disabled=${!sets.some((d) => d.res)} onClick=${() => act.save("order_regression.csv", orderResultsCsv(OR))}>order_regression.csv</button>
      <button class="btn small" disabled=${!sets.some((d) => d.res)} onClick=${() => act.save("rate_intervals.csv", orderIntervalsCsv(OR))}>rate_intervals.csv</button></div>
    <div class="panel-b">
      ${!spec ? html`<div class="note">Pick the species to take the rate from.</div>`
      : setup.bad.length ? html`<div class="note bad">Fix the thresholds on the left.</div>`
      : !sets.length ? html`<div class="note">${busy ? "Fitting…" : "Pick at least one data set on the left."}</div>` : html`
      <div class="tablewrap"><table class="orders">
        <thead><tr><th>Model</th><th class="n">n</th>${terms.map((t) => html`<th class="n">${t.species}</th>`)}${hasBind && html`<th>Catalyst binding / loss</th>`}<th class="n">BIC</th><th class="n">ΔBIC</th><th></th></tr></thead>
        <tbody>${sets.map((ds) => {
          if (ds.error) return html`<tr class="grp" key=${ds.key}><td colspan=${cols}><b>${ds.name}</b> <span class="muted">${ds.error}</span></td></tr>`;
          const nAll = ds.res.intervals.reduce((a, iv) => a + iv.rows.length, 0);
          const rr = ds.res.rateRatio;
          return [
            html`<tr class="grp" key=${ds.key + "h"}><td colspan=${cols}><b>${ds.name}</b> <span class="muted small">${ds.res.mode === "curves" ? `${ds.res.fits[0] ? ds.res.fits[0].n : 0} [${spec.rate.species}] points` : `${ds.res.used.length} of ${nAll} rates used`}${ds.files.length > 1 ? ` · ${ds.files.map((f) => f.name).join(", ")}` : ""}</span></td></tr>`,
            rr && html`<tr key=${ds.key + "rr"} class="rr"><td title="ln(R after / R before) = Σ n ln(Y after / Y before) at each addition">Rate ratio <span class="muted small">· ${plural(rr.nEq, "addition")}${rr.nEq > terms.length && rr.solved ? ", least squares" : ""}</span></td><td class="n"></td>
              ${rr.solved ? html`${rr.orders.map((v) => html`<td class="n">${pm(v)}</td>`)}${hasBind && html`<td></td>`}<td></td><td></td><td></td>` : html`<td colspan=${cols - 2} class="muted">${rr.problem}</td>`}</tr>`,
            ...ds.res.fits.filter((f) => all || near(ds, f)).map((f) => {
              const on = sel && sel.set === ds.key && sel.model === f.model;
              return html`<tr key=${ds.key + f.model} class=${"pick" + (on ? " best" : "")} onClick=${() => act.setOrders({ sel: { set: ds.key, model: f.model } })} title="Show this fit in the plot">
                <td class="mname">${O.modelLabel(modelOf(ds, f), spec.binders)}</td><td class="n">${f.n}</td>
                ${!Number.isFinite(f.bic) ? html`<td colspan=${cols - 2} class="muted">${f.problem}</td>` : html`
                ${f.orders.map((v, j) => html`<td class="n" title=${f.dropped.includes(j) ? "constant in these data: not separable from k" : ""}>${f.dropped.includes(j) ? "n/a" : pm(v, f.se[j])}</td>`)}
                ${hasBind && html`<td class="mono small bindcell">${bindText(f, spec).split(" · ").filter(Boolean).map((x, i) => html`${i ? html`<br/>` : ""}${x}`)}</td>`}
                <td class="n">${f.bic.toFixed(1)}</td><td class="n">${f.delta.toFixed(1)}</td>
                <td>${f.delta === 0 ? html`<span class="pill good">lowest BIC</span>` : ""}${f.problem ? html` <span class="pill warn" title=${f.problem}>check</span>` : ""}</td>`}
              </tr>`;
            }),
          ];
        })}</tbody>
      </table></div>
      ${hidden > 0 && html`<div><button class="btn small" onClick=${() => setAll(!all)}>${all ? "Show only the close models" : `Show ${hidden} more models (ΔBIC over 10)`}</button></div>`}
      <div class="small muted">${curves ? `Each model's rate law is integrated between samples and fitted to the measured [${spec.rate.species}] (each stretch between additions from its own fitted starting value); n = points, SSE in concentration units.` : "Each rate (between samples, not across an addition) is one equation ln R = ln k + Σ n ln[Y] − ln(1 + Σ K[X])."} BIC = n ln(SSE/n) + p ln n, p counting k${curves ? " and the starting values" : ""}: compare models within a data set; lower wins, ΔBIC over 6 is strong evidence. kd → 0: no sign of catalyst loss. Krev → 0: no sign that it is reversed. K → 0: no sign of binding; K → ∞: the catalyst is bound throughout, so only ratios of K's are determined. n/a: the concentration is constant in that data set, so its order can't be separated from k. Rate ratio: the rate just before and just after each addition, ln(R₂/R₁) = Σ n ln(Y₂/Y₁), without the other rates and without errors.${auto ? ` Min rate used: ${fmt(auto.minRate, 3)}${auto.auto.rate ? " (auto, first file)" : ""}.` : ""}</div>`}
    </div>
  </section>`;
}

/** The data set and model shown in the plot: the clicked one, else the lowest-BIC model of the first data set. */
function orderSelection(o, sets) {
  const ok = sets.filter((d) => d.res);
  if (!ok.length) return null;
  const ds = ok.find((d) => o.sel && d.key === o.sel.set) || ok[0];
  const fit = ds.res.fits.find((f) => o.sel && o.sel.set === ds.key && f.model === o.sel.model && Number.isFinite(f.bic)) || ds.res.fits.find((f) => f.delta === 0) || ds.res.fits[0];
  return { set: ds.key, model: fit.model, ds, fit };
}

function OrderPlotPanel({ act, OR, o, tick }) {
  const t = useMemo(() => tokens(), [tick]);
  const { setup, sets } = OR;
  const sel = orderSelection(o, sets);
  const curves = !!(sel && sel.fit.curve);
  const views = curves ? [["curve", `[${setup.spec.rate.species}] fit`], ["time", "Rates"], ["parity", "Model vs observed"]] : [["time", "Rate vs time"], ["parity", "Model vs observed"]];
  const view = views.some(([id]) => id === o.view) ? o.view : views[0][0];
  const traces = useMemo(() => {
    if (!sel) return [];
    const out = [];
    const ok = Number.isFinite(sel.fit.bic);
    const files = sel.ds.res.intervals.map((iv) => iv.file);
    const col = (name) => t.series[Math.max(0, files.indexOf(name)) % 8];
    // a line through points of one file, broken between segments
    const segLine = (pts, ys, name, c, extra = {}) => {
      const xs = [], yv = [];
      pts.forEach((p, i) => { if (i && pts[i - 1].g !== p.g) { xs.push(null); yv.push(null); } xs.push(p.t); yv.push(ys[i]); });
      return { type: "scatter", mode: "lines", name, x: xs, y: yv, line: { color: c, width: 2 }, ...extra };
    };
    if (curves) {
      const pts = sel.fit.points || [];
      const byFile = files.map((name) => { const idx = []; pts.forEach((p, i) => { if (p.file === name) idx.push(i); }); return { name, idx }; });
      if (view === "curve") {
        for (const { name, idx } of byFile) {
          if (!idx.length) continue;
          const c = col(name), P = idx.map((i) => pts[i]);
          out.push({ type: "scatter", mode: "markers", name, x: P.map((p) => p.t), y: P.map((p) => p.X), marker: { size: 7, color: c, line: { color: t.surface, width: 1.5 } }, legendgroup: name, hovertemplate: `${name}<br>t = %{x:.4g}<br>[${setup.spec.rate.species}] = %{y:.4g}<extra></extra>` });
          if (ok) out.push(segLine(P, idx.map((i) => sel.fit.fitted[i]), `${name} model`, c, { legendgroup: name, hovertemplate: `${name} model<br>t = %{x:.4g}<br>%{y:.4g}<extra></extra>` }));
        }
        return out;
      }
      if (view === "parity") {
        for (const { name, idx } of byFile) {
          if (!idx.length || !ok) continue;
          out.push({ type: "scatter", mode: "markers", name, x: idx.map((i) => pts[i].X), y: idx.map((i) => sel.fit.fitted[i]), marker: { size: 7, color: col(name), line: { color: t.surface, width: 1.5 } }, text: idx.map((i) => pts[i].t), hovertemplate: `${name}<br>t = %{text:.4g}<br>observed %{x:.4g}<br>model %{y:.4g}<extra></extra>` });
        }
        if (out.length) { const all = out.flatMap((tr) => [...tr.x, ...tr.y]); const lo = Math.min(...all), hi = Math.max(...all); out.unshift({ type: "scatter", mode: "lines", name: "model = observed", x: [lo, hi], y: [lo, hi], line: { color: t.axis, width: 1, dash: "dash" }, hoverinfo: "skip" }); }
        return out;
      }
      // rates: observed rates between samples, and the fitted model's rate at the samples
      sel.ds.res.intervals.forEach((iv, fi) => {
        const c = t.series[fi % 8];
        const used = iv.rows.filter((r) => Number.isFinite(r.R) && r.R > 0);
        out.push({ type: "scatter", mode: "markers", name: iv.file, x: used.map((r) => r.t), y: used.map((r) => r.R), marker: { size: 7, color: c, line: { color: t.surface, width: 1.5 } }, legendgroup: iv.file, hovertemplate: `${iv.file}<br>t = %{x:.4g}<br>R = %{y:.4g}<extra></extra>` });
        const idx = byFile[fi] ? byFile[fi].idx : [];
        if (ok && idx.length && sel.fit.rates) out.push(segLine(idx.map((i) => pts[i]), idx.map((i) => sel.fit.rates[i]), `${iv.file} model`, c, { legendgroup: iv.file, hovertemplate: `${iv.file} model<br>t = %{x:.4g}<br>R = %{y:.4g}<extra></extra>` }));
      });
      return out;
    }
    let cursor = 0;
    const fitted = ok ? sel.fit.fitted : [];
    sel.ds.res.intervals.forEach((iv, fi) => {
      const c = t.series[fi % 8];
      const used = iv.rows.filter((r) => r.used);
      const fit = used.map(() => fitted[cursor++]);
      if (view === "parity") {
        out.push({ type: "scatter", mode: "markers", name: iv.file, x: used.map((r) => r.R), y: fit, marker: { size: 8, color: c, line: { color: t.surface, width: 1.5 } }, text: used.map((r) => r.t), hovertemplate: `${iv.file}<br>t = %{text:.4g}<br>observed %{x:.4g}<br>model %{y:.4g}<extra></extra>` });
        return;
      }
      const skipped = iv.rows.filter((r) => !r.used && Number.isFinite(r.R));
      out.push({ type: "scatter", mode: "markers", name: iv.file, x: used.map((r) => r.t), y: used.map((r) => r.R), marker: { size: 8, color: c, line: { color: t.surface, width: 1.5 } }, legendgroup: iv.file, hovertemplate: `${iv.file}<br>t = %{x:.4g}<br>R = %{y:.4g}<extra></extra>` });
      if (skipped.length) out.push({ type: "scatter", mode: "markers", name: "left out", x: skipped.map((r) => r.t), y: skipped.map((r) => r.R), text: skipped.map((r) => r.reason), marker: { size: 7, color: "rgba(0,0,0,0)", line: { color: t.muted, width: 1.2 } }, legendgroup: "left out", showlegend: fi === 0, hovertemplate: `left out: %{text}<br>t = %{x:.4g}<br>R = %{y:.4g}<extra></extra>` });
      if (fit.length) {
        const xs = [], ys = [];
        let k = 0;
        iv.rows.forEach((r) => { if (r.used) { xs.push(r.t); ys.push(fit[k++]); } else if (xs.length && xs[xs.length - 1] !== null) { xs.push(null); ys.push(null); } });
        out.push({ type: "scatter", mode: "lines", name: `${iv.file} model`, x: xs, y: ys, line: { color: c, width: 2 }, legendgroup: iv.file, hovertemplate: `${iv.file} model<br>t = %{x:.4g}<br>R = %{y:.4g}<extra></extra>` });
      }
    });
    if (view === "parity" && out.length) {
      const all = out.flatMap((tr) => [...tr.x, ...tr.y]).filter((v) => v > 0);
      const lo = Math.min(...all), hi = Math.max(...all);
      out.unshift({ type: "scatter", mode: "lines", name: "model = observed", x: [lo, hi], y: [lo, hi], line: { color: t.axis, width: 1, dash: "dash" }, hoverinfo: "skip" });
    }
    return out;
  }, [sel && sel.ds, sel && sel.fit, view, t]);
  const layout = useMemo(() => {
    if (!sel) return baseLayout(t);
    const sp = setup.spec.rate.species;
    const rt = `${setup.spec.rate.sign > 0 ? "+" : "−"}d[${sp}]/dt`;
    const bl = baseLayout(t);
    if (view === "parity") {
      if (curves) return baseLayout(t, { uirevision: sel.set + view, xaxis: { ...bl.xaxis, title: { text: `observed [${sp}]` } }, yaxis: { ...bl.yaxis, title: { text: `model [${sp}]` } } });
      return baseLayout(t, { uirevision: sel.set + view, xaxis: { ...bl.xaxis, type: "log", title: { text: `observed rate ${rt}` } }, yaxis: { ...bl.yaxis, type: "log", title: { text: "model rate" } } });
    }
    const evs = sel.ds.files.length === 1 ? sel.ds.files[0].events : [];
    return baseLayout(t, {
      uirevision: sel.set + view, yaxis: { ...bl.yaxis, title: { text: view === "curve" ? `[${sp}]` : `rate ${rt}` } },
      shapes: evs.map((e) => ({ type: "line", xref: "x", yref: "paper", x0: e.t, x1: e.t, y0: 0, y1: 1, line: { color: t.muted, width: 1, dash: "dot" } })),
      annotations: evs.map((e) => ({ x: e.t, xref: "x", y: 1, yref: "paper", yanchor: "bottom", showarrow: false, text: e.adds.filter((a) => a.mmol > 0).map((a) => a.species).join("+") || "add", font: { size: 10, color: t.muted } })),
    });
  }, [sel && sel.set, sel && sel.ds, view, curves, t]);
  if (!sel) return null;
  const label = O.modelLabel(modelOf(sel.ds, sel.fit), setup.spec.binders);
  const note = view === "curve" ? `Dots: measured [${setup.spec.rate.species}] · lines: the fitted rate law integrated over each stretch between additions · dotted lines: additions.`
    : view === "parity" ? (curves ? `Each point's fitted [${setup.spec.rate.species}] against the measured value; points on the dashed line are fitted exactly.` : "Each used rate's fitted value against its observed value (log axes); points on the dashed line are fitted exactly.")
    : curves ? "Dots: rates between samples (for reference; the fit uses the curve) · lines: the fitted rate law's rate · dotted lines: additions."
    : "Dots: rates, at the mean time of their samples · lines: the fitted rate law · open circles: rates left out (hover for why) · dotted lines: additions.";
  return html`<section class="panel">
    <div class="panel-h"><h2>${sel.ds.name} · ${label}</h2><span class="hint">click a model row above to show it</span><span class="spacer"></span>
      <div class="tabs" role="group" aria-label="Plot">${views.map(([id, l]) => html`<button class="tab" aria-pressed=${view === id} aria-selected=${view === id} onClick=${() => act.setOrders({ view: id })}>${l}</button>`)}</div></div>
    <div class="panel-b">
      ${!Number.isFinite(sel.fit.bic) && html`<div class="note">${sel.fit.problem}</div>`}
      <${Plot} traces=${traces} layout=${layout} label=${`${sel.ds.name} with the ${label} fit`} />
      <div class="small muted">${note}</div>
    </div>
  </section>`;
}

function OrderIntervalsPanel({ OR, o }) {
  const { setup } = OR;
  const sel = orderSelection(o, OR.sets);
  if (!sel) return null;
  const spec = setup.spec;
  const extra = spec.binders.map((x, j) => ({ x, j })).filter(({ x }) => !spec.terms.some((t) => t.species === x.species));
  const rows = sel.ds.res.intervals.flatMap((iv) => iv.rows.map((r) => ({ ...r, file: iv.file })));
  const many = sel.ds.files.length > 1;
  return html`<section class="panel">
    <details class="panel-b">
      <summary>Rates of ${sel.ds.name} (${sel.ds.res.used.length} used of ${rows.length})</summary>
      <div class="tablewrap" style=${{ maxHeight: "380px", marginTop: "8px" }}><table>
        <thead><tr>${many && html`<th>File</th>`}<th class="n">t₀</th><th class="n">t₁</th><th class="n">rate</th>${spec.terms.map((x) => html`<th class="n">${x.species}</th>`)}${extra.map(({ x }) => html`<th class="n">${x.species}</th>`)}<th>Used</th></tr></thead>
        <tbody>${rows.map((r, i) => html`<tr key=${i} class=${r.used ? "" : "muted"}>${many && html`<td>${r.file}</td>`}<td class="n">${fmt(r.t0, 5)}</td><td class="n">${fmt(r.t1, 5)}</td><td class="n">${Number.isFinite(r.R) ? fmt(r.R, 4) : ""}</td>
          ${spec.terms.map((_, j) => html`<td class="n">${r.x.length ? fmt(r.x[j], 4) : ""}</td>`)}${extra.map(({ j }) => html`<td class="n">${r.b.length ? fmt(r.b[j], 4) : ""}</td>`)}
          <td>${r.used ? "yes" : html`<span class="small">${r.reason}</span>`}</td></tr>`)}</tbody>
      </table></div>
    </details>
  </section>`;
}

function OrdersTab({ S, act, tick, OR }) {
  if (!S.files.length) return html`<section class="panel"><div class="plot-empty"><div><p>Load time courses on the Data tab first. Add the re-additions of DPS runs there too.</p><button class="btn primary" onClick=${() => act.tab("data")}>Go to the Data tab</button></div></div></section>`;
  if (!OR) return null;
  return html`<div class="bench orders">
    <div class="col"><${OrderRolesPanel} act=${act} setup=${OR.setup} /><${OrderSetsPanel} act=${act} setup=${OR.setup} /></div>
    <div class="col"><${OrderResultsPanel} act=${act} OR=${OR.shown} busy=${OR.busy} o=${S.orders} /><${OrderPlotPanel} act=${act} OR=${OR.shown} o=${S.orders} tick=${tick} /><${OrderIntervalsPanel} OR=${OR.shown} o=${S.orders} /></div>
  </div>`;
}

// ---------------------------------------------------------------- Design tab (follow-up experiments)

const DESIGN_DEFAULTS = {
  mechOff: [], baseFile: null, y0: null, volumeMl: "10",
  vary: null, tEndLo: "", tEndHi: "", adds: [],
  measure: null, measureMode: "best",
  noisePct: "2", nPoints: "12", placement: "optimized",
  nExp: 3, allowRepeat: true, extra: [], newSpecies: "",
  nCandidates: "150", nDraws: "12", nRobust: "24", nVerify: "2",
  rank: "robust", anchor: true, seed: "1", sel: 0, setSize: null, showAll: false,
};

const num = (v, dflt = NaN) => { const t = String(v ?? "").trim(); if (!t) return dflt; const x = Number(t); return Number.isFinite(x) ? x : dflt; };
/** The mechanisms a design run can tell apart: fitted, and not switched off. */
const designMechs = (S) => sortedMechs(S).filter((m) => S.fits[m.name] && S.fits[m.name].rows.length && !S.design.mechOff.includes(m.name));
const designFitted = (S) => sortedMechs(S).filter((m) => S.fits[m.name] && S.fits[m.name].rows.length);

/**
 * Every species any selected mechanism has. These can all be charged into the reactor, whether or
 * not the base experiment had a column for them and whether or not every mechanism knows about
 * them: charging a species a mechanism does not contain is that mechanism's prediction that it is
 * a spectator, which is often exactly the thing being tested (free ligand against a mechanism
 * where ligand plays no part).
 */
function designSpecies(S, mechs) {
  const seen = [];
  const add = (sp) => { if (sp && !seen.includes(sp)) seen.push(sp); };
  for (const m of mechs) for (const sp of speciesOrder(m)) add(sp);
  // columns of the loaded runs, so a species the data tracks is offered even before a mechanism
  // that uses it is written
  for (const f of S.files) for (const c of f.table.columns) if (c !== "time" && !isEventCol(c)) add(c);
  for (const sp of S.design.extra || []) add(sp);
  return seen;
}
/** Species every selected mechanism has, so the mechanisms can actually be compared on them. */
function designCommon(S, mechs) {
  if (!mechs.length) return [];
  const lists = mechs.map((m) => speciesOrder(m));
  return lists[0].filter((s) => lists.every((l) => l.includes(s)));
}
/** Which of the selected mechanisms contain a species (entries carry their built problem). */
function mechsWith(entries, sp) {
  return entries.filter((m) => m.problem && m.problem.species.includes(sp)).map((m) => m.name);
}

/** Starting concentrations seeded from a run already done. */
function designY0(S, species) {
  const d = S.design;
  if (d.y0) return d.y0;
  const file = S.files.find((f) => f.id === d.baseFile) || sortedFiles(S)[0];
  const out = {};
  for (const s of species) {
    const col = file && file.table.columns.includes(s) ? file.table.data[s][0] : undefined;
    out[s] = col === undefined || Number.isNaN(col) ? "0" : String(sig6(col));
  }
  return out;
}

/** The seed run: where the loading, volume and run length come from unless typed over. */
function designSeedFile(S) {
  return S.files.find((f) => f.id === S.design.baseFile) || sortedFiles(S)[0] || null;
}
/** How long the designed run may go on: what was typed, else as long as the seed run. */
function designTEnd(S) {
  const f = designSeedFile(S);
  const last = f && f.table.nrows ? f.table.data.time[f.table.nrows - 1] : NaN;
  return Number.isFinite(last) && last > 0 ? sig6(last) : 600;
}
/** Reactor volume: what was typed, else the volume the seed run's re-additions were made into. */
function designVolume(S) {
  const f = designSeedFile(S);
  const a = f && S.additions.find((x) => x.fileId === f.id);
  const first = a && a.events && a.events[0] && (Array.isArray(a.events[0]) ? a.events[0][0] : a.events[0]);
  const v = first ? Number(String(first.rct_volume_ml)) : NaN;
  return Number.isFinite(v) && v > 0 ? sig6(v) : 10;
}

/** Which species the run may propose measuring. */
function designMeasure(S, species) {
  const d = S.design;
  if (d.measure) return d.measure.filter((s) => species.includes(s));
  const want = toMatchOf(S).filter((s) => species.includes(s));
  return want.length ? want : species.slice(0, 1);
}

/** Up to a handful of measurement sets for the run to choose between. */
function measureChoices(S, measure) {
  if (S.design.measureMode === "fixed" || measure.length < 2) return [measure];
  const out = [measure, ...measure.map((s) => [s])];
  if (measure.length > 2) for (let i = 0; i < measure.length; i++) out.push(measure.filter((_, j) => j !== i));
  return out.slice(0, 10);
}

/** Everything the worker needs, plus whatever stops the run from being meaningful. */
function buildDesignSpec(S) {
  const d = S.design;
  const mechs = designMechs(S);
  const problems = [], bad = [];
  const files = trainingFiles(S), reAdds = reAddsOf(S), toMatch = toMatchOf(S);
  for (const m of mechs) {
    try {
      const prob = E.buildProblem(m, files, reAdds, toMatch);
      problems.push({ name: m.name, problem: prob, params: bestParams(prob, S.fits[m.name]), nk: m.k_to_fit.length, train: prob });
    } catch (e) { bad.push(`${m.name}: ${e.message}`); }
  }
  const species = designSpecies(S, mechs);
  const common = designCommon(S, mechs);
  const y0raw = designY0(S, species);
  const y0 = {}; for (const [s, v] of Object.entries(y0raw)) { const x = num(v); if (Number.isFinite(x)) y0[s] = x; }
  const measure = designMeasure(S, common);
  const vary = d.vary || {};
  const knobs = [];
  for (const s of species) {
    const v = vary[s];
    if (!v || !v.on) continue;
    const lo = num(v.lo), hi = num(v.hi);
    if (!(lo >= 0) || !(hi > lo)) { bad.push(`${s}: give a range with the high value above the low one`); continue; }
    knobs.push({ kind: "conc", species: s, lo, hi, log: v.log !== false && lo > 0 });
  }
  const tLo = num(d.tEndLo, designTEnd(S)), tHi = num(d.tEndHi);
  const tEnd = Number.isFinite(tHi) && tHi > tLo ? tHi : tLo;
  if (Number.isFinite(tHi) && tHi > tLo) knobs.push({ kind: "tEnd", lo: tLo, hi: tHi });
  if (!Number.isFinite(tEnd) || tEnd <= 0) bad.push("set how long the run may go on (the end of the time course)");
  const adds = [];
  (d.adds || []).forEach((a, i) => {
    const aLo = num(a.tLo), aHi = num(a.tHi, aLo);
    if (!(aLo > 0)) { bad.push(`addition ${i + 1}: give the time it happens`); return; }
    const sp = (a.species || []).filter((x) => x.name && Number.isFinite(num(x.lo)));
    if (!sp.length) { bad.push(`addition ${i + 1}: give a species and how much of it`); return; }
    adds.push({ t: aLo, volMl: num(a.volMl, 0), species: sp.map((x) => ({ name: x.name, mmol: num(x.lo) })) });
    const k = adds.length - 1;
    if (Number.isFinite(aHi) && aHi > aLo) knobs.push({ kind: "addTime", add: k, lo: aLo, hi: aHi });
    sp.forEach((x) => { const hi = num(x.hi); if (Number.isFinite(hi) && hi > num(x.lo)) knobs.push({ kind: "addAmount", add: k, species: x.name, lo: num(x.lo), hi, log: num(x.lo) > 0 }); });
  });
  if (problems.length < 2) bad.unshift("two fitted mechanisms are needed - fit at least two on the Model tab, and leave two switched on here");
  if (!measure.length) bad.push("choose at least one species that can be measured");
  const template = { y0, volumeMl: num(d.volumeMl, designVolume(S)), adds, tEnd, measured: measure };
  const spec = {
    mechs: problems.map((p) => ({ name: p.name, problem: p.problem, params: p.params, nk: p.nk, train: d.anchor ? p.train : null })),
    trainProblems: problems.map((p) => p.train),
    template, knobs, manual: (d.manual || []).map((c) => ({ ...c, measured: c.measured || measure })),
    measured: measure, measureChoices: measureChoices(S, measure),
    noise: { rel: Math.max(0, num(d.noisePct, 2)) / 100 },
    nCandidates: Math.max(1, Math.round(num(d.nCandidates, 150))),
    nRobust: Math.max(1, Math.round(num(d.nRobust, 24))),
    nVerify: Math.max(0, Math.round(num(d.nVerify, 2))),
    nDraws: Math.max(0, Math.round(num(d.nDraws, 12))),
    maxExperiments: Math.min(8, Math.max(1, d.nExp || 3)),
    nPoints: Math.max(2, Math.round(num(d.nPoints, 12))),
    timePlacement: d.placement, rank: d.rank, anchor: d.anchor !== false,
    allowRepeat: d.allowRepeat !== false, seed: Math.round(num(d.seed, 1)) || 1,
  };
  return { spec, mechs: problems, species, common, measure, knobs, bad, ready: !bad.length };
}

let designWorker = null, designJob = 0;
const designWaiting = new Map();
function designInWorker(spec, onProgress) {
  if (designWorker === null) {
    try {
      designWorker = new Worker(new URL("./design-worker.js", import.meta.url), { type: "module" });
      designWorker.onmessage = (e) => {
        const cb = designWaiting.get(e.data.id);
        if (!cb) return;
        if (e.data.progress) { cb.onProgress(e.data.progress); return; }
        designWaiting.delete(e.data.id);
        if (e.data.error) cb.reject(new Error(e.data.error)); else cb.resolve(e.data.result);
      };
      designWorker.onerror = (e) => { for (const cb of designWaiting.values()) cb.reject(e); designWaiting.clear(); designWorker = false; };
    } catch { designWorker = false; }
  }
  if (!designWorker) return Promise.reject(new Error("no worker"));
  const id = ++designJob;
  return new Promise((resolve, reject) => { designWaiting.set(id, { resolve, reject, onProgress }); designWorker.postMessage({ id, spec }); });
}
function cancelDesign() {
  if (!designWorker || !designWaiting.size) return;
  designWorker.terminate(); designWorker = null; designWaiting.clear();
}

/** The design run: started by hand, since it is far too slow to follow every keystroke. */
function useDesign(S) {
  const [state, setState] = useState({ res: null, busy: false, error: null, progress: null, at: 0 });
  const run = useCallback(() => {
    const built = buildDesignSpec(S);
    if (!built.ready) { setState((st) => ({ ...st, error: built.bad[0] })); return; }
    setState({ res: null, busy: true, error: null, progress: { phase: "screen", done: 0, total: built.spec.nCandidates }, at: Date.now() });
    const t0 = performance.now();
    const onProgress = (p) => setState((st) => (st.busy ? { ...st, progress: p } : st));
    const done = (res) => setState({ res: { ...res, ms: Math.round(performance.now() - t0) }, busy: false, error: null, progress: null, at: Date.now() });
    const fail = (e) => setState({ res: null, busy: false, error: e.message || String(e), progress: null, at: Date.now() });
    designInWorker(built.spec, onProgress).then(done).catch((e) => {
      if (e && e.message === "no worker") {
        // no worker in this browser: run on the page, after it has had a chance to draw
        setTimeout(() => { try { done(D.runDesign(built.spec, onProgress)); } catch (err) { fail(err); } }, 30);
      } else fail(e);
    });
  }, [S]);
  return { ...state, run, stop: () => { cancelDesign(); setState((st) => ({ ...st, busy: false, progress: null })); } };
}

// A negative dBIC means the rival fits the truth's own data at least as well and wins on having
// fewer constants, so there is nothing to resolve - never report that as "best".
const evidenceOf = (d) => (!Number.isFinite(d) ? "—" : d <= 0 ? "not resolved: the rival fits as well" : E.bicEvidence(d));
const dbicPill = (d) => (!Number.isFinite(d) ? "" : d >= 10 ? "good" : d >= 6 ? "" : "warn");

function DesignMechPanel({ S, act }) {
  const d = S.design;
  const fitted = designFitted(S);
  const on = designMechs(S);
  return html`<section class="panel">
    <div class="panel-h"><h2>Mechanisms to tell apart</h2><span class="hint">${plural(on.length, "mechanism")} on</span></div>
    <div class="panel-b">
      ${fitted.length < 2
        ? html`<p class="hint">Fit at least two mechanisms on the Model tab first - this tab works from their fitted constants.</p>`
        : html`<div class="chips">${fitted.map((m) => html`<${Chip} key=${m.name} label=${m.name} on=${!d.mechOff.includes(m.name)}
            onToggle=${() => act.setDesign({ mechOff: d.mechOff.includes(m.name) ? d.mechOff.filter((x) => x !== m.name) : [...d.mechOff, m.name] })} />`)}</div>`}
      ${on.length > 2 && html`<p class="hint">Every pair has to be separated, so the run reports the weakest pair.</p>`}
    </div>
  </section>`;
}

function DesignConditionPanel({ S, act, built }) {
  const d = S.design;
  const species = built.species;
  const y0 = designY0(S, species);
  const vary = d.vary || {};
  const setY0 = (s, v) => act.setDesign({ y0: { ...y0, [s]: v } });
  const setVary = (s, patch) => act.setDesign({ vary: { ...vary, [s]: { on: false, lo: "", hi: "", log: true, ...vary[s], ...patch } } });
  return html`<section class="panel">
    <div class="panel-h"><h2>Conditions</h2><span class="hint">what the next run starts from, and what may be varied</span></div>
    <div class="panel-b">
      <div class="row">
        <label class="field" style=${{ flex: "1 1 180px" }}><span>Seed the loading from</span>
          <select class="input" value=${d.baseFile || (sortedFiles(S)[0] || {}).id || ""} onChange=${(e) => act.setDesign({ baseFile: e.target.value, y0: null })}>
            ${sortedFiles(S).map((f) => html`<option key=${f.id} value=${f.id}>${f.name}</option>`)}
          </select></label>
        <label class="field" style=${{ width: "110px" }}><span>Volume (mL)</span>
          <input class="input mono" inputmode="decimal" placeholder=${String(designVolume(S))} value=${d.volumeMl} onInput=${(e) => act.setDesign({ volumeMl: e.target.value })} /></label>
      </div>
      <div class="tablewrap"><table class="roles">
        <thead><tr><th>Species</th><th>Start</th><th class="cbh">Vary</th><th>Low</th><th>High</th><th class="cbh">log</th></tr></thead>
        <tbody>${species.map((s) => { const v = vary[s] || {}; const only = mechsWith(built.mechs, s); return html`<tr key=${s}>
          <td class="mono">${s}${!only.length
            ? html`<span class="hint" style=${{ color: "var(--warn)" }} title="No selected mechanism has a reaction with this species, so charging it changes nothing. Add it to a mechanism on the Model tab."> · in no mechanism</span>`
            : only.length < built.mechs.length
            ? html`<span class="hint" title=${`a spectator to the other mechanisms: ${built.mechs.filter((m) => !only.includes(m.name)).map((m) => m.name).join(", ")}`}> · ${only.join(", ")} only</span>` : ""}
            ${(d.extra || []).includes(s) && html`<button class="btn ghost small" style=${{ padding: "0 4px", minHeight: "18px" }} aria-label=${"Remove " + s} onClick=${() => act.setDesign({ extra: d.extra.filter((x) => x !== s) })}>✕</button>`}</td>
          <td><input class="input mono small-input" inputmode="decimal" value=${y0[s] ?? "0"} onInput=${(e) => setY0(s, e.target.value)} aria-label=${"Start " + s} /></td>
          <td><input type="checkbox" checked=${!!v.on} onChange=${() => setVary(s, { on: !v.on, lo: v.lo || y0[s], hi: v.hi || String(sig6(num(y0[s], 1) * 4 || 1)) })} aria-label=${"Vary " + s} /></td>
          <td><input class="input mono small-input" inputmode="decimal" disabled=${!v.on} value=${v.lo || ""} onInput=${(e) => setVary(s, { lo: e.target.value })} aria-label=${"Low " + s} /></td>
          <td><input class="input mono small-input" inputmode="decimal" disabled=${!v.on} value=${v.hi || ""} onInput=${(e) => setVary(s, { hi: e.target.value })} aria-label=${"High " + s} /></td>
          <td><input type="checkbox" disabled=${!v.on} checked=${v.log !== false} onChange=${() => setVary(s, { log: v.log === false })} aria-label=${"Log " + s} /></td>
        </tr>`; })}</tbody>
      </table></div>
      <div class="row">
        <label class="field" style=${{ width: "120px" }}><span>Run until</span>
          <input class="input mono" inputmode="decimal" placeholder=${String(designTEnd(S))} value=${d.tEndLo} onInput=${(e) => act.setDesign({ tEndLo: e.target.value })} aria-label="Shortest run" /></label>
        <label class="field" style=${{ width: "120px" }}><span>…or up to</span>
          <input class="input mono" inputmode="decimal" placeholder="same" value=${d.tEndHi} onInput=${(e) => act.setDesign({ tEndHi: e.target.value })} aria-label="Longest run" /></label>
        <span class="hint" style=${{ flex: "1 1 120px" }}>in the time units of your data; leave the second box empty for a fixed length</span>
      </div>
      <div class="row">
        <label class="field" style=${{ flex: "1 1 160px" }}><span>Charge another species</span>
          <input class="input mono" placeholder="e.g. L" value=${d.newSpecies || ""}
            onInput=${(e) => act.setDesign({ newSpecies: e.target.value })}
            onKeyDown=${(e) => { if (e.key === "Enter") { e.preventDefault(); const n = String(d.newSpecies || "").trim(); if (n && !built.species.includes(n)) act.setDesign({ extra: [...(d.extra || []), n], newSpecies: "" }); } }} /></label>
        <button class="btn small" disabled=${!String(d.newSpecies || "").trim() || built.species.includes(String(d.newSpecies || "").trim())}
          onClick=${() => { const n = String(d.newSpecies || "").trim(); act.setDesign({ extra: [...(d.extra || []), n], newSpecies: "" }); }}>Add</button>
      </div>
      <p class="hint">Anything any selected mechanism contains is listed already, as are the columns of your loaded runs. Add a name here for a species that is in neither — free ligand, an additive — then write it into a mechanism on the Model tab so it has somewhere to act.</p>
    </div>
  </section>`;
}

function DesignAddsPanel({ S, act, built }) {
  const d = S.design;
  const adds = d.adds || [];
  const species = built.species;
  const set = (i, patch) => act.setDesign({ adds: adds.map((a, j) => (j === i ? { ...a, ...patch } : a)) });
  const setSp = (i, k, patch) => set(i, { species: adds[i].species.map((x, j) => (j === k ? { ...x, ...patch } : x)) });
  return html`<section class="panel">
    <div class="panel-h"><h2>Re-additions</h2><span class="hint">optional; a range of times or amounts is searched</span></div>
    <div class="panel-b">
      ${!adds.length && html`<p class="hint">Adding a species part-way changes its concentration without changing how far the reaction has gone, which is often what separates two mechanisms. Add one to let the run place it.</p>`}
      ${adds.map((a, i) => html`<div key=${i} class="row" style=${{ alignItems: "flex-end", borderTop: i ? "1px solid var(--rule)" : "none", paddingTop: i ? "10px" : "0" }}>
        <label class="field" style=${{ width: "86px" }}><span>At time</span><input class="input mono" inputmode="decimal" value=${a.tLo || ""} onInput=${(e) => set(i, { tLo: e.target.value })} /></label>
        <label class="field" style=${{ width: "86px" }}><span>…to</span><input class="input mono" inputmode="decimal" placeholder="same" value=${a.tHi || ""} onInput=${(e) => set(i, { tHi: e.target.value })} /></label>
        <label class="field" style=${{ width: "80px" }}><span>Vol (mL)</span><input class="input mono" inputmode="decimal" value=${a.volMl ?? "0"} onInput=${(e) => set(i, { volMl: e.target.value })} /></label>
        <button class="btn ghost small" onClick=${() => act.setDesign({ adds: adds.filter((_, j) => j !== i) })} aria-label=${"Remove addition " + (i + 1)}>✕</button>
        <div style=${{ flexBasis: "100%" }}></div>
        ${(a.species || []).map((x, k) => html`<div key=${k} class="row" style=${{ alignItems: "flex-end", gap: "6px" }}>
          <label class="field" style=${{ width: "92px" }}><span>Species</span>
            <select class="input" value=${x.name} onChange=${(e) => setSp(i, k, { name: e.target.value })}>${species.map((s) => html`<option key=${s} value=${s}>${s}</option>`)}</select></label>
          <label class="field" style=${{ width: "80px" }}><span>mmol</span><input class="input mono" inputmode="decimal" value=${x.lo || ""} onInput=${(e) => setSp(i, k, { lo: e.target.value })} /></label>
          <label class="field" style=${{ width: "80px" }}><span>…to</span><input class="input mono" inputmode="decimal" placeholder="same" value=${x.hi || ""} onInput=${(e) => setSp(i, k, { hi: e.target.value })} /></label>
          ${a.species.length > 1 && html`<button class="btn ghost small" onClick=${() => set(i, { species: a.species.filter((_, j) => j !== k) })} aria-label="Remove species">✕</button>`}
        </div>`)}
        <button class="btn small ghost" onClick=${() => set(i, { species: [...(a.species || []), { name: species[0], lo: "", hi: "" }] })}>+ species</button>
      </div>`)}
      <div><button class="btn small" onClick=${() => act.setDesign({ adds: [...adds, { tLo: "", tHi: "", volMl: "0", species: [{ name: species[0], lo: "", hi: "" }] }] })}>Add a re-addition</button></div>
    </div>
  </section>`;
}

function DesignMeasurePanel({ S, act, built }) {
  const d = S.design;
  const measure = built.measure;
  return html`<section class="panel">
    <div class="panel-h"><h2>Measurement</h2><span class="hint">what you can follow, and how noisy it is</span></div>
    <div class="panel-b">
      <div class="chips">${built.common.map((s) => html`<${Chip} key=${s} label=${s} on=${measure.includes(s)}
        onToggle=${() => act.setDesign({ measure: measure.includes(s) ? measure.filter((x) => x !== s) : [...measure, s] })} />`)}</div>
      <div class="row">
        <label class="field" style=${{ width: "120px" }}><span>Noise (%)</span>
          <input class="input mono" inputmode="decimal" value=${d.noisePct} onInput=${(e) => act.setDesign({ noisePct: e.target.value })} /></label>
        <label class="field" style=${{ width: "110px" }}><span>Time points</span>
          <input class="input mono" inputmode="numeric" value=${d.nPoints} onInput=${(e) => act.setDesign({ nPoints: e.target.value })} /></label>
        <label class="field" style=${{ flex: "1 1 150px" }}><span>Sampling times</span>
          <select class="input" value=${d.placement} onChange=${(e) => act.setDesign({ placement: e.target.value })}>
            <option value="optimized">placed where the curves differ</option>
            <option value="even">evenly spaced</option>
          </select></label>
      </div>
      <label class="row" style=${{ gap: "6px" }}><input type="checkbox" checked=${d.measureMode === "best"} onChange=${() => act.setDesign({ measureMode: d.measureMode === "best" ? "fixed" : "best" })} />
        <span class="hint">let the run also try smaller sets of these species, to show which are worth following</span></label>
      <p class="hint">Noise is a percentage of the largest value each species reaches, so the separation below is in units of the measurement error.</p>
      ${built.species.length > built.common.length && html`<p class="hint">Only species every selected mechanism has can be followed, since the others have nothing to predict for them. ${built.species.filter((s) => !built.common.includes(s)).join(", ")} can still be charged into the reactor on the Conditions panel.</p>`}
    </div>
  </section>`;
}

function DesignRunPanel({ S, act, built, DG }) {
  const d = S.design;
  const p = DG.progress;
  const phaseText = { screen: "trying conditions", draws: "drawing constants that still fit", robust: "checking against those constants", verify: "refitting the rival mechanisms" };
  return html`<section class="panel">
    <div class="panel-h"><h2>Search</h2>${DG.res && html`<span class="pill">${DG.res.screened} tried · ${(DG.res.ms / 1000).toFixed(1)} s</span>`}</div>
    <div class="panel-b">
      <label class="field"><span>Follow-up experiments to design: ${d.nExp}</span>
        <input type="range" min="1" max="8" step="1" value=${d.nExp} onInput=${(e) => act.setDesign({ nExp: Number(e.target.value) })} /></label>
      <div class="row">
        <label class="field" style=${{ width: "110px" }}><span>Conditions tried</span><input class="input mono" inputmode="numeric" value=${d.nCandidates} onInput=${(e) => act.setDesign({ nCandidates: e.target.value })} /></label>
        <label class="field" style=${{ width: "110px" }}><span>Constant draws</span><input class="input mono" inputmode="numeric" value=${d.nDraws} onInput=${(e) => act.setDesign({ nDraws: e.target.value })} /></label>
        <label class="field" style=${{ width: "110px" }}><span>Sets refitted</span><input class="input mono" inputmode="numeric" value=${d.nVerify} onInput=${(e) => act.setDesign({ nVerify: e.target.value })} /></label>
        <label class="field" style=${{ width: "90px" }}><span>Seed</span><input class="input mono" inputmode="numeric" value=${d.seed} onInput=${(e) => act.setDesign({ seed: e.target.value })} /></label>
      </div>
      <div class="row">
        <label class="row" style=${{ gap: "6px" }}><input type="checkbox" checked=${d.rank === "robust"} onChange=${() => act.setDesign({ rank: d.rank === "robust" ? "point" : "robust" })} /><span class="hint">rank by the worst case over the drawn constants</span></label>
        <label class="row" style=${{ gap: "6px" }}><input type="checkbox" checked=${d.allowRepeat !== false} onChange=${() => act.setDesign({ allowRepeat: d.allowRepeat === false })} /><span class="hint">allow the same conditions twice</span></label>
      </div>
      ${built.bad.length ? html`<ul class="hint" style=${{ margin: 0, paddingLeft: "18px" }}>${built.bad.slice(0, 4).map((b, i) => html`<li key=${i}>${b}</li>`)}</ul>` : null}
      ${DG.busy
        ? html`<div class="field">
            <div class="bar"><i style=${{ width: `${p ? Math.round((100 * p.done) / Math.max(1, p.total)) : 0}%` }}></i></div>
            <span class="hint">${p ? `${phaseText[p.phase] || p.phase} · ${p.done}/${p.total}` : "starting"}</span>
            <button class="btn small" onClick=${DG.stop}>Stop</button>
          </div>`
        : html`<button class="btn primary big" disabled=${!built.ready} onClick=${DG.run}>Design ${plural(d.nExp, "experiment")}</button>`}
      ${DG.error && html`<p class="hint" style=${{ color: "var(--bad)" }}>${DG.error}</p>`}
    </div>
  </section>`;
}

/** How far the mechanisms are apart, as a number the Results tab's BIC scale can read. */
function DesignSummaryPanel({ S, act, DG }) {
  const res = DG.res;
  if (!res) {
    return html`<section class="panel"><div class="plot-empty"><div>
      <p>Set the conditions you could run on the left, then press <b>Design experiments</b>.</p>
      <p class="hint">The run simulates every fitted mechanism under each candidate condition, lets the rival mechanisms refit their own constants, and reports what separation survives.</p>
    </div></div></section>`;
  }
  const sel = Math.min(S.design.setSize ?? res.sets.length, res.sets.length) - 1;
  const set = res.sets[Math.max(0, sel)];
  const ver = res.verify.find((v) => v.size === (set && set.size));
  return html`<section class="panel">
    <div class="panel-h"><h2>What these experiments would settle</h2>
      ${ver ? html`<span class=${"pill " + dbicPill(ver.worstDBic)}>weakest pair ΔBIC ${fmt(ver.worstDBic, 3)} · ${evidenceOf(ver.worstDBic)}</span>`
        : html`<span class="pill warn">not refitted</span>`}</div>
    <div class="panel-b">
      <div class="tablewrap"><table>
        <thead><tr><th>Experiments</th><th class="n">Separation (screen)</th><th class="n">ΔBIC after refitting</th><th>Evidence</th><th></th></tr></thead>
        <tbody>${res.sets.map((s) => {
          const v = res.verify.find((x) => x.size === s.size);
          const on = s.size === (set && set.size);
          return html`<tr key=${s.size} style=${{ background: on ? "var(--accent-soft)" : "" }}>
            <td>${s.size}</td>
            <td class="n">${fmt(s.worst, 4)}</td>
            <td class="n">${v ? fmt(v.worstDBic, 4) : "—"}</td>
            <td>${v ? evidenceOf(v.worstDBic) : html`<span class="hint">raise “sets refitted”</span>`}</td>
            <td><button class="btn ghost small" onClick=${() => act.setDesign({ setSize: s.size, sel: 0 })}>show</button></td>
          </tr>`;
        })}</tbody>
      </table></div>
      <p class="hint">The screen column is the separation in units of measurement noise, with each rival allowed to shift its constants to first order; it adds up over experiments. The ΔBIC column is the honest version: each mechanism in turn is taken as true, every rival is refitted to the data it would produce <i>together with</i> the runs already done, and the two are compared exactly as the Results tab would. Kass &amp; Raftery call above 10 very strong.</p>
      ${ver && ver.byPair.length > 1 && html`<div class="tablewrap"><table>
        <thead><tr><th>Pair</th><th class="n">ΔBIC</th><th>Evidence</th></tr></thead>
        <tbody>${ver.byPair.map((bp, i) => html`<tr key=${i}><td>${bp.names.join(" vs ")}</td><td class="n">${fmt(bp.dBic, 4)}</td><td>${evidenceOf(bp.dBic)}</td></tr>`)}</tbody>
      </table></div>`}
      ${ver && html`<details><summary class="hint">Which mechanism could be mistaken for which</summary>
        <div class="tablewrap" style=${{ marginTop: "8px" }}><table>
          <thead><tr><th>If this is true</th><th>…this rival</th><th class="n">misfit it cannot shed</th><th class="n">ΔBIC</th></tr></thead>
          <tbody>${ver.rows.filter((r) => r.ok).map((r, i) => html`<tr key=${i}>
            <td>${r.truth}</td><td>${r.rival}</td><td class="n">${fmt(r.lambda, 4)}</td><td class="n">${fmt(r.dBic, 4)}</td></tr>`)}</tbody>
        </table></div>
        <p class="hint">A rival that drops to nearly zero misfit can reproduce the other mechanism's data, and only loses on the number of constants. That is what happens when one mechanism contains the other.</p>
      </details>`}
      ${res.haveDraws
        ? html`<p class="hint">Constants drawn from the region the data already collected cannot rule out: ${res.draws.filter(Boolean).map((d) => `${d.mech} ${d.accepted}/${d.tried}`).join(", ")}.</p>`
        : html`<p class="hint">Ranked at the fitted constants only - set “constant draws” above zero to allow for their uncertainty.</p>`}
    </div>
  </section>`;
}

/** The designed runs themselves, and the curves they are predicted to give. */
function DesignPlanPanel({ S, act, DG, built, tick }) {
  const res = DG.res;
  if (!res) return null;
  const sel = Math.min(S.design.setSize ?? res.sets.length, res.sets.length) - 1;
  const set = res.sets[Math.max(0, sel)];
  if (!set) return null;
  const i = Math.min(S.design.sel || 0, set.conds.length - 1);
  const cond = set.conds[i];
  const t = tokens();
  const color = speciesColors(S, t);
  const dash = ["solid", "dash", "dot", "dashdot", "longdash", "longdashdot", "solid", "dash"];

  // dense curves for the picture, markers at the sampling times the design asks for
  const traces = [];
  const dense = { ...cond, times: D.evenTimes(cond.tEnd || Math.max(...cond.times), 160) };
  built.mechs.forEach((m, mi) => {
    let runs;
    try { runs = D.simulateConditions(m.problem, m.params, [dense, cond]); } catch { return; }
    const [curve, pts] = runs;
    if (curve.failed) return;
    for (const s of cond.measured) {
      traces.push({ x: curve.time, y: curve[s], type: "scatter", mode: "lines", name: `${m.name} · ${s}`,
        line: { color: color(s), width: 2, dash: dash[mi % dash.length] }, hovertemplate: `${m.name} ${s}: %{y:.4g}<extra></extra>` });
      if (!pts.failed && mi === 0) {
        traces.push({ x: pts.time, y: pts[s], type: "scatter", mode: "markers", name: `sample ${s}`,
          marker: { color: color(s), size: 7, symbol: "circle-open", line: { width: 2 } }, showlegend: false,
          hovertemplate: `sample t=%{x:.4g}<extra></extra>` });
      }
    }
  });
  const shapes = (cond.adds || []).map((a) => ({ type: "line", x0: a.t, x1: a.t, yref: "paper", y0: 0, y1: 1, line: { color: t.muted, width: 1, dash: "dot" } }));
  const layout = {
    margin: { l: 56, r: 12, t: 10, b: 44 }, height: 330, shapes,
    xaxis: { title: { text: "time" }, gridcolor: t.grid, zeroline: false },
    yaxis: { title: { text: "concentration" }, gridcolor: t.grid, zeroline: false },
    legend: { orientation: "h", y: -0.22 }, paper_bgcolor: "rgba(0,0,0,0)", plot_bgcolor: "rgba(0,0,0,0)", font: { color: t.ink },
  };
  const cand = res.candidates.find((c) => c.label === cond.label);
  return html`<section class="panel">
    <div class="panel-h"><h2>The ${plural(set.conds.length, "experiment")} to run</h2>
      <div class="chips">${set.conds.map((c, k) => html`<button key=${k} class=${"btn small" + (k === i ? " on" : "")} onClick=${() => act.setDesign({ sel: k })}>${k + 1}</button>`)}</div>
      ${set.conds.filter((c) => c.label === cond.label).length > 1 && html`<span class="pill warn">repeat of the same conditions</span>`}</div>
    <div class="panel-b">
      <div class="row">
        <div class="tablewrap" style=${{ flex: "1 1 260px" }}><table>
          <tbody>
            <tr><td>Starting concentrations</td><td class="mono">${Object.entries(cond.y0).filter(([, v]) => Number(v) > 0).map(([s, v]) => `${s} ${fmt(v, 4)}`).join(", ")}</td></tr>
            ${(cond.adds || []).length ? html`<tr><td>Re-additions</td><td class="mono">${cond.adds.map((a) => `${a.species.map((x) => `${fmt(x.mmol, 3)} mmol ${x.name}`).join(" + ")} in ${fmt(a.volMl, 3)} mL at t = ${fmt(a.t, 4)}`).join("; ")}</td></tr>` : null}
            <tr><td>Measure</td><td class="mono">${cond.measured.join(", ")}</td></tr>
            <tr><td>Sampling times</td><td class="mono">${cond.times.map((x) => fmt(x, 4)).join(", ")}</td></tr>
          </tbody>
        </table></div>
      </div>
      <${Plot} traces=${traces} layout=${layout} label=${`Predicted curves of each mechanism under designed experiment ${i + 1}`} />
      <p class="hint">Dashed and solid lines are the mechanisms; circles mark the sampling times the design asks for${(cond.adds || []).length ? "; dotted verticals are the re-additions" : ""}. Where the lines run together, that stretch of the run tells you nothing.</p>
      ${cand && cand.bySpecies && html`<details><summary class="hint">What each species on its own would be worth here</summary>
        <div class="tablewrap" style=${{ marginTop: "8px" }}><table>
          <thead><tr><th>Measure only…</th><th class="n">separation of the weakest pair</th></tr></thead>
          <tbody>${Object.entries(cand.bySpecies).sort((a, b) => b[1] - a[1]).map(([s, v]) => html`<tr key=${s}><td class="mono">${s}</td><td class="n">${fmt(v, 4)}</td></tr>`)}</tbody>
        </table></div>
        <p class="hint">Includes species you may not be able to follow; it is there to show what would be gained if you could.</p>
      </details>`}
    </div>
  </section>`;
}

function DesignHandoffPanel({ S, act, DG, built }) {
  const res = DG.res;
  if (!res) return null;
  const sel = Math.min(S.design.setSize ?? res.sets.length, res.sets.length) - 1;
  const set = res.sets[Math.max(0, sel)];
  if (!set) return null;
  const species = built.species;
  const cols = (c) => [...new Set([...c.measured, ...species.filter((s) => Number(c.y0[s]) > 0)])];
  const addToData = () => {
    let files = S.files, additions = S.additions;
    if (S.example) { toastSafe(act, "The example session is replaced by your own files when you add one."); }
    const added = [];
    set.conds.forEach((c, k) => {
      let name = `design_${k + 1}.csv`;
      let n = 1;
      while (files.some((f) => f.name === name)) name = `design_${k + 1}_${++n}.csv`;
      const table = E.parseCsv(D.templateCsv(c, cols(c)), name);
      const id = uid();
      files = [...files, { id, name, table, deleted: [] }];
      const ev = D.additionsJson(c);
      if (ev.length) additions = [...additions, { fileId: id, events: ev }];
      added.push(name);
    });
    act.set({ files, additions, example: false });
    act.toast(`Added ${added.join(", ")} to the Data tab - fill in the measured columns after the run.`, "good");
  };
  return html`<section class="panel">
    <div class="panel-h"><h2>Take it to the bench</h2><span class="hint">and back again</span></div>
    <div class="panel-b">
      <p class="hint">Each designed run becomes a time course with the sampling times and the loading already in it, plus its re-additions. Run the experiment, fill in the measured columns, refit on the Model tab, and come back here to design the next one.</p>
      <div class="row">
        <button class="btn primary" onClick=${addToData}>Add ${plural(set.conds.length, "run")} to the Data tab</button>
        <button class="btn" onClick=${() => set.conds.forEach((c, k) => act.save(`design_${k + 1}.csv`, D.templateCsv(c, cols(c))))}>Download the templates</button>
        <button class="btn" onClick=${() => act.save("design.json", JSON.stringify(set.conds.map((c) => ({ conditions: c, re_additions: D.additionsJson(c) })), null, 2))}>Download the plan</button>
      </div>
    </div>
  </section>`;
}

function DesignCandidatesPanel({ S, act, DG }) {
  const res = DG.res;
  if (!res) return null;
  const d = S.design;
  const rows = d.showAll ? res.candidates : res.candidates.slice(0, 8);
  return html`<section class="panel">
    <div class="panel-h"><h2>Conditions ranked</h2><span class="hint">${plural(res.candidates.length, "candidate")} scored of ${res.screened} tried</span></div>
    <div class="panel-b">
      <div class="tablewrap"><table class="orders">
        <thead><tr><th>Conditions</th><th>Measure</th><th class="n">Screen</th><th class="n">Worst case</th><th class="n">Before the rival refits</th></tr></thead>
        <tbody>${rows.map((c, i) => html`<tr key=${i}>
          <td class="mono">${Object.entries(c.cond.y0).filter(([, v]) => Number(v) > 0).map(([s, v]) => `${s} ${fmt(v, 3)}`).join(" · ")}${c.cond.adds && c.cond.adds.length ? ` · +${c.cond.adds.map((a) => a.species.map((x) => x.name).join("/")).join(",")} @ ${c.cond.adds.map((a) => fmt(a.t, 3)).join(",")}` : ""} · to ${fmt(c.cond.tEnd, 3)}</td>
          <td class="mono">${c.measured.join("+")}</td>
          <td class="n">${fmt(c.worst, 4)}</td>
          <td class="n">${c.robust ? fmt(c.worstRobust, 4) : "—"}</td>
          <td class="n">${fmt(Math.min(...c.raw), 4)}</td>
        </tr>`)}</tbody>
      </table></div>
      ${res.candidates.length > 8 && html`<div><button class="btn small ghost" onClick=${() => act.setDesign({ showAll: !d.showAll })}>${d.showAll ? "Show fewer" : `Show all ${res.candidates.length}`}</button></div>`}
      <p class="hint">The last column is how far apart the curves look before the rival mechanism is allowed to adjust its constants. Where it is large and the screen column is small, the difference is one the rival can absorb - a condition that looks promising on a plot and settles nothing.</p>
    </div>
  </section>`;
}

const toastSafe = (act, msg) => { try { act.toast(msg); } catch { /* no toast here */ } };

function DesignTab({ S, act, tick, DG }) {
  if (!designFitted(S).length) {
    return html`<section class="panel"><div class="plot-empty"><div>
      <p>Fit at least two mechanisms on the Model tab first.</p>
      <p class="hint">This tab starts from fitted constants: it asks which experiment would next tell those mechanisms apart.</p>
      <button class="btn primary" onClick=${() => act.tab("model")}>Go to the Model tab</button>
    </div></div></section>`;
  }
  const built = buildDesignSpec(S);
  return html`<div class="bench orders">
    <div class="col">
      <${DesignMechPanel} S=${S} act=${act} />
      <${DesignConditionPanel} S=${S} act=${act} built=${built} />
      <${DesignAddsPanel} S=${S} act=${act} built=${built} />
      <${DesignMeasurePanel} S=${S} act=${act} built=${built} />
      <${DesignRunPanel} S=${S} act=${act} built=${built} DG=${DG} />
    </div>
    <div class="col">
      <${DesignSummaryPanel} S=${S} act=${act} DG=${DG} />
      <${DesignPlanPanel} S=${S} act=${act} DG=${DG} built=${built} tick=${tick} />
      <${DesignHandoffPanel} S=${S} act=${act} DG=${DG} built=${built} />
      <${DesignCandidatesPanel} S=${S} act=${act} DG=${DG} />
    </div>
  </div>`;
}

// ---------------------------------------------------------------- app

function App() {
  const [S, setSState] = useState(null);
  const Sref = useRef(null);
  const setS = (next) => { Sref.current = next; setSState(next); };
  const [tab, setTab] = useState(() => { const h = location.hash.slice(1); return TABS.includes(h) ? h : "data"; });
  const [run, setRun] = useState(null);
  const [toasts, setToasts] = useState([]);
  const [modal, setModal] = useState(null);
  const [staged, setStaged] = useState(null);
  const runRef = useRef(null);
  const tick = useThemeTick();
  const sessionIn = useRef(null);

  const toast = useCallback((text, kind = "") => {
    const id = Math.random();
    setToasts((t) => [...t, { id, text, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === "bad" ? 7000 : 3500);
  }, []);

  // boot: restore the last session from this browser, else open the example
  useEffect(() => {
    (async () => {
      const saved = await IDB.get("session");
      if (saved) { try { setS(deserialize(saved)); return; } catch (e) { console.warn("could not restore session", e); } }
      setS(exampleSession());
    })();
    const onHash = () => { const h = location.hash.slice(1); if (TABS.includes(h)) setTab(h); };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  useEffect(() => {
    if (!S) return;
    const t = setTimeout(() => IDB.set("session", serialize(S)), 800);
    return () => clearTimeout(t);
  }, [S]);

  const R = useResults(S);
  const OR = useOrders(S, tab === "orders");
  const DG = useDesign(S);

  if (!S) return html`<div class="plot-empty">Loading…</div>`;

  const cur = () => Sref.current;
  const up = (fn) => { const next = { ...cur() }; fn(next); setS(next); };
  const goTab = (t) => { setTab(t); try { history.replaceState(null, "", "#" + t); } catch { location.hash = t; } };

  const act = {
    toast, tab: goTab,
    set: (patch) => up((n) => Object.assign(n, patch)),
    setEditor: (patch) => up((n) => { n.editor = { ...n.editor, ...patch }; }),
    setResults: (patch) => up((n) => { n.results = { ...n.results, ...patch }; }),
    setOrders: (patch) => up((n) => { n.orders = { ...n.orders, ...patch }; }),
    setDesign: (patch) => up((n) => { n.design = { ...n.design, ...patch }; }),
    confirm: (text, yes, onYes) => setModal({ kind: "confirm", text, yes, onYes }),
    save: (name, data) => saveFile(name, data, toast),
    async addFiles(list) {
      for (const file of list) {
        const ext = (file.name.split(".").pop() || "").toLowerCase();
        try {
          if (ext === "zip") { await act.loadSession(file); continue; }
          if (ext === "cdxml" || ext === "cdx") { toast(`${file.name}: ChemDraw files can't be read here yet. Type the reactions instead.`, "bad"); continue; }
          const text = await readText(file);
          if (ext === "json") { act.handleJson(text, file.name); continue; }
          if (ext !== "csv" && ext !== "txt") { toast(`${file.name}: use .csv or .txt time courses, .json or a session .zip.`, "bad"); continue; }
          const table = E.parseCsv(text, file.name, { timeAlias: true });
          const cols = table.columns.filter((c) => !isEventCol(c));
          const data = {}; cols.forEach((c) => { data[c] = table.data[c]; });
          const clean = { columns: cols, nrows: table.nrows, data };
          let prev = cur();
          if (prev.example) prev = { ...newSession(), settings: prev.settings }; // the first own file replaces the example
          if (prev.files.some((f) => f.name === file.name)) { toast(`${file.name} is already loaded.`, "bad"); continue; }
          if (prev.files.length) {
            const ref = prev.files[0].table.columns;
            const same = ref.length === cols.length && cols.every((c) => ref.includes(c));
            if (!same) { toast(`${file.name} was not added: its columns (${cols.join(", ")}) differ from the loaded files (${ref.join(", ")}).`, "bad"); continue; }
          }
          const f = { id: uid(), name: file.name, table: clean, deleted: [] };
          setS({ ...prev, example: false, files: [...prev.files, f], selectedFile: prev.selectedFile || f.id, results: { ...prev.results, file: prev.results.file || f.id } });
          if (table.warnings.length) toast(`${file.name}: some cells are not numbers and were left empty (${table.warnings[0]}).`, "bad");
          else toast(`Loaded ${file.name}${table.renamedTime ? ` (“${table.renamedTime}” is the time column)` : ""}`);
        } catch (e) { toast(`${file.name}: ${e.message}`, "bad"); }
      }
    },
    handleJson(text, name) {
      let o;
      try { o = E.parsePyJson(text); } catch (e) { toast(`${name} is not valid JSON (${e.message}).`, "bad"); return; }
      if (o && !Array.isArray(o) && (o.m_steps || o.m_steps_user)) {
        const plain = JSON.parse(JSON.stringify(o));
        let m;
        try { m = E.completeMechanism(plain); } catch (e) { toast(`${name}: ${e.message}`, "bad"); return; }
        const rows = m.m_steps.map((r, i) => ({ rct: r, k: m.k_dict[`k${i + 1}`] ?? "", kN: m.k_dict[`kN${i + 1}`] ?? "" }));
        while (rows.length < 5) rows.push({ rct: "", k: "", kN: "" });
        up((n) => { n.editor = { name: m.name, rows }; });
        act.putMechanism(m);
        return;
      }
      if (Array.isArray(o)) {
        const S = cur();
        if (!S.files.length) { toast("Load the time course first, then add its re-additions.", "bad"); return; }
        try { E.prepareReAdditions(o, 0); } catch (e) { toast(`${name}: ${e.message}`, "bad"); return; }
        setStaged({ name, events: o });
        setModal({ kind: "additions", fileId: S.selectedFile || S.files[0].id });
        return;
      }
      toast(`${name} is neither a model.json nor a list of re-additions.`, "bad");
    },
    removeFile: (id) => up((n) => {
      n.files = n.files.filter((f) => f.id !== id);
      n.additions = n.additions.filter((a) => a.fileId !== id);
      n.trainOff = n.trainOff.filter((x) => x !== id);
      n.orders = { ...n.orders, each: n.orders.each && n.orders.each.filter((x) => x !== id), pool: n.orders.pool && n.orders.pool.filter((x) => x !== id) };
      if (n.selectedFile === id) n.selectedFile = n.files[0]?.id || null;
      if (n.results.file === id) n.results = { ...n.results, file: n.files[0]?.id || null };
    }),
    openAdditions: (fileId) => setModal({ kind: "additions", fileId }),
    clearStaged: () => setStaged(null),
    addEvents: (fileId, events) => up((n) => {
      const ex = n.additions.find((a) => a.fileId === fileId);
      n.additions = ex ? n.additions.map((a) => (a.fileId === fileId ? { ...a, events: [...a.events, ...events] } : a)) : [...n.additions, { fileId, events: [...events] }];
      toast(`Added ${plural(events.length, "addition event")}`);
    }),
    removeEvent: (fileId, i) => up((n) => {
      n.additions = n.additions.map((a) => (a.fileId === fileId ? { ...a, events: a.events.filter((_, j) => j !== i) } : a)).filter((a) => a.events.length);
    }),
    deletePoint: (fileId, col, row) => up((n) => {
      n.files = n.files.map((f) => {
        if (f.id !== fileId) return f;
        const c = Float64Array.from(f.table.data[col]);
        const value = c[row]; c[row] = NaN;
        return { ...f, table: { ...f.table, data: { ...f.table.data, [col]: c } }, deleted: [...f.deleted, { col, row, value }] };
      });
    }),
    undoDelete: (fileId) => up((n) => {
      n.files = n.files.map((f) => {
        if (f.id !== fileId || !f.deleted.length) return f;
        const d = f.deleted[f.deleted.length - 1];
        const c = Float64Array.from(f.table.data[d.col]); c[d.row] = d.value;
        return { ...f, table: { ...f.table, data: { ...f.table.data, [d.col]: c } }, deleted: f.deleted.slice(0, -1) };
      });
    }),
    addMechanism() {
      const S = cur();
      const name = S.editor.name.trim();
      if (!name) { toast("Give the mechanism a name first.", "bad"); document.getElementById("mech-name")?.focus(); return; }
      if (/[\\/:*?"<>|]/.test(name)) { toast('Mechanism names can\'t contain \\ / : * ? " < > |', "bad"); return; }
      const rows = S.editor.rows.filter((r) => r.rct.trim());
      const badRx = rows.find((r) => !E.parseReaction(r.rct).ok);
      if (badRx) { toast(`“${badRx.rct}” is not a reaction: ${E.parseReaction(badRx.rct).error}.`, "bad"); return; }
      for (const r of rows) for (const key of ["k", "kN"]) if (r[key].trim() && !E.normalizeK(r[key]).ok) { toast(`${key} of “${r.rct}” must be a number (or $number to fix it).`, "bad"); return; }
      let m;
      try { m = E.makeMechanism(name, rows); } catch (e) { toast(e.message, "bad"); return; }
      act.putMechanism(m);
    },
    putMechanism(m) {
      const exists = cur().mechanisms.some((x) => x.name === m.name);
      up((n) => {
        n.mechanisms = [...n.mechanisms.filter((x) => x.name !== m.name), m];
        if (n.fits[m.name]) { n.fits = { ...n.fits }; delete n.fits[m.name]; }
        n.example = false;
      });
      toast(exists ? `Replaced mechanism “${m.name}”` : `Added mechanism “${m.name}” (${plural(m.k_to_fit.length, "constant")} to fit)`);
    },
    editMechanism(name) {
      const m = cur().mechanisms.find((x) => x.name === name);
      if (!m) return;
      const rows = m.m_steps.map((r, i) => ({ rct: r, k: m.k_dict[`k${i + 1}`] === "0" ? "" : m.k_dict[`k${i + 1}`] ?? "", kN: m.k_dict[`kN${i + 1}`] === "0" ? "" : m.k_dict[`kN${i + 1}`] ?? "" }));
      while (rows.length < 5) rows.push({ rct: "", k: "", kN: "" });
      up((n) => { n.editor = { name: m.name, rows }; });
      goTab("data");
      setTimeout(() => document.getElementById("rct0")?.focus(), 50);
    },
    deleteMechanism: (name) => up((n) => {
      n.mechanisms = n.mechanisms.filter((m) => m.name !== name);
      n.fits = { ...n.fits }; delete n.fits[name];
    }),
    showJson: (m) => setModal({ kind: "json", m }),
    async runFits() {
      const S = cur();
      const { s, errs } = parseSettings(S.settings);
      if (errs.length) { toast(errs[0], "bad"); return; }
      const files = trainingFiles(S);
      if (!files.length) { toast("Pick at least one training file.", "bad"); return; }
      const toMatch = toMatchOf(S);
      if (!toMatch.length) { toast("Pick at least one species for COPASI to fit.", "bad"); return; }
      const ras = reAddsOf(S);
      const mechs = sortedMechs(S);
      const jobs = [], meta = {};
      const baseSeed = s.seed ?? Math.floor(Math.random() * 2 ** 31);
      const warnings = new Set();
      const method = s.method;
      mechs.forEach((m, mi) => {
        const prob = E.buildProblem(m, files.map((f) => ({ name: f.name, table: f.table })), ras, toMatch);
        const nRes = E.countResiduals(prob);
        prob.warnings.forEach((w) => warnings.add(w));
        const missing = toMatch.filter((x) => !prob.species.includes(x));
        if (missing.length) warnings.add(`“${m.name}” has no ${missing.join(", ")}; those columns are left out of its fit`);
        if (!prob.fit.length) { warnings.add(`“${m.name}” has no constants to fit (all fixed with $)`); }
        const nv = prob.fit.length;
        const runs = s.copies * s.peNumber;
        meta[m.name] = { runs, runsDone: 0, best: Infinity, partial: {}, rows: [], keys: prob.fit, evals: 0, started: performance.now(), done: false, fingerprint: fingerprint(S, m) };
        for (let r = 0; r < runs; r++) {
          const seed = (baseSeed + r * 7919 + mi * 104729) >>> 0;
          jobs.push({
            id: `${m.name}\u0000${r}`, mech: m.name, problem: prob, problemKey: `${m.name}:${baseSeed}`, solver: { rtol: 1e-6, atol: 1e-12, maxSteps: 100000 },
            methodId: method.id, method: method.copasi, params: s.params, nResiduals: nRes,
            lower: Array(nv).fill(s.lower), upper: Array(nv).fill(s.upper), start: Array(nv).fill(s.startValue), randomizeStart: s.randomizeStart,
            seed, startSeed: (seed ^ 0x5bd1e995) >>> 0,
            ga: { generations: s.params["Number of Generations"], population: s.params["Population Size"], lower: Array(nv).fill(s.lower), upper: Array(nv).fill(s.upper), mutationVariance: s.params["Mutation Variance"], randomizeStart: s.randomizeStart, startValues: Array(nv).fill(s.startValue), stopAfterStalled: s.params["Stop after # Stalled Generations"] },
          });
        }
      });
      warnings.forEach((w) => toast(w[0].toUpperCase() + w.slice(1) + ".", "bad"));
      const state = { started: Date.now(), mechs: meta, threads: 0 };
      setRun({ ...state });
      const refresh = () => setRun((r) => (r ? { ...state, mechs: { ...state.mechs } } : r));
      let lastRefresh = 0;
      const throttled = () => { const now = Date.now(); if (now - lastRefresh > 200) { lastRefresh = now; refresh(); } };
      const finishMech = (name) => {
        const mm = meta[name];
        mm.done = true;
        const rows = mm.rows.sort((a, b) => a.RSS - b.RSS);
        const fit = { rows, keys: mm.keys, settings: { method: method.id, params: s.params, copies: s.copies, peNumber: s.peNumber, lower: s.lower, upper: s.upper, startValue: s.startValue, randomizeStart: s.randomizeStart, seed: baseSeed }, toMatch, fileNames: files.map((f) => f.name), evals: mm.evals, seconds: (performance.now() - mm.started) / 1000, finishedAt: new Date().toISOString(), fingerprint: mm.fingerprint };
        if (!rows.length) { toast(`No usable result for “${name}”: every simulation failed.`, "bad"); return; }
        const prev = cur();
        setS({ ...prev, example: false, fits: { ...prev.fits, [name]: fit }, results: { ...prev.results, model: prev.results.model && prev.fits[prev.results.model] ? prev.results.model : name } });
      };
      const handle = runJobs(jobs, {
        onStart: (threads) => { state.threads = threads; refresh(); },
        onProgress: (id, frac, best) => {
          const [name] = id.split("\u0000");
          const mm = meta[name];
          if (frac !== null && frac !== undefined && Number.isFinite(frac)) mm.partial[id] = Math.min(1, Math.max(0, frac));
          if (best < mm.best) mm.best = best;
          throttled();
        },
        onDone: (id, history, evals) => {
          const [name] = id.split("\u0000");
          const mm = meta[name];
          delete mm.partial[id];
          mm.runsDone++; mm.evals += evals;
          for (const h of history) {
            if (!Number.isFinite(h.objective)) continue;
            mm.rows.push({ k: Object.fromEntries(mm.keys.map((k, i) => [k, sig6(h.values[i])])), RSS: sig6(h.objective) });
            if (h.objective < mm.best) mm.best = h.objective;
          }
          if (mm.runsDone === mm.runs) finishMech(name);
          throttled();
        },
        onError: (id, message) => { toast(`A run failed: ${message}`, "bad"); const [name] = id.split("\u0000"); meta[name].runs--; if (meta[name].runsDone >= meta[name].runs && !meta[name].done) finishMech(name); },
      });
      runRef.current = handle;
      handle.finished.then((info) => {
        state.threads = info.threads || 0;
        runRef.current = null;
        setRun(null);
        if (info.mode === "cancelled" || handle.wasCancelled) return;
        const secs = (Date.now() - state.started) / 1000;
        toast(`Fitted ${plural(mechs.length, "mechanism")} in ${duration(secs)}${info.mode === "page" ? " (without background workers)" : ""}.`);
      });
    },
    cancelRun() {
      if (runRef.current) { runRef.current.wasCancelled = true; runRef.current.cancel(); }
      runRef.current = null;
      setRun(null);
      toast("Fitting cancelled. Mechanisms that had finished keep their results.");
    },
    async loadSession(file) {
      try {
        const next = await loadSessionZip(file);
        setS(next);
        goTab(Object.keys(next.fits).length ? "results" : "data");
        toast(`Opened ${file.name}: ${plural(next.files.length, "time course")}, ${plural(next.mechanisms.length, "mechanism")}`);
      } catch (e) { toast(`${file.name}: ${e.message}`, "bad"); }
    },
    async saveSession() {
      try {
        const S = cur();
        let info = R ? { curves: R.curves, errors: Object.keys(R.errors).length ? R.errors : null, ftests: R.ftests, modelSelection: modelSelectionJson(R.bic) } : null;
        const ord = S.files.length ? (OR && !OR.busy ? OR.shown : computeOrders(S)) : null;
        if (ord && ord.sets.some((d) => d.res)) info = { curves: {}, ...info, orderRegression: orderResultsCsv(ord), rateIntervals: orderIntervalsCsv(ord) };
        const { blob, name } = await buildSessionZip(S, info);
        await saveFile(name, blob, toast);
      } catch (e) { toast(`Could not build the session zip: ${e.message}`, "bad"); }
    },
    async saveOptimizerSource() {
      try { // copasi-wasm-src.txt bundles the files as "@@@FILE <path>" sections; hand them over as a zip
        const text = await (await fetch(new URL("./copasi-wasm-src.txt", import.meta.url))).text();
        const zip = new JSZip();
        for (const part of text.split(/^@@@FILE /m).slice(1)) {
          const nl = part.indexOf("\n");
          zip.file(`copasi-wasm/${part.slice(0, nl)}`, part.slice(nl + 1));
        }
        await saveFile("copasi-wasm-src.zip", await zip.generateAsync({ type: "blob", compression: "DEFLATE" }), toast);
      } catch (e) { toast(`Could not build the source archive: ${e.message}`, "bad"); }
    },
    newSession() {
      if (run) act.cancelRun();
      setS(newSession());
      goTab("data");
    },
  };

  const exampleBanner = S.example && html`<div class="banner" role="status">
    <span><b>Example session.</b> Simulated time courses (exp1 with two re-additions, exp2 without) and two mechanisms, already fitted, so you can look around. Your own files replace it.</span>
    <span class="spacer"></span>
    <button class="btn small" onClick=${() => act.newSession()}>Start empty</button>
  </div>`;

  return html`
    <header class="top"><div class="top-in">
      <div class="brand"><h1>RE-ADD Modeler</h1><span class="sub">kinetic fits with re-additions</span></div>
      <nav class="tabs" role="tablist" aria-label="Steps">
        ${[["data", "Data", 1], ["model", "Model", 2], ["results", "Results", 3], ["orders", "Orders", 4], ["design", "Design", 5]].map(([id, label, n]) => html`<button role="tab" class="tab" aria-selected=${tab === id} onClick=${() => goTab(id)} title=${id === "orders" ? "Reaction orders from the rates, no mechanism needed" : id === "design" ? "Design the follow-up experiment that would tell the fitted mechanisms apart" : ""}><span class="step">${n}</span>${label}</button>`)}
      </nav>
      <span class="spacer"></span>
      <div class="session-actions">
        <button class="btn ghost small" onClick=${() => act.confirm("Start an empty session? The current one is replaced (save it first if you need it).", "Start empty", act.newSession)}>New</button>
        <button class="btn small" onClick=${() => sessionIn.current.click()}>Open session</button>
        <button class="btn small" onClick=${act.saveSession} disabled=${!S.files.length && !S.mechanisms.length}>Save session</button>
        <button class="btn ghost small" onClick=${() => act.confirm("Replace the current session with the example?", "Open example", () => { setS(exampleSession()); goTab("results"); })}>Example</button>
        <input type="file" accept=".zip" hidden ref=${sessionIn} onChange=${(e) => { if (e.target.files[0]) act.loadSession(e.target.files[0]); e.target.value = ""; }} />
      </div>
    </div></header>
    <main>
      ${exampleBanner}
      ${tab === "data" && html`<div class="bench wide-left">
        <div class="col"><${FilesPanel} S=${S} act=${act} /><${ReactionEditor} S=${S} act=${act} /></div>
        <div class="col"><${DataPlot} S=${S} act=${act} tick=${tick} /></div>
      </div>`}
      ${tab === "model" && html`<div class="bench model">
        <div class="col"><${MechanismsPanel} S=${S} act=${act} run=${run} /></div>
        <div class="col"><${FitPanel} S=${S} act=${act} run=${run} /></div>
      </div>`}
      ${tab === "results" && html`<${ResultsTab} S=${S} act=${act} tick=${tick} R=${R} />`}
      ${tab === "orders" && html`<${OrdersTab} S=${S} act=${act} tick=${tick} OR=${OR} />`}
      ${tab === "design" && html`<${DesignTab} S=${S} act=${act} tick=${tick} DG=${DG} />`}
      <footer class="small muted" style=${{ marginTop: "24px", display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
        <span>Web version of the <a href="https://gitlab.com/heingroup/re_add_modeler">RE-ADD Modeler</a> desktop app by Finn Bork (MIT license). The optimization methods are COPASI 4.48's own source code (Artistic License 2.0; Praxis routines LGPL), compiled to run in your browser; the model is simulated by this page. Your files never leave your computer.</span>
        <a class="btn ghost small" href=${SOURCE_URL}>Source code on GitHub</a>
        <button class="btn ghost small" onClick=${act.saveOptimizerSource}>Download the optimizer source</button>
      </footer>
    </main>
    ${modal && modal.kind === "confirm" && html`<${Confirm} text=${modal.text} yes=${modal.yes} onYes=${modal.onYes} onClose=${() => setModal(null)} />`}
    ${modal && modal.kind === "additions" && html`<${AdditionsModal} S=${S} act=${act} fileId=${modal.fileId} staged=${staged} onClose=${() => { setModal(null); setStaged(null); }} />`}
    ${modal && modal.kind === "json" && html`<${Modal} title=${`model.json · ${modal.m.name}`} onClose=${() => setModal(null)}>
      <pre class="sb">${E.stringifyPy(modal.m)}</pre>
      <div class="row"><button class="btn" onClick=${() => act.save("model.json", E.stringifyPy(modal.m))}>Download model.json</button>
      <button class="btn" onClick=${() => act.save("sb_string.txt", E.buildSbString(modal.m, reAddsOf(S)))}>Download sb_string.txt</button></div>
    <//>`}
    <div class="toasts" aria-live="polite">${toasts.map((t) => html`<div class=${"toast " + t.kind} key=${t.id}>${t.text}</div>`)}</div>
  `;
}

render(html`<${App} />`, document.getElementById("app"));
