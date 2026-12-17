// RE-ADD Modeler - reaction orders from rates (the Orders tab).
//
// Estimates the orders of a rate law straight from the time courses, without a mechanism:
//   * rates R = ±d[X]/dt from the samples between additions: the slope over a window of samples
//     (2 = consecutive samples, i.e. finite differences)
//   * every window that does not span an addition is one equation
//       ln R = ln k + Σ n_j ln[Y_j]  (- ln(1 + Σ K_i [X_i])  or  + d ln[X])
//     so a run with additions (DPS) or several runs pooled together (OFAT) over-determine the orders
//   * concentrations are the window mean ("measured") or, for species that are only charged (e.g. the catalyst),
//     the first-row value carried through every addition's dilution and added amount ("charged") - the same
//     arithmetic as the model's re-addition events
//   * species that may bind the catalyst (products, substrates that saturate it, additives) enter as
//     1/(1 + K[X]): the free-catalyst fraction when they bind it reversibly; each alone and all together
//   * least squares on ln R, standard errors from the covariance, BIC = n ln(SSE/n) + p ln n
//   * the rate-ratio solution across additions: ln(R_after/R_before) = Σ n_j ln(Y_after/Y_before)
//   * or fitted to the concentration curve of the rate species: the rate law integrated between samples (each
//     segment between additions from its own fitted starting value) - uses every sample, so slow effects late
//     in a run (inhibition, deactivation) show up even where single rates are lost in the noise
//   * species that deactivate the catalyst: the active catalyst decays as d[cat]/dt = -kd [X] [cat]
//   * off-cycle loss of the catalyst: on its own (-kd [cat]), or from the intermediate that waits for Y (ligand loss
//     from cat1 in cat1 + Y -> cat + P: -κ R/[Y], it competes with turnover); either may be reversed by a species L
//     (free ligand brings the catalyst back): ÷ (1 + K[L])
// Plain ES module with no dependencies: used by the page (in orders-worker.js) and by Node tests.

/** Settings of the Orders tab; empty thresholds are automatic (relative to each file's data). */
export const ORDER_DEFAULTS = { minRate: "", minConc: "", minInhib: "", window: "2", fitTo: "curves" };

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
/** Solves a small dense system by Gaussian elimination with partial pivoting (null if singular). */
function solveSmall(M, b) {
  const n = b.length, A = M.map((r, i) => [...r, b[i]]);
  for (let k = 0; k < n; k++) {
    let p = k;
    for (let i = k + 1; i < n; i++) if (Math.abs(A[i][k]) > Math.abs(A[p][k])) p = i;
    if (!(Math.abs(A[p][k]) > 0) || !Number.isFinite(A[p][k])) return null;
    [A[k], A[p]] = [A[p], A[k]];
    for (let i = k + 1; i < n; i++) { const f = A[i][k] / A[k][k]; for (let j = k; j <= n; j++) A[i][j] -= f * A[k][j]; }
  }
  const x = Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) { let v = A[i][n]; for (let j = i + 1; j < n; j++) v -= A[i][j] * x[j]; x[i] = v / A[i][i]; }
  return x.every(Number.isFinite) ? x : null;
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

// ---------------------------------------------------------------- rates

const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;

/**
 * Every rate window of a time course, before any threshold. Samples missing the rate species or a measured species
 * are skipped. The samples between two additions form a segment; each segment is cut into windows of `window`
 * samples that share their end samples (window 2 = consecutive samples). A window's rate is the slope of a straight
 * line through its samples (for two samples the difference quotient), its concentrations the mean of its samples
 * ("measured") or the charged value at its mean time ("charged"). Between segments a row marks the pair of samples
 * that spans the addition. Returns [{t0, t1, t, n, R, x: [per term], b: [per binder], span}].
 */
function rateWindows(table, events, spec) {
  const T = table.data.time;
  const binders = spec.binders || [];
  const measured = (list) => list.filter((x) => x.source === "measured").map((x) => x.species);
  const need = [...new Set([spec.rate.species, ...measured(spec.terms), ...measured(binders)])];
  for (const s of need) if (!table.data[s]) throw new Error(`no "${s}" column`);
  const starts = {};
  for (const x of [...spec.terms, ...binders]) if (x.source === "charged") starts[x.species] = startValue(table, x.species);
  const segs = [];
  let cur = [], prev = -1, spans = [];
  for (let i = 0; i < table.nrows; i++) {
    if (!finite(T[i]) || !need.every((s) => finite(table.data[s][i]))) continue;
    const ev = prev >= 0 ? events.find((e) => T[prev] < e.t && e.t <= T[i]) : null;
    if (ev) { segs.push(cur); spans.push({ i: prev, j: i, ev }); cur = []; }
    cur.push(i);
    prev = i;
  }
  segs.push(cur);
  const w = Math.max(2, Math.floor(Number(spec.window) || 2));
  const P = table.data[spec.rate.species];
  const at = (x, idx, t) => (x.source === "measured" ? (idx.length === 2 ? (table.data[x.species][idx[0]] + table.data[x.species][idx[1]]) / 2 : mean(idx.map((i) => table.data[x.species][i]))) : chargedConcentration(starts[x.species], events, x.species, t));
  const row = (idx) => {
    const ts = idx.map((i) => T[i]);
    const t0 = ts[0], t1 = ts[ts.length - 1];
    const t = idx.length === 2 ? (t0 + t1) / 2 : mean(ts);
    let slope;
    if (idx.length === 2) slope = (P[idx[1]] - P[idx[0]]) / (t1 - t0);
    else {
      const ys = idx.map((i) => P[i]), ym = mean(ys);
      let sxy = 0, sxx = 0;
      ts.forEach((v, q) => { sxy += (v - t) * (ys[q] - ym); sxx += (v - t) * (v - t); });
      slope = sxy / sxx;
    }
    return { t0, t1, t, n: idx.length, idx, R: spec.rate.sign * slope, x: spec.terms.map((x) => at(x, idx, t)), b: binders.map((x) => at(x, idx, t)), span: null };
  };
  const out = [];
  segs.forEach((seg, k) => {
    for (let s = 0; s + 1 < seg.length;) {
      const e = Math.min(s + w - 1, seg.length - 1);
      out.push(row(seg.slice(s, e + 1)));
      s = e;
    }
    if (k < spans.length) {
      const { i, j, ev } = spans[k];
      out.push({ t0: T[i], t1: T[j], t: (T[i] + T[j]) / 2, n: 2, R: NaN, x: [], b: [], span: ev });
    }
  });
  return out;
}

/** The thresholds actually used for one file: typed numbers, or "auto" relative to the file's own data. */
function thresholdsFor(table, spec, rows) {
  const given = (v) => v !== null && v !== undefined && String(v).trim() !== "" && Number.isFinite(Number(v));
  const colMax = (s) => { let m = 0; for (const v of table.data[s] || []) if (finite(v) && v > m) m = v; return m; };
  const rowMax = (get) => rows.reduce((m, r) => (r.span ? m : Math.max(m, get(r) || 0)), 0);
  const minRate = given(spec.minRate) ? Math.max(Number(spec.minRate), 0) : AUTO.rate * rowMax((r) => r.R);
  const conc = {};
  spec.terms.forEach((x, j) => { if (x.source === "measured") conc[x.species] = given(spec.minConc) ? Math.max(Number(spec.minConc), 0) : AUTO.conc * colMax(x.species); });
  const bind = {};
  const termNames = spec.terms.map((x) => x.species);
  (spec.binders || []).forEach((x, j) => {
    if (termNames.includes(x.species)) return; // already held to the order threshold
    bind[x.species] = given(spec.minInhib) ? Math.max(Number(spec.minInhib), 0) : AUTO.bind * (x.source === "measured" ? colMax(x.species) : rowMax((r) => r.b[j]));
  });
  return { minRate, conc, bind, auto: { rate: !given(spec.minRate), conc: !given(spec.minConc), bind: !given(spec.minInhib) } };
}
const AUTO = { rate: 0.02, conc: 0.02, bind: 0.01 };
const short = (v) => (v === 0 ? "0" : Math.abs(v) < 1e-3 || Math.abs(v) >= 1e4 ? v.toExponential(2) : String(Number(v.toPrecision(3))));

