// Telling mechanisms apart: how far their predictions sit once each rival is allowed to refit its
// own constants, which constants the data already collected cannot rule out, and which set of
// follow-up experiments would separate every pair.
//
// Not imported by the page. test/test_design.mjs exercises it; see the Design section of the
// README for what the numbers mean.

import { createSimulator, createObjective } from "./engine.js";
import {
  designExperiment, withDesignExperiments, simulateConditions, sigmaVector, lambdaRun,
  pairList, evenTimes, optimizeTimes, optimizeTimeIndices, evenIndices, subsetRun, jacobiEigen,
  makeRand, pointCount, templateCsv, additionsJson,
} from "./design.js";

// re-exported so a caller needs only this module
export {
  designExperiment, withDesignExperiments, simulateConditions, sigmaVector, lambdaRun,
  pairList, evenTimes, optimizeTimes, optimizeTimeIndices, evenIndices, subsetRun, jacobiEigen,
  makeRand, pointCount, templateCsv, additionsJson,
};

const EPS = 2.220446049250313e-16;

const clone = (x) => JSON.parse(JSON.stringify(x));

/** Numerical Jacobian of the residual vector w.r.t. log10 of the fitted parameters. */
function residualJacobian(objective, nRes, x0) {
  const p = x0.length;
  const r0 = new Float64Array(nRes);
  if (!Number.isFinite(objective(x0, r0))) return null;
  const J = [];
  for (let j = 0; j < p; j++) {
    const h = 1e-5 * Math.max(1, Math.abs(x0[j]));
    const xp = Float64Array.from(x0);
    xp[j] = x0[j] + h;
    const rp = new Float64Array(nRes);
    if (!Number.isFinite(objective(xp, rp))) return null;
    const col = new Float64Array(nRes);
    // residuals are in parameter units here; chain rule to log10 happens via the caller's x
    for (let i = 0; i < nRes; i++) col[i] = (rp[i] - r0[i]) / h;
    J.push(col);
  }
  return { J, r0 };
}

/** log10 of a mechanism's fitted constants, clamped into the bounds. */
function startVector(mech, lo, hi) {
  const fitIndex = mech.problem.fitIndex;
  const x = new Float64Array(fitIndex.length);
  for (let i = 0; i < fitIndex.length; i++) {
    const v = mech.params[fitIndex[i]];
    x[i] = Math.min(hi, Math.max(lo, Math.log10(v > 0 ? v : Math.pow(10, lo))));
  }
  return x;
}

/** Standard normal pair (Box-Muller) from a [0,1) generator. */
function gauss(rand) {
  let u = 0, v = 0;
  while (u <= EPS) u = rand();
  while (v <= EPS) v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** Solve a small symmetric positive system by Gaussian elimination with partial pivoting. */
function solveSym(Ain, bin, n) {
  const A = Float64Array.from(Ain), b = Float64Array.from(bin);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r * n + c]) > Math.abs(A[piv * n + c])) piv = r;
    if (Math.abs(A[piv * n + c]) < 1e-300) return null;
    if (piv !== c) {
      for (let k = 0; k < n; k++) { const t = A[c * n + k]; A[c * n + k] = A[piv * n + k]; A[piv * n + k] = t; }
      const t = b[c]; b[c] = b[piv]; b[piv] = t;
    }
    for (let r = c + 1; r < n; r++) {
      const f = A[r * n + c] / A[c * n + c];
      if (!f) continue;
      for (let k = c; k < n; k++) A[r * n + k] -= f * A[c * n + k];
      b[r] -= f * b[c];
    }
  }
  const x = new Float64Array(n);
  for (let r = n - 1; r >= 0; r--) {
    let s = b[r];
    for (let k = r + 1; k < n; k++) s -= A[r * n + k] * x[k];
    x[r] = s / A[r * n + r];
  }
  return x;
}

export const CHI2_95 = [0, 3.841459, 5.991465, 7.814728, 9.487729, 11.070498, 12.591587, 14.067140,
  15.507313, 16.918978, 18.307038, 19.675138, 21.026070, 22.362032, 23.684791, 24.995790,
  26.296228, 27.587112, 28.869299, 30.143527, 31.410433];
const chi2crit = (p) => (p < CHI2_95.length ? CHI2_95[p] : p + 1.645 * Math.sqrt(2 * p) + 1.270);

export function lambdaBySpecies(runA, runB, speciesList, sigma) {
  const out = {};
  for (const s of speciesList) out[s] = lambdaRun(runA, runB, [s], sigma);
  return out;
}

