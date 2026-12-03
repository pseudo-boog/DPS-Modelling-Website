// RE-ADD Modeler - reaction orders from rates (the Orders tab).
//
// Estimates the orders of a rate law straight from the time courses, without a mechanism:
//   * rates R = ±d[X]/dt by finite differences between consecutive samples
//   * every sampling interval that does not span an addition is one equation
//       ln R = ln k + Σ n_j ln[Y_j]  (+ inhibition term)
//     so a run with additions (DPS) or several runs pooled together (OFAT) over-determine the orders
//   * concentrations are the mean of the two samples ("measured") or, for species that are only
//     charged (e.g. the catalyst), the first-row value carried through every addition's dilution
//     and added amount ("charged") - the same arithmetic as the model's re-addition events
//   * models: power law, power law × [I]^d, and saturating inhibition k Π[Y]^n / (1 + K[I]);
//     least squares on ln R, standard errors from the covariance, BIC = n ln(SSE/n) + p ln n
//   * the rate-ratio solution across additions: ln(R_after/R_before) = Σ n_j ln(Y_after/Y_before)
// Plain ES module with no dependencies: used by the page and by Node tests.

export const ORDER_MODELS = [
  { id: "power", name: "Power law", csv: "power law", formula: "R = k Π[Y]ⁿ" },
  { id: "power_inh", name: "Power law × [I]ᵈ", csv: "power law x [I]^d", formula: "R = k Π[Y]ⁿ [I]ᵈ", inhibition: true },
  { id: "sat_inh", name: "Saturating inhibition", csv: "saturating inhibition 1/(1+K[I])", formula: "R = k Π[Y]ⁿ / (1 + K[I])", inhibition: true },
];
export const ORDER_DEFAULTS = { minRate: "2e-5", minConc: "2e-3", minInhib: "1e-3" };

const num = (v) => Number(String(v)); // PyNum, number or string

// ---------------------------------------------------------------- linear algebra

/** Thin SVD of an n×p matrix (array of rows) by one-sided Jacobi rotations: {U (n×p rows), s, V (p×p rows)}. */
export function svd(A) {
  const n = A.length, p = n ? A[0].length : 0;
  const U = A.map((r) => Float64Array.from(r));
  const V = Array.from({ length: p }, (_, i) => { const r = new Float64Array(p); r[i] = 1; return r; });
  for (let sweep = 0; sweep < 80; sweep++) {
    let off = 0;
    for (let i = 0; i < p - 1; i++) {
      for (let j = i + 1; j < p; j++) {
        let a = 0, b = 0, g = 0;
        for (let k = 0; k < n; k++) { const ui = U[k][i], uj = U[k][j]; a += ui * ui; b += uj * uj; g += ui * uj; }
        if (g === 0 || a === 0 || b === 0) continue;
        const conv = Math.abs(g) / Math.sqrt(a * b);
        if (conv > off) off = conv;
        if (conv < 1e-15) continue;
        const zeta = (b - a) / (2 * g);
        const t = (zeta >= 0 ? 1 : -1) / (Math.abs(zeta) + Math.sqrt(1 + zeta * zeta));
        const c = 1 / Math.sqrt(1 + t * t), s = c * t;
        for (let k = 0; k < n; k++) { const ui = U[k][i], uj = U[k][j]; U[k][i] = c * ui - s * uj; U[k][j] = s * ui + c * uj; }
        for (let k = 0; k < p; k++) { const vi = V[k][i], vj = V[k][j]; V[k][i] = c * vi - s * vj; V[k][j] = s * vi + c * vj; }
      }
    }
    if (off < 1e-15) break;
  }
  const s = new Float64Array(p);
  for (let i = 0; i < p; i++) {
    let q = 0;
    for (let k = 0; k < n; k++) q += U[k][i] * U[k][i];
    s[i] = Math.sqrt(q);
    if (s[i] > 0) for (let k = 0; k < n; k++) U[k][i] /= s[i];
  }
  return { U, s, V };
}