/**
 * Rate rows of one time course with the thresholds applied.
 * spec: {rate: {species, sign (+1 formed, -1 consumed)}, terms: [{species, source}], binders: [{species, source}],
 *        window, minRate, minConc, minInhib}; source is "measured" or "charged"; an empty threshold is automatic
 * (2% of the file's largest rate, 2% of each measured species' largest value, 1% of each binder's largest value).
 * Returns [{t0, t1, t, n, R, x, b, used, reason}] with .thresholds.
 */
export function rateIntervals(table, events, spec) {
  if (spec.inhibitor && !spec.binders) spec = { ...spec, binders: spec.inhibitor };
  const rows = rateWindows(table, events, spec);
  const th = thresholdsFor(table, spec, rows);
  const binders = spec.binders || [];
  const out = rows.map((r) => {
    const row = { t0: r.t0, t1: r.t1, t: r.t, n: r.n, idx: r.idx, R: r.R, x: r.x, b: r.b, used: false, reason: "" };
    if (r.span) { row.reason = `spans the addition at ${r.span.t}`; return row; }
    if (!(r.t1 > r.t0)) { row.reason = "time does not increase"; return row; }
    if (!(r.R > th.minRate)) { row.reason = `rate ≤ ${short(th.minRate)}`; return row; }
    for (let j = 0; j < spec.terms.length; j++) {
      const x = spec.terms[j], lim = x.source === "measured" ? th.conc[x.species] : 0;
      if (!(r.x[j] > lim)) { row.reason = `${x.species} ≤ ${short(lim)}`; return row; }
    }
    for (let j = 0; j < binders.length; j++) {
      const lim = th.bind[binders[j].species];
      if (lim !== undefined && !(r.b[j] > lim)) { row.reason = `${binders[j].species} ≤ ${short(lim)}`; return row; }
    }
    row.used = true;
    return row;
  });
  out.thresholds = th;
  return out;
}

// ---------------------------------------------------------------- fits

const bicOf = (sse, n, p) => n * Math.log(sse / n) + p * Math.log(n);
const isConstant = (col) => { const lo = Math.min(...col), hi = Math.max(...col); return hi - lo <= 1e-9 * (1 + Math.abs(hi)); };

/**
 * The ways the catalyst may be lost, as one list (a model's `deact` holds indices into it):
 *   {species, source}             X deactivates it:             d[cat]/dt = -kd [X] [cat]
 *   {self: true}                  it decays on its own:         d[cat]/dt = -kd [cat]
 *   {species, source, via: true}  the intermediate that reacts with Y is lost: in cat1 + Y -> cat + P the rate is
 *                                 k[cat1][Y], so [cat1] is R/(k[Y]) and d[cat]/dt = -κ R/[Y]
 */
export function lossList(spec) {
  return [...(spec.deactivators || []), ...(spec.selfDecay ? [{ species: "itself", self: true }] : []), ...(spec.competitors || []).map((x) => ({ ...x, via: true }))];
}

/**
 * The models fitted to a data set: the power law; for each species that may bind the catalyst, the power law ×
 * [X]^d (unless X already has an order) and k Π[Y]^n / (1 + K[X]); with several such species, all of them
 * together, k Π[Y]^n / (1 + Σ K_j [X_j]). [{id, kind: "power"|"pow"|"sat", bind: [binder indices]}].
 */
export function orderModels(spec) {
  const binders = spec.binders || [];
  const terms = spec.terms.map((x) => x.species);
  const deacts = spec.deactivators || [];
  const models = [{ id: "power", kind: "power", bind: [] }];
  binders.forEach((b, j) => { if (!terms.includes(b.species)) models.push({ id: `pow:${b.species}`, kind: "pow", bind: [j] }); });
  binders.forEach((b, j) => models.push({ id: `sat:${b.species}`, kind: "sat", bind: [j] }));
  if (binders.length > 1) models.push({ id: "sat:all", kind: "sat", bind: binders.map((_, j) => j) });
  // species that deactivate the catalyst (all of them together), added to the power law and to each binding model
  if (deacts.length) {
    const dq = deacts.map((_, q) => q);
    models.push({ id: "power+d", kind: "power", bind: [], deact: dq });
    binders.forEach((b, j) => models.push({ id: `sat:${b.species}+d`, kind: "sat", bind: [j], deact: dq }));
    if (binders.length > 1) models.push({ id: "sat:all+d", kind: "sat", bind: binders.map((_, j) => j), deact: dq });
  }
  // off-cycle loss: each way on its own, added to the power law and to each binding model; with species that reverse
  // it, also ÷ (1 + Σ K[L]) (the same for the species above that deactivate it)
  const loss = lossList(spec), revs = (spec.reversers || []).map((_, r) => r);
  const bases = models.filter((m) => m.kind !== "pow" && !m.deact);
  loss.forEach((x, q) => {
    if (x.self || x.via) for (const b of bases) models.push({ id: `${b.id}+${x.self ? "self" : `via:${x.species}`}`, kind: b.kind, bind: b.bind, deact: [q] });
  });
  if (revs.length) for (const m of models.filter((x) => x.deact)) models.push({ ...m, id: `${m.id}+rev`, rev: revs });
  for (const m of models) {
    m.deact = m.deact || []; m.rev = m.rev || [];
    m.names = m.bind.map((j) => binders[j].species); m.dnames = m.deact.map((q) => loss[q].species); m.rnames = m.rev.map((r) => spec.reversers[r].species);
    m.way = m.deact.length ? (loss[m.deact[0]].self ? "self" : loss[m.deact[0]].via ? "via" : "by") : null;
  }
  return models;
}
/** A model's name as shown in the table (unicode) or written to CSV (ascii). */
export function modelLabel(model, binders, ascii = false) {
  const names = model.names || model.bind.map((j) => binders[j].species);
  let base;
  if (model.kind === "power") base = ascii ? "power law" : "Power law";
  else if (model.kind === "pow") base = ascii ? `power law x [${names[0]}]^d` : `Power law × [${names[0]}]ᵈ`;
  else base = ascii ? `1/(1 + ${names.map((s) => `K_${s}[${s}]`).join(" + ")})` : `÷ (1 + ${names.map((s) => `K[${s}]`).join(" + ")})`;
  const d = model.dnames || [];
  if (!d.length) return base;
  const rev = model.rnames && model.rnames.length ? `, reversed by ${model.rnames.join(", ")}` : "";
  if (model.way === "self") return `${base} + spontaneous deactivation${rev}`;
  if (model.way === "via") return `${base} + off-cycle loss competing with ${d[0]}${rev}`;
  return `${base} + deactivation by ${d.join(", ")}${rev}`;
}

// ---------------------------------------------------------------- catalyst deactivation

/** The charged catalyst species of a rate law: spec.catalyst, else a charged term named cat... (null if none). */
export function catalystOf(spec) {
  if (spec.catalyst) return spec.catalyst;
  const t = spec.terms.find((x) => x.source === "charged" && /^cat/i.test(x.species));
  return t ? t.species : null;
}
/** Charged value at a sample time: additions at or before it count (a sample at an addition is after it). */
function chargedAtSample(start, events, species, t) {
  let c = start;
  for (const ev of events) {
    if (!(ev.t > 0) || ev.t > t) continue;
    const a = ev.adds.find((x) => x.species === species);
    c = a ? (c * ev.rct + a.mmol) / ev.newVol : c * ev.ratio;
  }
  return c;
}