export function projectedLambda(gap, S) {
  const nRes = gap.length, p = S.length;
  let raw = 0;
  for (let i = 0; i < nRes; i++) raw += gap[i] * gap[i];
  if (!p || !nRes) return raw;
  // normal equations S^T S d = S^T gap, solved through a truncated eigen-decomposition so that
  // directions the data cannot constrain do not blow the projection up
  const A = new Float64Array(p * p), bvec = new Float64Array(p);
  for (let a = 0; a < p; a++) {
    for (let b = a; b < p; b++) {
      let s = 0;
      for (let i = 0; i < nRes; i++) s += S[a][i] * S[b][i];
      A[a * p + b] = A[b * p + a] = s;
    }
    let s = 0;
    for (let i = 0; i < nRes; i++) s += S[a][i] * gap[i];
    bvec[a] = s;
  }
  const { values, vectors } = jacobiEigen(A, p);
  let maxv = 0;
  for (let i = 0; i < p; i++) maxv = Math.max(maxv, values[i]);
  if (!(maxv > 0)) return raw;
  const d = new Float64Array(p);
  for (let k = 0; k < p; k++) {
    if (!(values[k] > maxv * 1e-9)) continue; // unidentifiable direction: no help to the rival
    let vb = 0;
    for (let i = 0; i < p; i++) vb += vectors[i * p + k] * bvec[i];
    const c = vb / values[k];
    for (let i = 0; i < p; i++) d[i] += c * vectors[i * p + k];
  }
  let left = 0;
  for (let i = 0; i < nRes; i++) {
    let m = gap[i];
    for (let a = 0; a < p; a++) m -= S[a][i] * d[a];
    left += m * m;
  }
  return Math.min(raw, Math.max(0, left));
}

export function drawParams(trainProblem, best, opts = {}) {
  const want = Math.max(0, opts.nDraws ?? 12);
  const fallbackDex = opts.fallbackDex ?? 0.15;
  const rand = opts.rand || Math.random;
  const maxTries = opts.maxTries ?? Math.max(60, want * 25);
  const fitIndex = trainProblem.fitIndex;
  const p = fitIndex.length;
  const draws = [];
  const info = { accepted: 0, tried: 0, mode: "covariance", sseMin: NaN, threshold: NaN, scale: 1 };
  if (!p || !want) return { draws, info };

  // objective in log10 space
  let nRes = 0;
  for (const exp of trainProblem.experiments) {
    for (const d of exp.deps) if (d.weight !== 0) for (const v of d.values) if (!Number.isNaN(v)) nRes++;
  }
  const obj = createObjective(trainProblem, opts.sim || {});
  const lin = new Float64Array(p);
  const objLog = (xlog, res) => {
    for (let i = 0; i < p; i++) {
      const v = Math.pow(10, xlog[i]);
      lin[i] = Number.isFinite(v) ? v : Number.MAX_VALUE;
    }
    return obj(lin, res);
  };
  const x0 = new Float64Array(p);
  for (let i = 0; i < p; i++) {
    const v = best[fitIndex[i]];
    x0[i] = Math.log10(v > 0 ? v : 1e-12);
  }
  const sseMin = objLog(x0);
  info.sseMin = sseMin;
  if (!Number.isFinite(sseMin)) return { draws, info: { ...info, mode: "failed" } };
  const dof = Math.max(1, nRes - p);
  const threshold = sseMin * (1 + chi2crit(p) / dof);
  info.threshold = threshold;

  // proposal covariance from J^T J in log space
  let L = null; // columns scaled by sqrt(eigenvalue)
  const jac = residualJacobian(objLog, nRes, x0);
  if (jac) {
    const JtJ = new Float64Array(p * p);
    for (let a = 0; a < p; a++) {
      for (let b = a; b < p; b++) {
        let s = 0;
        const ca = jac.J[a], cb = jac.J[b];
        for (let i = 0; i < nRes; i++) s += ca[i] * cb[i];
        JtJ[a * p + b] = JtJ[b * p + a] = s;
      }
    }
    const { values, vectors } = jacobiEigen(JtJ, p);
    let maxv = 0;
    for (let i = 0; i < p; i++) maxv = Math.max(maxv, values[i]);
    if (maxv > 0) {
      // covariance = s2 * (J^T J)^-1 with s2 = SSE/dof; directions that the data barely constrain
      // are capped at fallbackDex decades instead of blowing up.
      const s2 = sseMin / dof;
      L = new Float64Array(p * p);
      for (let k = 0; k < p; k++) {
        const ev = values[k];
        const sd = ev > maxv * 1e-10 ? Math.sqrt(s2 / ev) : fallbackDex;
        const cap = Math.min(sd, 2);
        for (let i = 0; i < p; i++) L[i * p + k] = vectors[i * p + k] * cap;
      }
    }
  }
  if (!L) info.mode = "spread";

  let scale = 1;
  const z = new Float64Array(p), x = new Float64Array(p);
  for (let tries = 0; tries < maxTries && draws.length < want; tries++) {
    info.tried++;
    for (let i = 0; i < p; i++) z[i] = gauss(rand);
    if (L) {
      for (let i = 0; i < p; i++) {
        let s = 0;
        for (let k = 0; k < p; k++) s += L[i * p + k] * z[k];
        x[i] = x0[i] + scale * s;
      }
    } else {
      for (let i = 0; i < p; i++) x[i] = x0[i] + scale * fallbackDex * z[i];
    }
    const sse = objLog(x);
    if (Number.isFinite(sse) && sse <= threshold) {
      const full = Float64Array.from(best);
      for (let i = 0; i < p; i++) full[fitIndex[i]] = Math.pow(10, x[i]);
      draws.push(full);
      info.accepted++;
    } else if ((tries + 1) % 12 === 0 && draws.length < (want * (tries + 1)) / maxTries) {
      scale *= 0.6; // proposals keep landing outside the region: tighten them
    }
  }
  info.scale = scale;
  return { draws, info };
}

