#!/usr/bin/env python3
"""Independent numpy/scipy check of the Design tab's maths (design.js).

The point is to rebuild the four pieces that are easy to get quietly wrong, with different code
and a different ODE solver, and compare:

  1. the simulation of a designed condition, re-addition and dilution included (scipy LSODA);
  2. the symmetric eigen-decomposition design.js uses for the projection (numpy eigh);
  3. the separation left after the rival absorbs what it can (numpy lstsq residual);
  4. the full refit of a rival to another mechanism's pseudo-data (scipy least_squares).

Usage:
    node test/make_design_ref.mjs > /tmp/js_out.json   # the JS side (see below)
    python3 test/make_design_ref.py /tmp/js_out.json

Results when this was last run (Node 22, scipy 1.x):
    1. P matched scipy to 1.8e-9 relative, all seven species to 8.0e-11 absolute
    2. eigenvalues matched numpy eigh to 2.7e-15; A v = lambda v to 3.6e-15
    3. projected separation 6.233291984, identical to numpy lstsq
    4. refit SSE 14.208323 (JS) against 14.208656 (scipy, 6 starts) - the JS refit finds the
       same optimum, i.e. it does not stop early and overstate how distinguishable the
       mechanisms are

The numbers in items 2-4 are asserted in test/test_design.mjs, so a change in the maths will
show up there without needing Python.

Note: give this room. Running least_squares with a tight-tolerance ODE inside it over many
starts will exhaust a few GB; the RLIMIT_AS below keeps it from taking the machine down.
"""
import json
import resource
import sys

import numpy as np
from scipy.integrate import solve_ivp
from scipy.optimize import least_squares

resource.setrlimit(resource.RLIMIT_AS, (6 * 1024**3, 6 * 1024**3))

J = json.load(open(sys.argv[1] if len(sys.argv) > 1 else "/tmp/js_out.json"))
species = J["species"]
sidx = {s: i for i, s in enumerate(species)}
cond = J["cond"]
times = list(cond["times"])
add = cond["adds"][0]
rct, addv = cond["volumeMl"], add["volMl"]
newv = rct + addv
fails = 0


def check(name, ok, extra=""):
    global fails
    print(f"{'PASS' if ok else 'FAIL'}  {name}  {extra}")
    if not ok:
        fails += 1


# ---------------------------------------------------------------- 1. simulation with a re-addition
# Inh: A + cat -> cat1 ; cat1 + B -> cat2 ; cat2 -> P + cat ; P + cat <-> catI
def rhs_inh(t, y, p):
    k1, kN1, k2, kN2, k3, kN3, k4, kN4 = p
    A, B, P, cat, cat1, cat2, catI = y
    v1 = k1 * A * cat - kN1 * cat1
    v2 = k2 * cat1 * B - kN2 * cat2
    v3 = k3 * cat2 - kN3 * P * cat
    v4 = k4 * P * cat - kN4 * catI
    return np.array([-v1, -v2, v3 - v4, -v1 + v3 - v4, v1 - v2, v2 - v3, v4])


def integrate(rhs, y0, idx, pfull, grid, rtol=1e-11, atol=1e-14):
    """Step to each mark in turn, applying the addition (dilute, then add mmol) when it is reached."""
    y, t, rec, done = y0.copy(), 0.0, {}, False
    for tn in sorted(set([0.0] + list(grid) + [add["t"]])):
        if tn > t:
            sol = solve_ivp(rhs, (t, tn), y, args=(pfull,), method="LSODA", rtol=rtol, atol=atol)
            if not sol.success:
                return None
            y, t = sol.y[:, -1].copy(), tn
        if not done and t >= add["t"]:
            pre = y.copy()
            y = pre * (rct / newv)
            for sp in add["species"]:
                if sp["name"] in idx:
                    y[idx[sp["name"]]] = (pre[idx[sp["name"]]] * rct + sp["mmol"]) / newv
            done = True
        rec[tn] = y.copy()
    return np.array([rec[tt] for tt in grid])


p = np.array(J["params"], float)
y0 = np.zeros(len(species))
for s, v in cond["y0"].items():
    y0[sidx[s]] = v