/**
 * Active catalyst of a time course when species X_q deactivate it: between samples the active catalyst decays as
 * d[cat]/dt = -(Σ kd_q [X_q]) [cat] (trapezoid over the samples), additions dilute it and fresh catalyst is active.
 * Returns {a, c} over the table rows (NaN where a value is missing): a = active, c = charged (no deactivation).
 * Without a catalyst species both are fractions starting at 1.
 * opt.via: {q: value per table row} for a loss that competes with Y (the relative rate per catalyst over [Y]).
 * opt.rev: [{species, source}] with opt.Kr: species that reverse the loss, which is divided by 1 + Σ Kr[L]. A
 * charged L also counts what the catalyst has released so far (one L per catalyst lost, as in cat1 -> catE + L).
 */
export function activeCatalyst(table, events, catName, deacts, kds, opt = {}) {
  const rev = opt.rev || [], Kr = opt.Kr || [];
  const revStart = rev.map((x) => (x.source === "charged" ? startValue(table, x.species) : 0));
  const slow = (i, A, C) => {
    let d = 1;
    for (let r = 0; r < rev.length; r++) if (Kr[r] > 0) d += Kr[r] * Math.max(rev[r].source === "measured" ? table.data[rev[r].species][i] : chargedAtSample(revStart[r], events, rev[r].species, T[i]) + (catName ? C - A : 0), 0);
    return d;
  };
  const T = table.data.time, N = table.nrows;
  const a = new Float64Array(N).fill(NaN), c = new Float64Array(N).fill(NaN);
  const starts = deacts.map((x) => (x.source === "charged" && !x.via ? startValue(table, x.species) : 0));
  const val = (q, i) => (!kds[q] || deacts[q].self ? 1 : deacts[q].via ? (opt.via && opt.via[q] ? opt.via[q][i] : NaN) : deacts[q].source === "measured" ? table.data[deacts[q].species][i] : chargedAtSample(starts[q], events, deacts[q].species, T[i]));
  const applyEv = (ev, A, C) => {
    if (!catName) return [A, C];
    const add = ev.adds.find((x) => x.species === catName);
    return add ? [(A * ev.rct + add.mmol) / ev.newVol, (C * ev.rct + add.mmol) / ev.newVol] : [A * ev.ratio, C * ev.ratio];
  };
  let A = catName ? startValue(table, catName) : 1, C = A, prev = -1, rPrev = 0;
  for (let i = 0; i < N; i++) {
    if (!finite(T[i])) continue;
    const vals = deacts.map((_, q) => val(q, i));
    if (!vals.every(finite)) continue;
    let r = vals.reduce((s, v, q) => s + kds[q] * Math.max(v, 0), 0);
    const evs = events.filter((e) => e.t > 0 && (prev < 0 ? e.t <= T[i] : T[prev] < e.t && e.t <= T[i]));
    if (rev.length) r /= slow(i, A, C);
    if (prev < 0) for (const ev of evs) [A, C] = applyEv(ev, A, C);
    else if (!evs.length) A *= Math.exp(-(rPrev + r) / 2 * (T[i] - T[prev]));
    else {
      let tc = T[prev], rc = rPrev;
      for (const ev of evs) { A *= Math.exp(-rc * (ev.t - tc)); [A, C] = applyEv(ev, A, C); tc = ev.t; rc = r; }
      A *= Math.exp(-r * (T[i] - tc));
    }
    a[i] = A; c[i] = C; prev = i; rPrev = r;
  }
  return { a, c };
}

/** Exposure ∫[X]dt of the longest file, for the range of a deactivation constant. */
function exposure(files, x) {
  let best = 0;
  for (const f of files) {
    if (x.self || x.via) { const tt = Array.from(f.table.data.time).filter(finite); best = Math.max(best, tt[tt.length - 1] - tt[0]); continue; } // in time: the via value has mean 1
    const T = f.table.data.time, st = x.source === "charged" ? startValue(f.table, x.species) : 0;
    let J = 0, pt = NaN, pv = NaN;
    for (let i = 0; i < f.table.nrows; i++) {
      const v = x.source === "measured" ? f.table.data[x.species][i] : chargedAtSample(st, f.events, x.species, T[i]);
      if (!finite(T[i]) || !finite(v)) continue;
      if (finite(pt)) J += (Math.max(v, 0) + Math.max(pv, 0)) / 2 * (T[i] - pt);
      pt = T[i]; pv = v;
    }
    best = Math.max(best, J);
  }
  return best;
}

/**
 * Deactivation context for a data set: ln of the active catalyst (when the catalyst is an order term) or of the
 * surviving fraction (otherwise) for any deactivation constants, averaged over the samples of each item
 * (rate windows or single samples). items: [{fi, idx: [table rows]}].
 */
function deactContext(files, spec, items) {
  const deacts = lossList(spec), rev = spec.reversers || [];
  if (!deacts.length) return null;
  const catName = catalystOf(spec);
  const catTerm = catName ? spec.terms.findIndex((x) => x.species === catName) : -1;
  const kdRange = deacts.map((x) => { const J = exposure(files, x); return J > 0 ? [Math.log(1e-3 / J), Math.log(30 / J)] : null; });
  // K of a species that reverses the loss: from 1% effect to 1000-fold at its largest concentration
  const krRange = rev.map((x) => {
    let mx = 0;
    for (const f of files) {
      const st = startValue(f.table, x.species);
      for (let i = 0; i < f.table.nrows; i++) {
        const v = x.source === "measured" ? f.table.data[x.species][i] : chargedAtSample(st, f.events, x.species, f.table.data.time[i]) + (catName ? chargedAtSample(startValue(f.table, catName), f.events, catName, f.table.data.time[i]) : 0);
        if (finite(v) && v > mx) mx = v;
      }
    }
    return mx > 0 ? [Math.log(1e-2 / mx), Math.log(1e3 / mx)] : null;
  });
  // via: {q: value per item}, put back on the table rows
  const lnAct = (kds, via = null, Kr = null) => {
    const per = files.map((f, fi) => {
      const opt = { rev: Kr ? rev : [], Kr };
      if (via) { opt.via = {}; for (const q of Object.keys(via)) { const a = new Float64Array(f.table.nrows).fill(NaN); items.forEach((it, i) => { if (it.fi === fi) a[it.idx[0]] = via[q][i]; }); opt.via[q] = a; } }
      return activeCatalyst(f.table, f.events, catName, deacts, kds, opt);
    });
    const act = new Float64Array(items.length), surv = new Float64Array(items.length);
    items.forEach((it, i) => {
      const { a, c } = per[it.fi];
      let sa = 0, ss = 0;
      for (const r of it.idx) { sa += Math.log(a[r]); ss += Math.log(a[r] / c[r]); }
      act[i] = sa / it.idx.length; surv[i] = ss / it.idx.length;
    });
    return { act, surv };
  };
  return { catTerm, catName, lnAct, kdRange, krRange, list: deacts, names: deacts.map((x) => x.species) };
}

/**
 * Fits one model to the used rows (each with x: term concentrations, b: binder concentrations, R).
 * Constant terms (e.g. the catalyst in a single run without additions) can't be told apart from k: they are
 * left out and reported as such. `init` gives starting ln K values for several binders.
 * Returns {model, kind, n, p, orders, se, binding: [{j, kind: "d"|"K", value, se, limit}], lnk, sse, bic, fitted, dropped, problem}.
 */