export function robustLambda(runsA, runsB, measured, sigma, pointA, pointB) {
  const vals = [];
  for (const ra of runsA) for (const rb of runsB) {
    const L = lambdaRun(ra, rb, measured, sigma);
    if (Number.isFinite(L)) vals.push(L);
  }
  const point = lambdaRun(pointA, pointB, measured, sigma);
  if (!vals.length) return { min: point, p10: point, median: point, point, n: 0 };
  vals.sort((x, y) => x - y);
  const q = (f) => vals[Math.min(vals.length - 1, Math.max(0, Math.floor(f * (vals.length - 1))))];
  return { min: vals[0], p10: q(0.1), median: q(0.5), point, n: vals.length };
}

export function lmFit(resFn, x0, nRes, opts = {}) {
  const p = x0.length;
  const lo = opts.lo ?? -6, hi = opts.hi ?? 6;
  const maxIter = opts.maxIter ?? 40;
  const tol = opts.tol ?? 1e-8;
  const h0 = opts.step ?? 1e-3; // decades; small enough to be local, large enough to clear the ODE solver's own error
  // a start outside the bounds would make every trial step snap to the bound and stall the fit
  let x = Float64Array.from(x0, (v) => Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : lo)));
  const r = new Float64Array(nRes);
  let f = resFn(x, r);
  if (!Number.isFinite(f)) return { x, sse: Infinity, iters: 0, ok: false };
  let lambda = 1e-3, iters = 0, evals = 1;
  const J = new Float64Array(nRes * p);
  const rp = new Float64Array(nRes);
  for (; iters < maxIter; iters++) {
    for (let j = 0; j < p; j++) {
      const xj = Float64Array.from(x);
      // step inwards when the parameter sits on the upper bound
      const h = x[j] + h0 <= hi ? h0 : -h0;
      xj[j] = Math.min(hi, Math.max(lo, x[j] + h));
      const step = xj[j] - x[j];
      if (!step) { for (let i = 0; i < nRes; i++) J[i * p + j] = 0; continue; }
      const fv = resFn(xj, rp); evals++;
      if (!Number.isFinite(fv)) { for (let i = 0; i < nRes; i++) J[i * p + j] = 0; continue; }
      for (let i = 0; i < nRes; i++) J[i * p + j] = (rp[i] - r[i]) / step;
    }
    const JtJ = new Float64Array(p * p), Jtr = new Float64Array(p);
    for (let a = 0; a < p; a++) {
      for (let b = a; b < p; b++) {
        let s = 0;
        for (let i = 0; i < nRes; i++) s += J[i * p + a] * J[i * p + b];
        JtJ[a * p + b] = JtJ[b * p + a] = s;
      }
      let s = 0;
      for (let i = 0; i < nRes; i++) s += J[i * p + a] * r[i];
      Jtr[a] = -s;
    }
    let improved = false;
    for (let attempt = 0; attempt < 12; attempt++) {
      const A = Float64Array.from(JtJ);
      for (let a = 0; a < p; a++) A[a * p + a] += lambda * (JtJ[a * p + a] || 1);
      const dx = solveSym(A, Jtr, p);
      if (!dx) { lambda *= 10; continue; }
      const xn = new Float64Array(p);
      for (let a = 0; a < p; a++) xn[a] = Math.min(hi, Math.max(lo, x[a] + dx[a]));
      const fn = resFn(xn, rp); evals++;
      if (Number.isFinite(fn) && fn < f) {
        const rel = (f - fn) / Math.max(f, 1e-300);
        x = xn; f = fn;
        r.set(rp);
        lambda = Math.max(1e-12, lambda * 0.3);
        improved = true;
        if (rel < tol) return { x, sse: f, iters: iters + 1, evals, ok: true };
        break;
      }
      lambda *= 10;
      if (lambda > 1e12) break;
    }
    if (!improved) break;
  }
  return { x, sse: f, iters, evals, ok: true };
}