/**
 * Least squares X b ≈ y as numpy.linalg.lstsq (rcond=None) plus numpy's pinv(XᵀX) for the covariance.
 * Returns {beta, res, sse, cov (pinv(XᵀX)), rank, cond}.
 */
export function lstsq(X, y) {
  const n = X.length, p = X[0].length;
  const { U, s, V } = svd(X);
  const smax = Math.max(...s);
  const cut = 2.220446049250313e-16 * Math.max(n, p) * smax;
  const beta = new Float64Array(p);
  let rank = 0;
  for (let k = 0; k < p; k++) {
    if (!(s[k] > cut)) continue;
    rank++;
    let uy = 0;
    for (let i = 0; i < n; i++) uy += U[i][k] * y[i];
    for (let j = 0; j < p; j++) beta[j] += V[j][k] * uy / s[k];
  }
  const res = new Float64Array(n);
  let sse = 0;
  for (let i = 0; i < n; i++) {
    let f = 0;
    for (let j = 0; j < p; j++) f += X[i][j] * beta[j];
    res[i] = y[i] - f;
    sse += res[i] * res[i];
  }
  const cov = pinvGram(V, s);
  const smin = Math.min(...s);
  return { beta: Array.from(beta), res, sse, cov, rank, cond: smin > 0 ? smax / smin : Infinity };
}

/** numpy.linalg.pinv(XᵀX) (rcond 1e-15) from the SVD of X. */
function pinvGram(V, s) {
  const p = s.length;
  const s2max = Math.max(...Array.from(s, (x) => x * x));
  const C = Array.from({ length: p }, () => new Float64Array(p));
  for (let k = 0; k < p; k++) {
    const s2 = s[k] * s[k];
    if (!(s2 > 1e-15 * s2max)) continue;
    for (let i = 0; i < p; i++) for (let j = 0; j < p; j++) C[i][j] += V[i][k] * V[j][k] / s2;
  }
  return C;
}
/** pinv(JᵀJ) for a Jacobian given as rows. */
function pinvJtJ(J) { const { s, V } = svd(J); return pinvGram(V, s); }

// ---------------------------------------------------------------- additions

/**
 * A file's re-additions (the internal form: [[{species, rct_volume_ml, added_vol_ml, mmol, time_re_add}, ...], ...],
 * combined volume on the first species of an event) as {t, rct, newVol, ratio, added, adds: [{species, mmol}]}, by time.
 * `added` is false for an event that adds neither volume nor substance.
 */
export function additionEvents(events = []) {
  return events.map((raEvent) => {
    const ra = raEvent[0];
    const rct = num(ra.rct_volume_ml), add = num(ra.added_vol_ml), newVol = rct + add;
    const adds = raEvent.map((x) => ({ species: String(x.species), mmol: num(x.mmol) }));
    return { t: num(ra.time_re_add), rct, newVol, ratio: rct / newVol, adds, added: add > 0 || adds.some((a) => a.mmol > 0) };
  }).sort((a, b) => a.t - b.t);
}

/** Concentration of a species that is only charged: `start` taken through every addition before time t. */
export function chargedConcentration(start, events, species, t) {
  let c = start;
  for (const ev of events) {
    if (!(ev.t > 0) || !(t > ev.t)) continue; // at(time >= T) with T <= 0 never fires
    const a = ev.adds.find((x) => x.species === species);
    c = a ? (c * ev.rct + a.mmol) / ev.newVol : c * ev.ratio;
  }
  return c;
}

const finite = (v) => typeof v === "number" && Number.isFinite(v);
/** First-row value of a column (first finite value if the first row is empty), or 0 if it has none. */
export function startValue(table, species) {
  const col = table.data[species];
  if (!col) return 0;
  if (finite(col[0])) return col[0];
  for (const v of col) if (finite(v)) return v;
  return 0;
}
/** True if a column has numbers after the first row (a time course), not just a starting amount. */
export function isMeasured(table, species) {
  const col = table.data[species];
  if (!col) return false;
  let k = 0;
  for (let i = 1; i < col.length; i++) if (finite(col[i])) k++;
  return k >= 2;
}

