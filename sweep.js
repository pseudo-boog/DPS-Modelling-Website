// Grid sweep: simulate every fitted mechanism over a factorial grid of starting concentrations and
// record how far apart their predictions sit at each point.
//
// The number kept per grid point is a plain distance between curves, not a statistic: for each pair
// of mechanisms and each species being compared, the largest (and the root-mean-square) gap over
// the time course, together with the largest value that species reaches there so the gap can also
// be read as a percentage. Everything a view needs is stored per point, so changing the species,
// the metric or the pair afterwards costs nothing.

import { simulateConditions, evenTimes, pairList } from "./design.js";

/** The values one axis takes: from, from+step, … up to and including `to` (within rounding). */
export function axisValues(from, to, step) {
  const a = Number(from), b = Number(to), s = Math.abs(Number(step));
  if (!Number.isFinite(a) || !Number.isFinite(b)) return [];
  if (!(s > 0) || b <= a) return [a];
  const n = Math.floor((b - a) / s + 1e-9) + 1;
  const out = new Array(n);
  for (let i = 0; i < n; i++) out[i] = a + i * s;
  // land exactly on the top of the range when the step divides it
  if (Math.abs(out[n - 1] - b) < s * 1e-6) out[n - 1] = b;
  return out;
}

/** How many runs a set of axes comes to; nothing varied is no grid, not one run. */
export const gridSize = (axes) => (axes.length ? axes.reduce((n, a) => n * Math.max(1, a.values.length), 1) : 0);

/** The grid point at a flat index: the last axis varies fastest. */
export function pointAt(axes, index) {
  const out = {};
  let rest = index;
  for (let k = axes.length - 1; k >= 0; k--) {
    const vals = axes[k].values;
    out[axes[k].species] = vals[rest % vals.length];
    rest = Math.floor(rest / vals.length);
  }
  return out;
}

/**
 * Run the sweep.
 *
 * spec = {
 *   axes:    [{ species, values }]          what is varied, in order
 *   fixed:   { species: concentration }     everything else charged at the same amount every run
 *   compare: [species]                      which species the gap is measured on
 *   tEnd, nTime                             the time course each run is simulated over
 *   volumeMl
 * }
 * mechs = [{ name, problem, params }]
 *
 * Returns the gaps as flat arrays indexed [point][pair][species], plus the scale of each species
 * at each point, so a view can switch metric without another simulation.
 */
export function runSweep(spec, mechs, onProgress = () => {}, shouldStop = () => false) {
  const axes = spec.axes.filter((a) => a.values && a.values.length);
  const compare = spec.compare.filter((s) => mechs.every((m) => m.problem.species.includes(s)));
  if (!compare.length) throw new Error("choose at least one species that every mechanism has, to measure the gap on");
  if (!axes.length) throw new Error("nothing is being varied: tick a species and give it a range and a step");
  const n = gridSize(axes);
  if (!n) throw new Error("no grid points: give each varied species a range and a step");
  const pairs = pairList(mechs.length);
  const nP = Math.max(1, pairs.length), nS = compare.length;
  const times = evenTimes(spec.tEnd, Math.max(4, spec.nTime || 60));

  const maxGap = new Float32Array(n * nP * nS);
  const rmsGap = new Float32Array(n * nP * nS);
  const scale = new Float32Array(n * nS);
  const failed = new Uint8Array(n);
  const base = { volumeMl: spec.volumeMl || 1, adds: [], tEnd: spec.tEnd, times, measured: compare };

  const report = Math.max(1, Math.floor(n / 200));
  const t0 = Date.now();
  for (let i = 0; i < n; i++) {
    if (shouldStop()) return { stopped: true, axes, compare, pairs, n, done: i, maxGap, rmsGap, scale, failed, times };
    const y0 = { ...spec.fixed, ...pointAt(axes, i) };
    const runs = [];
    let bad = false;
    for (const m of mechs) {
      let r = null;
      try { r = simulateConditions(m.problem, m.params, [{ ...base, y0 }])[0]; } catch { r = null; }
      if (!r || r.failed) { bad = true; break; }
      runs.push(r);
    }
    if (bad) { failed[i] = 1; } else {
      for (let si = 0; si < nS; si++) {
        const s = compare[si];
        let sc = 0;
        for (const r of runs) for (const v of r[s]) { const a = Math.abs(v); if (a > sc) sc = a; }
        scale[i * nS + si] = sc;
        pairs.forEach(([a, b], pi) => {
          const ya = runs[a][s], yb = runs[b][s];
          let mx = 0, sq = 0;
          for (let k = 0; k < ya.length; k++) {
            const d = Math.abs(ya[k] - yb[k]);
            if (d > mx) mx = d;
            sq += d * d;
          }
          const at = (i * nP + pi) * nS + si;
          maxGap[at] = mx;
          rmsGap[at] = Math.sqrt(sq / ya.length);
        });
      }
    }
    if (i % report === 0 || i === n - 1) {
      onProgress({ done: i + 1, total: n, ms: Date.now() - t0 });
    }
  }
  return { axes, compare, pairs, n, done: n, maxGap, rmsGap, scale, failed, times, ms: Date.now() - t0 };
}