export function makeResidualFn(mech, conds, pseudo, sigma, opts = {}) {
  const anchor = opts.anchor !== false && mech.train && mech.train.experiments ? mech.train : null;
  const designProb = conds.length ? withDesignExperiments(mech.problem, conds) : null;
  const designSim = designProb ? createSimulator(designProb, opts.sim || {}) : null;
  const anchorSim = anchor ? createSimulator(anchor, opts.sim || {}) : null;
  const nSp = mech.problem.species.length;
  const fitIndex = mech.problem.fitIndex;
  const p = fitIndex.length;

  // residual layout, fixed: design conditions first, then the anchored experiments
  const dSlots = [];
  conds.forEach((c, ci) => {
    for (const s of c.measured) {
      const si = mech.problem.species.indexOf(s);
      const obs = pseudo && pseudo[ci] && pseudo[ci][s];
      if (si < 0 || !obs) continue;
      for (let ti = 0; ti < obs.length; ti++) {
        if (Number.isFinite(obs[ti]) && sigma[s] > 0) dSlots.push({ ci, si, ti, obs: obs[ti], sd: sigma[s] });
      }
    }
  });
  const aSlots = [];
  if (anchor) {
    const obs = opts.anchorObs || null;
    anchor.experiments.forEach((exp, ei) => {
      for (const d of exp.deps) {
        if (d.kind !== "species") continue;
        const sd = sigma[d.name];
        if (!(sd > 0)) continue;
        const col = obs && obs[ei] ? obs[ei][d.name] : null;
        d.values.forEach((v, ti) => {
          // anchored against what the truth mechanism predicts here, not the real reading: the
          // point is only that the rival must keep describing the old conditions as well
          const target = col ? col[ti] : v;
          if (Number.isFinite(target)) aSlots.push({ ei, si: d.index, ti, obs: target, sd });
        });
      }
    });
  }
  const nRes = dSlots.length + aSlots.length;
  const full = Float64Array.from(mech.params);
  const resFn = (xlog, out) => {
    for (let i = 0; i < p; i++) {
      const v = Math.pow(10, xlog[i]);
      if (!Number.isFinite(v)) { if (out) out.fill(0); return Infinity; }
      full[fitIndex[i]] = v;
    }
    let sse = 0, k = 0;
    if (designSim) {
      for (let ci = 0; ci < designProb.experiments.length; ci++) {
        const o = designSim.simulate(designProb.experiments[ci], full);
        if (!o) { if (out) out.fill(0); return Infinity; }
        designProb.experiments[ci]._out = o;
      }
      for (const sl of dSlots) {
        const y = designProb.experiments[sl.ci]._out[sl.ti * nSp + sl.si];
        const r = (sl.obs - y) / sl.sd;
        if (out) out[k] = r;
        k++; sse += r * r;
      }
    }
    if (anchorSim) {
      for (let ei = 0; ei < anchor.experiments.length; ei++) {
        const o = anchorSim.simulate(anchor.experiments[ei], full);
        if (!o) { if (out) out.fill(0); return Infinity; }
        anchor.experiments[ei]._out = o;
      }
      for (const sl of aSlots) {
        const y = anchor.experiments[sl.ei]._out[sl.ti * nSp + sl.si];
        const r = (sl.obs - y) / sl.sd;
        if (out) out[k] = r;
        k++; sse += r * r;
      }
    }
    return Number.isFinite(sse) ? sse : Infinity;
  };
  return { resFn, nRes, nDesign: dSlots.length, nAnchor: aSlots.length, p, fitIndex };
}

export function simulateProblemLike(problem, params, simOpts = {}) {
  const sim = createSimulator(problem, simOpts || {});
  const n = problem.species.length;
  const full = Float64Array.from(params);
  return problem.experiments.map((exp) => {
    const out = sim.simulate(exp, full);
    const res = {};
    problem.species.forEach((s, i) => {
      res[s] = exp.times.map((_, ti) => (out ? out[ti * n + i] : NaN));
    });
    return res;
  });
}

export function fitMechanism(mech, resFn, nRes, opts = {}) {
  const lo = opts.lo ?? -6, hi = opts.hi ?? 6;
  const x0 = startVector(mech, lo, hi);
  const rand = opts.rand || makeRand(4242);
  const r0 = new Float64Array(nRes);
  const before = resFn(x0, r0);
  let best = { sse: Number.isFinite(before) ? before : Infinity, x: x0, iters: 0, moved: false };
  const starts = [x0];
  // When the rival contains the mechanism being tested - an extra step that can be switched off -
  // the mimic is found by putting the shared constants at the truth's values and the extra ones at
  // their lower bound. Without that start the fit can sit at its own optimum and report a misfit
  // the rival does not really have, which overstates how distinguishable the two are.
  if (opts.truth && opts.truth.problem) {
    const tv = Object.fromEntries(opts.truth.problem.fit.map((k) => [k, opts.truth.params[opts.truth.problem.paramNames.indexOf(k)]]));
    const names = mech.problem.fit;
    if (names.some((k) => !(k in tv))) {
      const xs = new Float64Array(x0.length);
      names.forEach((k, i) => {
        xs[i] = k in tv && tv[k] > 0 ? Math.min(hi, Math.max(lo, Math.log10(tv[k]))) : lo;
      });
      starts.push(xs);
    }
  }
  const nStarts = Math.max(1, opts.nStarts ?? 2);
  for (let s = starts.length; s < nStarts + 1; s++) {
    const xs = new Float64Array(x0.length);
    for (let i = 0; i < x0.length; i++) xs[i] = Math.min(hi, Math.max(lo, x0[i] + (rand() * 2 - 1) * (opts.startSpread ?? 0.75)));
    starts.push(xs);
  }
  for (const xs of starts) {
    const res = lmFit(resFn, xs, nRes, { lo, hi, maxIter: opts.maxIter ?? 30, step: opts.step });
    if (Number.isFinite(res.sse) && res.sse < best.sse) best = { sse: res.sse, x: res.x, iters: res.iters, moved: true };
  }
  return { ...best, before };
}