// ---------------------------------------------------------------- intervals

/**
 * Rate intervals of one time course.
 * spec: {rate: {species, sign (+1 formed, -1 consumed)}, terms: [{species, source}], inhibitor: [{species, source}],
 *        minRate, minConc, minInhib}; source is "measured" (mean of the two samples) or "charged".
 * Samples missing the rate species or a measured species are skipped (the rate then spans the gap).
 * Returns [{t0, t1, t, R, x: [per term], I, used, reason}].
 */
export function rateIntervals(table, events, spec) {
  const T = table.data.time;
  const need = [spec.rate.species, ...spec.terms.filter((x) => x.source === "measured").map((x) => x.species), ...(spec.inhibitor || []).filter((x) => x.source === "measured").map((x) => x.species)];
  for (const s of need) if (!table.data[s]) throw new Error(`no "${s}" column`);
  const keep = [];
  for (let i = 0; i < table.nrows; i++) if (finite(T[i]) && need.every((s) => finite(table.data[s][i]))) keep.push(i);
  const starts = {};
  for (const x of [...spec.terms, ...(spec.inhibitor || [])]) if (x.source === "charged") starts[x.species] = startValue(table, x.species);
  const conc = (x, i, j, t) => (x.source === "measured" ? (table.data[x.species][i] + table.data[x.species][j]) / 2 : chargedConcentration(starts[x.species], events, x.species, t));
  const minRate = Math.max(num(spec.minRate), 0), minConc = Math.max(num(spec.minConc), 0), minInhib = Math.max(num(spec.minInhib), 0);
  const hasInh = spec.inhibitor && spec.inhibitor.length > 0;
  const P = table.data[spec.rate.species];
  const out = [];
  for (let k = 0; k + 1 < keep.length; k++) {
    const i = keep[k], j = keep[k + 1];
    const t0 = T[i], t1 = T[j], t = (t0 + t1) / 2;
    const row = { t0, t1, t, R: NaN, x: [], I: NaN, used: false, reason: "" };
    out.push(row);
    const ev = events.find((e) => t0 < e.t && e.t <= t1);
    if (ev) { row.reason = `spans the addition at ${ev.t}`; continue; }
    if (!(t1 > t0)) { row.reason = "time does not increase"; continue; }
    row.R = spec.rate.sign * (P[j] - P[i]) / (t1 - t0);
    row.x = spec.terms.map((x) => conc(x, i, j, t));
    if (hasInh) row.I = spec.inhibitor.reduce((a, x) => a + conc(x, i, j, t), 0);
    if (!(row.R > minRate)) { row.reason = `rate ≤ ${spec.minRate}`; continue; }
    const low = spec.terms.findIndex((x, n) => !(row.x[n] > (x.source === "measured" ? minConc : 0)));
    if (low >= 0) { row.reason = `${spec.terms[low].species} ≤ ${spec.terms[low].source === "measured" ? spec.minConc : 0}`; continue; }
    if (hasInh && !(row.I > minInhib)) { row.reason = `[I] ≤ ${spec.minInhib}`; continue; }
    row.used = true;
  }
  return out;
}

// ---------------------------------------------------------------- fits

const bicOf = (sse, n, p) => n * Math.log(sse / n) + p * Math.log(n);

/**
 * Fits one model to the used intervals (rows with x, I, R). Constant terms (e.g. the catalyst in a single
 * run without additions) can't be told apart from k: they are left out and reported as such.
 * Returns {model, n, p, orders, se, inh: {kind, value, se, limit}, lnk, sse, bic, fitted, dropped, problem}.
 */