Ypy = integrate(rhs_inh, y0, sidx, p, times)
worst_rel = max(
    abs(a - b) / max(abs(b), 1e-9)
    for a, b in zip(J["sim"]["P"], Ypy[:, sidx["P"]])
)
worst_abs = max(
    float(np.max(np.abs(np.array(J["sim"][s], float) - Ypy[:, sidx[s]]))) for s in species
)
check("1. designed run with a re-addition matches scipy LSODA", worst_rel < 1e-6,
      f"P to {worst_rel:.2e} relative, all species to {worst_abs:.2e} absolute")

# ---------------------------------------------------------------- 2. eigen-decomposition
A = np.array(J["eigen"]["A"], float).reshape(4, 4)
w_py = np.sort(np.linalg.eigh(A)[0])
w_js = np.sort(np.array(J["eigen"]["values"], float))
V_js = np.array(J["eigen"]["vectors"], float).reshape(4, 4)
resid = max(
    float(np.max(np.abs(A @ V_js[:, k] - np.array(J["eigen"]["values"], float)[k] * V_js[:, k])))
    for k in range(4)
)
check("2. eigenvalues match numpy eigh", float(np.max(np.abs(w_js - w_py))) < 1e-12,
      f"to {np.max(np.abs(w_js - w_py)):.2e}; A v = lambda v to {resid:.2e}")

# ---------------------------------------------------------------- 3. the projection
gap = np.array(J["proj"]["gap"], float)
S = np.array(J["proj"]["S"], float).T
sol = np.linalg.lstsq(S, gap, rcond=None)[0]
left = gap - S @ sol
check("3. projected separation equals the numpy lstsq residual",
      abs(J["proj"]["projected"] - float(left @ left)) < 1e-9,
      f"js {J['proj']['projected']:.9f}, numpy {float(left @ left):.9f}, raw {float(gap @ gap):.6f}")

# ---------------------------------------------------------------- 4. the rival refit
bsp = ["A", "B", "P", "cat", "cat1", "cat2"]
bi = {s: i for i, s in enumerate(bsp)}


def rhs_base(t, y, pf):
    k1, kN1, k2, kN2, k3, kN3 = pf
    A, B, P, cat, cat1, cat2 = y
    v1 = k1 * A * cat - kN1 * cat1
    v2 = k2 * cat1 * B - kN2 * cat2
    v3 = k3 * cat2 - kN3 * P * cat
    return np.array([-v1, -v2, v3, -v1 + v3, v1 - v2, v2 - v3])


by0 = np.zeros(6)
for s, v in cond["y0"].items():
    if s in bi:
        by0[bi[s]] = v
obs = np.array(J["pseudoP"], float)
sd = J["sigma"]["P"]
bfit, bvals = J["baseFitIndex"], np.array(J["baseParams"], float)


def resid_log(xlog):
    pf = bvals.copy()
    for i, ix in enumerate(bfit):
        pf[ix] = 10.0 ** xlog[i]
    Y = integrate(rhs_base, by0, bi, pf, times, rtol=1e-9, atol=1e-13)
    if Y is None:
        return np.full(len(times), 1e6)
    return (obs - Y[:, bi["P"]]) / sd


x_start = np.array(J["refit"]["start"], float)
r = resid_log(x_start)
check("4a. the starting misfit matches", abs(float(r @ r) - J["refit"]["before"]) < 1e-3,
      f"js {J['refit']['before']:.6f}, scipy {float(r @ r):.6f}")

best, bx = np.inf, None
rng = np.random.default_rng(0)
for s in range(6):
    xs = x_start if s == 0 else np.clip(x_start + rng.uniform(-1.2, 1.2, len(x_start)), -6, 6)
    try:
        res = least_squares(resid_log, xs, bounds=(-6, 6), xtol=1e-12, ftol=1e-12, max_nfev=300)
        if 2 * res.cost < best:
            best, bx = 2 * res.cost, res.x
    except MemoryError:
        print("   (a start ran out of memory and was skipped)")
# the JS refit must not stop early: a refit that does leaves the rival looking worse than it is,
# which overstates how distinguishable the mechanisms are
check("4b. the JS refit finds scipy's optimum (and does not stop short)",
      J["refit"]["sse"] <= best * 1.02,
      f"js {J['refit']['sse']:.6f}, scipy over 6 starts {best:.6f}, ratio {J['refit']['sse'] / best:.4f}")

print()
print("all passed" if not fails else f"{fails} FAILED")
sys.exit(1 if fails else 0)