export function verifySet(mechs, conds, sigma, opts = {}) {
  const pairs = pairList(mechs.length);
  const rows = [];
  const truthRuns = mechs.map((m) => simulateConditions(m.problem, m.params, conds, opts.sim));
  for (let t = 0; t < mechs.length; t++) {
    if (truthRuns[t].some((r) => r.failed)) {
      rows.push({ truth: mechs[t].name, failed: true, reason: "the truth mechanism failed to simulate" });
      continue;
    }
    const pseudo = conds.map((c, ci) => Object.fromEntries(c.measured.map((s) => [s, truthRuns[t][ci][s]])));
    // what the truth would have given at the conditions already run, so "if this one is true"
    // stays coherent across the old data as well as the new
    const anchorObs = mechs[t].train
      ? simulateProblemLike(mechs[t].train, mechs[t].params, opts.sim)
      : null;
    const fits = mechs.map((m) => {
      const { resFn, nRes, nDesign, nAnchor } = makeResidualFn(m, conds, pseudo, sigma, { ...opts, anchorObs });
      if (!nRes) return null;
      const f = fitMechanism(m, resFn, nRes, { ...opts, truth: mechs[t] });
      return { ...f, nRes, nDesign, nAnchor, nk: m.nk, name: m.name };
    });
    const ref = fits[t];
    if (!ref) continue;
    const N = Math.max(2, ref.nRes);
    for (let r = 0; r < mechs.length; r++) {
      if (r === t || !fits[r]) continue;
      const dBic = fits[r].sse - ref.sse + (mechs[r].nk - mechs[t].nk) * Math.log(N);
      rows.push({
        truth: mechs[t].name, rival: mechs[r].name,
        pair: [Math.min(t, r), Math.max(t, r)],
        lambda: fits[r].sse - ref.sse,
        lambdaNoRefit: fits[r].before - ref.before,
        sseTruth: ref.sse, sseRival: fits[r].sse,
        nPoints: ref.nRes, nDesign: ref.nDesign, nAnchor: ref.nAnchor,
        dBic, ok: true,
      });
    }
    if (opts.onStep) opts.onStep(t + 1, mechs.length);
  }
  const ok = rows.filter((x) => x.ok);
  const byPair = pairs.map(([a, b]) => {
    const both = ok.filter((x) => x.pair[0] === a && x.pair[1] === b);
    return {
      names: [mechs[a].name, mechs[b].name],
      dBic: both.length ? Math.min(...both.map((x) => x.dBic)) : NaN,
      lambda: both.length ? Math.min(...both.map((x) => x.lambda)) : NaN,
    };
  });
  return {
    rows, byPair,
    worstDBic: byPair.length ? Math.min(...byPair.map((x) => x.dBic)) : NaN,
    worstLambda: byPair.length ? Math.min(...byPair.map((x) => x.lambda)) : NaN,
  };
}

export function candidateSensitivities(problem, params, cond, opts = {}) {
  const run = simulateConditions(problem, params, [cond], opts)[0];
  if (run.failed) return { run, sens: [], ok: false };
  const h = opts.step ?? 1e-3;
  const sens = [];
  for (const idx of problem.fitIndex) {
    const v = params[idx];
    const base = v > 0 ? Math.log10(v) : -6;
    const up = Float64Array.from(params);
    up[idx] = Math.pow(10, base + h);
    const r = simulateConditions(problem, up, [cond], opts)[0];
    const col = {};
    for (const s of problem.species) {
      col[s] = r.failed ? run[s].map(() => 0) : run[s].map((y, i) => (r[s][i] - y) / h);
    }
    sens.push(col);
  }
  return { run, sens, ok: true };
}

export function flatVec(run, indices, measured, sigma) {
  const out = [];
  for (const s of measured) {
    const sd = sigma[s];
    if (!(sd > 0) || !run[s]) continue;
    for (const i of indices) out.push(run[s][i] / sd);
  }
  return out;
}

export function sensMatrix(entry, indices, measured, sigma) {
  return entry.sens.map((col) => {
    const out = [];
    for (const s of measured) {
      const sd = sigma[s];
      if (!(sd > 0) || !col[s]) continue;
      for (const i of indices) out.push(col[s][i] / sd);
    }
    return out;
  });
}

const subtract = (a, b) => a.map((v, i) => v - b[i]);

export function separationAt(byMech, indices, measured, sigma, pairs) {
  const flat = byMech.map((e) => flatVec(e.run, indices, measured, sigma));
  const S = byMech.map((e) => sensMatrix(e, indices, measured, sigma));
  return pairs.map(([a, b]) => {
    const dirs = [];
    for (const [t, r] of [[a, b], [b, a]]) {
      const gap = subtract(flat[t], flat[r]);
      let raw = 0;
      for (const g of gap) raw += g * g;
      dirs.push({ truth: t, rival: r, raw, projected: projectedLambda(gap, S[r]) });
    }
    return {
      raw: Math.min(dirs[0].raw, dirs[1].raw),
      projected: Math.min(dirs[0].projected, dirs[1].projected),
      perDirection: dirs,
    };
  });
}

export function latinHypercube(nSamples, d, rand = Math.random) {
  const out = [];
  const cols = [];
  for (let j = 0; j < d; j++) {
    const perm = Array.from({ length: nSamples }, (_, i) => i);
    for (let i = nSamples - 1; i > 0; i--) {
      const k = Math.floor(rand() * (i + 1));
      [perm[i], perm[k]] = [perm[k], perm[i]];
    }
    cols.push(perm);
  }
  for (let i = 0; i < nSamples; i++) {
    const row = new Array(d);
    for (let j = 0; j < d; j++) row[j] = (cols[j][i] + rand()) / nSamples;
    out.push(row);
  }
  return out;
}