export function fitOrderModel(rows, nTerms, model) {
  const n = rows.length;
  const base = { model, n, p: 0, orders: Array(nTerms).fill(NaN), se: Array(nTerms).fill(NaN), inh: null, lnk: NaN, sse: NaN, bic: NaN, fitted: [], dropped: [], problem: null };
  if (!n) return { ...base, problem: "no usable intervals" };
  const y = rows.map((r) => Math.log(r.R));
  const L = Array.from({ length: nTerms }, (_, j) => rows.map((r) => Math.log(r.x[j])));
  const keep = [];
  L.forEach((col, j) => {
    const lo = Math.min(...col), hi = Math.max(...col);
    if (hi - lo <= 1e-9 * (1 + Math.abs(hi))) base.dropped.push(j); else keep.push(j);
  });
  const lnI = model === "power" ? null : rows.map((r) => Math.log(r.I));
  if (lnI && Math.max(...lnI) - Math.min(...lnI) <= 1e-9 * (1 + Math.abs(Math.max(...lnI)))) return { ...base, problem: "[I] does not change in these data" };
  const design = (extra) => rows.map((_, i) => [1, ...keep.map((j) => L[j][i]), ...(extra ? [extra[i]] : [])]);
  const p = 1 + keep.length + (model === "power" ? 0 : 1);
  if (n <= p) return { ...base, p, problem: `${n} usable intervals for ${p} parameters` };
  const place = (beta, se) => {
    const o = Array(nTerms).fill(NaN), s = Array(nTerms).fill(NaN);
    keep.forEach((j, q) => { o[j] = beta[1 + q]; s[j] = se[1 + q]; });
    return { orders: o, se: s };
  };

  if (model === "power" || model === "power_inh") {
    const X = design(lnI);
    const fit = lstsq(X, y);
    const s2 = fit.sse / (n - p);
    const se = fit.cov.map((r, i) => Math.sqrt(Math.max(s2 * r[i], 0)));
    const { orders, se: seO } = place(fit.beta, se);
    const out = { ...base, p, orders, se: seO, lnk: fit.beta[0], sse: fit.sse, bic: bicOf(fit.sse, n, p), fitted: X.map((row) => Math.exp(row.reduce((a, v, q) => a + v * fit.beta[q], 0))) };
    if (model === "power_inh") out.inh = { kind: "order", value: fit.beta[p - 1], se: se[p - 1], limit: null };
    if (fit.rank < X[0].length) out.problem = "some terms change together in these data (collinear); their orders are not determined";
    return out;
  }

  // saturating inhibition: for a fixed K the model is linear in ln k and the orders, so minimise the
  // sum of squares over ln K (grid, then golden section) - the global minimum, not just a local one
  const Iv = rows.map((r) => r.I);
  const X0 = design(null);
  const sseAt = (lK) => {
    const K = Math.exp(lK);
    const z = y.map((v, i) => v + Math.log1p(K * Iv[i]));
    return lstsq(X0, z);
  };
  const Imin = Math.min(...Iv), Imax = Math.max(...Iv);
  const lo = Math.log(1e-3 / Imax), hi = Math.log(1e3 / Imin);
  const steps = 240;
  let bestI = 0, bestS = Infinity;
  const grid = [];
  for (let g = 0; g <= steps; g++) {
    const lK = lo + (hi - lo) * g / steps;
    const s = sseAt(lK).sse;
    grid.push(s);
    if (s < bestS) { bestS = s; bestI = g; }
  }
  const h = (hi - lo) / steps;
  let limit = null, lK;
  // the ends of the range are limits: K -> 0 is the power law, K -> ∞ is the power law × [I]^-1
  const sse0 = lstsq(X0, y).sse;
  if (bestI === 0 && sse0 <= bestS * (1 + 1e-12)) limit = "zero";
  else if (bestI === steps) limit = "infinite";
  if (!limit) {
    let a = lo + h * Math.max(bestI - 1, 0), b = lo + h * Math.min(bestI + 1, steps);
    const gr = (Math.sqrt(5) - 1) / 2;
    let c = b - gr * (b - a), d = a + gr * (b - a), fc = sseAt(c).sse, fd = sseAt(d).sse;
    for (let it = 0; it < 200 && b - a > 1e-12; it++) {
      if (fc < fd) { b = d; d = c; fd = fc; c = b - gr * (b - a); fc = sseAt(c).sse; }
      else { a = c; c = d; fc = fd; d = a + gr * (b - a); fd = sseAt(d).sse; }
    }
    lK = (a + b) / 2;
    if (sse0 <= sseAt(lK).sse) limit = "zero";
  }
  if (limit === "zero") {
    const fit = lstsq(X0, y);
    const s2 = fit.sse / (n - p);
    const se = fit.cov.map((r, i) => Math.sqrt(Math.max(s2 * r[i], 0)));
    const { orders, se: seO } = place(fit.beta, se);
    return { ...base, p, orders, se: seO, lnk: fit.beta[0], sse: fit.sse, bic: bicOf(fit.sse, n, p), inh: { kind: "K", value: 0, se: NaN, limit }, fitted: X0.map((row) => Math.exp(row.reduce((a2, v, q) => a2 + v * fit.beta[q], 0))) };
  }
  if (limit === "infinite") lK = hi;
  const K = Math.exp(lK);
  const fit = sseAt(lK);
  // covariance from the Jacobian at the optimum, as scipy's least_squares result is used: sse/(n-p) · pinv(JᵀJ)
  const J = X0.map((row, i) => [...row, -K * Iv[i] / (1 + K * Iv[i])]);
  const C = pinvJtJ(J);
  const s2 = fit.sse / (n - p);
  const se = C.map((r, i) => Math.sqrt(Math.max(s2 * r[i], 0)));
  const { orders, se: seO } = place(fit.beta, se);
  return {
    ...base, p, orders, se: seO, lnk: fit.beta[0], sse: fit.sse, bic: bicOf(fit.sse, n, p),
    inh: { kind: "K", value: K, se: K * se[p - 1], limit },
    fitted: X0.map((row, i) => Math.exp(row.reduce((a2, v, q) => a2 + v * fit.beta[q], 0)) / (1 + K * Iv[i])),
    problem: fit.rank < X0[0].length ? "some terms change together in these data (collinear); their orders are not determined" : null,
  };
}

