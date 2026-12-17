// The JS side of test/make_design_ref.py: writes the case and design.js's answers as JSON.
// Usage: node test/make_design_ref.mjs > /tmp/js_out.json
import * as E from "../engine.js";
import * as D from "../design.js";

const out = {};
// ---- case: 2-step catalytic cycle with product inhibition, one re-addition of B
const rx = ["A + cat -> cat1", "cat1 + B -> cat2", "cat2 -> P + cat", "P + cat <-> catI"];
const kvals = { k1: "5", kN1: "$0", k2: "3", kN2: "$0", k3: "2", kN3: "$0", k4: "40", kN4: "0.5" };
const mech = E.makeMechanism("Inh", rx.map((r,i)=>({ rct: r, k: kvals[`k${i+1}`], kN: kvals[`kN${i+1}`] })));
const csv = "time,A,B,P\n0,0.1,0.12,0\n30,0.08,0.1,0.02\n";
const files = [{ name: "e.csv", table: E.parseCsv(csv, "e.csv") }];
const prob = E.buildProblem(mech, files, [], ["P"]);
out.species = prob.species;
out.paramNames = prob.paramNames;
out.params = Array.from(prob.values);
out.fitIndex = Array.from(prob.fitIndex);

// 1. simulation with a re-addition: 2 mL of 0.5 mmol B into 10 mL at t=120
const cond = {
  y0: { A: 0.1, B: 0.12, cat: 0.004, P: 0 }, volumeMl: 10,
  adds: [{ t: 120, volMl: 2, species: [{ name: "B", mmol: 0.5 }] }],
  tEnd: 400, times: [0,40,80,119.999,120.001,160,200,260,320,400], measured: ["P"],
};
out.cond = cond;
const run = D.simulateConditions(prob, prob.values, [cond])[0];
out.sim = Object.fromEntries(prob.species.map(s => [s, Array.from(run[s])]));

// 2. jacobiEigen on a fixed symmetric matrix
const Amat = [4,1,-2,1, 1,3,0.5,-1, -2,0.5,5,0.3, 1,-1,0.3,2];
const eig = D.jacobiEigen(Amat, 4);
out.eigen = { A: Amat, values: Array.from(eig.values), vectors: Array.from(eig.vectors) };

// 3. projectedLambda on a fixed gap and sensitivity matrix
const gap = [1.5,-0.4,2.2,0.8,-1.1,0.3,1.9,-0.7];
const S = [
  [0.2,0.1,-0.3,0.4,0.15,-0.05,0.25,0.1],
  [1.0,0.9,0.8,0.7,0.6,0.5,0.4,0.3],
  [-0.1,0.2,-0.2,0.1,-0.15,0.05,-0.25,0.2],
];
out.proj = { gap, S, projected: D.projectedLambda(gap, S) };

// 4. joint refit: base (no inhibition) trying to mimic Inh's pseudo-data at `cond`
const baseM = E.makeMechanism("base", rx.slice(0,3).map((r,i)=>({ rct: r, k: kvals[`k${i+1}`], kN: kvals[`kN${i+1}`] })));
const probB = E.buildProblem(baseM, files, [], ["P"]);
const truth = { name:"Inh", problem: prob, params: prob.values, nk: mech.k_to_fit.length, train: prob };
const rival = { name:"base", problem: probB, params: probB.values, nk: baseM.k_to_fit.length, train: probB };
out.baseParamNames = probB.paramNames; out.baseParams = Array.from(probB.values); out.baseFitIndex = Array.from(probB.fitIndex);
const sigma = { P: 0.002, A: 0.002, B: 0.002 };
out.sigma = sigma;
const pseudo = [{ P: Array.from(run.P) }];
const rf = D.makeResidualFn(rival, [cond], pseudo, sigma, { anchor: false });
out.refit = { nRes: rf.nRes, before: rf.resFn(Float64Array.from(probB.fitIndex.map(i=>Math.log10(Math.max(probB.values[i],1e-6)))), new Float64Array(rf.nRes)) };
const fitres = D.fitMechanism(rival, rf.resFn, rf.nRes, { nStarts: 4, maxIter: 60 });
out.refit.sse = fitres.sse;
out.refit.x = Array.from(fitres.x);
out.refit.start = Array.from(probB.fitIndex.map(i=>Math.log10(Math.max(probB.values[i],1e-6))));
out.pseudoP = Array.from(run.P);

process.stdout.write(JSON.stringify(out, null, 1) + "\n");