export function fitOrderModel(rows, nTerms, model, init = null, ctx = null) {
  if (typeof model === "string") model = { power: { id: "power", kind: "power", bind: [] }, power_inh: { id: "power_inh", kind: "pow", bind: [0] }, sat_inh: { id: "sat_inh", kind: "sat", bind: [0] } }[model];
  const deact = model.deact || [];
  const n = rows.length;
  const base = { model: model.id, kind: model.kind, n, p: 0, orders: Array(nTerms).fill(NaN), se: Array(nTerms).fill(NaN), binding: [], deactivation: [], lnk: NaN, sse: NaN, bic: NaN, fitted: [], dropped: [], problem: null };
  if (!n) return { ...base, problem: "no usable intervals" };
  if (model.way === "via" || (model.rev && model.rev.length)) return { ...base, problem: "only with Fit to: the curve" };
  const y = rows.map((r) => Math.log(r.R));
  const L = Array.from({ length: nTerms }, (_, j) => rows.map((r) => Math.log(r.x[j])));
  const keep = [];
  L.forEach((col, j) => { if (isConstant(col)) base.dropped.push(j); else keep.push(j); });
  const B = model.bind.map((j) => rows.map((r) => r.b[j]));
  const p = 1 + keep.length + model.bind.length + deact.length;
  if (B.some((col) => isConstant(col))) return { ...base, p, problem: `${(model.names || ["[I]"]).join(", ")} does not change in these data` };
  if (deact.length && (!ctx || deact.some((q) => !ctx.kdRange[q]))) return { ...base, p, problem: `${(model.dnames || []).join(", ")} is zero throughout` };
  if (n <= p) return { ...base, p, problem: `${n} usable intervals for ${p} parameters` };
  const X0 = rows.map((_, i) => [1, ...keep.map((j) => L[j][i])]);
  const place = (beta, se) => {
    const o = Array(nTerms).fill(NaN), s = Array(nTerms).fill(NaN);
    keep.forEach((j, q) => { o[j] = beta[1 + q]; s[j] = se[1 + q]; });
    return { orders: o, se: s };
  };
  const seOf = (cov, sse) => cov.map((r, i) => Math.sqrt(Math.max(sse / (n - p) * r[i], 0)));
  const collinear = "some terms change together in these data (collinear); their orders are not determined";

  if ((model.kind === "power" || model.kind === "pow") && !deact.length) {
    const X = model.kind === "pow" ? X0.map((r, i) => [...r, Math.log(B[0][i])]) : X0;
    const fit = lstsq(X, y);
    const se = seOf(fit.cov, fit.sse);
    const out = { ...base, p, ...place(fit.beta, se), lnk: fit.beta[0], sse: fit.sse, bic: bicOf(fit.sse, n, p), fitted: X.map((row) => Math.exp(row.reduce((a, v, q) => a + v * fit.beta[q], 0))) };
    if (model.kind === "pow") out.binding = [{ j: model.bind[0], kind: "d", value: fit.beta[p - 1], se: se[p - 1], limit: null }];
    if (fit.rank < X[0].length) out.problem = collinear;
    return out;
  }

  // k Π[Y]^n / (1 + Σ K_j [X_j]): for fixed K's the model is linear in ln k and the orders, so the sum of squares
  // is minimised over ln K only (grid, then golden section; several K's one at a time until nothing improves)
  // parameters searched: ln K of each binder, then ln kd of each deactivating species. With deactivation the
  // catalyst column holds ln(active catalyst) (or, without a catalyst order, ln(surviving fraction) is an offset)
  const mK = B.length, m = mK + deact.length;
  const catQ = ctx && ctx.catTerm >= 0 ? keep.indexOf(ctx.catTerm) : -1;
  const design = (lp) => {
    if (!deact.length) return { X: X0, off: null };
    const kds = Array(ctx.names.length).fill(0);
    deact.forEach((q, r) => { kds[q] = Math.exp(lp[mK + r]); });
    const la = ctx.lnAct(kds);
    if (catQ >= 0) return { X: X0.map((row, i) => { const c = row.slice(); c[1 + catQ] = la.act[i]; return c; }), off: null };
    return { X: X0, off: la.surv };
  };
  const sseAt = (lK) => {
    const { X, off } = design(lK);
    const z = y.map((v, i) => { let s = 1; for (let q = 0; q < mK; q++) s += Math.exp(lK[q]) * B[q][i]; return v + Math.log(s) - (off ? off[i] : 0); });
    const fit = lstsq(X, z);
    fit.X = X; fit.off = off;
    return fit;
  };
  const range = [
    ...B.map((col) => { const mx = Math.max(...col), mn = Math.min(...col); return [Math.log(1e-6 / mx), Math.log(1e3 / Math.max(mn, mx * 1e-9))]; }),
    ...deact.map((q) => ctx.kdRange[q]),
  ];
  const golden = (f, a, b) => {
    const gr = (Math.sqrt(5) - 1) / 2;
    let c = b - gr * (b - a), d = a + gr * (b - a), fc = f(c), fd = f(d);
    for (let it = 0; it < 200 && b - a > 1e-12; it++) {
      if (fc < fd) { b = d; d = c; fd = fc; c = b - gr * (b - a); fc = f(c); }
      else { a = c; c = d; fc = fd; d = a + gr * (b - a); fd = f(d); }
    }
    return (a + b) / 2;
  };
  // one ln K at a time. Candidates: K = 0 (the model without this binder), the golden-section minimum in the bracket of
  // every local minimum of a grid over ln K, the current value, and the top of the range (K -> infinity). The lowest
  // sum of squares wins; K = 0 wins ties, so a K is only reported when it fits better than leaving it out.
  const line = (lK, q, steps) => {
    const [lo, hi] = range[q];
    const f = (v) => { const t = lK.slice(); t[q] = v; return sseAt(t).sse; };
    const h = (hi - lo) / steps;
    const s = [];
    for (let g = 0; g <= steps; g++) s.push(f(lo + h * g));
    let best = { v: -Infinity, s: f(-Infinity), limit: "zero" };
    const offer = (v, sv, limit) => { if (sv < best.s * (1 - 1e-12)) best = { v, s: sv, limit }; };
    for (let g = 1; g < steps; g++) if (s[g] <= s[g - 1] && s[g] <= s[g + 1]) { const v = golden(f, lo + h * (g - 1), lo + h * (g + 1)); offer(v, f(v), null); }
    if (Number.isFinite(lK[q]) && lK[q] > lo && lK[q] < hi) { const v = golden(f, Math.max(lo, lK[q] - h), Math.min(hi, lK[q] + h)); offer(v, f(v), null); offer(lK[q], f(lK[q]), null); }
    offer(hi, s[steps], "infinite");
    return best;
  };
  let lK, limits;
  if (m === 1) {
    const r = line([0], 0, 240);
    lK = [r.v]; limits = [r.limit];
  } else {
    // several K's: Levenberg-Marquardt on ln K (the linear part solved exactly at every step) from several
    // starting points - the single-species K's, the best points of a coarse grid - then one-at-a-time line
    // searches to settle K's that go to 0 or infinity
    const sse = (t) => sseAt(t).sse;
    const clampV = (t) => t.map((v, q) => (v === -Infinity ? v : Math.min(range[q][1], Math.max(range[q][0], v))));
    const lm = (start) => {
      let t = clampV(start), cur = sse(t), lam = 1e-3;
      const free = t.map((v) => v !== -Infinity);
      const idx = free.map((f, q) => (f ? q : -1)).filter((q) => q >= 0);
      if (!idx.length) return { t, s: cur };
      for (let it = 0; it < 300; it++) {
        const r0 = sseAt(t).res;
        const Jc = idx.map((q) => { const u = t.slice(); const hq = 1e-6 * Math.max(1, Math.abs(t[q])); u[q] += hq; const r1 = sseAt(u).res; return Array.from(r0, (v, i) => (r1[i] - v) / hq); });
        const k2 = idx.length;
        const A = Array.from({ length: k2 }, (_, a) => Array.from({ length: k2 }, (_, b) => Jc[a].reduce((acc, v, i) => acc + v * Jc[b][i], 0)));
        const g = Jc.map((col) => col.reduce((acc, v, i) => acc + v * r0[i], 0));
        let improved = false;
        for (let tries = 0; tries < 12; tries++) {
          const M = A.map((row, a) => row.map((v, b) => v + (a === b ? lam * (A[a][a] || 1e-12) : 0)));
          const d = solveSmall(M, g.map((v) => -v));
          if (!d) { lam *= 10; continue; }
          const u = t.slice(); idx.forEach((q, a) => { u[q] += d[a]; });
          const uc = clampV(u), su = sse(uc);
          if (su < cur) { const rel = (cur - su) / Math.max(cur, 1e-300); t = uc; cur = su; lam = Math.max(lam / 3, 1e-12); improved = true; if (rel < 1e-15) return { t, s: cur }; break; }
          lam *= 4;
        }
        if (!improved) break;
      }
      return { t, s: cur };
    };
    const starts = [];
    if (init) starts.push(init.map((v, q) => (v === -Infinity ? (range[q][0] + range[q][1]) / 2 : v)));
    const G = m === 2 ? 25 : m === 3 ? 11 : 0;
    if (G) {
      const pts = [];
      const rec = (q, t) => {
        if (q === m) { pts.push({ t: t.slice(), s: sse(t) }); return; }
        for (let g = 0; g < G; g++) { t[q] = range[q][0] + (range[q][1] - range[q][0]) * g / (G - 1); rec(q + 1, t); }
      };
      rec(0, Array(m).fill(0));
      pts.sort((a, b) => a.s - b.s);
      for (const p of pts.slice(0, 3)) starts.push(p.t);
    } else starts.push(range.map(([a, b]) => (a + b) / 2));
    let best = null;
    for (const st of starts) { const r = lm(st); if (!best || r.s < best.s) best = r; }
    // the nested models: no binder at all, and each binder alone (its single-binder K, the others 0)
    const nested = [range.map(() => -Infinity), ...(init || []).map((v, q) => range.map((_, r) => (r === q ? v : -Infinity)))];
    for (const t of nested) { const sv = sse(t); if (sv < best.s * (1 - 1e-12)) best = { t: t.slice(), s: sv }; }
    lK = best.t;
    limits = lK.map(() => null);
    let prev = sse(lK);
    for (let sweep = 0; sweep < 20; sweep++) {
      for (let q = 0; q < m; q++) { const r = line(lK, q, 60); lK[q] = r.v; limits[q] = r.limit; }
      const r = lm(lK); if (r.s < sse(lK) * (1 - 1e-12)) lK = r.t;
      const now = sse(lK);
      if (prev - now <= 1e-12 * now) break;
      prev = now;
    }
    limits = lK.map((v, q) => (v === -Infinity ? "zero" : v >= range[q][1] ? "infinite" : null));
  }
  const K = lK.slice(0, mK).map((v) => Math.exp(v));
  const fit = sseAt(lK);
  const X1 = fit.X;
  // covariance from the Jacobian at the optimum (as for scipy's least_squares): SSE/(n-p) · pinv(JᵀJ);
  // a K or kd at a limit (0 or ∞) is not a free parameter there and gets no error. The ln kd columns are
  // numerical derivatives of the model's ln R.
  const free = lK.map((_, q) => !limits[q]);
  const kdCols = deact.map((_, r) => {
    const q = mK + r;
    if (!free[q]) return null;
    const h = 1e-5, up = lK.slice(), dn = lK.slice();
    up[q] += h; dn[q] -= h;
    const a = design(up), b = design(dn);
    return rows.map((_, i) => (catQ >= 0 ? fit.beta[1 + catQ] * (a.X[i][1 + catQ] - b.X[i][1 + catQ]) : a.off[i] - b.off[i]) / (2 * h));
  });
  const J = X1.map((row, i) => {
    const s = 1 + K.reduce((a, k, q) => a + k * B[q][i], 0);
    return [...row, ...K.map((k, q) => -k * B[q][i] / s).filter((_, q) => free[q]), ...kdCols.filter(Boolean).map((c) => c[i])];
  });
  const C = pinvJtJ(J);
  const se = seOf(C, fit.sse);
  let col = X0[0].length;
  const binding = model.bind.map((j, q) => {
    const limit = limits[q];
    const e = free[q] ? K[q] * se[col++] : NaN;
    return { j, kind: "K", value: limit === "zero" ? 0 : K[q], se: e, limit };
  });
  const deactivation = deact.map((qd, r) => {
    const q = mK + r, limit = limits[q], kd = Math.exp(lK[q]);
    const e = free[q] ? kd * se[col++] : NaN;
    return { j: qd, kind: "kd", value: limit === "zero" ? 0 : kd, se: e, limit };
  });
  // a K that goes to infinity means the "1 +" is negligible (the catalyst is always bound): then only the
  // ratios of the other K's to it are determined
  const inf = binding.find((b) => b.limit === "infinite");
  if (inf) for (const b of binding) if (b !== inf && !b.limit) b.rel = { to: inf.j, value: b.value / inf.value, se: b.se / inf.value };
  return {
    ...base, p, ...place(fit.beta, se), lnk: fit.beta[0], sse: fit.sse, bic: bicOf(fit.sse, n, p), binding, deactivation,
    fitted: X1.map((row, i) => Math.exp(row.reduce((a2, v, q) => a2 + v * fit.beta[q], 0) + (fit.off ? fit.off[i] : 0)) / (1 + K.reduce((a, k, q) => a + k * B[q][i], 0))),
    problem: fit.rank < X0[0].length ? collinear : null,
  };
}


