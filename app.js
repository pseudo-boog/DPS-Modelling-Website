// RE-ADD Modeler (web) - user interface. Mirrors the desktop GUI's Data, Model and Results tabs.
import * as E from "./engine.js";
import * as O from "./orders.js";
import * as D from "./design.js";
import * as W from "./sweep.js";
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

// ---------------------------------------------------------------- Design tab (compare conditions)
//
// Simulate every fitted mechanism under a set of starting conditions you type in, and look at how
// their predictions differ. Plain batch runs: no re-additions, no search, no statistics.

const DESIGN_DEFAULTS = {
  mechOff: [], conds: null, extra: [], newSpecies: "", paste: "", showPaste: false,
  tEnd: "", nPoints: "25", placement: "even", show: null, stack: false,
  mode: "sweep", sweep: null,
};

const num = (v, dflt = NaN) => { const t = String(v ?? "").trim(); if (!t) return dflt; const x = Number(t); return Number.isFinite(x) ? x : dflt; };
const designMechs = (S) => sortedMechs(S).filter((m) => S.fits[m.name] && S.fits[m.name].rows.length && !S.design.mechOff.includes(m.name));
const designFitted = (S) => sortedMechs(S).filter((m) => S.fits[m.name] && S.fits[m.name].rows.length);

/**
 * Species you can charge: everything the selected mechanisms contain, every column of the loaded
 * runs, and anything you name yourself. A species no mechanism contains can still be charged - it
 * simply does nothing until some reaction acts on it, which the table says.
 */
function designSpecies(S, mechs) {
  const seen = [];
  const add = (sp) => { if (sp && !seen.includes(sp)) seen.push(sp); };
  for (const m of mechs) for (const sp of speciesOrder(m)) add(sp);
  for (const f of S.files) for (const c of f.table.columns) if (c !== "time" && !isEventCol(c)) add(c);
  for (const sp of S.design.extra || []) add(sp);
  return seen;
}
/** Which of the selected mechanisms contain a species (entries carry their built problem). */
const mechsWith = (entries, sp) => entries.filter((m) => m.problem && m.problem.species.includes(sp)).map((m) => m.name);
const designSeedFile = (S) => S.files.find((f) => f.id === S.design.baseFile) || sortedFiles(S)[0] || null;
/** How long to run, unless typed over: as long as the run already done. */
function designTEnd(S) {
  const f = designSeedFile(S);
  const last = f && f.table.nrows ? f.table.data.time[f.table.nrows - 1] : NaN;
  return Number.isFinite(last) && last > 0 ? sig6(last) : 100;
}

/** The conditions table, seeded with the loading of the run already done. */
function designConds(S, species) {
  if (S.design.conds) return S.design.conds;
  const f = designSeedFile(S);
  const y0 = {};
  for (const s of species) {
    const v = f && f.table.columns.includes(s) ? f.table.data[s][0] : undefined;
    y0[s] = v === undefined || Number.isNaN(v) ? "" : String(sig6(v));
  }
  return [{ name: "1", y0 }];
}

/**
 * Read starting conditions out of pasted text: every `{...}` block becomes one condition, so a
 * block of Python dicts can be pasted straight in.
 */