// ---------------------------------------------------------------- rate ratios across additions

/**
 * The rate-ratio solution: for every addition (that adds volume or substance), the interval just before and
 * the one just after give ln(R2/R1) = Σ n_j ln(Y2_j/Y1_j). As many additions as terms: solved exactly;
 * more: least squares; fewer: not determined. Returns {orders, nEq, solved, problem}.
 */
export function rateRatioOrders(table, events, spec) {
  const terms = spec.terms;
  const used = events.filter((e) => e.added && e.t > 0);
  const empty = (problem) => ({ orders: terms.map(() => NaN), nEq: used.length, solved: false, problem });
  if (!used.length) return empty("no additions");
  if (used.length < terms.length) return empty(`needs ${terms.length} additions for ${terms.length} orders, has ${used.length}`);
  const T = table.data.time;
  const need = [spec.rate.species, ...terms.filter((x) => x.source === "measured").map((x) => x.species)];
  const keep = [];
  for (let i = 0; i < table.nrows; i++) if (finite(T[i]) && need.every((s) => finite(table.data[s][i]))) keep.push(i);
  const P = table.data[spec.rate.species];
  const starts = {};
  for (const x of terms) if (x.source === "charged") starts[x.species] = startValue(table, x.species);
  const at = (k) => {
    const i = keep[k], j = keep[k + 1], t = (T[i] + T[j]) / 2;
    return { R: spec.rate.sign * (P[j] - P[i]) / (T[j] - T[i]), x: terms.map((x) => (x.source === "measured" ? (table.data[x.species][i] + table.data[x.species][j]) / 2 : chargedConcentration(starts[x.species], events, x.species, t))) };
  };
  const M = [], r = [];
  for (const ev of used) {
    let pre = -1, post = -1;
    for (let k = 0; k + 1 < keep.length; k++) if (T[keep[k + 1]] < ev.t) pre = k;
    for (let k = 0; k + 1 < keep.length; k++) if (T[keep[k]] >= ev.t) { post = k; break; }
    if (pre < 0 || post < 0) return empty(`no samples on both sides of the addition at ${ev.t}`);
    const a = at(pre), b = at(post);
    if (!(a.R > 0) || !(b.R > 0)) return empty(`the rate ${a.R > 0 ? "after" : "before"} the addition at ${ev.t} is not positive`);
    M.push(terms.map((_, n) => Math.log(b.x[n] / a.x[n])));
    r.push(Math.log(b.R / a.R));
  }
  if (!terms.length) return { orders: [], nEq: used.length, solved: true, problem: null };
  const fit = lstsq(M, r);
  if (fit.rank < terms.length || fit.cond > 1e12) return empty("the additions don't change the terms independently");
  return { orders: fit.beta, nEq: used.length, solved: true, problem: null };
}

