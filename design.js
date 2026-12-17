// Simulating candidate conditions: turning a set of starting concentrations into an experiment the
// engine can run, choosing where to sample, and writing the run out as a blank time course.
//
// The mechanism-discrimination maths that used to live here (how far apart two mechanisms are once
// each is allowed to refit, designing a set of experiments to separate them) is in discriminate.js.
// Nothing in the page imports it; test/test_design.mjs still covers it.

import { createSimulator } from "./engine.js";

const EPS = 2.220446049250313e-16;

export function designExperiment(species, cond) {
  const sIndex = Object.fromEntries(species.map((s, i) => [s, i]));
  const y0 = new Array(species.length).fill(0);
  for (const [s, v] of Object.entries(cond.y0 || {})) {
    if (s in sIndex && Number.isFinite(Number(v))) y0[sIndex[s]] = Number(v);
  }
  const base = Number(cond.volumeMl) > 0 ? Number(cond.volumeMl) : 1;
  const adds = [...(cond.adds || [])].filter((a) => Number.isFinite(Number(a.t))).sort((a, b) => a.t - b.t);
  let vol = base;
  const events = [];
  for (const a of adds) {
    const addVol = Math.max(0, Number(a.volMl) || 0);
    const rct = vol, newVol = rct + addVol;
    const list = (a.species || [])
      .filter((x) => x.name in sIndex && Number.isFinite(Number(x.mmol)))
      .map((x) => ({ s: sIndex[x.name], mmol: Number(x.mmol) }));
    if (Number(a.t) > 0) events.push({ t: Number(a.t), rct, newVol, ratio: rct / newVol, adds: list });
    vol = newVol;
  }
  const times = [...new Set((cond.times || []).map(Number).filter(Number.isFinite))].sort((x, y) => x - y);
  if (!times.length || times[0] > 0) times.unshift(0);
  return { name: cond.label || "design", times, y0, events, deps: [] };
}

export function withDesignExperiments(problem, conds) {
  return { ...problem, experiments: conds.map((c) => designExperiment(problem.species, c)) };
}

export function simulateConditions(problem, params, conds, opts = {}) {
  const prob = withDesignExperiments(problem, conds);
  const sim = createSimulator(prob, opts);
  const n = prob.species.length;
  const full = Float64Array.from(params);
  return prob.experiments.map((exp) => {
    const out = sim.simulate(exp, full);
    const res = { time: exp.times.slice(), failed: !out };
    prob.species.forEach((s, i) => {
      res[s] = out ? exp.times.map((_, ti) => out[ti * n + i]) : exp.times.map(() => NaN);
    });
    return res;
  });
}

export function sigmaVector(speciesList, runsByMech, noise = {}) {
  const rel = Number(noise.rel) || 0;
  const abs = noise.abs || {};
  const sigma = {};
  for (const s of speciesList) {
    let scale = 0;
    for (const runs of runsByMech) {
      for (const r of runs) {
        const col = r[s];
        if (!col) continue;
        for (const v of col) if (Number.isFinite(v) && Math.abs(v) > scale) scale = Math.abs(v);
      }
    }
    const a = Number(abs[s]) || 0;
    const sd = Math.sqrt(a * a + (rel * scale) ** 2);
    sigma[s] = sd > 0 ? sd : scale > 0 ? 0.01 * scale : 1;
  }
  return sigma;
}

export function lambdaRun(runA, runB, measured, sigma) {
  if (!runA || !runB || runA.failed || runB.failed) return NaN;
  let L = 0;
  for (const s of measured) {
    const ca = runA[s], cb = runB[s], sd = sigma[s];
    if (!ca || !cb || !(sd > 0)) continue;
    for (let i = 0; i < ca.length; i++) {
      const d = (ca[i] - cb[i]) / sd;
      if (Number.isFinite(d)) L += d * d;
    }
  }
  return L;
}

export function pairList(n) {
  const out = [];
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) out.push([i, j]);
  return out;
}

export function pointCount(cond) {
  const nT = designExperiment([], cond).times.length;
  return nT * (cond.measured || []).length;
}