function parseConditionText(text) {
  const out = [];
  for (const m of String(text || "").matchAll(/\{[^{}]*\}/g)) {
    const body = m[0].replace(/'/g, '"').replace(/,(\s*\})/g, "$1").replace(/(\w[\w+\-*\s]*)\s*:/g, (x, k) => `"${k.trim()}":`).replace(/""/g, '"');
    let obj = null;
    try { obj = JSON.parse(body); } catch { continue; }
    const y0 = {};
    for (const [k, v] of Object.entries(obj)) {
      const name = String(k).trim();
      if (name && Number.isFinite(Number(v))) y0[name] = String(v);
    }
    if (Object.keys(y0).length) out.push(y0);
  }
  return out;
}

/** The sampling times: evenly spaced, or placed where the mechanisms disagree most. */
function designTimes(S, runsByMech, tEnd, nPoints, placement) {
  if (placement !== "spread" || runsByMech.length < 2) return D.evenTimes(tEnd, nPoints);
  const measured = Object.keys(runsByMech[0]).filter((k) => k !== "time" && k !== "failed");
  const sigma = D.sigmaVector(measured, [runsByMech], { rel: 0.02 });
  const idx = D.optimizeTimeIndices(runsByMech, measured, sigma, nPoints, { keepEnd: true });
  return idx.map((i) => runsByMech[0].time[i]);
}

/** Everything the tab needs: the mechanisms built, the conditions, and each prediction. */
function buildDesign(S) {
  const d = S.design;
  const mechList = designMechs(S);
  const files = trainingFiles(S), reAdds = reAddsOf(S), toMatch = toMatchOf(S);
  const mechs = [], bad = [];
  for (const m of mechList) {
    try {
      const problem = E.buildProblem(m, files, reAdds, toMatch);
      mechs.push({ name: m.name, problem, params: bestParams(problem, S.fits[m.name]) });
    } catch (e) { bad.push(`${m.name}: ${e.message}`); }
  }
  const species = designSpecies(S, mechList);
  const conds = designConds(S, species);
  const tEnd = num(d.tEnd, designTEnd(S));
  const nPoints = Math.max(2, Math.round(num(d.nPoints, 25)));
  const shown = (d.show || toMatch.filter((s) => species.includes(s)) || []).filter((s) => species.includes(s));
  const show = shown.length ? shown : species.slice(0, 1);

  // one dense pass per condition for the curves, then the sampling times, then the samples
  const dense = Math.max(200, nPoints * 6);
  const results = conds.map((c) => {
    const y0 = {};
    for (const [s, v] of Object.entries(c.y0 || {})) { const x = num(v); if (Number.isFinite(x)) y0[s] = x; }
    const base = { y0, volumeMl: 1, adds: [], tEnd, measured: show };
    const curves = {}, samples = {};
    let failed = [];
    for (const m of mechs) {
      try {
        const r = D.simulateConditions(m.problem, m.params, [{ ...base, times: D.evenTimes(tEnd, dense) }])[0];
        if (r.failed) { failed.push(m.name); continue; }
        curves[m.name] = r;
      } catch { failed.push(m.name); }
    }
    const list = Object.values(curves);
    const times = list.length ? designTimes(S, list, tEnd, nPoints, d.placement) : D.evenTimes(tEnd, nPoints);
    for (const m of mechs) {
      if (!curves[m.name]) continue;
      try { samples[m.name] = D.simulateConditions(m.problem, m.params, [{ ...base, times }])[0]; } catch { /* skip */ }
    }
    return { cond: c, y0, curves, samples, times, failed };
  });
  if (mechs.length < 1) bad.unshift("fit at least one mechanism on the Model tab");
  return { mechs, species, conds, results, show, tEnd, nPoints, bad };
}

function DesignMechPanel({ S, act }) {
  const d = S.design;
  const fitted = designFitted(S);
  return html`<section class="panel">
    <div class="panel-h"><h2>Mechanisms</h2><span class="hint">simulated with their fitted constants</span></div>
    <div class="panel-b">
      <div class="chips">${fitted.map((m) => html`<${Chip} key=${m.name} label=${m.name} on=${!d.mechOff.includes(m.name)}
        onToggle=${() => act.setDesign({ mechOff: d.mechOff.includes(m.name) ? d.mechOff.filter((x) => x !== m.name) : [...d.mechOff, m.name] })} />`)}</div>
    </div>
  </section>`;
}

/** The conditions table: one row per experiment, one column per species. */
function DesignCondPanel({ S, act, built }) {
  const d = S.design;
  const { species, conds } = built;
  const set = (list) => act.setDesign({ conds: list });
  const edit = (fn) => act.updDesign((dd) => ({ conds: fn(dd.conds || conds) }));
  const setCell = (i, s, v) => edit((list) => list.map((c, j) => (j === i ? { ...c, y0: { ...c.y0, [s]: v } } : c)));
  const blank = () => Object.fromEntries(species.map((s) => [s, ""]));
  const addRow = () => set([...conds, { name: String(conds.length + 1), y0: { ...(conds[conds.length - 1] || {}).y0 || blank() } }]);
  const applyPaste = () => {
    const got = parseConditionText(d.paste);
    if (!got.length) { act.toast("No conditions found - each one needs to look like {\"A\": 0.5, \"cat\": 0.005}.", "bad"); return; }
    const named = [...new Set(got.flatMap((g) => Object.keys(g)))].filter((s) => !species.includes(s));
    set(got.map((y0, i) => ({ name: String(i + 1), y0: { ...blank(), ...y0 } })));
    act.setDesign({ paste: "", showPaste: false, extra: [...(d.extra || []), ...named] });
    act.toast(`Read ${plural(got.length, "condition")}${named.length ? `, adding ${named.join(", ")}` : ""}.`, "good");
  };
  return html`<section class="panel">
    <div class="panel-h"><h2>Conditions</h2><span class="hint">${plural(conds.length, "experiment")}, starting concentrations</span></div>
    <div class="panel-b">
      <div class="tablewrap"><table class="roles">
        <thead><tr><th>Run</th>${species.map((s) => {
          const only = mechsWith(built.mechs, s);
          return html`<th key=${s} class="mono" title=${!only.length ? "No selected mechanism uses this species, so charging it changes nothing until one does." : only.length < built.mechs.length ? `only in ${only.join(", ")}` : ""}>
            ${s}${!only.length ? html`<span class="hint" style=${{ color: "var(--warn)" }}>*</span>` : only.length < built.mechs.length ? html`<span class="hint">†</span>` : ""}
            ${(d.extra || []).includes(s) && html`<button class="btn ghost small" style=${{ padding: "0 3px", minHeight: "16px" }} aria-label=${"Remove " + s}
              onClick=${() => act.setDesign({ extra: d.extra.filter((x) => x !== s) })}>✕</button>`}</th>`;
        })}<th></th></tr></thead>
        <tbody>${conds.map((c, i) => html`<tr key=${i}>
          <td><input class="input small-input" style=${{ width: "52px" }} value=${c.name} aria-label=${"Name of run " + (i + 1)}
            onInput=${(e) => edit((list) => list.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} /></td>
          ${species.map((s) => html`<td key=${s}><input class="input mono small-input" inputmode="decimal" value=${c.y0[s] ?? ""}
            aria-label=${`${s} in run ${i + 1}`} onInput=${(e) => setCell(i, s, e.target.value)} /></td>`)}
          <td>${conds.length > 1 && html`<button class="btn ghost small" aria-label=${"Remove run " + (i + 1)} onClick=${() => set(conds.filter((_, j) => j !== i))}>✕</button>`}</td>
        </tr>`)}</tbody>
      </table></div>
      <div class="row">
        <button class="btn small" onClick=${addRow}>Add a run</button>
        <button class="btn small ghost" onClick=${() => act.setDesign({ showPaste: !d.showPaste })}>${d.showPaste ? "Close paste box" : "Paste conditions"}</button>
        <label class="field" style=${{ flex: "1 1 140px" }}><span>Charge another species</span>
          <input class="input mono" placeholder="e.g. L" value=${d.newSpecies || ""}
            onInput=${(e) => act.setDesign({ newSpecies: e.target.value })}
            onKeyDown=${(e) => { if (e.key === "Enter") { e.preventDefault(); const n = String(d.newSpecies || "").trim(); if (n && !species.includes(n)) act.setDesign({ extra: [...(d.extra || []), n], newSpecies: "" }); } }} /></label>
        <button class="btn small" disabled=${!String(d.newSpecies || "").trim() || species.includes(String(d.newSpecies || "").trim())}
          onClick=${() => act.setDesign({ extra: [...(d.extra || []), String(d.newSpecies).trim()], newSpecies: "" })}>Add</button>
      </div>
      ${d.showPaste && html`<div class="field">
        <textarea class="input mono" rows="5" placeholder=${'c_dict1 = {"E": 0.5, "A": 0.5, "cat": 0.005, "L": 0.0}\nc_dict2 = {"E": 0.5, "A": 0.75, "cat": 0.005, "L": 0.015}'}
          value=${d.paste} onInput=${(e) => act.setDesign({ paste: e.target.value })}></textarea>
        <div class="row"><button class="btn small primary" onClick=${applyPaste}>Read these conditions</button>
          <span class="hint">one run per { … } block; species it names that are new are added as columns</span></div>
      </div>`}
      ${built.species.some((s) => !mechsWith(built.mechs, s).length) && html`<p class="hint">* no selected mechanism uses this species, so charging it changes nothing until one does.</p>`}
      ${built.species.some((s) => { const n = mechsWith(built.mechs, s).length; return n && n < built.mechs.length; }) && html`<p class="hint">† only some mechanisms have this; to the rest it is a spectator, which is usually the point of charging it.</p>`}
    </div>
  </section>`;
}

function DesignTimePanel({ S, act, built }) {
  const d = S.design;
  return html`<section class="panel">
    <div class="panel-h"><h2>Time course</h2><span class="hint">the same for every run</span></div>
    <div class="panel-b">
      <div class="row">
        <label class="field" style=${{ width: "120px" }}><span>Run until</span>
          <input class="input mono" inputmode="decimal" placeholder=${String(designTEnd(S))} value=${d.tEnd}
            onInput=${(e) => act.setDesign({ tEnd: e.target.value })} aria-label="Run until" /></label>
        <label class="field" style=${{ width: "110px" }}><span>Samples</span>
          <input class="input mono" inputmode="numeric" value=${d.nPoints} onInput=${(e) => act.setDesign({ nPoints: e.target.value })} aria-label="Samples" /></label>
        <label class="field" style=${{ flex: "1 1 160px" }}><span>Sampling times</span>
          <select class="input" value=${d.placement} onChange=${(e) => act.setDesign({ placement: e.target.value })}>
            <option value="even">evenly spaced</option>
            <option value="spread">placed where the mechanisms differ</option>
          </select></label>
      </div>
      <div class="field"><span>Species to plot</span>
        <div class="chips">${built.species.filter((s) => built.mechs.some((m) => m.problem.species.includes(s))).map((s) => html`<${Chip} key=${s} label=${s} on=${built.show.includes(s)}
          onToggle=${() => act.setDesign({ show: built.show.includes(s) ? built.show.filter((x) => x !== s) : [...built.show, s] })} />`)}</div></div>
      <label class="row" style=${{ gap: "6px" }}><input type="checkbox" checked=${!!d.stack} onChange=${() => act.setDesign({ stack: !d.stack })} />
        <span class="hint">one chart per species, runs overlaid (instead of one chart per run)</span></label>
    </div>
  </section>`;
}

/** The curves themselves: every mechanism under every condition. */
function DesignPlotPanel({ S, act, built, tick }) {
  const t = tokens();
  const color = speciesColors(S, t);
  const dash = ["solid", "dash", "dot", "dashdot", "longdash", "longdashdot"];
  const { mechs, results, show } = built;
  if (!mechs.length) return null;
  const layoutFor = (title, ytitle) => ({
    margin: { l: 58, r: 14, t: 24, b: 42 }, height: 290,
    title: { text: title, font: { size: 12, color: t.ink }, x: 0, xanchor: "left" },
    xaxis: { title: { text: "time" }, gridcolor: t.grid, zeroline: false },
    yaxis: { title: { text: ytitle }, gridcolor: t.grid, zeroline: false },
    legend: { orientation: "h", y: -0.24 }, paper_bgcolor: "rgba(0,0,0,0)", plot_bgcolor: "rgba(0,0,0,0)", font: { color: t.ink },
  });

  const charts = [];
  if (!S.design.stack) {
    results.forEach((r, ci) => {
      const traces = [];
      mechs.forEach((m, mi) => {
        const c = r.curves[m.name];
        if (!c) return;
        for (const s of show) {
          if (!c[s]) continue;
          traces.push({ x: c.time, y: c[s], type: "scatter", mode: "lines", name: `${m.name} · ${s}`,
            line: { color: color(s), width: 2, dash: dash[mi % dash.length] },
            hovertemplate: `${m.name} ${s}: %{y:.4g}<extra></extra>` });
        }
        const sm = r.samples[m.name];
        if (sm && mi === 0) for (const s of show) {
          if (!sm[s]) continue;
          traces.push({ x: sm.time, y: sm[s], type: "scatter", mode: "markers", showlegend: false,
            marker: { color: color(s), size: 6, symbol: "circle-open", line: { width: 1.6 } },
            hovertemplate: `sample t=%{x:.4g}<extra></extra>` });
        }
      });
      const label = Object.entries(r.y0).filter(([, v]) => v > 0).map(([s, v]) => `${s} ${fmt(v, 3)}`).join(", ");
      charts.push(html`<div key=${ci}>
        <${Plot} traces=${traces} layout=${layoutFor(`Run ${r.cond.name}: ${label || "nothing charged"}`, "concentration")}
          label=${`Predicted curves for run ${r.cond.name}`} />
        ${r.failed.length ? html`<p class="hint" style=${{ color: "var(--bad)" }}>failed to simulate: ${r.failed.join(", ")}</p>` : null}
      </div>`);
    });
  } else {
    for (const s of show) {
      const traces = [];
      results.forEach((r, ci) => {
        mechs.forEach((m, mi) => {
          const c = r.curves[m.name];
          if (!c || !c[s]) return;
          traces.push({ x: c.time, y: c[s], type: "scatter", mode: "lines", name: `run ${r.cond.name} · ${m.name}`,
            line: { color: t.series[ci % t.series.length], width: 2, dash: dash[mi % dash.length] },
            hovertemplate: `run ${r.cond.name}, ${m.name}: %{y:.4g}<extra></extra>` });
        });
      });
      charts.push(html`<div key=${s}><${Plot} traces=${traces} layout=${layoutFor(`${s} across the runs`, `${s} (concentration)`)} label=${`${s} predicted across the runs`} /></div>`);
    }
  }
  return html`<section class="panel">
    <div class="panel-h"><h2>Predictions</h2>
      <span class="hint">${mechs.length > 1 ? "line style = mechanism, " : ""}colour = ${S.design.stack ? "run" : "species"}; circles are the sampling times</span></div>
    <div class="panel-b">${charts}</div>
  </section>`;
}

/** Where the mechanisms end up furthest apart, as plain numbers - no statistics. */
function DesignTablePanel({ S, act, built }) {
  const { mechs, results, show } = built;
  if (mechs.length < 1) return null;
  const rows = [];
  for (const r of results) {
    for (const s of show) {
      const vals = mechs.map((m) => (r.samples[m.name] && r.samples[m.name][s] ? r.samples[m.name][s][r.samples[m.name][s].length - 1] : NaN));
      const good = vals.filter(Number.isFinite);
      const spread = good.length > 1 ? Math.max(...good) - Math.min(...good) : NaN;
      rows.push({ run: r.cond.name, species: s, vals, spread, rel: good.length > 1 && Math.max(...good.map(Math.abs)) > 0 ? spread / Math.max(...good.map(Math.abs)) : NaN });
    }
  }
  const dl = () => {
    const head = ["run", ...Object.keys(results[0] ? results[0].y0 : {}), "time", ...mechs.flatMap((m) => show.map((s) => `${m.name}:${s}`))];
    const lines = [head.join(",")];
    for (const r of results) {
      const first = mechs.find((m) => r.samples[m.name]);
      if (!first) continue;
      const times = r.samples[first.name].time;
      times.forEach((tt, i) => {
        lines.push([r.cond.name, ...Object.keys(r.y0).map((s) => r.y0[s]), tt,
          ...mechs.flatMap((m) => show.map((s) => (r.samples[m.name] && r.samples[m.name][s] ? r.samples[m.name][s][i] : "")))].join(","));
      });
    }
    act.save("predictions.csv", lines.join("\n") + "\n");
  };
  return html`<section class="panel">
    <div class="panel-h"><h2>At the end of the run</h2><span class="hint">how far apart the mechanisms finish</span></div>
    <div class="panel-b">
      <div class="tablewrap"><table>
        <thead><tr><th>Run</th><th>Species</th>${mechs.map((m) => html`<th key=${m.name} class="n">${m.name}</th>`)}${mechs.length > 1 ? html`<th class="n">spread</th><th class="n">as %</th>` : null}</tr></thead>
        <tbody>${rows.map((r, i) => html`<tr key=${i}>
          <td>${r.run}</td><td class="mono">${r.species}</td>
          ${r.vals.map((v, k) => html`<td key=${k} class="n">${fmt(v, 4)}</td>`)}
          ${mechs.length > 1 ? html`<td class="n">${fmt(r.spread, 3)}</td><td class="n">${Number.isFinite(r.rel) ? (100 * r.rel).toFixed(1) + "%" : "—"}</td>` : null}
        </tr>`)}</tbody>
      </table></div>
      <div class="row">
        <button class="btn small" onClick=${dl}>Download the predictions</button>
        <button class="btn small" onClick=${() => {
          let files = S.files;
          const added = [];
          built.results.forEach((r) => {
            const cols = [...new Set([...built.show, ...Object.keys(r.y0).filter((s) => r.y0[s] > 0)])];
            let name = `run_${r.cond.name}.csv`, n = 1;
            while (files.some((f) => f.name === name)) name = `run_${r.cond.name}_${++n}.csv`;
            files = [...files, { id: uid(), name, table: E.parseCsv(D.templateCsv({ y0: r.y0, times: r.times, adds: [] }, cols), name), deleted: [] }];
            added.push(name);
          });
          act.set({ files, example: false });
          act.toast(`Added ${added.join(", ")} to the Data tab - fill in the measured columns after the run.`, "good");
        }}>Add blank runs to the Data tab</button>
      </div>
      <p class="hint">The blank runs carry the loading and the sampling times, ready to fill in once the experiment is done.</p>
    </div>
  </section>`;
}

// ---- grid sweep ---------------------------------------------------------------------------

const SWEEP_DEFAULTS = {
  axes: null, compare: null, nTime: "60", metric: "max", scaleMode: "pct", pair: "best",
  xi: 0, yi: 1, at: {}, sel: null, top: 10, showTop: 100, recipePct: 5,
};
/** Species every selected mechanism has: the gap can only be measured on these. */
const commonSpecies = (mechs) =>
  (mechs.length ? mechs[0].problem.species.filter((s) => mechs.every((m) => m.problem.species.includes(s))) : []);

/** The axes as the sweep engine wants them, plus what is held fixed. */
function buildSweepSpec(S, built) {
  const d = S.design, sw = { ...SWEEP_DEFAULTS, ...(d.sweep || {}) };
  const axesCfg = sw.axes || {};
  const first = built.conds[0] || { y0: {} };
  const axes = [], fixed = {}, bad = [];
  for (const s of built.species) {
    const a = axesCfg[s];
    if (a && a.on) {
      const values = W.axisValues(num(a.from, NaN), num(a.to, NaN), num(a.step, NaN));
      if (!values.length || !Number.isFinite(values[0])) { bad.push(`${s}: give a from, a to and a step`); continue; }
      if (values.length > 400) { bad.push(`${s}: ${values.length} values is too many for one species — use a bigger step`); continue; }
      axes.push({ species: s, values });
    } else {
      const v = num(first.y0[s], NaN);
      if (Number.isFinite(v) && v !== 0) fixed[s] = v;
      else if (Number.isFinite(v)) fixed[s] = 0;
    }
  }
  const common = commonSpecies(built.mechs);
  const compare = (sw.compare || built.show).filter((s) => common.includes(s));
  if (!axes.length) bad.push("tick at least one species to vary");
  if (!compare.length) bad.push("choose a species to measure the gap on (it must be in every mechanism)");
  const n = axes.length ? W.gridSize(axes) : 0;
  return { sw, axes, fixed, compare, common, n, bad,
    spec: { axes, fixed, compare, tEnd: built.tEnd, nTime: Math.max(4, Math.round(num(sw.nTime, 60))), volumeMl: 1 } };
}

let sweepWorker = null, sweepJob = 0;
const sweepWaiting = new Map();
function sweepInWorker(spec, mechs, onProgress) {
  if (sweepWorker === null) {
    try {
      sweepWorker = new Worker(new URL("./sweep-worker.js", import.meta.url), { type: "module" });
      sweepWorker.onmessage = (e) => {
        const cb = sweepWaiting.get(e.data.id);
        if (!cb) return;
        if (e.data.progress) { cb.onProgress(e.data.progress); return; }
        sweepWaiting.delete(e.data.id);
        if (e.data.error) cb.reject(new Error(e.data.error)); else cb.resolve(e.data.result);
      };
      sweepWorker.onerror = () => { for (const cb of sweepWaiting.values()) cb.reject(new Error("worker failed")); sweepWaiting.clear(); sweepWorker = false; };
    } catch { sweepWorker = false; }
  }
  if (!sweepWorker) return Promise.reject(new Error("no worker"));
  const id = ++sweepJob;
  // the problems carry only plain arrays, so they copy straight across
  const plain = mechs.map((m) => ({ name: m.name, problem: m.problem, params: Array.from(m.params) }));
  return new Promise((resolve, reject) => { sweepWaiting.set(id, { resolve, reject, onProgress }); sweepWorker.postMessage({ id, spec, mechs: plain }); });
}

function useSweep() {
  const [st, setSt] = useState({ res: null, busy: false, error: null, progress: null });
  const run = useCallback((spec, mechs) => {
    setSt({ res: null, busy: true, error: null, progress: { done: 0, total: 1 } });
    const onProgress = (p) => setSt((s) => (s.busy ? { ...s, progress: p } : s));
    sweepInWorker(spec, mechs, onProgress)
      .then((res) => setSt({ res, busy: false, error: null, progress: null }))
      .catch((e) => {
        if (e.message === "no worker") {
          setTimeout(() => {
            try { setSt({ res: W.runSweep(spec, mechs, onProgress), busy: false, error: null, progress: null }); }
            catch (err) { setSt({ res: null, busy: false, error: err.message, progress: null }); }
          }, 30);
        } else setSt({ res: null, busy: false, error: e.message, progress: null });
      });
  }, []);
  const stop = useCallback(() => {
    if (sweepWorker) { try { sweepWorker.postMessage({ cancel: true }); } catch { /* gone */ } }
    setSt((s) => ({ ...s, busy: false, progress: null }));
  }, []);
  return { ...st, run, stop };
}

function SweepSetupPanel({ S, act, built, SW }) {
  const d = S.design;
  const b = buildSweepSpec(S, built);
  const sw = b.sw;
  const setSw = (patch) => act.updDesign((dd) => ({ sweep: { ...SWEEP_DEFAULTS, ...(dd.sweep || {}), ...patch } }));
  const setAxis = (s, patch) => act.updDesign((dd) => {
    const cur = { ...SWEEP_DEFAULTS, ...(dd.sweep || {}) };
    const axes = { ...(cur.axes || {}) };
    axes[s] = { on: false, from: "", to: "", step: "", ...axes[s], ...patch };
    return { sweep: { ...cur, axes } };
  });
  const first = built.conds[0] || { y0: {} };
  const perPoint = SW.res && SW.res.ms ? SW.res.ms / Math.max(1, SW.res.done) : 1.2 * Math.max(1, built.mechs.length);
  const eta = b.n * perPoint;
  const etaText = eta < 1500 ? "under a second" : eta < 90000 ? `about ${Math.round(eta / 1000)} s` : `about ${Math.round(eta / 60000)} min`;
  return html`<section class="panel">
    <div class="panel-h"><h2>Sweep</h2>
      <span class=${"pill " + (b.n > 200000 ? "warn" : "")}>${b.n ? `${b.n.toLocaleString()} runs` : "no grid yet"}</span></div>
    <div class="panel-b">
      <div class="tablewrap"><table class="roles">
        <thead><tr><th>Species</th><th class="cbh">Vary</th><th>From</th><th>To</th><th>Step</th><th class="n">Values</th><th>Held at</th></tr></thead>
        <tbody>${built.species.map((s) => {
          const a = (sw.axes || {})[s] || {};
          const vals = a.on ? W.axisValues(num(a.from, NaN), num(a.to, NaN), num(a.step, NaN)) : [];
          const only = mechsWith(built.mechs, s);
          return html`<tr key=${s}>
            <td class="mono">${s}${!only.length ? html`<span class="hint" style=${{ color: "var(--warn)" }}>*</span>` : only.length < built.mechs.length ? html`<span class="hint">†</span>` : ""}</td>
            <td><input type="checkbox" checked=${!!a.on} aria-label=${"Vary " + s}
              onChange=${() => setAxis(s, { on: !a.on, from: a.from || first.y0[s] || "0", to: a.to || "", step: a.step || "" })} /></td>
            <td><input class="input mono small-input" inputmode="decimal" disabled=${!a.on} value=${a.from || ""} aria-label=${"From " + s} onInput=${(e) => setAxis(s, { from: e.target.value })} /></td>
            <td><input class="input mono small-input" inputmode="decimal" disabled=${!a.on} value=${a.to || ""} aria-label=${"To " + s} onInput=${(e) => setAxis(s, { to: e.target.value })} /></td>
            <td><input class="input mono small-input" inputmode="decimal" disabled=${!a.on} value=${a.step || ""} aria-label=${"Step " + s} onInput=${(e) => setAxis(s, { step: e.target.value })} /></td>
            <td class="n">${a.on ? (vals.length || "—") : ""}</td>
            <td>${!a.on && html`<input class="input mono small-input" inputmode="decimal" value=${first.y0[s] ?? ""} aria-label=${"Held " + s}
              onInput=${(e) => act.updDesign((dd) => ({ conds: (dd.conds || built.conds).map((c, j) => (j === 0 ? { ...c, y0: { ...c.y0, [s]: e.target.value } } : c)) }))} />`}</td>
          </tr>`;
        })}</tbody>
      </table></div>
      <div class="row">
        <label class="field" style=${{ flex: "1 1 160px" }}><span>Measure the gap on</span>
          <div class="chips">${b.common.map((s) => html`<${Chip} key=${s} label=${s} on=${b.compare.includes(s)}
            onToggle=${() => setSw({ compare: b.compare.includes(s) ? b.compare.filter((x) => x !== s) : [...b.compare, s] })} />`)}</div></label>
        <label class="field" style=${{ width: "110px" }}><span>Time points</span>
          <input class="input mono" inputmode="numeric" value=${sw.nTime} onInput=${(e) => setSw({ nTime: e.target.value })} /></label>
      </div>
      ${b.bad.length ? html`<ul class="hint" style=${{ margin: 0, paddingLeft: "18px" }}>${b.bad.slice(0, 3).map((x, i) => html`<li key=${i}>${x}</li>`)}</ul>` : null}
      ${SW.busy
        ? html`<div class="field">
            <div class="bar"><i style=${{ width: `${SW.progress ? Math.round((100 * SW.progress.done) / Math.max(1, SW.progress.total)) : 0}%` }}></i></div>
            <span class="hint">${SW.progress ? `${SW.progress.done.toLocaleString()} of ${SW.progress.total.toLocaleString()}${SW.progress.ms > 2000 ? `, ${Math.round((SW.progress.ms / SW.progress.done) * (SW.progress.total - SW.progress.done) / 1000)} s left` : ""}` : "starting"}</span>
            <button class="btn small" onClick=${SW.stop}>Stop</button>
          </div>`
        : html`<div class="row">
            <button class="btn primary big" disabled=${!!b.bad.length} onClick=${() => SW.run(b.spec, built.mechs)}>Run the sweep</button>
            ${b.n > 0 && !b.bad.length && html`<span class="hint">${b.n.toLocaleString()} runs × ${plural(built.mechs.length, "mechanism")} · ${etaText}</span>`}
          </div>`}
      ${SW.error && html`<p class="hint" style=${{ color: "var(--bad)" }}>${SW.error}</p>`}
      <p class="hint">Every combination is simulated. Each species' step sets how finely that axis is walked; the run count above is the product, so halving a step doubles the work.</p>
    </div>
  </section>`;
}

// ---- sweep views, drawn as SVG ------------------------------------------------------------
// The vendored Plotly build is the basic one (scatter, bar, pie), so grids and parallel axes are
// drawn here. That also buys click-to-pick on a cell, which Plotly's wrapper did not give.

const VIRIDIS = [[68, 1, 84], [72, 40, 120], [62, 74, 137], [49, 104, 142], [38, 130, 142],
  [31, 158, 137], [53, 183, 121], [109, 205, 89], [180, 222, 44], [253, 231, 37]];
/** Perceptually even colour scale, 0 → 1; safe in the usual colour-vision deficiencies. */
function viridis(u) {
  if (!Number.isFinite(u)) return "var(--muted)";
  const t = Math.max(0, Math.min(1, u)) * (VIRIDIS.length - 1);
  const i = Math.min(VIRIDIS.length - 2, Math.floor(t)), f = t - i;
  const a = VIRIDIS[i], b = VIRIDIS[i + 1];
  return `rgb(${Math.round(a[0] + f * (b[0] - a[0]))},${Math.round(a[1] + f * (b[1] - a[1]))},${Math.round(a[2] + f * (b[2] - a[2]))})`;
}
const niceTick = (v) => (Math.abs(v) >= 1000 || (Math.abs(v) < 0.001 && v !== 0) ? v.toExponential(1) : String(Number(v.toPrecision(3))));

/**
 * A grid of cells coloured by value. `z[row][col]`, row = y value, col = x value.
 * Compact mode drops the axes, for small multiples.
 */
function HeatGrid({ x, y, z, zmin, zmax, width = 320, height = 260, xlabel, ylabel, onPick, sel, compact = false }) {
  const padL = compact ? 2 : 54, padB = compact ? 2 : 40, padT = compact ? 2 : 6, padR = compact ? 2 : 6;
  const w = Math.max(10, width - padL - padR), h = Math.max(10, height - padT - padB);
  const cw = w / x.length, ch = h / y.length;
  const span = zmax - zmin || 1;
  const cells = [];
  for (let r = 0; r < y.length; r++) {
    for (let c = 0; c < x.length; c++) {
      const v = z[r][c];
      const on = sel && sel.r === r && sel.c === c;
      cells.push(html`<rect key=${r + "_" + c} x=${padL + c * cw} y=${padT + (y.length - 1 - r) * ch}
        width=${cw + 0.5} height=${ch + 0.5} fill=${v == null ? "var(--rule)" : viridis((v - zmin) / span)}
        stroke=${on ? "var(--ink)" : "none"} stroke-width=${on ? 1.5 : 0}
        style=${onPick ? { cursor: "pointer" } : null}
        onClick=${onPick ? () => onPick(r, c) : null}>
        <title>${xlabel || "x"} ${niceTick(x[c])}, ${ylabel || "y"} ${niceTick(y[r])}: ${v == null ? "failed" : niceTick(v)}</title>
      </rect>`);
    }
  }
  const ticks = (vals, n) => {
    const step = Math.max(1, Math.round(vals.length / n));
    const out = [];
    for (let i = 0; i < vals.length; i += step) out.push(i);
    if (out[out.length - 1] !== vals.length - 1) out.push(vals.length - 1);
    return out;
  };
  return html`<svg viewBox=${`0 0 ${width} ${height}`} width="100%" height=${height} role="img"
      aria-label=${`${ylabel || "y"} against ${xlabel || "x"}, coloured by the gap between the mechanisms`}>
    ${cells}
    ${!compact && ticks(x, 6).map((i) => html`<text key=${"xt" + i} x=${padL + (i + 0.5) * cw} y=${height - padB + 14}
      text-anchor="middle" font-size="10" fill="var(--muted)">${niceTick(x[i])}</text>`)}
    ${!compact && ticks(y, 6).map((i) => html`<text key=${"yt" + i} x=${padL - 6} y=${padT + (y.length - 0.5 - i) * ch + 3}
      text-anchor="end" font-size="10" fill="var(--muted)">${niceTick(y[i])}</text>`)}
    ${!compact && html`<text x=${padL + w / 2} y=${height - 4} text-anchor="middle" font-size="11" fill="var(--ink)">${xlabel} (M)</text>`}
    ${!compact && html`<text x=12 y=${padT + h / 2} text-anchor="middle" font-size="11" fill="var(--ink)"
      transform=${`rotate(-90 12 ${padT + h / 2})`}>${ylabel} (M)</text>`}
  </svg>`;
}

/** The colour key for the grids. */
function ColourKey({ zmin, zmax, unit }) {
  const stops = Array.from({ length: 24 }, (_, i) => i / 23);
  return html`<div class="row" style=${{ alignItems: "center", gap: "6px" }}>
    <span class="hint">${niceTick(zmin)}${unit}</span>
    <svg width="150" height="12" role="img" aria-label="colour key, low to high gap">
      ${stops.map((u, i) => html`<rect key=${i} x=${i * (150 / 24)} y="0" width=${150 / 24 + 0.5} height="12" fill=${viridis(u)} />`)}
    </svg>
    <span class="hint">${niceTick(zmax)}${unit} — brighter is further apart</span>
  </div>`;
}

/**
 * Small multiples: two species on the inner axes of each little grid, two more stepping across the
 * columns and rows. This is the hypercube laid flat - every point is on screen, nothing averaged.
 */
function SweepHyperPanel({ res, values, sw, setSw, unit }) {
  const nAx = res.axes.length;
  if (nAx < 3) return null;
  const xi = Math.min(sw.xi, nAx - 1);
  const yi = sw.yi === xi ? (xi + 1) % nAx : Math.min(sw.yi, nAx - 1);
  const outer = res.axes.map((a, i) => i).filter((i) => i !== xi && i !== yi);
  const colAx = outer[0], rowAx = outer.length > 1 ? outer[1] : -1;
  const fin = [];
  for (const v of values) if (Number.isFinite(v)) fin.push(v);
  const zmin = fin.length ? Math.min(...fin) : 0, zmax = fin.length ? Math.max(...fin) : 1;
  // keep the panel grid readable
  const pick = (ax, max) => {
    const vals = res.axes[ax].values;
    const step = Math.max(1, Math.ceil(vals.length / max));
    const out = [];
    for (let i = 0; i < vals.length; i += step) out.push(i);
    return out;
  };
  const cols = pick(colAx, 6);
  const rows = rowAx >= 0 ? pick(rowAx, 5) : [0];
  const size = Math.max(54, Math.min(110, Math.round(620 / Math.max(cols.length, 1)) - 10));
  return html`<div>
    <h3 style=${{ margin: "14px 0 4px", fontSize: "0.95rem" }}>Every slice at once</h3>
    <p class="hint">Each little grid is ${res.axes[yi].species} (up) against ${res.axes[xi].species} (across).
      Panels step through ${res.axes[colAx].species}${rowAx >= 0 ? ` and ${res.axes[rowAx].species}` : ""}.</p>
    <div style=${{ overflowX: "auto" }}>
      <table style=${{ borderCollapse: "collapse" }}><tbody>
        ${rows.map((ri) => html`<tr key=${ri}>
          ${rowAx >= 0 ? html`<td class="hint mono" style=${{ paddingRight: "6px", whiteSpace: "nowrap" }}>
            ${res.axes[rowAx].species} ${niceTick(res.axes[rowAx].values[ri])}</td>` : null}
          ${cols.map((ci) => {
            const at = { [colAx]: ci };
            if (rowAx >= 0) at[rowAx] = ri;
            const sl = W.sliceGrid(res, values, xi, yi, at);
            return html`<td key=${ci} style=${{ padding: "2px" }}>
              <${HeatGrid} x=${sl.x} y=${sl.y} z=${sl.z} zmin=${zmin} zmax=${zmax}
                width=${size} height=${size} compact=${true} xlabel=${res.axes[xi].species} ylabel=${res.axes[yi].species} />
            </td>`;
          })}
        </tr>`)}
        <tr><td></td>${cols.map((ci) => html`<td key=${ci} class="hint mono" style=${{ textAlign: "center" }}>
          ${niceTick(res.axes[colAx].values[ci])}</td>`)}</tr>
        <tr><td></td><td colspan=${cols.length} class="hint" style=${{ textAlign: "center" }}>${res.axes[colAx].species} (M)</td></tr>
      </tbody></table>
    </div>
  </div>`;
}

/**
 * Parallel coordinates: one line per run across the species axes, ending at the gap it gave.
 * The only view that takes any number of species at once, and the one that shows which
 * combinations - not just which values - do the work.
 */
function SweepParallelPanel({ res, values, unit, showTop, setShowTop }) {
  const axes = res.axes;
  const n = res.n;
  const fin = [];
  for (const v of values) if (Number.isFinite(v)) fin.push(v);
  if (!fin.length) return null;
  const zmin = Math.min(...fin), zmax = Math.max(...fin), span = zmax - zmin || 1;
  const cut = zmin + (1 - showTop / 100) * span;

  const idx = [];
  for (let i = 0; i < n; i++) if (Number.isFinite(values[i]) && values[i] >= cut) idx.push(i);
  idx.sort((a, b) => values[a] - values[b]);          // the best drawn last, on top
  const MAX = 1200;
  const drawn = idx.length <= MAX ? idx : idx.filter((_, k) => k % Math.ceil(idx.length / MAX) === 0);

  const W_ = 660, H = 300, padT = 16, padB = 34, padL = 40, padR = 58;
  const cols = [...axes.map((a) => ({ name: a.species, lo: a.values[0], hi: a.values[a.values.length - 1] })),
    { name: "gap", lo: zmin, hi: zmax }];
  const xOf = (k) => padL + (k * (W_ - padL - padR)) / (cols.length - 1);
  const yOf = (c, v) => padT + (H - padT - padB) * (1 - (v - c.lo) / ((c.hi - c.lo) || 1));
  const paths = drawn.map((i) => {
    const pt = W.pointAt(axes, i);
    const d = cols.map((c, k) => `${k ? "L" : "M"}${xOf(k).toFixed(1)},${yOf(c, k < axes.length ? pt[c.name] : values[i]).toFixed(1)}`).join("");
    return html`<path key=${i} d=${d} fill="none" stroke=${viridis((values[i] - zmin) / span)}
      stroke-width=${0.9} opacity=${0.55} />`;
  });
  return html`<div>
    <h3 style=${{ margin: "14px 0 4px", fontSize: "0.95rem" }}>Every run as a line</h3>
    <div class="row">
      <label class="field" style=${{ flex: "1 1 220px" }}><span>show the top ${showTop}% of runs (${drawn.length.toLocaleString()} drawn of ${idx.length.toLocaleString()})</span>
        <input type="range" min="1" max="100" step="1" value=${showTop} onInput=${(e) => setShowTop(Number(e.target.value))} /></label>
    </div>
    <svg viewBox=${`0 0 ${W_} ${H}`} width="100%" height=${H} role="img"
      aria-label="each run as a line across the species axes, ending at the gap it produced">
      ${paths}
      ${cols.map((c, k) => html`<g key=${c.name}>
        <line x1=${xOf(k)} y1=${padT} x2=${xOf(k)} y2=${H - padB} stroke="var(--ink)" stroke-width="1" />
        <text x=${xOf(k)} y=${H - padB + 16} text-anchor="middle" font-size="11" fill="var(--ink)">${c.name}</text>
        <text x=${xOf(k)} y=${padT - 4} text-anchor="middle" font-size="9" fill="var(--muted)">${niceTick(c.hi)}</text>
        <text x=${xOf(k)} y=${H - padB + 28} text-anchor="middle" font-size="9" fill="var(--muted)">${niceTick(c.lo)}</text>
      </g>`)}
    </svg>
    <p class="hint">Each line is one run, crossing its value for every species and finishing at the gap it gave.
      Lines that stay together down one axis mean that species is pinned; lines that fan out mean it is free.
      Drag the slider down to keep only the best runs and read off what they have in common.</p>
  </div>`;
}

/** What the best runs have in common, as a recipe rather than a picture. */
function SweepRecipePanel({ res, values, unit, topPct }) {
  const fin = [];
  for (const v of values) if (Number.isFinite(v)) fin.push(v);
  if (fin.length < 4) return null;
  const sorted = [...fin].sort((a, b) => b - a);
  const cut = sorted[Math.max(0, Math.min(sorted.length - 1, Math.floor((topPct / 100) * sorted.length)))];
  const keep = [];
  for (let i = 0; i < res.n; i++) if (Number.isFinite(values[i]) && values[i] >= cut) keep.push(i);
  if (!keep.length) return null;
  const rows = res.axes.map((a, k) => {
    let lo = Infinity, hi = -Infinity;
    for (const i of keep) {
      const v = W.pointAt(res.axes, i)[a.species];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    const full = a.values[a.values.length - 1] - a.values[0];
    const frac = full > 0 ? (hi - lo) / full : 1;
    return { species: a.species, lo, hi, frac, full: [a.values[0], a.values[a.values.length - 1]] };
  });
  return html`<div>
    <h3 style=${{ margin: "14px 0 4px", fontSize: "0.95rem" }}>What the best runs have in common</h3>
    <div class="tablewrap"><table>
      <thead><tr><th>Species</th><th class="n">range you swept</th><th class="n">range among the best ${topPct}%</th><th>how pinned</th></tr></thead>
      <tbody>${rows.sort((a, b) => a.frac - b.frac).map((r) => html`<tr key=${r.species}>
        <td class="mono">${r.species}</td>
        <td class="n mono">${niceTick(r.full[0])} – ${niceTick(r.full[1])}</td>
        <td class="n mono">${niceTick(r.lo)} – ${niceTick(r.hi)}</td>
        <td>${r.frac < 0.25 ? html`<b>matters: hold it here</b>` : r.frac < 0.7 ? "some effect" : html`<span class="hint">anything works</span>`}</td>
      </tr>`)}</tbody>
    </table></div>
    <p class="hint">Of the ${keep.length.toLocaleString()} runs in the best ${topPct}% (gap at or above ${niceTick(cut)}${unit}),
      the values each species took. A narrow range means that species has to be set carefully; a full-width one means it is free,
      so pick whatever is cheapest or easiest to run.</p>
  </div>`;
}

/** Heatmap, marginal profiles and the best conditions, all from one finished sweep. */
function SweepResultPanel({ S, act, built, SW }) {
  const res = SW.res && SW.res.axes && SW.res.axes.length ? SW.res : null;
  if (!res) {
    return html`<section class="panel"><div class="plot-empty"><div>
      <p>Set the ranges on the left and press <b>Run the sweep</b>.</p>
      <p class="hint">Each grid point is scored by how far apart the mechanisms' predicted curves sit over the whole time course — the largest gap, as a percentage of the signal. The heatmap shows two species at a time, the profiles show what each species buys on its own, and the table lists the conditions worth running.</p>
    </div></div></section>`;
  }
  const d = S.design, sw = { ...SWEEP_DEFAULTS, ...(d.sweep || {}) };
  const setSw = (patch) => act.updDesign((dd) => ({ sweep: { ...SWEEP_DEFAULTS, ...(dd.sweep || {}), ...patch } }));
  const t = tokens();
  const values = useMemo(() => W.reduceSweep(res, { metric: sw.metric, scaleMode: sw.scaleMode, species: sw.compare, pair: sw.pair }),
    [res, sw.metric, sw.scaleMode, sw.pair, (sw.compare || []).join(",")]);
  const finite = [];
  for (const v of values) if (Number.isFinite(v)) finite.push(v);
  const unit = sw.scaleMode === "pct" ? "%" : "M";
  const nAx = res.axes.length;
  const xi = Math.min(sw.xi, nAx - 1);
  const yi = nAx > 1 ? Math.min(sw.yi === xi ? (xi + 1) % nAx : sw.yi, nAx - 1) : -1;
  const failed = res.failed.reduce((a, b) => a + b, 0);

  const finAll = [];
  for (const v of values) if (Number.isFinite(v)) finAll.push(v);
  const bestOne = W.topPoints(res, values, 1);
  const sel = sw.sel != null ? sw.sel : (bestOne[0] && bestOne[0].index);
  const zmin = finAll.length ? Math.min(...finAll) : 0, zmax = finAll.length ? Math.max(...finAll) : 1;
  const charts = [];
  if (nAx >= 2) {
    const sl = W.sliceGrid(res, values, xi, yi, sw.at || {});
    const strides = [];
    { let st = 1; for (let k = res.axes.length - 1; k >= 0; k--) { strides[k] = st; st *= res.axes[k].values.length; } }
    const pick = (r, c) => {
      let idx = 0;
      for (let k = 0; k < res.axes.length; k++) {
        const j = k === xi ? c : k === yi ? r : Math.min(res.axes[k].values.length - 1, Math.max(0, (sw.at || {})[k] || 0));
        idx += j * strides[k];
      }
      setSw({ sel: idx });
    };
    const selRC = sel != null ? (() => {
      let rest = sel, pos = {};
      for (let k = res.axes.length - 1; k >= 0; k--) { pos[k] = rest % res.axes[k].values.length; rest = Math.floor(rest / res.axes[k].values.length); }
      return { r: pos[yi], c: pos[xi] };
    })() : null;
    charts.push(html`<div key="heat">
      <${HeatGrid} x=${sl.x} y=${sl.y} z=${sl.z} zmin=${zmin} zmax=${zmax} width=${660} height=${330}
        xlabel=${res.axes[xi].species} ylabel=${res.axes[yi].species} onPick=${pick} sel=${selRC} />
      <${ColourKey} zmin=${zmin} zmax=${zmax} unit=${unit} />
    </div>`);
  } else {
    const a = res.axes[0];
    charts.push(html`<${Plot} key="line"
      traces=${[{ x: a.values, y: Array.from(values), type: "scatter", mode: "lines+markers", line: { color: t.series[0], width: 2 } }]}
      layout=${{ margin: { l: 62, r: 10, t: 10, b: 46 }, height: 300,
        xaxis: { title: { text: `${a.species} (M)` }, gridcolor: t.grid },
        yaxis: { title: { text: `gap (${unit})` }, gridcolor: t.grid },
        paper_bgcolor: "rgba(0,0,0,0)", plot_bgcolor: "rgba(0,0,0,0)", font: { color: t.ink } }}
      label=${`Gap between the mechanisms across ${a.species}`} />`);
  }

  const marg = W.marginals(res, values);
  const margTraces = marg.map((m, i) => ({ x: m.values.map((v, k) => k / Math.max(1, m.values.length - 1)), y: m.best,
    type: "scatter", mode: "lines", name: m.species, line: { color: t.series[i % t.series.length], width: 2 },
    hovertemplate: `${m.species} %{customdata:.4g}: best gap %{y:.3g}${unit}<extra></extra>`, customdata: m.values }));

  const top = W.topPoints(res, values, sw.top || 10);
  const selPoint = sel != null ? W.pointAt(res.axes, sel) : null;
  const curveTraces = [];
  if (selPoint) {
    const color = speciesColors(S, t);
    const dash = ["solid", "dash", "dot", "dashdot"];
    const y0 = { ...buildSweepSpec(S, built).fixed, ...selPoint };
    built.mechs.forEach((m, mi) => {
      let r = null;
      try { r = D.simulateConditions(m.problem, m.params, [{ y0, volumeMl: 1, adds: [], tEnd: built.tEnd, times: D.evenTimes(built.tEnd, 200), measured: res.compare }])[0]; } catch { /* skip */ }
      if (!r || r.failed) return;
      for (const s of res.compare) {
        if (!r[s]) continue;
        curveTraces.push({ x: r.time, y: r[s], type: "scatter", mode: "lines", name: `${m.name} · ${s}`,
          line: { color: color(s), width: 2, dash: dash[mi % dash.length] }, hovertemplate: `${m.name} ${s}: %{y:.4g}<extra></extra>` });
      }
    });
  }

  return html`<section class="panel">
    <div class="panel-h"><h2>How far apart the mechanisms get</h2>
      <span class="pill">${finite.length ? `${Math.min(...finite).toPrecision(2)} to ${Math.max(...finite).toPrecision(3)}${unit}` : "nothing finite"}</span>
      ${failed ? html`<span class="pill warn">${failed} failed to simulate</span>` : null}</div>
    <div class="panel-b">
      <div class="row">
        <label class="field" style=${{ width: "140px" }}><span>Gap</span>
          <select class="input" value=${sw.metric} onChange=${(e) => setSw({ metric: e.target.value })}>
            <option value="max">largest over the run</option><option value="rms">average over the run</option></select></label>
        <label class="field" style=${{ width: "140px" }}><span>As</span>
          <select class="input" value=${sw.scaleMode} onChange=${(e) => setSw({ scaleMode: e.target.value })}>
            <option value="pct">% of the signal</option><option value="abs">concentration (M)</option></select></label>
        ${res.pairs.length > 1 && html`<label class="field" style=${{ width: "190px" }}><span>Mechanisms</span>
          <select class="input" value=${String(sw.pair)} onChange=${(e) => setSw({ pair: e.target.value === "best" || e.target.value === "worst" ? e.target.value : Number(e.target.value) })}>
            <option value="best">the pair that differs most</option>
            <option value="worst">the pair that differs least</option>
            ${res.pairs.map((p, i) => html`<option key=${i} value=${i}>${built.mechs[p[0]].name} vs ${built.mechs[p[1]].name}</option>`)}
          </select></label>`}
      </div>
      ${nAx >= 2 && html`<div class="row">
        <label class="field" style=${{ width: "120px" }}><span>Across</span>
          <select class="input" value=${String(xi)} onChange=${(e) => setSw({ xi: Number(e.target.value) })}>
            ${res.axes.map((a, i) => html`<option key=${i} value=${i}>${a.species}</option>`)}</select></label>
        <label class="field" style=${{ width: "120px" }}><span>Up</span>
          <select class="input" value=${String(yi)} onChange=${(e) => setSw({ yi: Number(e.target.value) })}>
            ${res.axes.map((a, i) => html`<option key=${i} value=${i} disabled=${i === xi}>${a.species}</option>`)}</select></label>
        ${res.axes.map((a, i) => (i === xi || i === yi ? null : html`<label key=${i} class="field" style=${{ flex: "1 1 150px" }}>
          <span>${a.species} = ${fmt(a.values[Math.min(a.values.length - 1, (sw.at || {})[i] || 0)], 4)}</span>
          <input type="range" min="0" max=${a.values.length - 1} step="1" value=${(sw.at || {})[i] || 0}
            onInput=${(e) => setSw({ at: { ...(sw.at || {}), [i]: Number(e.target.value) } })} /></label>`))}
      </div>`}
      ${charts}
      <p class="hint">Brighter is further apart. ${nAx > 2 ? "The sliders fix the species not on the axes; the profiles below look across all of them at once." : ""}</p>

      <h3 style=${{ margin: "14px 0 4px", fontSize: "0.95rem" }}>What each species buys</h3>
      <${Plot} traces=${margTraces}
        layout=${{ margin: { l: 62, r: 10, t: 10, b: 50 }, height: 260,
          xaxis: { title: { text: "position along each species' range (low → high)" }, gridcolor: t.grid, tickformat: ".0%" },
          yaxis: { title: { text: `best gap (${unit})` }, gridcolor: t.grid },
          legend: { orientation: "h", y: -0.3 }, paper_bgcolor: "rgba(0,0,0,0)", plot_bgcolor: "rgba(0,0,0,0)", font: { color: t.ink } }}
        label="Best separation reachable at each value of each varied species" />
      <p class="hint">For each species, the biggest gap reachable at each of its values with the others free. A flat line means that species does not matter; a steep one means it is the knob worth turning.</p>

      <${SweepHyperPanel} res=${res} values=${values} sw=${sw} setSw=${setSw} unit=${unit} />
      <${SweepParallelPanel} res=${res} values=${values} unit=${unit}
        showTop=${sw.showTop || 100} setShowTop=${(v) => setSw({ showTop: v })} />
      <${SweepRecipePanel} res=${res} values=${values} unit=${unit} topPct=${sw.recipePct || 5} />

      <h3 style=${{ margin: "14px 0 4px", fontSize: "0.95rem" }}>Conditions worth running</h3>
      <div class="tablewrap"><table>
        <thead><tr>${res.axes.map((a) => html`<th key=${a.species} class="n">${a.species}</th>`)}<th class="n">gap (${unit})</th><th></th></tr></thead>
        <tbody>${top.map((p) => html`<tr key=${p.index} style=${{ background: p.index === sel ? "var(--accent-soft)" : "" }}>
          ${res.axes.map((a) => html`<td key=${a.species} class="n mono">${fmt(p.y0[a.species], 4)}</td>`)}
          <td class="n">${fmt(p.value, 3)}</td>
          <td><button class="btn ghost small" onClick=${() => setSw({ sel: p.index })}>curves</button></td>
        </tr>`)}</tbody>
      </table></div>
      <div class="row">
        <button class="btn small" onClick=${() => {
          const head = [...res.axes.map((a) => a.species), `gap_${sw.metric}_${sw.scaleMode}`];
          const lines = [head.join(",")];
          for (let i = 0; i < res.n; i++) {
            const pt = W.pointAt(res.axes, i);
            lines.push([...res.axes.map((a) => pt[a.species]), Number.isFinite(values[i]) ? values[i] : ""].join(","));
          }
          act.save("sweep.csv", lines.join("\n") + "\n");
        }}>Download the whole grid</button>
        ${selPoint && html`<button class="btn small" onClick=${() => {
          const y0 = { ...buildSweepSpec(S, built).fixed, ...selPoint };
          act.setDesign({ mode: "list", conds: [...built.conds, { name: String(built.conds.length + 1), y0: Object.fromEntries(Object.entries(y0).map(([k, v]) => [k, String(v)])) }] });
          act.toast("Added to the listed runs.", "good");
        }}>Keep this one as a run</button>`}
      </div>
      ${curveTraces.length ? html`<${Plot} traces=${curveTraces}
        layout=${{ margin: { l: 58, r: 12, t: 24, b: 44 }, height: 280,
          title: { text: Object.entries(selPoint).map(([s, v]) => `${s} ${fmt(v, 4)}`).join(", "), font: { size: 12, color: t.ink }, x: 0, xanchor: "left" },
          xaxis: { title: { text: "time" }, gridcolor: t.grid }, yaxis: { title: { text: "concentration" }, gridcolor: t.grid },
          legend: { orientation: "h", y: -0.26 }, paper_bgcolor: "rgba(0,0,0,0)", plot_bgcolor: "rgba(0,0,0,0)", font: { color: t.ink } }}
        label="Predicted curves at the selected grid point" /> ` : null}
    </div>
  </section>`;
}

function DesignTab({ S, act, tick, SW }) {
  if (!designFitted(S).length) {
    return html`<section class="panel"><div class="plot-empty"><div>
      <p>Fit a mechanism on the Model tab first.</p>
      <p class="hint">This tab simulates the fitted mechanisms under conditions you choose, so you can see where their predictions part company.</p>
      <button class="btn primary" onClick=${() => act.tab("model")}>Go to the Model tab</button>
    </div></div></section>`;
  }
  const built = buildDesign(S);
  const sweeping = S.design.mode !== "list";
  return html`<div class="bench orders">
    <div class="col">
      <${DesignMechPanel} S=${S} act=${act} />
      <section class="panel"><div class="panel-b"><div class="row">
        <button class=${"btn small" + (sweeping ? "" : " on")} onClick=${() => act.setDesign({ mode: "list" })}>Runs I list</button>
        <button class=${"btn small" + (sweeping ? " on" : "")} onClick=${() => act.setDesign({ mode: "sweep" })}>Sweep a grid</button>
        <span class="hint">${sweeping ? "walk ranges of several species and see where the mechanisms part" : "type the runs out one by one"}</span>
      </div></div></section>
      ${sweeping
        ? html`<${SweepSetupPanel} S=${S} act=${act} built=${built} SW=${SW} />`
        : html`<${DesignCondPanel} S=${S} act=${act} built=${built} />`}
      <${DesignTimePanel} S=${S} act=${act} built=${built} />
      ${built.bad.length ? html`<section class="panel"><div class="panel-b">
        <ul class="hint" style=${{ margin: 0, paddingLeft: "18px" }}>${built.bad.map((b, i) => html`<li key=${i}>${b}</li>`)}</ul></div></section>` : null}
    </div>
    <div class="col">
      ${sweeping
        ? html`<${SweepResultPanel} S=${S} act=${act} built=${built} SW=${SW} />`
        : html`<${DesignPlotPanel} S=${S} act=${act} built=${built} tick=${tick} />
               <${DesignTablePanel} S=${S} act=${act} built=${built} />`}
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
  const SW = useSweep();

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
    updDesign: (fn) => up((n) => { n.design = { ...n.design, ...fn(n.design) }; }),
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
      ${tab === "design" && html`<${DesignTab} S=${S} act=${act} tick=${tick} SW=${SW} />`}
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