// ---------------------------------------------------------------- fits to the concentration curves

/**
 * The samples of a time course for a fit to its concentration curve: samples with the rate species and every
 * measured species present, the segment between additions each belongs to (segments need two samples, since their
 * starting value is fitted), and the term and binder values at each sample.
 */
function curveSeries(table, events, spec) {
  const T = table.data.time;
  const binders = spec.binders || [], deacts = spec.deactivators || [];
  const measured = (list) => list.filter((x) => x.source === "measured").map((x) => x.species);
  const need = [...new Set([spec.rate.species, ...measured(spec.terms), ...measured(binders), ...measured(deacts), ...measured(spec.competitors || []), ...measured(spec.reversers || [])])];
  for (const s of need) if (!table.data[s]) throw new Error(`no "${s}" column`);
  const starts = {}, comp = spec.competitors || [];
  for (const x of [...spec.terms, ...binders, ...comp]) if (x.source === "charged") starts[x.species] = startValue(table, x.species);
  const idx = [], seg = [];
  let g = 0, prev = -1;
  for (let i = 0; i < table.nrows; i++) {
    if (!finite(T[i]) || !need.every((s) => finite(table.data[s][i]))) continue;
    if (prev >= 0 && events.some((e) => T[prev] < e.t && e.t <= T[i])) g++;
    idx.push(i); seg.push(g); prev = i;
  }
  const count = {};
  seg.forEach((v) => { count[v] = (count[v] || 0) + 1; });
  const I = idx.filter((_, k) => count[seg[k]] >= 2), S = seg.filter((v) => count[v] >= 2);
  const val = (x, i) => (x.source === "measured" ? table.data[x.species][i] : chargedAtSample(starts[x.species], events, x.species, T[i]));
  return {
    idx: I, seg: S, t: I.map((i) => T[i]), X: I.map((i) => table.data[spec.rate.species][i]),
    x: I.map((i) => spec.terms.map((x) => val(x, i))), b: I.map((i) => binders.map((x) => val(x, i))),
    y: I.map((i) => comp.map((x) => val(x, i))),
  };
}

/**
 * Minimises fn(θ).sse: Levenberg-Marquardt on all parameters from each start (bounded ones clamped to their range,
 * -Infinity = held at 0), then for each bounded parameter a search over its range with K = 0 (-Infinity) and the
 * top of the range (infinity) as candidates, alternating with LM until nothing improves.
 * bounded: {q: [lo, hi]}. Returns {th, s, limits: {q: "zero"|"infinite"|null}}.
 */