export function applyKnobs(template, knobs, u) {
  const cond = JSON.parse(JSON.stringify(template));
  knobs.forEach((kn, j) => {
    const t = u[j];
    const val = kn.log
      ? Math.pow(10, Math.log10(Math.max(kn.lo, 1e-12)) + t * (Math.log10(Math.max(kn.hi, 1e-12)) - Math.log10(Math.max(kn.lo, 1e-12))))
      : kn.lo + t * (kn.hi - kn.lo);
    if (kn.kind === "conc") cond.y0[kn.species] = val;
    else if (kn.kind === "tEnd") cond.tEnd = val;
    else if (kn.kind === "addTime") { if (cond.adds[kn.add]) cond.adds[kn.add].t = val; }
    else if (kn.kind === "addVolume") { if (cond.adds[kn.add]) cond.adds[kn.add].volMl = val; }
    else if (kn.kind === "addAmount") {
      const a = cond.adds[kn.add];
      if (a) {
        const sp = (a.species || []).find((x) => x.name === kn.species);
        if (sp) sp.mmol = val;
      }
    }
  });
  return cond;
}

export function greedySet(pool, nPairs, maxE, opts = {}) {
  const allowRepeat = opts.allowRepeat !== false;
  const start = Float64Array.from(opts.start || new Float64Array(nPairs));
  const lam = (i, k) => { const v = pool[i].lambda[k]; return Number.isFinite(v) ? v : 0; };
  const totalsOf = (picks) => {
    const t = Float64Array.from(start);
    for (const i of picks) for (let k = 0; k < nPairs; k++) t[k] += lam(i, k);
    return t;
  };
  const worstOf = (t) => { let w = Infinity; for (let k = 0; k < nPairs; k++) w = Math.min(w, t[k]); return w; };
  const sumOf = (t) => { let s = 0; for (let k = 0; k < nPairs; k++) s += t[k]; return s; };
  /** Sets are compared on the weakest pair first, then on the total, to break ties sensibly. */
  const better = (a, b) => !b || a.worst > b.worst + 1e-12 || (a.worst > b.worst - 1e-12 && a.sum > b.sum + 1e-12);
  const score = (picks) => { const t = totalsOf(picks); return { picks: [...picks], totals: t, worst: worstOf(t), sum: sumOf(t) }; };
  const usable = (picks, i) => allowRepeat || !picks.includes(i);

  // swap each member against the pool while that makes the set stronger
  const improve = (cand) => {
    let best = cand;
    for (let pass = 0; pass < 4; pass++) {
      let moved = false;
      for (let slot = 0; slot < best.picks.length; slot++) {
        for (let i = 0; i < pool.length; i++) {
          if (i === best.picks[slot]) continue;
          const picks = [...best.picks];
          picks[slot] = i;
          if (!allowRepeat && new Set(picks).size !== picks.length) continue;
          const alt = score(picks);
          if (better(alt, best)) { best = alt; moved = true; }
        }
      }
      if (!moved) break;
    }
    return best;
  };

  const out = [];
  let byWorst = [], byWeakest = [], prev = null;
  for (let e = 0; e < maxE; e++) {
    // (a) the addition that lifts the weakest pair of all the most
    let pick = -1, bestCand = null;
    for (let i = 0; i < pool.length; i++) {
      if (!usable(byWorst, i)) continue;
      const alt = score([...byWorst, i]);
      if (better(alt, bestCand)) { bestCand = alt; pick = i; }
    }
    if (pick >= 0) byWorst = [...byWorst, pick];

    // (b) the addition that does most for whichever single pair is weakest right now
    const t = totalsOf(byWeakest);
    let weakest = 0;
    for (let k = 1; k < nPairs; k++) if (t[k] < t[weakest]) weakest = k;
    let pick2 = -1, best2 = -Infinity, best2set = null;
    for (let i = 0; i < pool.length; i++) {
      if (!usable(byWeakest, i)) continue;
      const gain = lam(i, weakest);
      const alt = score([...byWeakest, i]);
      if (gain > best2 + 1e-12 || (gain > best2 - 1e-12 && better(alt, best2set))) { best2 = gain; pick2 = i; best2set = alt; }
    }
    if (pick2 >= 0) byWeakest = [...byWeakest, pick2];

    const options = [];
    if (byWorst.length === e + 1) options.push(improve(score(byWorst)));
    if (byWeakest.length === e + 1) options.push(improve(score(byWeakest)));
    // never go backwards: the previous size plus its best single addition is always available
    if (prev) {
      for (let i = 0; i < pool.length; i++) {
        if (!usable(prev.picks, i)) continue;
        options.push(score([...prev.picks, i]));
      }
    }
    if (!options.length) break;
    let best = null;
    for (const o of options) if (better(o, best)) best = o;
    if (!best) break;
    prev = best;
    byWorst = best.picks.length === e + 1 ? byWorst : byWorst;
    out.push({ size: e + 1, picks: [...best.picks], perPair: Array.from(best.totals), worst: best.worst });
  }
  return out;
}