export function jacobiEigen(Ain, n, sweeps = 60) {
  const A = Float64Array.from(Ain);
  const V = new Float64Array(n * n);
  for (let i = 0; i < n; i++) V[i * n + i] = 1;
  for (let sweep = 0; sweep < sweeps; sweep++) {
    let off = 0;
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) off += A[i * n + j] ** 2;
    if (off < 1e-30) break;
    for (let pq = 0, i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++, pq++) {
        const apq = A[i * n + j];
        if (Math.abs(apq) < 1e-300) continue;
        const theta = (A[j * n + j] - A[i * n + i]) / (2 * apq);
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1), s = t * c;
        for (let k = 0; k < n; k++) {
          const aik = A[i * n + k], ajk = A[j * n + k];
          A[i * n + k] = c * aik - s * ajk;
          A[j * n + k] = s * aik + c * ajk;
        }
        for (let k = 0; k < n; k++) {
          const aki = A[k * n + i], akj = A[k * n + j];
          A[k * n + i] = c * aki - s * akj;
          A[k * n + j] = s * aki + c * akj;
        }
        for (let k = 0; k < n; k++) {
          const vki = V[k * n + i], vkj = V[k * n + j];
          V[k * n + i] = c * vki - s * vkj;
          V[k * n + j] = s * vki + c * vkj;
        }
      }
    }
  }
  const vals = new Float64Array(n);
  for (let i = 0; i < n; i++) vals[i] = A[i * n + i];
  return { values: vals, vectors: V }; // column k of V is the eigenvector of values[k]
}

export function optimizeTimes(denseByMech, measured, sigma, n, opts = {}) {
  const grid = denseByMech[0] && denseByMech[0].time;
  return optimizeTimeIndices(denseByMech, measured, sigma, n, opts).map((i) => grid[i]);
}

export function optimizeTimeIndices(denseByMech, measured, sigma, n, opts = {}) {
  const grid = denseByMech[0] && denseByMech[0].time;
  if (!grid || !grid.length) return [];
  const pairs = pairList(denseByMech.length);
  const keepEnd = opts.keepEnd !== false;
  // per-pair, per-point contribution
  const contrib = pairs.map(([a, b]) => {
    const row = new Float64Array(grid.length);
    for (const s of measured) {
      const ca = denseByMech[a][s], cb = denseByMech[b][s], sd = sigma[s];
      if (!ca || !cb || !(sd > 0)) continue;
      for (let i = 0; i < grid.length; i++) {
        const d = (ca[i] - cb[i]) / sd;
        if (Number.isFinite(d)) row[i] += d * d;
      }
    }
    return row;
  });
  const chosen = new Set([0]);
  if (keepEnd && n > 1) chosen.add(grid.length - 1);
  const totals = new Float64Array(pairs.length);
  for (const i of chosen) pairs.forEach((_, k) => { totals[k] += contrib[k][i]; });
  while (chosen.size < Math.min(n, grid.length)) {
    let bestI = -1, bestScore = -Infinity;
    for (let i = 0; i < grid.length; i++) {
      if (chosen.has(i)) continue;
      let worst = Infinity;
      for (let k = 0; k < pairs.length; k++) worst = Math.min(worst, totals[k] + contrib[k][i]);
      if (worst > bestScore) { bestScore = worst; bestI = i; }
    }
    if (bestI < 0) break;
    chosen.add(bestI);
    pairs.forEach((_, k) => { totals[k] += contrib[k][bestI]; });
  }
  return [...chosen].sort((a, b) => a - b);
}

export function evenIndices(len, n) {
  const k = Math.min(len, Math.max(2, n));
  const out = new Set();
  for (let i = 0; i < k; i++) out.add(Math.round((i * (len - 1)) / (k - 1)));
  return [...out].sort((a, b) => a - b);
}

export function subsetRun(run, indices, speciesList) {
  const out = { time: indices.map((i) => run.time[i]), failed: run.failed };
  for (const s of speciesList) if (run[s]) out[s] = indices.map((i) => run[s][i]);
  return out;
}

export function evenTimes(tEnd, n) {
  const k = Math.max(2, n);
  return Array.from({ length: k }, (_, i) => (tEnd * i) / (k - 1));
}

export function makeRand(seed) {
  let a = (seed >>> 0) || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function templateCsv(cond, species) {
  const cols = ["time", ...species];
  const times = designExperiment(species, cond).times;
  const rows = [cols.join(",")];
  times.forEach((t, i) => {
    const cells = [String(t)];
    for (const s of species) {
      const v = i === 0 ? cond.y0[s] : undefined;
      cells.push(v === undefined || v === null || !Number.isFinite(Number(v)) ? "" : String(Number(v)));
    }
    rows.push(cells.join(","));
  });
  return rows.join("\n") + "\n";
}

export function additionsJson(cond) {
  const base = Number(cond.volumeMl) > 0 ? Number(cond.volumeMl) : 1;
  let vol = base;
  const out = [];
  for (const a of [...(cond.adds || [])].sort((x, y) => x.t - y.t)) {
    const addVol = Math.max(0, Number(a.volMl) || 0);
    const entry = (a.species || []).map((x) => ({
      species: x.name,
      mmol: Number(x.mmol) || 0,
      time_re_add: Number(a.t),
      rct_volume_ml: vol,
      added_vol_ml: addVol,
    }));
    if (entry.length) out.push(entry);
    vol += addVol;
  }
  return out;
}