function minimize(fn, starts, bounded) {
  const bq = Object.keys(bounded).map(Number);
  const clamp = (th) => th.map((v, q) => (bounded[q] && v !== -Infinity ? Math.min(bounded[q][1], Math.max(bounded[q][0], v)) : v));
  const sse = (th) => { const v = fn(th).sse; return Number.isFinite(v) ? v : Infinity; };
  const lm = (start) => {
    let t = clamp(start), cur = sse(t), lam = 1e-3;
    const idx = t.map((v, q) => (v === -Infinity ? -1 : q)).filter((q) => q >= 0);
    if (!idx.length || !Number.isFinite(cur)) return { t, s: cur };
    for (let it = 0; it < 200; it++) {
      const r0 = fn(t).res;
      const Jc = idx.map((q) => { const u = t.slice(); const h = 1e-6 * Math.max(1, Math.abs(t[q])); u[q] += h; const r1 = fn(u).res; return Array.from(r0, (v, i) => (r1[i] - v) / h); });
      if (Jc.some((c) => c.some((v) => !Number.isFinite(v)))) break;
      const k2 = idx.length;
      const A = Array.from({ length: k2 }, (_, a) => Array.from({ length: k2 }, (_, b) => Jc[a].reduce((acc, v, i) => acc + v * Jc[b][i], 0)));
      const g = Jc.map((c) => c.reduce((acc, v, i) => acc + v * r0[i], 0));
      let improved = false;
      for (let tries = 0; tries < 14; tries++) {
        const M = A.map((row, a) => row.map((v, b) => v + (a === b ? lam * (A[a][a] || 1e-12) : 0)));
        const d = solveSmall(M, g.map((v) => -v));
        if (!d) { lam *= 10; continue; }
        const u = t.slice(); idx.forEach((q, a) => { u[q] += d[a]; });
        const uc = clamp(u), su = sse(uc);
        if (su < cur) { const rel = (cur - su) / cur; t = uc; cur = su; lam = Math.max(lam / 3, 1e-12); improved = true; if (rel < 1e-13) return { t, s: cur }; break; }
        lam *= 4;
      }
      if (!improved) break;
    }
    return { t, s: cur };
  };
  const golden = (f, a, b) => {
    const gr = (Math.sqrt(5) - 1) / 2;
    let c = b - gr * (b - a), d = a + gr * (b - a), fc = f(c), fd = f(d);
    for (let it = 0; it < 100 && b - a > 1e-9; it++) {
      if (fc < fd) { b = d; d = c; fd = fc; c = b - gr * (b - a); fc = f(c); } else { a = c; c = d; fc = fd; d = a + gr * (b - a); fd = f(d); }
    }
    return (a + b) / 2;
  };
  const line = (th, q, steps) => {
    const [lo, hi] = bounded[q];
    const f = (v) => { const t = th.slice(); t[q] = v; return sse(t); };
    const h = (hi - lo) / steps, s = [];
    for (let g = 0; g <= steps; g++) s.push(f(lo + h * g));
    let best = { v: -Infinity, s: f(-Infinity) };
    const offer = (v, sv) => { if (sv < best.s * (1 - 1e-12)) best = { v, s: sv }; };
    for (let g = 1; g < steps; g++) if (s[g] <= s[g - 1] && s[g] <= s[g + 1]) { const v = golden(f, lo + h * (g - 1), lo + h * (g + 1)); offer(v, f(v)); }
    if (Number.isFinite(th[q])) offer(th[q], f(th[q]));
    offer(hi, s[steps]);
    return best.v;
  };
  let best = null;
  for (const st of starts) { const r = lm(st); if (!best || r.s < best.s) best = r; }
  let th = best.t, cur = best.s;
  for (let round = 0; round < 8 && bq.length; round++) {
    for (const q of bq) { th = th.slice(); th[q] = line(th, q, 40); }
    const r = lm(th);
    const now = Math.min(r.s, sse(th));
    if (r.s <= sse(th)) th = r.t;
    if (cur - now <= 1e-12 * now) { cur = Math.min(cur, now); break; }
    cur = now;
  }
  const limits = {};
  for (const q of bq) limits[q] = th[q] === -Infinity ? "zero" : th[q] >= bounded[q][1] ? "infinite" : null;
  return { th, s: sse(th), limits };
}

/**
 * Fits one model to the concentration curve of the rate species: d[X]/dt = ±k Π[Y]^n (× [X]^d | ÷ (1 + Σ K[X]))
 * (× active-catalyst terms), integrated by the trapezoid rule over the samples of each segment between additions,
 * with k and each segment's starting value solved exactly for every set of orders, K's and kd's.
 * sers: [{file, idx, seg, t, X, x, b}] per file; ctx: deactivation context over the samples (or null);
 * starts: candidate parameter vectors [orders of kept terms, d, ln K..., ln kd...] (NaN = default).
 * BIC = n ln(SSE/n) + p ln n with n concentration points and p = orders + K's + kd's + k + segment starts.
 */
