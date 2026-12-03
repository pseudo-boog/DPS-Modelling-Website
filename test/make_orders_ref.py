"""Synthetic DPS and OFAT time courses, and a numpy/scipy reference analysis, for test/test_orders.mjs.

Three made-up catalyst systems (Ar-Br + PhMgBr -> product, catalyst not consumed), each with one or two DPS runs
(re-additions of Ar-Br, PhMgBr and catalyst part-way through) and four OFAT runs (standard, more Ar-Br,
more PhMgBr, more catalyst; no additions), sampled every 5.5 min with noise.

Writes into test/ref/orders/:
  <run>.csv               time course as the web page loads it (time, ArBr, PhMgBr, Prod, Cat; Cat only in the
                          first row = the charged catalyst concentration)
  <run>_re_add.json       its re-additions (DPS runs only), in the desktop app's JSON format
  expected_intervals.json every rate interval used, per run: [t, R, ArBr, PhMgBr, Cat, Prod]
  expected_fits.json      orders, standard errors, SSE, BIC and rate ratios at full precision

The reference analysis: rate R = d[Prod]/dt between consecutive samples, intervals spanning an addition dropped,
measured concentrations averaged over the interval, catalyst = charged amount through the additions, intervals with
R <= 2e-5, [ArBr] or [PhMgBr] <= 2e-3 or [Prod] <= 1e-3 dropped; ln R fitted with numpy.linalg.lstsq (power law,
power law x [Prod]^d) and scipy.optimize.least_squares (k Π[Y]^n / (1 + K[Prod])), standard errors
sqrt(diag(SSE/(n-p) pinv(JᵀJ))), BIC = n ln(SSE/n) + p ln n; DPS runs on their own, OFAT runs pooled.

  python3 test/make_orders_ref.py
"""
import json, os
import numpy as np
from scipy.integrate import solve_ivp
from scipy.optimize import least_squares

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "ref", "orders")

# true rate laws (concentrations in M, time in min)
def law1(A, B, C, P): return 60.0 * A**0.5 * B**1.5 * C**1.0 / (1 + 20 * P)
def law2(A, B, C, P): return 16.0 * A**1.0 * B**-1.0 * C**1.3 / (1 + 30 * P)
def law3(A, B, C, P): return 30.0 * A**0.7 * C**1.2 / (1 + 6 * B) / (1 + 40 * P)

# (file stem, law, V0 mL, initial M (ArBr, PhMgBr, Cat), additions [(t, species, mmol, added mL)], end time)
RUNS = {
    "sys1": [
        ("sys1_DPS", law1, 29.0, (0.10, 0.15, 0.0010), [(43.5, "ArBr", 3.0, 0.65), (87.5, "PhMgBr", 5.4, 5.4), (120.25, "Cat", 0.03, 0.0)], 165),
        ("sys1_OFAT_std", law1, 30.0, (0.10, 0.15, 0.0010), [], 110),
        ("sys1_OFAT_xsArBr", law1, 30.0, (0.15, 0.15, 0.0010), [], 110),
        ("sys1_OFAT_xsPhMgBr", law1, 30.0, (0.10, 0.20, 0.0010), [], 110),
        ("sys1_OFAT_xsCat", law1, 30.0, (0.10, 0.15, 0.0015), [], 110),
    ],
    "sys2": [
        ("sys2_DPS", law2, 30.0, (0.10, 0.20, 0.0010), [(27.5, "ArBr", 3.0, 0.64), (44.0, "PhMgBr", 5.5, 5.5), (71.5, "Cat", 0.03, 0.0)], 100),
        ("sys2_OFAT_std", law2, 30.0, (0.10, 0.20, 0.0010), [], 90),
        ("sys2_OFAT_xsArBr", law2, 30.0, (0.15, 0.20, 0.0010), [], 90),
        ("sys2_OFAT_xsPhMgBr", law2, 30.0, (0.10, 0.28, 0.0010), [], 90),
        ("sys2_OFAT_xsCat", law2, 30.0, (0.10, 0.20, 0.0015), [], 90),
    ],
    "sys3": [
        ("sys3_DPS1", law3, 30.0, (0.10, 0.15, 0.0010), [(54.5, "ArBr", 2.5, 0.5), (109.5, "PhMgBr", 6.0, 6.0), (181.0, "Cat", 0.06, 0.0)], 230),
        # the addition at 57 adds nothing: its intervals are dropped, but it is not used for the rate ratios
        ("sys3_DPS2", law3, 30.0, (0.10, 0.15, 0.0010), [(31.0, "PhMgBr", 6.0, 6.0), (57.0, "ArBr", 0.0, 0.0), (83.5, "ArBr", 2.0, 0.43), (110.0, "Cat", 0.03, 0.0)], 140),
        ("sys3_OFAT_std", law3, 30.0, (0.10, 0.15, 0.0010), [], 120),
        ("sys3_OFAT_xsArBr", law3, 30.0, (0.15, 0.15, 0.0010), [], 120),
        ("sys3_OFAT_xsPhMgBr", law3, 30.0, (0.10, 0.20, 0.0010), [], 120),
        ("sys3_OFAT_xsCat", law3, 30.0, (0.10, 0.15, 0.0015), [], 120),
    ],
}
IDX = {"ArBr": 0, "PhMgBr": 1, "Cat": 2, "Prod": 3}


