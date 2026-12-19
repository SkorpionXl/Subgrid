/* SubGrid — tests for the evolution engine, the fast scorer and both optimizer modes (CI)
     node test/evolve.mjs        exit code 1 if anything fails */
import SG from '../src/core/engine.js';
import { Island, popSize } from '../src/core/evolve.js';
import { LiveOptimizer, SetupOptimizer } from '../src/core/live.js';
import { zonesFromGoal } from '../src/core/families.js';

let fails = 0;
const check = (ok, msg) => { console.log((ok ? 'ok    ' : 'FAIL  ') + msg); if (!ok) fails++; };
const BASE = { boxes: 8, channels: 4, maxStack: 2, dsp: 'full', band: [40, 100], temp: 20, RH: 0, box_w: 0.6, box_d: 0.8,
  audAngle: 100, audR1: 5, audR2: 30, quietOn: true, quietAngle: 110, quietR1: 1.5, quietR2: 10, quietTarget: -15,
  placeW: 12, placeD: 3, gap: 0, priority: 'balanced', robust: true, seed: 7 };

// 1. DE finds the optimum of a known landscape (ellipsoid with ripples, 8 genes)
{
  const D = 8, t = Array.from({ length: D }, (_, j) => 0.3 * (j - 3.5));
  const f = x => x.reduce((s, v, j) => s + (j + 1) * (v - t[j]) ** 2 + 0.3 * (1 - Math.cos(3 * (v - t[j]))), 0);
  const vars = t.map(() => ({ lo: -5, hi: 5, step: 0.5, min: 1e-4 }));
  let id = 1;
  const isl = new Island({ vars, NP: popSize(D), rnd: SG.rng(3), nextId: () => id++, decode: x => x, evaluate: x => ({ cost: f(x) }) });
  isl.addRandom(isl.NP);
  while (isl.units < 5000) isl.step();
  check(isl.best.cost < 1e-4, `Evolution findet das Optimum (8 Gene, 5000 Tests): Rest ${isl.best.cost.toExponential(1)}, ${isl.gen} Generationen`);
}

// 2. impossible layouts (null) are skipped, the optimum on the border of the allowed area is found
{
  const vars = [0, 1].map(() => ({ lo: -5, hi: 5, step: 0.5, min: 1e-4 }));
  let id = 1;
  const isl = new Island({ vars, NP: 8, rnd: SG.rng(4), nextId: () => id++, decode: x => x,
    evaluate: x => x[0] + x[1] < 1 ? null : { cost: (x[0] + 1) ** 2 + (x[1] - 1) ** 2 } });
  isl.addRandom(8);
  while (isl.units < 2000) isl.step();
  // constrained optimum: on x0 + x1 = 1, closest to (-1, 1) -> (-0.5, 1.5), cost 0.5
  check(isl.best && Math.abs(isl.best.cost - 0.5) < 1e-3, `verbotene Bereiche: Optimum am Rand gefunden (${isl.best ? isl.best.cost.toFixed(4) : '–'} statt 0.5000)`);
}

// 3. the fast scorer (table sin/cos, shared stack positions) equals the exact pressure sum
{
  const zones = zonesFromGoal(BASE), sc = new SG.Scorer(zones, { band: [40, 100], temps: [20], RH: 0, nAud: 180, nQuiet: 110 });
  const rnd = SG.rng(11); let worst = 0;
  for (let k = 0; k < 20; k++) {
    const srcs = [];
    for (let i = 0; i < 6; i++) {
      const s = { x: -5 + 10 * rnd(), y: -2.5 + 2 * rnd(), delay_ms: 6 * rnd(), gain_db: -4 * rnd(), polarity: rnd() < 0.4 ? -1 : 1, channel: 1 + i };
      srcs.push(SG.makeSource(s));
      if (i % 2) srcs.push(SG.makeSource(Object.assign({}, s, { channel: 9, delay_ms: 1.3 })));      // stacked box, other DSP
    }
    const pos = new Float64Array(srcs.length * 2); srcs.forEach((s, i) => { pos[2 * i] = s.x; pos[2 * i + 1] = s.y; });
    const m = sc.scenario(sc.geometry(pos), SG.sourceWeights(srcs, sc.F), 0);
    const ex = SG.pressure(srcs, sc.pts, sc.F, sc.cs[0], 0.3);
    for (let i = 0; i < sc.F.length; i++) {
      let s1 = 0, s2 = 0;
      for (let p = 0; p < sc.nA; p++) { const q = ex.re[i * ex.P + p] ** 2 + ex.im[i * ex.P + p] ** 2, l = 10 * Math.log10(q + 1e-24); s1 += l; s2 += l * l; }
      const sd = Math.sqrt(Math.max(0, s2 / sc.nA - (s1 / sc.nA) ** 2));
      worst = Math.max(worst, Math.abs(sd - m.spread[i]));
    }
  }
  check(worst < 1e-3, `schneller Scorer = exakte Summe (max. Abweichung ${worst.toExponential(1)} dB)`);
}

// 4. design mode: reproducible with the same start value, reaches the finals, every approach gets a population
{
  const run = n => { const o = new LiveOptimizer(zonesFromGoal(BASE), BASE); while (o.evals < n) o.step(5); return o; };
  const a = run(1500), b = run(1500);
  check(a.best.cost === b.best.cost, `gleicher Startwert = gleiches Ergebnis (${a.best.cost.toFixed(4)})`);
  const o = run(9000), s = o.snapshot();
  const pops = [...o.app.values()].filter(q => q.island);
  check(s.stage === 'final' && s.results.length >= 4 && pops.length >= 20, `Ablauf Sichtung → Evolution → Finale (${s.stage}, ${pops.length} Populationen, ${s.results.length} Topologien)`);
  check(o.best.cost < 9.5, `Festival-Szenario: Bewertung ${o.best.cost.toFixed(2)} nach 9000 Tests`);
}

// 5. setup mode: a de-tuned cardioid setup gets repaired (positions fixed: 25.42 is the best possible)
{
  const goal = Object.assign({}, BASE, { mode: 'setup' });
  const srcs = [];
  for (let j = 0; j < 4; j++) {
    const x = -2.7 + j * 1.8;
    srcs.push({ x, y: 0, rot_deg: 0, channel: 1, delay_ms: 2.5, gain_db: -4, polarity: 1, enabled: true });
    srcs.push({ x, y: -0.8, rot_deg: 180, channel: 2, delay_ms: 0, gain_db: 0, polarity: 1, enabled: true });
  }
  const o = new SetupOptimizer(zonesFromGoal(goal), goal, srcs.map(s => SG.makeSource(s)), { move: false });
  while (o.evals < 1500) o.step(5);
  const s = o.snapshot();
  check(s.bestCost < 25.5, `Setup-Modus repariert verstelltes Cardioid: ${s.cost0.toFixed(2)} → ${s.bestCost.toFixed(2)} (Generation ${s.gen})`);
}

console.log(fails ? `\n${fails} Test(s) fehlgeschlagen` : '\nalle Tests ok');
process.exit(fails ? 1 : 0);