export function fitCurveModel(sers, spec, model, starts = [], ctx = null) {
  const nTerms = spec.terms.length, sign = spec.rate.sign;
  const deact = model.deact || [], rev = model.rev || [];
  const P = [];
  let gOff = 0;
  sers.forEach((s) => { s.seg.forEach((g, k) => P.push({ file: s.file, t: s.t[k], X: s.X[k], x: s.x[k], b: s.b[k], y: s.y ? s.y[k] : [], g: gOff + g })); gOff += s.seg.length ? Math.max(...s.seg) + 1 : 0; });
  const gmap = new Map();
  for (const q of P) { if (!gmap.has(q.g)) gmap.set(q.g, gmap.size); q.g = gmap.get(q.g); }
  const nseg = gmap.size, n = P.length;
  const base = { model: model.id, kind: model.kind, n, p: 0, orders: Array(nTerms).fill(NaN), se: Array(nTerms).fill(NaN), binding: [], deactivation: [], lnk: NaN, sse: NaN, bic: NaN, fitted: [], dropped: [], problem: null, curve: true, points: P };
  if (!n) return { ...base, problem: "no usable samples" };
  const floorLog = (col) => { const mx = Math.max(...col); const fl = mx > 0 ? mx * 1e-3 : 1e-300; return col.map((v) => Math.log(Math.max(v, fl))); };
  const L = Array.from({ length: nTerms }, (_, j) => floorLog(P.map((q) => q.x[j])));
  const keep = [];
  L.forEach((col, j) => { if (isConstant(col)) base.dropped.push(j); else keep.push(j); });
  const isPow = model.kind === "pow";
  const B = model.bind.map((j) => P.map((q) => Math.max(q.b[j], 0)));
  const lnB = isPow ? floorLog(B[0]) : null;
  const mK = isPow ? 0 : B.length;
  const nO = keep.length + (isPow ? 1 : 0);
  const nth = nO + mK + deact.length + rev.length;
  const p = nth + 1 + nseg;
  if (B.some((col) => isConstant(col))) return { ...base, p, problem: `${(model.names || []).join(", ")} does not change in these data` };
  if (deact.length && (!ctx || deact.some((q) => !ctx.kdRange[q]))) return { ...base, p, problem: `${(model.dnames || []).join(", ")} is zero throughout` };
  if (rev.some((r) => !ctx.krRange[r])) return { ...base, p, problem: `${(model.rnames || []).join(", ")} is zero throughout` };
  if (n <= p) return { ...base, p, problem: `${n} points for ${p} parameters` };
  const catQ = ctx && ctx.catTerm >= 0 ? keep.indexOf(ctx.catTerm) : -1;
  const bounded = {};
  for (let q = 0; q < mK; q++) { const mx = Math.max(...B[q]), mn = Math.min(...B[q].filter((v) => v > 0)); bounded[nO + q] = [Math.log(1e-6 / mx), Math.log(1e3 / Math.max(mn, mx * 1e-9))]; }
  deact.forEach((qd, r) => { bounded[nO + mK + r] = ctx.kdRange[qd]; });
  rev.forEach((qr, r) => { bounded[nO + mK + deact.length + r] = ctx.krRange[qr]; });
  // a loss that competes with Y: its value at a sample is the relative rate per catalyst g over [Y], scaled to mean 1
  // so that kd is a mean loss rate (1/time) whatever the orders and K's; κ = loss per turnover × [Y] follows from k
  const viaQ = deact.find((qd) => ctx.list && ctx.list[qd].via);
  const viaJ = viaQ === undefined ? -1 : (spec.competitors || []).findIndex((x) => x.species === ctx.names[viaQ]);
  const lnY = viaJ >= 0 ? floorLog(P.map((q) => q.y[viaJ])) : null;
  const viaValue = (th) => {
    const v = new Float64Array(n);
    let m = 0;
    for (let i = 0; i < n; i++) {
      let u = -lnY[i];
      keep.forEach((j, q) => { if (q !== catQ) u += th[q] * L[j][i]; });
      if (mK) { let s1 = 1; for (let q = 0; q < mK; q++) s1 += Math.exp(th[nO + q]) * B[q][i]; u -= Math.log(s1); }
      v[i] = Math.exp(u); m += v[i] / n;
    }
    for (let i = 0; i < n; i++) v[i] /= m;
    return { v, m };
  };
  const lnR = (th) => {
    let la = null;
    if (deact.length) { const kds = Array(ctx.names.length).fill(0); deact.forEach((qd, r) => { kds[qd] = Math.exp(th[nO + mK + r]); });
      let Kr = null;
      if (rev.length) { Kr = ctx.krRange.map(() => 0); rev.forEach((qr, r) => { Kr[qr] = Math.exp(th[nO + mK + deact.length + r]); }); }
      la = ctx.lnAct(kds, viaJ >= 0 ? { [viaQ]: viaValue(th).v } : null, Kr);
    }
    const out = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let v = 0;
      keep.forEach((j, q) => { v += th[q] * (q === catQ && la ? la.act[i] : L[j][i]); });
      if (isPow) v += th[keep.length] * lnB[i];
      if (la && catQ < 0) v += la.surv[i];
      if (mK) { let s1 = 1; for (let q = 0; q < mK; q++) s1 += Math.exp(th[nO + q]) * B[q][i]; v -= Math.log(s1); }
      out[i] = v;
    }
    return out;
  };
  const integrate = (th) => {
    const lr = lnR(th), G = new Float64Array(n);
    let F = 0;
    for (let i = 0; i < n; i++) {
      if (i === 0 || P[i].g !== P[i - 1].g || P[i].file !== P[i - 1].file) F = 0;
      else F += (Math.exp(lr[i]) + Math.exp(lr[i - 1])) / 2 * (P[i].t - P[i - 1].t);
      G[i] = sign * F;
    }
    return G;
  };
  const solve = (G) => {
    const sx = new Float64Array(nseg), sg = new Float64Array(nseg), cnt = new Float64Array(nseg);
    for (let i = 0; i < n; i++) { sx[P[i].g] += P[i].X; sg[P[i].g] += G[i]; cnt[P[i].g]++; }
    for (let g = 0; g < nseg; g++) { sx[g] /= cnt[g]; sg[g] /= cnt[g]; }
    let sgx = 0, sgg = 0;
    for (let i = 0; i < n; i++) { const dg = G[i] - sg[P[i].g]; sgx += dg * (P[i].X - sx[P[i].g]); sgg += dg * dg; }
    const k = sgg > 0 ? sgx / sgg : 0;
    const res = new Float64Array(n);
    let sse = 0;
    for (let i = 0; i < n; i++) { res[i] = P[i].X - sx[P[i].g] - k * (G[i] - sg[P[i].g]); sse += res[i] * res[i]; }
    return { k, res, sse: Number.isFinite(sse) && sgg > 0 ? sse : Infinity, sx, sg };
  };
  const fn = (th) => solve(integrate(th));
  // starting points: those given (from the rate fit and from nested models), then all orders 1
  const def = Array(nth).fill(0).map((_, q) => (q < nO ? (isPow && q === keep.length ? 0 : 1) : (bounded[q][0] + bounded[q][1]) / 2));
  const cand = [...starts.map((st) => def.map((v, q) => (st && st[q] !== undefined && !Number.isNaN(st[q]) ? st[q] : v))), def];
  const opt = minimize(fn, cand, bounded);
  const th = opt.th, fit = fn(th), G = integrate(th);
  if (!Number.isFinite(fit.sse)) return { ...base, p, problem: "the fit did not converge" };
  // covariance: SSE/(n-p) · pinv(JᵀJ) over the orders, K's and kd's not at a limit, k and the segment starts
  const freeQ = Array.from({ length: nth }, (_, q) => q).filter((q) => !(q in opt.limits) || !opt.limits[q]);
  const cols = freeQ.map((q) => {
    const h = 1e-5 * Math.max(1, Math.abs(th[q])), up = th.slice(), dn = th.slice();
    up[q] += h; dn[q] -= h;
    const a = integrate(up), b = integrate(dn);
    return Array.from(a, (v, i) => fit.k * (v - b[i]) / (2 * h));
  });
  const J = P.map((pt, i) => [...cols.map((c) => c[i]), G[i], ...Array.from({ length: nseg }, (_, g) => (pt.g === g ? 1 : 0))]);
  const C = pinvJtJ(J);
  const seAll = C.map((r, i) => Math.sqrt(Math.max(fit.sse / (n - p) * r[i], 0)));
  const seOf = (q) => { const c = freeQ.indexOf(q); return c >= 0 ? seAll[c] : NaN; };
  const orders = Array(nTerms).fill(NaN), se = Array(nTerms).fill(NaN);
  keep.forEach((j, q) => { orders[j] = th[q]; se[j] = seOf(q); });
  const binding = isPow ? [{ j: model.bind[0], kind: "d", value: th[keep.length], se: seOf(keep.length), limit: null }]
    : model.bind.map((j, q) => { const lim = opt.limits[nO + q], K = Math.exp(th[nO + q]); return { j, kind: "K", value: lim === "zero" ? 0 : K, se: lim ? NaN : K * seOf(nO + q), limit: lim }; });
  const inf = binding.find((b) => b.limit === "infinite");
  if (inf) for (const b of binding) if (b !== inf && !b.limit) b.rel = { to: inf.j, value: b.value / inf.value, se: b.se / inf.value };
  const deactivation = deact.map((qd, r) => { const q = nO + mK + r, lim = opt.limits[q], kd = Math.exp(th[q]); return { j: qd, kind: "kd", value: lim === "zero" ? 0 : kd, se: lim ? NaN : kd * seOf(q), limit: lim }; });
  const reversal = rev.map((qr, r) => { const q = nO + mK + deact.length + r, lim = opt.limits[q], K = Math.exp(th[q]); return { j: qr, kind: "Kr", value: lim === "zero" ? 0 : K, se: lim ? NaN : K * seOf(q), limit: lim }; });
  // κ = kd [cat]^(1-n) / (k · mean(g/[Y])), with n the catalyst's order (0 when it is constant and part of k) and
  // [cat] its mean charged value: k_loss / k_Y of the intermediate, in concentration units; its error from the
  // covariance of all parameters. Needs the catalyst's concentration.
  if (viaJ >= 0 && !deactivation[0].limit && ctx.catName) {
    const a0 = ctx.lnAct(ctx.names.map(() => 0)).act, lnCat = a0.reduce((x, v) => x + v, 0) / a0.length;
    const lnk = (t, k) => t[nO + mK] - Math.log(k) - Math.log(viaValue(t).m) + (1 - (catQ >= 0 ? t[catQ] : 0)) * lnCat;
    if (fit.k > 0) {
      const grad = [...freeQ.map((q) => { const h = 1e-5 * Math.max(1, Math.abs(th[q])), u = th.slice(), d = th.slice(); u[q] += h; d[q] -= h; return (lnk(u, fit.k) - lnk(d, fit.k)) / (2 * h); }), -1 / fit.k];
      let vr = 0;
      for (let a = 0; a < grad.length; a++) for (let b = 0; b < grad.length; b++) vr += grad[a] * C[a][b] * grad[b];
      const value = Math.exp(lnk(th, fit.k));
      Object.assign(deactivation[0], { kappa: value, kappaSe: value * Math.sqrt(Math.max(vr * fit.sse / (n - p), 0)) });
    }
  }
  const fitted = P.map((pt, i) => fit.sx[pt.g] + fit.k * (G[i] - fit.sg[pt.g]));
  const lr = lnR(th);
  return {
    ...base, p, orders, se, binding, deactivation, reversal, lnk: fit.k > 0 ? Math.log(fit.k) : NaN, sse: fit.sse, bic: bicOf(fit.sse, n, p), fitted,
    rates: Array.from(lr, (v) => fit.k * Math.exp(v)), params: th,
    problem: fit.k > 0 ? null : "the fitted rate has the wrong sign",
  };
}