/**
 * One number per grid point, from a finished sweep.
 * metric "max" | "rms"; scaleMode "abs" | "pct"; species: names, or null for all of them;
 * pair: index into res.pairs, or "worst" (the closest pair, so every mechanism is separated) or
 * "best" (the furthest apart pair, where something differs).
 */
export function reduceSweep(res, { metric = "max", scaleMode = "pct", species = null, pair = "best" } = {}) {
  const src = metric === "rms" ? res.rmsGap : res.maxGap;
  const nS = res.compare.length, nP = Math.max(1, res.pairs.length);
  const want = (species && species.length ? species : res.compare).map((s) => res.compare.indexOf(s)).filter((i) => i >= 0);
  const out = new Float32Array(res.n);
  for (let i = 0; i < res.n; i++) {
    if (res.failed[i]) { out[i] = NaN; continue; }
    let acc = pair === "worst" ? Infinity : 0;
    for (let pi = 0; pi < nP; pi++) {
      if (typeof pair === "number" && pi !== pair) continue;
      let v = 0;
      for (const si of want) {
        const g = src[(i * nP + pi) * nS + si];
        const sc = res.scale[i * nS + si];
        const x = scaleMode === "pct" ? (sc > 0 ? (100 * g) / sc : 0) : g;
        if (x > v) v = x;                    // the species where they differ most
      }
      if (pair === "worst") acc = Math.min(acc, v);
      else acc = Math.max(acc, v);
    }
    out[i] = Number.isFinite(acc) ? acc : NaN;
  }
  return out;
}

/**
 * A slice through the grid as a matrix for a heatmap: `xi` and `yi` are axis indices, `at` fixes an
 * index on every other axis. Returns { x, y, z } with z[row][col], row = y value, col = x value.
 */
export function sliceGrid(res, values, xi, yi, at = {}) {
  const axes = res.axes;
  const xs = axes[xi].values, ys = axes[yi] ? axes[yi].values : [0];
  const strides = new Array(axes.length);
  let s = 1;
  for (let k = axes.length - 1; k >= 0; k--) { strides[k] = s; s *= axes[k].values.length; }
  const z = [];
  for (let r = 0; r < ys.length; r++) {
    const row = new Array(xs.length);
    for (let c = 0; c < xs.length; c++) {
      let idx = 0;
      for (let k = 0; k < axes.length; k++) {
        const j = k === xi ? c : k === yi ? r : Math.min(axes[k].values.length - 1, Math.max(0, at[k] || 0));
        idx += j * strides[k];
      }
      row[c] = Number.isNaN(values[idx]) ? null : values[idx];
    }
    z.push(row);
  }
  return { x: xs, y: ys, z };
}

/**
 * For each varied species, the best separation reachable at each of its values with the other
 * species free. Answers "which knob actually buys separation", which is the only way a sweep over
 * more than two species stays readable.
 */
export function marginals(res, values) {
  const axes = res.axes;
  const strides = new Array(axes.length);
  let s = 1;
  for (let k = axes.length - 1; k >= 0; k--) { strides[k] = s; s *= axes[k].values.length; }
  return axes.map((a, k) => {
    const best = new Array(a.values.length).fill(NaN);
    for (let i = 0; i < res.n; i++) {
      const v = values[i];
      if (Number.isNaN(v)) continue;
      const j = Math.floor(i / strides[k]) % a.values.length;
      if (Number.isNaN(best[j]) || v > best[j]) best[j] = v;
    }
    return { species: a.species, values: a.values, best };
  });
}

/** The `count` grid points with the largest value, best first. */
export function topPoints(res, values, count = 10) {
  const idx = [];
  for (let i = 0; i < res.n; i++) if (!Number.isNaN(values[i])) idx.push(i);
  idx.sort((a, b) => values[b] - values[a]);
  return idx.slice(0, count).map((i) => ({ index: i, value: values[i], y0: pointAt(res.axes, i) }));
}
