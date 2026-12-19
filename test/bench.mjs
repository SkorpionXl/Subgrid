/* SubGrid — optimizer benchmark: v2.2 (racing + pattern search) against the current optimizer.
   Same engine, same scenarios, same wall-clock time, several seeds; lower cost = better.
     node test/bench.mjs [seconds=30] [seeds=1,2,3] [scenarios=all] [algos=v22,v23]
   BENCH_SAVE=file.json stores the raw runs, BENCH_REF=file.json adds stored runs (e.g. v2.2).
   Runs two processes at a time (one per core). */
import { spawn } from 'child_process';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { zonesFromGoal } from '../src/core/families.js';

const BASE = { boxes: 8, channels: 4, maxStack: 2, dsp: 'full', band: [40, 100], temp: 20, RH: 0, box_w: 0.6, box_d: 0.8,
  audAngle: 100, audR1: 5, audR2: 30, quietOn: true, quietAngle: 110, quietR1: 1.5, quietR2: 10, quietTarget: -15,
  placeW: 12, placeD: 3, gap: 0, priority: 'balanced', robust: true };
const rot = (zones, deg) => zones.map(z => z.kind === 'audience' && z.shape === 'sector' ? Object.assign({}, z, { p: [z.p[0], z.p[1], z.p[2], z.p[3], z.p[4] + deg, z.p[5] + deg] }) : z);
export const SCEN = {
  festival: () => [BASE],
  big: () => [Object.assign({}, BASE, { boxes: 16, channels: 6, maxStack: 3, audAngle: 140, placeW: 16, placeD: 4, priority: 'rear' })],
  steer35: () => { const g = Object.assign({}, BASE, { quietOn: false }); return [g, rot(zonesFromGoal(g), -35)]; },
  walls: () => [Object.assign({}, BASE, { stageW: 10, stageD: 6, walls: [{ p: [-15, -8, 15, -8], loss: 3 }, { p: [-15, -8, -15, 30], loss: 1 }, { p: [15, -8, 15, 30], loss: 1 }], reflOrder: 1 })],
  nodelay: () => [Object.assign({}, BASE, { dsp: 'pol', boxes: 12, channels: 2, maxStack: 3, audAngle: 120, placeW: 14 })],
  wide: () => [Object.assign({}, BASE, { boxes: 10, audAngle: 180, placeW: 14, placeD: 3.5 })],
};
const CHECK = [2, 5, 10, 20, 30, 60, 120];

async function runOne(algo, scen, seed, T) {
  const mod = algo === 'v22' ? await import('./bench/live_v22.mjs') : await import('../src/core/live.js');
  const [g0, z0] = SCEN[scen]();
  const goal = Object.assign({}, g0, { seed });
  const opt = new mod.LiveOptimizer(z0 || zonesFromGoal(goal), goal);
  const t0 = performance.now(), out = [];
  let ci = 0;
  while (ci < CHECK.length && CHECK[ci] <= T) {
    opt.step(20);
    const t = (performance.now() - t0) / 1000;
    while (ci < CHECK.length && CHECK[ci] <= T && t >= CHECK[ci]) {
      out.push({ t: CHECK[ci], cost: opt.best ? opt.best.cost : null, evals: opt.evals, key: opt.bestKey || '' });
      ci++;
    }
  }
  process.stdout.write(JSON.stringify({ algo, scen, seed, out }) + '\n');
}

function child(args) {
  return new Promise(res => {
    const p = spawn(process.execPath, [fileURLToPath(import.meta.url), 'run', ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
    let buf = ''; p.stdout.on('data', d => { buf += d; });
    p.on('close', () => { try { res(JSON.parse(buf.trim().split('\n').pop())); } catch (e) { res(null); } });
  });
}

async function main() {
  const [, , mode, ...rest] = process.argv;
  if (mode === 'run') { await runOne(rest[0], rest[1], +rest[2], +rest[3]); return; }
  const T = +(mode || 30), seeds = (rest[0] || '1,2,3').split(',').map(Number), scens = rest[1] && rest[1] !== 'all' ? rest[1].split(',') : Object.keys(SCEN);
  const algos = (rest[2] || 'v22,v23').split(',');
  const jobs = [];
  for (const sc of scens) for (const seed of seeds) for (const algo of algos) jobs.push([algo, sc, String(seed), String(T)]);
  const res = []; let next = 0;
  const worker = async () => { while (next < jobs.length) { const j = jobs[next++]; const r = await child(j); if (r) res.push(r); } };
  await Promise.all([worker(), worker()]);
  if (process.env.BENCH_SAVE) fs.writeFileSync(process.env.BENCH_SAVE, JSON.stringify(res));
  if (process.env.BENCH_REF) JSON.parse(fs.readFileSync(process.env.BENCH_REF, 'utf8')).forEach(r => { if (!algos.includes(r.algo) && seeds.includes(r.seed) && scens.includes(r.scen)) res.push(r); });
  const cps = CHECK.filter(c => c <= T);
  console.log(`\nbest cost (lower = better), mean over seeds ${seeds.join(',')} — v2.2 → v2.3   [wins v2.3 / seeds]`);
  console.log('scenario'.padEnd(10) + cps.map(c => (c + ' s').padStart(22)).join(''));
  let tot = 0, totWins = 0, totN = 0;
  for (const sc of scens) {
    let line = sc.padEnd(10);
    for (const c of cps) {
      const get = algo => res.filter(r => r.algo === algo && r.scen === sc).map(r => { const o = r.out.find(q => q.t === c); return o ? o.cost : null; });
      const a = get('v22'), b = get('v23');
      const ok = a.map((v, i) => v != null && b[i] != null);
      const ma = a.filter((_, i) => ok[i]).reduce((s, v) => s + v, 0) / Math.max(1, ok.filter(Boolean).length);
      const mb = b.filter((_, i) => ok[i]).reduce((s, v) => s + v, 0) / Math.max(1, ok.filter(Boolean).length);
      const wins = a.filter((v, i) => ok[i] && b[i] < v - 1e-6).length;
      if (c === cps[cps.length - 1]) { tot += mb - ma; totWins += wins; totN += ok.filter(Boolean).length; }
      line += `${ma.toFixed(2)} → ${mb.toFixed(2)} [${wins}/${ok.filter(Boolean).length}]`.padStart(22);
    }
    console.log(line);
  }
  console.log(`\nat ${cps[cps.length - 1]} s: v2.3 better in ${totWins} of ${totN} runs, mean Δcost ${(tot / scens.length).toFixed(3)}`);
  const ev = algo => res.filter(r => r.algo === algo).map(r => r.out[r.out.length - 1].evals / r.out[r.out.length - 1].t);
  const mean = a => a.reduce((s, v) => s + v, 0) / Math.max(1, a.length);
  console.log(`evaluations/s: v2.2 ${mean(ev('v22')).toFixed(0)}, v2.3 ${mean(ev('v23')).toFixed(0)}`);
}
main();