def simulate(law, V0, init, events, t_end, rng):
    y = np.array([init[0], init[1], init[2], 0.0])
    V = V0
    times = np.round(np.arange(0, t_end + 1e-9, 5.5), 2)
    out = np.zeros((len(times), 4))
    def rhs(_, s):
        A, B, C, P = np.maximum(s, 1e-12)
        r = law(A, B, C, P) if A > 1e-6 and B > 1e-6 else 0.0
        return [-r, -r, 0.0, r]
    stops = sorted(set([e[0] for e in events] + [t_end]))
    ev = sorted(events)
    k, seg_start = 0, 0.0
    for stop in stops:
        sol = solve_ivp(rhs, (seg_start, stop), y, method="LSODA", rtol=1e-9, atol=1e-12, dense_output=True)
        # a sample taken exactly at an addition time is after the addition (as in the model's events)
        sel = (times >= seg_start) & ((times < stop) | (times == t_end))
        out[sel] = sol.sol(times[sel]).T
        y = sol.y[:, -1].copy()
        while k < len(ev) and ev[k][0] == stop:
            _, sp, mmol, dv = ev[k]
            newV = V + dv
            y = y * V / newV
            y[IDX[sp]] += mmol / newV
            V = newV
            k += 1
        seg_start = stop
    # noise: ~0.6% + 2e-4 M; the Grignard (an estimate in practice) noisier
    noisy = out.copy()
    for j, (rel, ab) in enumerate([(0.006, 2e-4), (0.012, 4e-4), (0, 0), (0.006, 2e-4)]):
        noisy[:, j] = out[:, j] * (1 + rel * rng.standard_normal(len(times))) + ab * rng.standard_normal(len(times))
    noisy[0, 3] = 0.0
    return times, noisy


# ---------------------------------------------------------------- reference analysis

def load(stem):
    rows = [l.split(",") for l in open(os.path.join(OUT, stem + ".csv")).read().split("\n")[1:] if l.strip()]
    T, A, B, P = (np.array([float(r[i]) for r in rows]) for i in range(4))
    cat0 = float(rows[0][4])
    path = os.path.join(OUT, stem + "_re_add.json")
    ev = []
    if os.path.exists(path):
        for e in json.load(open(path)):
            ra = e[0]
            ev.append((float(ra["time_re_add"]), float(ra["rct_volume_ml"]), float(ra["added_vol_ml"]),
                       sum(float(x["mmol"]) for x in e if x["species"] == "Cat"), any(float(x["mmol"]) > 0 for x in e) or float(ra["added_vol_ml"]) > 0))
    def cat(t):
        c = cat0
        for te, rct, dv, dc, _ in ev:
            if t > te:
                c = (c * rct + dc) / (rct + dv)
        return c
    return T, A, B, P, ev, cat


def intervals(stem):
    T, A, B, P, ev, cat = load(stem)
    X = []
    for i in range(len(T) - 1):
        if any(T[i] < e[0] <= T[i + 1] for e in ev):
            continue
        R = (P[i + 1] - P[i]) / (T[i + 1] - T[i]); t = (T[i] + T[i + 1]) / 2
        a = (A[i] + A[i + 1]) / 2; b = (B[i] + B[i + 1]) / 2; m = (P[i] + P[i + 1]) / 2
        if R <= 2e-5 or a <= 2e-3 or b <= 2e-3 or m <= 1e-3:
            continue
        X.append((t, R, a, b, cat(t), m))
    return np.array(X)