// ---------------------------------------------------------------- rate ratios across additions

/**
 * The rate-ratio solution: for every addition (that adds volume or substance), the rate window just before and the
 * one just after give ln(R2/R1) = Σ n_j ln(Y2_j/Y1_j). As many additions as terms: solved exactly; more: least
 * squares; fewer: not determined. Returns {orders, nEq, solved, problem}.
 */
export function rateRatioOrders(table, events, spec) {
  const terms = spec.terms;
  const used = events.filter((e) => e.added && e.t > 0);
  const empty = (problem) => ({ orders: terms.map(() => NaN), nEq: used.length, solved: false, problem });
  if (!used.length) return empty("no additions");
  if (used.length < terms.length) return empty(`needs ${terms.length} additions for ${terms.length} orders, has ${used.length}`);
  const rows = rateWindows(table, events, { ...spec, binders: [] }).filter((r) => !r.span);
  const M = [], r = [];
  for (const ev of used) {
    let a = null, b = null;
    for (const w of rows) if (w.t1 < ev.t) a = w;
    for (const w of rows) if (w.t0 >= ev.t) { b = w; break; }
    if (!a || !b) return empty(`no samples on both sides of the addition at ${ev.t}`);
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
 * Charged amounts that differ only slightly between runs without additions (at most 5%: weighing, or noise on the
 * first row) say nothing about an order, and would give a huge one; such a term gets the runs' mean and so counts as
 * constant (n/a).
 */
function levelCharged(files, spec) {
  if (files.length < 2 || files.some((f) => f.events.length)) return files;
  const even = {};
  for (const x of spec.terms) {
    if (x.source !== "charged" || !files.every((f) => f.table.data[x.species])) continue;
    const st = files.map((f) => startValue(f.table, x.species)), hi = Math.max(...st);
    if (hi > 0 && hi - Math.min(...st) <= 0.05 * hi) even[x.species] = mean(st);
  }
  if (!Object.keys(even).length) return files;
  return files.map((f) => {
    const data = { ...f.table.data };
    for (const [sp, v] of Object.entries(even)) data[sp] = Float64Array.from({ length: f.table.nrows }, (_, i) => (i ? NaN : v));
    return { ...f, table: { ...f.table, data } };
  });
}

/**
 * Everything for one data set: one file, or several pooled into one fit (one k for all).
 * files: [{name, table, events (from additionEvents)}]. Returns {intervals: [{file, rows}], used, models, fits, rateRatio}.
 */
export function analyseDataSet(files, spec) {
  if (spec.inhibitor && !spec.binders) spec = { ...spec, binders: spec.inhibitor };
  files = levelCharged(files, spec);
  const intervals = files.map((f) => { const rows = rateIntervals(f.table, f.events, spec); return { file: f.name, rows, thresholds: rows.thresholds }; });
  const used = intervals.flatMap((x, fi) => x.rows.filter((r) => r.used).map((r) => ({ ...r, file: x.file, fi })));
  const models = orderModels(spec);
  const ctx = deactContext(files, spec, used);
  const lnOf = (b) => (!b ? -Infinity : b.limit === "zero" || !(b.value > 0) ? -Infinity : Math.log(b.value));
  // starting ln K / ln kd of a model with several of them: the fits with one binder, and the deactivation fit
  const initOf = (m, list) => [
    ...m.bind.map((j) => { const f = list.find((x) => x.model === `sat:${spec.binders[j].species}`); return lnOf(f && f.binding[0]); }),
    ...m.deact.map((q, r) => { const f = list.find((x) => x.model === (m.way === "self" ? "power+self" : "power+d")); return lnOf(f && f.deactivation[r]); }),
  ];
  const fits = [];
  for (const m of models) fits.push(fitOrderModel(used, spec.terms.length, m, m.bind.length + m.deact.length > 1 ? initOf(m, fits) : null, ctx));
  const deltas = (list) => {
    const ok = list.filter((f) => Number.isFinite(f.bic));
    const min = ok.length ? Math.min(...ok.map((f) => f.bic)) : NaN;
    for (const f of list) f.delta = Number.isFinite(f.bic) ? f.bic - min : NaN;
  };
  deltas(fits);
  const rateRatio = files.length === 1 && files[0].events.some((e) => e.added) ? rateRatioOrders(files[0].table, files[0].events, spec) : null;
  if (spec.fitTo !== "curves") return { intervals, used, models, fits, rateRatio, mode: "rates" };
  // fits to the concentration curves, started from the rate fits and from the models they contain
  const sers = files.map((f) => ({ file: f.name, ...curveSeries(f.table, f.events, spec) }));
  const items = sers.flatMap((s, fi) => s.idx.map((i) => ({ fi, idx: [i] })));
  const cctx = deactContext(files, spec, items);
  const nKeepStart = (f) => (f ? f.orders.filter((v, j) => !f.dropped.includes(j)) : []);
  const cfits = [];
  for (const m of models) {
    const rf = fits.find((x) => x.model === m.id);
    const fromRate = rf && Number.isFinite(rf.bic) ? [...nKeepStart(rf), ...(m.kind === "pow" ? [rf.binding[0].value] : []), ...m.bind.filter(() => m.kind === "sat").map((_, q) => lnOf(rf.binding[q])), ...m.deact.map((_, r) => lnOf(rf.deactivation[r]))] : null;
    // nested: the same model without binders / deactivation, with those held at 0
    const nested = cfits.filter((c) => Number.isFinite(c.sse) && c.kind !== "pow" && models.find((x) => x.id === c.model)).map((c) => {
      const cm = models.find((x) => x.id === c.model);
      if (!cm.bind.every((j) => m.bind.includes(j)) || !cm.deact.every((q) => m.deact.includes(q)) || !cm.rev.every((r) => m.rev.includes(r)) || (m.kind === "pow")) return null;
      const ord = c.orders.filter((v, j) => !c.dropped.includes(j));
      const ks = m.kind === "sat" ? m.bind.map((j) => { const b = c.binding.find((x) => x.j === j); return lnOf(b); }) : [];
      const kd = m.deact.map((q) => { const d = c.deactivation.find((x) => x.j === q); return lnOf(d); });
      const kr = m.rev.map((r) => { const b = (c.reversal || []).find((x) => x.j === r); return lnOf(b); });
      // a reversal K the contained model doesn't have: from 0 (that model itself) and from the middle of its range
      const open = m.rev.length && !cm.rev.length ? [[...ord, ...ks, ...kd.map((v) => (v === -Infinity ? NaN : v)), ...m.rev.map(() => NaN)]] : [];
      return [[...ord, ...ks, ...kd, ...kr], ...open];
    }).filter(Boolean).flat();
    cfits.push(fitCurveModel(sers, spec, m, [fromRate, ...nested].filter(Boolean), cctx));
  }
  deltas(cfits);
  return { intervals, used, models, fits: cfits, rateFits: fits, rateRatio, mode: "curves", series: sers };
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
 * that only appear in additions. [{species, measured, column, added, start, trend}] (start: first-row value,
 * trend > 0: formed by the reaction). files: [{table, events}].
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
      start: withCol.length ? Math.max(...withCol.map((f) => startValue(f.table, s))) : 0,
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

/** A catalyst column: named cat... with a charged amount in the first row. */
export const isCatalyst = (c) => /^cat/i.test(c.species) && c.start > 0;