// ---------------------------------------------------------------- data sets

/**
 * Everything for one data set: one file, or several pooled into one fit (one k for all).
 * files: [{name, table, events (from additionEvents)}]. Returns {intervals: [{file, rows}], used, fits, rateRatio}.
 */
export function analyseDataSet(files, spec) {
  const intervals = files.map((f) => ({ file: f.name, rows: rateIntervals(f.table, f.events, spec) }));
  const used = intervals.flatMap((x) => x.rows.filter((r) => r.used).map((r) => ({ ...r, file: x.file })));
  const models = ORDER_MODELS.filter((m) => !m.inhibition || (spec.inhibitor && spec.inhibitor.length));
  const fits = models.map((m) => fitOrderModel(used, spec.terms.length, m.id));
  const ok = fits.filter((f) => Number.isFinite(f.bic));
  const min = ok.length ? Math.min(...ok.map((f) => f.bic)) : NaN;
  for (const f of fits) f.delta = Number.isFinite(f.bic) ? f.bic - min : NaN;
  const rateRatio = files.length === 1 && files[0].events.some((e) => e.added) ? rateRatioOrders(files[0].table, files[0].events, spec) : null;
  return { intervals, used, fits, rateRatio };
}

// ---------------------------------------------------------------- defaults

/** Net change of a column from reaction alone (sums of changes between samples that don't span an addition). */
function reactionTrend(table, events, species) {
  const T = table.data.time, col = table.data[species];
  let d = 0, prev = -1;
  for (let i = 0; i < table.nrows; i++) {
    if (!finite(col[i]) || !finite(T[i])) continue;
    if (prev >= 0 && !events.some((e) => T[prev] < e.t && e.t <= T[i])) d += col[i] - col[prev];
    prev = i;
  }
  return d;
}

/**
 * Species that can enter the rate law and how they look in the data: columns of the time courses and species
 * that only appear in additions. [{species, measured, column, added, trend}] (trend > 0: formed by the reaction).
 * files: [{table, events}].
 */
export function orderCandidates(files) {
  const names = [];
  for (const f of files) for (const c of f.table.columns) if (c !== "time" && !c.startsWith("event") && !names.includes(c)) names.push(c);
  const added = new Set(files.flatMap((f) => f.events.flatMap((e) => e.adds.filter((a) => a.mmol > 0).map((a) => a.species))));
  for (const s of added) if (!names.includes(s)) names.push(s);
  return names.map((s) => {
    const withCol = files.filter((f) => f.table.data[s]);
    return {
      species: s, column: withCol.length > 0, added: added.has(s),
      measured: withCol.length > 0 && withCol.every((f) => isMeasured(f.table, s)),
      trend: withCol.reduce((a, f) => a + reactionTrend(f.table, f.events, s), 0),
    };
  });
}

/** The rate species chosen by default: a column named like a product, else the one the reaction forms most. */
export function defaultRateSpecies(cands) {
  const measured = cands.filter((c) => c.measured);
  if (!measured.length) return null;
  const named = measured.find((c) => /^(p|prod|product)(\b|_|\d)/i.test(c.species));
  if (named) return { species: named.species, sign: 1 };
  const up = [...measured].sort((a, b) => b.trend - a.trend)[0];
  if (up.trend > 0) return { species: up.species, sign: 1 };
  const down = [...measured].sort((a, b) => a.trend - b.trend)[0];
  return { species: down.species, sign: -1 };
}