def rate_ratio(stem):
    T, A, B, P, ev, cat = load(stem)
    M, r = [], []
    for te, *_, added in ev:
        if not added:
            continue
        pre = max(i for i in range(len(T) - 1) if T[i + 1] < te); post = min(i for i in range(len(T) - 1) if T[i] >= te)
        g = lambda i: ((P[i + 1] - P[i]) / (T[i + 1] - T[i]), (A[i] + A[i + 1]) / 2, (B[i] + B[i + 1]) / 2, cat((T[i] + T[i + 1]) / 2))
        R1, a1, b1, c1 = g(pre); R2, a2, b2, c2 = g(post)
        M.append([np.log(a2 / a1), np.log(b2 / b1), np.log(c2 / c1)]); r.append(np.log(R2 / R1))
    return np.linalg.solve(np.array(M), r)


def fit(D, model):
    t, R, a, b, c, m = D.T
    y = np.log(R)
    if model in ("power", "power_inh"):
        X = np.c_[np.ones_like(y), np.log(a), np.log(b), np.log(c)] if model == "power" else np.c_[np.ones_like(y), np.log(a), np.log(b), np.log(c), np.log(m)]
        beta = np.linalg.lstsq(X, y, rcond=None)[0]; res = y - X @ beta; n, p = X.shape
        se = np.sqrt(np.diag(res @ res / (n - p) * np.linalg.pinv(X.T @ X)))
        return beta[1:], se[1:], res @ res, n, p
    f = lambda th: th[0] + th[1] * np.log(a) + th[2] * np.log(b) + th[3] * np.log(c) - np.log1p(np.exp(th[4]) * m) - y
    s = least_squares(f, [0, 0.5, 1, 1, np.log(20)], xtol=1e-15, ftol=1e-15, gtol=1e-15)
    n, p, sse = len(y), 5, 2 * s.cost
    K = np.exp(s.x[4])
    J = np.c_[np.ones_like(y), np.log(a), np.log(b), np.log(c), -K * m / (1 + K * m)]  # analytic Jacobian
    se = np.sqrt(np.diag(sse / (n - p) * np.linalg.pinv(J.T @ J)))
    return np.r_[s.x[1:4], K], np.r_[se[1:4], K * se[4]], sse, n, p


def main():
    rng = np.random.default_rng(20261203)
    os.makedirs(OUT, exist_ok=True)
    for runs in RUNS.values():
        for stem, law, V0, init, events, t_end in runs:
            T, Y = simulate(law, V0, init, events, t_end, rng)
            lines = ["time,ArBr,PhMgBr,Prod,Cat"]
            cell = lambda v: repr(float(np.round(v, 7)))
            for i, t in enumerate(T):
                lines.append(",".join([repr(float(t)), cell(Y[i, 0]), cell(Y[i, 1]), cell(Y[i, 3]), repr(init[2]) if i == 0 else ""]))
            open(os.path.join(OUT, stem + ".csv"), "w").write("\n".join(lines) + "\n")
            if events:
                V, js = V0, []
                for t, sp, mmol, dv in events:
                    js.append([{"species": sp, "rct_volume_ml": V, "added_vol_ml": dv, "mmol": mmol, "time_re_add": t}])
                    V += dv
                json.dump(js, open(os.path.join(OUT, stem + "_re_add.json"), "w"), indent=4)
    ivs, fits = {}, []
    for sysname, runs in RUNS.items():
        stems = [r[0] for r in runs]
        for s in stems:
            ivs[s] = intervals(s).tolist()
        dps = [s for s in stems if "DPS" in s]
        ofat = [s for s in stems if "OFAT" in s]
        for name, files in [(s, [s]) for s in dps] + [(sysname + " OFAT pooled", ofat)]:
            D = np.vstack([intervals(s) for s in files])
            if len(files) == 1:
                fits.append({"set": name, "files": files, "model": "rate_ratio", "orders": [float(x) for x in rate_ratio(files[0])]})
            for model in ("power", "power_inh", "sat_inh"):
                o, se, sse, n, p = fit(D, model)
                fits.append({"set": name, "files": files, "model": model, "orders": [float(x) for x in o], "se": [float(x) for x in se],
                             "sse": float(sse), "n": int(n), "p": int(p), "bic": float(n * np.log(sse / n) + p * np.log(n))})
    json.dump(ivs, open(os.path.join(OUT, "expected_intervals.json"), "w"))
    json.dump(fits, open(os.path.join(OUT, "expected_fits.json"), "w"), indent=1)
    print("wrote", len(os.listdir(OUT)), "files to", OUT)


if __name__ == "__main__":
    main()