export function runDesign(spec, onProgress = () => {}) {
  const mechs = spec.mechs;
  const M = mechs.length;
  if (M < 2) throw new Error("two fitted mechanisms are needed to tell mechanisms apart");
  const pairs = pairList(M);
  const nPairs = pairs.length;
  const rand = makeRand(spec.seed ?? 1);
  const simOpts = spec.sim || {};
  const nPoints = Math.max(2, spec.nPoints || 12);
  const placement = spec.timePlacement || "optimized";
  const measureChoices = spec.measureChoices && spec.measureChoices.length
    ? spec.measureChoices
    : [spec.measured || []];

  // ---- candidates
  const knobs = spec.knobs || [];
  const nCand = knobs.length ? Math.max(1, spec.nCandidates || 150) : 0;
  const u = nCand ? latinHypercube(nCand, knobs.length, rand) : [];
  const searched = u.map((row, i) => ({ ...applyKnobs(spec.template, knobs, row), label: `search ${i + 1}`, source: "search", u: row }));
  const manual = (spec.manual || []).map((c, i) => ({ ...clone(c), label: c.label || `yours ${i + 1}`, source: "manual" }));
  const candidates = [...manual, ...searched];
  if (!candidates.length) throw new Error("no candidate conditions: set a range to search or add one by hand");

  // dense grid for each candidate, so sampling times can be chosen afterwards
  const denseN = Math.max(nPoints * 4, 60);
  const withGrid = candidates.map((c) => {
    const tEnd = Number(c.tEnd) > 0 ? Number(c.tEnd) : Math.max(...(c.times || [1]));
    return { ...c, tEnd, times: evenTimes(tEnd, denseN) };
  });

  // ---- phase A: screen every candidate, letting the rival absorb what it can (to first order)
  const key = spec.screen === "raw" ? "raw" : "projected";
  let done = 0;
  const total = withGrid.length;
  const screen = [];
  const chunk = Math.max(1, Math.floor(total / 40) || 1);
  for (let ci = 0; ci < withGrid.length; ci++) {
    const dense = withGrid[ci];
    const byMech = mechs.map((m) => candidateSensitivities(m.problem, m.params, dense, { ...simOpts, step: spec.sensStep }));
    done++;
    if (done % chunk === 0 || done === total) onProgress({ phase: "screen", done, total });
    if (byMech.some((x) => !x.ok)) continue;
    const denseRuns = byMech.map((x) => x.run);
    let best = null;
    for (const measured of measureChoices) {
      if (!measured.length) continue;
      const sigma = sigmaVector(measured, [denseRuns], spec.noise);
      const indices = placement === "optimized"
        ? optimizeTimeIndices(denseRuns, measured, sigma, nPoints, { keepEnd: true })
        : evenIndices(dense.times.length, nPoints);
      const sep = separationAt(byMech, indices, measured, sigma, pairs);
      const lambda = sep.map((s) => s[key]);
      const worst = Math.min(...lambda.map((x) => (Number.isFinite(x) ? x : 0)));
      if (!best || worst > best.worst) {
        best = {
          worst, sep, lambda, measured, sigma, indices,
          cond: { ...candidates[ci], tEnd: dense.tEnd, times: indices.map((i) => dense.times[i]), measured },
          runs: denseRuns.map((r) => subsetRun(r, indices, mechs[0].problem.species.concat(measured))),
          sens: byMech.map((e) => sensMatrix(e, indices, measured, sigma)),
        };
      }
    }
    if (best) screen.push({ index: ci, source: candidates[ci].source, label: candidates[ci].label, ...best });
  }
  if (!screen.length) throw new Error("every candidate failed to simulate - check the starting concentrations and the mechanisms' constants");
  screen.sort((x, y) => y.worst - x.worst);

  // ---- phase B: parameter draws, then a robust re-score of the leaders
  const nDraws = Math.max(0, spec.nDraws ?? 12);
  const drawInfo = [];
  const drawsByMech = mechs.map((m, i) => {
    if (!nDraws || !spec.trainProblems || !spec.trainProblems[i]) { drawInfo.push(null); return []; }
    const r = drawParams(spec.trainProblems[i], m.params, { nDraws, rand, sim: simOpts, fallbackDex: spec.fallbackDex });
    drawInfo.push({ mech: m.name, ...r.info });
    onProgress({ phase: "draws", done: i + 1, total: M });
    return r.draws;
  });
  const haveDraws = drawsByMech.some((d) => d.length);
  const nRobust = Math.min(screen.length, Math.max(1, spec.nRobust ?? 24));
  const leaders = screen.slice(0, nRobust);
  leaders.forEach((cand, i) => {
    if (haveDraws) {
      const idx = cand.cond.times.map((_, k) => k); // draws are simulated at the chosen times
      const flats = mechs.map((m, mi) => drawsByMech[mi].map((pv) => {
        const r = simulateConditions(m.problem, pv, [cand.cond], simOpts)[0];
        return r.failed ? null : flatVec(r, idx, cand.measured, cand.sigma);
      }).filter(Boolean));
      cand.robust = pairs.map(([a, b], k) => {
        const vals = [];
        for (const [t, r] of [[a, b], [b, a]]) {
          for (const fa of flats[t]) for (const fb of flats[r]) {
            const L = projectedLambda(subtract(fa, fb), cand.sens[r]);
            if (Number.isFinite(L)) vals.push(L);
          }
        }
        const point = cand.lambda[k];
        if (!vals.length) return { min: point, p10: point, median: point, point, n: 0 };
        vals.sort((x, y) => x - y);
        const q = (f) => vals[Math.min(vals.length - 1, Math.max(0, Math.floor(f * (vals.length - 1))))];
        return { min: vals[0], p10: q(0.1), median: q(0.5), point, n: vals.length };
      });
      cand.worstRobust = Math.min(...cand.robust.map((r) => (Number.isFinite(r.p10) ? r.p10 : 0)));
    } else {
      cand.robust = pairs.map((_, k) => ({ min: cand.lambda[k], p10: cand.lambda[k], median: cand.lambda[k], point: cand.lambda[k], n: 0 }));
      cand.worstRobust = cand.worst;
    }
    if (spec.speciesAdvice !== false) cand.bySpecies = speciesAdvice(mechs, cand.cond, spec.noise, pairs, simOpts);
    onProgress({ phase: "robust", done: i + 1, total: leaders.length });
  });
  const rankBy = spec.rank === "point" || !haveDraws ? "worst" : "worstRobust";
  leaders.sort((x, y) => y[rankBy] - x[rankBy]);

  // ---- phase C: greedy sets of 1..maxExperiments
  const maxE = Math.min(8, Math.max(1, spec.maxExperiments || 3));
  const pool = leaders.map((c) => ({ cond: c.cond, lambda: rankBy === "worst" ? c.lambda : c.robust.map((r) => r.p10) }));
  const sets = greedySet(pool, nPairs, maxE, { allowRepeat: spec.allowRepeat !== false });

  // ---- phase D: run the chosen sets as thought experiments, old data included
  const nVerify = Math.min(sets.length, Math.max(0, spec.nVerify ?? 2));
  // the set the person would actually run comes first, then the single best experiment, then the
  // sizes in between: with only one refit to spare, the honest answer should be about the whole set
  const order = [];
  for (const i of [sets.length - 1, 0, ...sets.map((_, k) => k)]) if (!order.includes(i) && i >= 0) order.push(i);
  const verify = [];
  for (let vi = 0; vi < nVerify; vi++) {
    const si = order[vi];
    const set = sets[si];
    if (!set) continue;
    const conds = set.picks.map((i) => pool[i].cond);
    // one noise scale for every species either measured now or measured before
    const designSpecies = [...new Set(conds.flatMap((c) => c.measured))];
    const trainSpecies = [...new Set(mechs.flatMap((m) => (m.train ? m.train.experiments.flatMap((e) => e.deps.filter((d) => d.kind === "species").map((d) => d.name)) : [])))];
    const allRuns = mechs.map((m) => simulateConditions(m.problem, m.params, conds, simOpts));
    const sigma = sigmaVector([...new Set([...designSpecies, ...trainSpecies])], allRuns, spec.noise);
    if (spec.sigmaFixed) Object.assign(sigma, spec.sigmaFixed);
    const v = verifySet(mechs, conds, sigma, {
      sim: simOpts, maxIter: spec.refitIters ?? 30, nStarts: spec.refitStarts ?? 2,
      anchor: spec.anchor !== false, rand,
      onStep: (d, t) => onProgress({ phase: "verify", done: vi * t + d, total: nVerify * t }),
    });
    verify.push({ size: set.size, sigma, ...v });
  }

  verify.sort((a, b) => a.size - b.size);
  return {
    pairs: pairs.map(([a, b]) => ({ a, b, names: [mechs[a].name, mechs[b].name] })),
    mechs: mechs.map((m) => ({ name: m.name, nk: m.nk })),
    candidates: leaders.map((c) => ({
      label: c.label, source: c.source, cond: c.cond, measured: c.measured,
      lambda: c.lambda, worst: c.worst,
      raw: c.sep.map((s) => s.raw),
      perDirection: c.sep.map((s) => s.perDirection.map((d) => ({ truth: mechs[d.truth].name, rival: mechs[d.rival].name, raw: d.raw, projected: d.projected }))),
      robust: c.robust ? c.robust.map((r) => ({ min: r.min, p10: r.p10, median: r.median, point: r.point, n: r.n })) : null,
      worstRobust: c.worstRobust,
      sigma: c.sigma,
      bySpecies: c.bySpecies || null,
      curves: c.runs.map((r, mi) => ({ mech: mechs[mi].name, time: r.time, series: Object.fromEntries(c.measured.map((s) => [s, r[s]])) })),
    })),
    screened: screen.length,
    sets: sets.map((s) => ({ ...s, conds: s.picks.map((i) => pool[i].cond) })),
    verify,
    draws: drawInfo,
    haveDraws,
    rankBy,
  };
}

export function speciesAdvice(mechs, cond, noise, pairs, simOpts = {}) {
  const species = mechs[0].problem.species.filter((s) => mechs.every((m) => m.problem.species.includes(s)));
  const idx = cond.times.map((_, i) => i);
  const byMech = mechs.map((m) => candidateSensitivities(m.problem, m.params, cond, simOpts));
  if (byMech.some((x) => !x.ok)) return null;
  const out = {};
  for (const s of species) {
    const sigma = sigmaVector([s], [byMech.map((e) => e.run)], noise);
    if (!(sigma[s] > 0)) continue;
    const sep = separationAt(byMech, idx, [s], sigma, pairs);
    out[s] = Math.min(...sep.map((x) => (Number.isFinite(x.projected) ? x.projected : 0)));
  }
  return out;
}
