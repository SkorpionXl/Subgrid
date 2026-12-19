/* SubGrid — live optimizer (runs in a Web Worker, step by step).
   Design mode:  knowledge first, then evolution – every textbook topology in all structural
                 variants (rows, spacing, stacking …) is screened from many starts, then every
                 approach breeds its own population (Differential Evolution); populations race
                 with equal budgets, the finalists keep breeding, "Freiform" breeds single-stack
                 moves of the leader. Reproducible with the same seed.
   Setup mode:   keep the user's layout: a population around it evolves the DSP per channel
                 and, if allowed, small moves of unpinned stacks. */
import SG from './engine.js';
import { FAM, goalContext, toWorld, feasible, weightsFor, whyNot, DSP_RANK, fmt } from './families.js';
import { Island, popSize, ORIGIN } from './evolve.js';

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());


function makeScorer(zones, goal, temps) {
  const sc = new SG.Scorer(zones, Object.assign(weightsFor(goal), {
    band: goal.band, temps, RH: goal.RH, box_spl: goal.box_spl || 0, target_spl: goal.target_spl || 0, nAud: 180, nQuiet: 110, nStage: 80,
    walls: goal.walls || null, refl_order: goal.reflOrder != null ? goal.reflOrder : 1,
  }));
  if (!sc.ok) throw new Error('Die Publikumsfläche ist leer oder liegt komplett in der Ruhezone.');
  return sc;
}

class Base {
  constructor(zones, goal) {
    this.goal = goal;
    const T = goal.temp;
    this.temps = goal.robust ? [T - 5, T, T + 5] : [T];
    this.mid = goal.robust ? 1 : 0;
    this.allT = this.temps.map((_, i) => i);
    this.scorer = makeScorer(zones, goal, this.temps);
    this.geoCache = new Map();
    this.evals = 0; this.t0 = now(); this.lastImprove = now();
    this.rnd = SG.rng((goal.seed || (Date.now() ^ 0x5bd1e995)) >>> 0);
    this.history = [];
    this.best = null;
    this.nextId = 1;
  }
  /** geometry with an LRU cache: children that keep their parent's layout and only change DSP
      reuse it (~3× faster). Capacity by memory, about 60 MB at most. */
  geo(pos) {
    const key = Array.from(pos, v => v.toFixed(3)).join(',');
    let g = this.geoCache.get(key);
    if (g) { this.geoCache.delete(key); this.geoCache.set(key, g); return g; }
    g = this.scorer.geometry(pos);
    if (!this.geoCap) this.geoCap = Math.max(16, Math.min(400, Math.floor(60e6 / (g.E.length * g.E[0].re.length * 8 + 1))));
    if (this.geoCache.size >= this.geoCap) this.geoCache.delete(this.geoCache.keys().next().value);
    this.geoCache.set(key, g);
    return g;
  }
  scoreSrcs(srcs, temps) {
    const pos = new Float64Array(srcs.length * 2);
    srcs.forEach((s, i) => { pos[2 * i] = s.x; pos[2 * i + 1] = s.y; });
    const r = this.scorer.score(this.geo(pos), SG.sourceWeights(srcs, this.scorer.F), temps);
    this.evals++;
    return r;
  }
  noteBest(cost) {
    const t = (now() - this.t0) / 1000;
    if (!this.history.length || cost < this.history[this.history.length - 1][1] - 1e-9) { this.history.push([t, cost]); this.lastImprove = now(); }
  }
  elapsed() { return (now() - this.t0) / 1000; }
  sinceImprove() { return (now() - this.lastImprove) / 1000; }
  hist() {
    const h = this.history, t = this.elapsed();
    const out = h.length > 160 ? h.filter((_, i) => i % Math.ceil(h.length / 160) === 0 || i === h.length - 1) : h.slice();
    if (out.length) out.push([t, out[out.length - 1][1]]);
    return out;
  }
}

/* ===================================================================== design mode */
/* Knowledge first, then evolution:
   screen   every textbook start of every topology × variant, plus random starts inside the
            same rules (one temperature, cheap) – a wide net, so no topology is missed
   race     every approach that fits gets its own population (island) that evolves by DE;
            rounds with the same budget for every population, the weaker half drops out –
            round 1 also keeps the best variant of every topology. Different topologies never
            mix: the layouts in between are bad, so each one is bred on its own
   final    the best populations keep breeding; from round 2 on, two "Freiform" populations
            breed single-stack moves of the two best approaches (beyond the textbook); every
            population's best gets polished directly now and then (memetic)                */
/* tuned with test/bench.mjs (6 scenarios × 3 start values against v2.2) */
const ROUNDS = [{ budget: 36, keep: 0.5, min: 8 }, { budget: 72, keep: 0.5, min: 4 }, { budget: 144, keep: 0.5, min: 3 }];
const FINALISTS = 4;
const FREE_SLOTS = 2;                // Freiform populations, from the two best approaches
const FREE_FROM = 1;                 // Freiform starts with race round 2 and breeds alongside
const FREE_SHARE = 0.3;              // share of race steps for Freiform
const POLISH_RACE = 0.5, POLISH_FINAL = 0.3;     // share of direct polish moves on each population's best
const EFFORT = {
  fast: { budget: 0.6, starts: 1, pop: 0.8 },
  normal: { budget: 1, starts: 3, pop: 1 },
  thorough: { budget: 2.2, starts: 6, pop: 1.25 },
};

export class LiveOptimizer extends Base {
  constructor(zones, goal) {
    super(zones, goal);
    this.ctx = goalContext(zones, goal);
    this.rnd = SG.rng((goal.seed || 1) >>> 0);
    this.skipped = [];
    this.app = new Map();           // key -> approach
    this.seedQueue = [];
    this.phase = 'screen'; this.round = -1; this.turn = 0; this.iter = 0;
    this.descCache = new Map();
    this.eff = EFFORT[goal.effort || 'normal'] || EFFORT.normal;
    this.scale = this.eff.budget;
    this.newId = () => this.nextId++;
    const ctx = this.ctx, on = goal.families ? new Set(goal.families) : null;
    /* audience clearly off the placement axis: besides "turned towards the audience" every
       topology is also tried "straight" (aligned to the placement area, aimed by its pattern) */
    this.ctxP = !ctx.omni && Math.abs(ctx.steer) >= 7
      ? Object.assign({}, ctx, ctx.pframe, { steer: 0, thetaHalf: Math.min(180, ctx.thetaHalf + Math.abs(ctx.steer)) }) : null;
    for (const k of Object.keys(FAM)) {
      const F = FAM[k];
      if (on && !on.has(k)) { this.skipped.push({ fam: k, why: 'abgewählt' }); continue; }
      if (DSP_RANK[ctx.dsp] < DSP_RANK[F.needs]) { this.skipped.push({ fam: k, why: F.needs === 'full' ? 'braucht DSP mit Delay' : 'braucht DSP (Polarität/Gain)' }); continue; }
      if (ctx.omni && !ctx.quiet && F.directional) { this.skipped.push({ fam: k, why: 'Publikum rundum – Richtwirkung bringt hier nichts' }); continue; }
      const frames = this.ctxP && F.frame !== 'placement' ? ['A', 'P'] : ['A'];
      let any = false;
      frames.forEach(fr => {
        const ps = F.enumerate(this.cx(fr));
        ps.forEach(p => {
          const v = F.variant(p), key = k + ':' + v.key + (fr === 'P' ? ':P' : '');
          const label = v.label + (frames.length > 1 ? (fr === 'P' ? ' · gerade' : ' · gedreht') : '');
          if (!this.app.has(key)) this.app.set(key, { key, fam: k, fr, label, p0: p, nSeeds: 0, nRand: 0, starts: [], island: null, status: 'screen', out: null, roundStart: 0 });
          this.app.get(key).nSeeds++;
          this.seedQueue.push({ key, fam: k, fr, p, origin: 'seed' });
          any = true;
        });
      });
      if (!any) { this.skipped.push({ fam: k, why: whyNot(k, ctx) }); continue; }
    }
    // random starts inside the same rules: approaches with few textbook starts get more
    const E = this.eff;
    for (const a of this.app.values()) {
      const geo = this.varsFor({ fam: a.fam, fr: a.fr, p: a.p0, trims: [] });
      if (!geo.length) continue;
      const n = Math.max(E.starts, Math.min(2 * E.starts, 8 - a.nSeeds));
      const lhs = geo.map(() => { const o = []; for (let i = 0; i < n; i++) o.push(i); for (let i = n - 1; i > 0; i--) { const j = Math.floor(this.rnd() * (i + 1)); [o[i], o[j]] = [o[j], o[i]]; } return o; });
      for (let i = 0; i < n; i++) {
        const p = Object.assign({}, a.p0);
        geo.forEach((v, j) => { p[v.k] = v.lo + (lhs[j][i] + this.rnd()) / n * (v.hi - v.lo); });
        this.seedQueue.push({ key: a.key, fam: a.fam, fr: a.fr, p, origin: 'rand' });
        a.nRand++;
      }
    }
    this.seedTotal = this.seedQueue.length;
  }

  cx(fr) { return fr === 'P' ? this.ctxP : this.ctx; }
  nChans(fam, p, fr) { return FAM[fam].build(this.cx(fr), p).chans.length; }
  build(cand) {
    const ctx = this.cx(cand.fr), fam = cand.fam === 'free' ? cand.src : cand.fam, F = FAM[fam];
    const des = F.build(ctx, cand.p);
    const tr = cand.trims || [];
    const chans = des.chans.map((c, k) => ({ delay: c.delay + (tr[2 * k] || 0), gain: Math.min(0, Math.max(ctx.gainMin, c.gain + (tr[2 * k + 1] || 0))), pol: c.pol }));
    const m = Math.min(...chans.map(c => c.delay)); if (m < 0) chans.forEach(c => { c.delay -= m; });
    let boxes = des.boxes;
    if (ctx.omni && F.frame !== 'placement') {
      let y0 = Infinity, y1 = -Infinity;
      boxes.forEach(b => SG.boxCorners(b.x, b.y, b.rot, ctx.w, ctx.d).forEach(c => { y0 = Math.min(y0, c[1]); y1 = Math.max(y1, c[1]); }));
      const dy = (ctx.y0 + ctx.y1) / 2 - (y0 + y1) / 2;
      boxes = boxes.map(b => Object.assign({}, b, { y: b.y + dy }));
    }
    boxes = toWorld(this.ctx, boxes, F.frame === 'placement' || cand.fr === 'P' ? this.ctx.pframe : null);
    if (cand.fam === 'free' && cand.offs) {
      const idx = new Map(); let k = 0;
      boxes = boxes.map(b => {
        const key = SG.footprintKey(b.x, b.y, b.rot, ctx.d);
        if (!idx.has(key)) idx.set(key, k++);
        const i = idx.get(key);
        return Object.assign({}, b, { x: b.x + (cand.offs[2 * i] || 0), y: b.y + (cand.offs[2 * i + 1] || 0) });
      });
    }
    return { boxes, chans, meta: des.meta };
  }
  toSrcs(des) {
    const ctx = this.ctx;
    return des.boxes.map(b => {
      const ch = des.chans[b.ch];
      return SG.makeSource({ x: b.x, y: b.y, rot_deg: ((b.rot % 360) + 360) % 360,
        delay_ms: ctx.dsp === 'full' ? ch.delay : 0, gain_db: ctx.dsp === 'none' ? 0 : Math.min(0, ch.gain),
        polarity: ctx.dsp === 'none' ? 1 : ch.pol, channel: b.ch + 1 });
    });
  }
  evaluate(cand, temps) {
    const ctx = this.ctx, des = this.build(cand);
    if (!des.boxes.length || !feasible(ctx, des.boxes)) return null;
    const srcs = this.toSrcs(des), r = this.scoreSrcs(srcs, temps);
    const used = new Set(des.boxes.map(b => b.ch)).size;
    let cost = r.cost + 0.04 * used;
    if (des.boxes.length < ctx.N) cost += 12 * Math.log10(ctx.N / des.boxes.length);
    return { cost, ms: r.ms, srcs };
  }

  /* ---------- genes of an approach: shape parameters + DSP trims (+ stack moves for Freiform) */
  varsFor(cand) {
    const ctx = this.cx(cand.fr), fam = cand.fam === 'free' ? cand.src : cand.fam, F = FAM[fam], p = cand.p, vars = [];
    const bnd = F.bounds(ctx, p);
    F.cont.forEach(k => {
      if (p[k] == null || !bnd[k] || (k === 's' && (p.cols || 2) < 2) || (k === 'phi' && !(p.phi > 0))) return;
      const ang = k === 'phi' || k === 'theta';
      vars.push({ t: 'geo', k, lo: bnd[k][0], hi: bnd[k][1], step: ang ? 10 : k === 'u' ? 0.08 : 0.12, min: ang ? 0.8 : 0.01 });
    });
    if (cand.fam === 'free') for (let i = 0; i < cand.offs.length; i++) vars.push({ t: 'off', i, lo: -2.5, hi: 2.5, ilo: -1, ihi: 1, step: 0.25, min: 0.02 });
    const nch = (cand.trims || []).length / 2;
    if (nch > 1) for (let c = 0; c < nch; c++) {
      if (ctx.dsp === 'full') vars.push({ t: 'dt', c, lo: -8, hi: 8, ilo: -1.5, ihi: 1.5, step: 0.5, min: 0.02 });
      if (ctx.dsp !== 'none') vars.push({ t: 'dg', c, lo: -9, hi: 0, ilo: -3, ihi: 0, step: 1.2, min: 0.1 });
    }
    return vars;
  }
  getV(c, v) { return v.t === 'geo' ? c.p[v.k] : v.t === 'off' ? c.offs[v.i] : v.t === 'dt' ? c.trims[2 * v.c] : c.trims[2 * v.c + 1]; }
  encode(c, vars) { return Float64Array.from(vars, v => +this.getV(c, v) || 0); }
  decode(t, vars, x) {
    const c = { fam: t.fam, src: t.src, fr: t.fr, p: Object.assign({}, t.p), trims: t.trims.slice(), offs: t.offs ? t.offs.slice() : undefined };
    vars.forEach((v, j) => {
      if (v.t === 'geo') c.p[v.k] = x[j]; else if (v.t === 'off') c.offs[v.i] = x[j];
      else if (v.t === 'dt') c.trims[2 * v.c] = x[j]; else c.trims[2 * v.c + 1] = x[j];
    });
    return c;
  }
  makeIsland(a, t) {
    const vars = this.varsFor(t), NP = popSize(vars.length, this.eff.pop);
    a.vars = vars; a.tmpl = t;
    a.island = new Island({ vars, NP, rnd: this.rnd, nextId: this.newId,
      decode: x => this.decode(t, vars, x), evaluate: c => this.evaluate(c, this.allT), onBest: m => this.onBest(a, m) });
    return a.island;
  }
  onBest(a, m) {
    if (!this.best || m.cost < this.best.cost - 1e-9) { this.best = m; this.bestKey = a.key; this.noteBest(m.cost); }
  }
  active() { return [...this.app.values()].filter(a => a.status === (this.phase === 'final' ? 'final' : 'race') && a.island); }

  step(ms) {
    const end = now() + ms;
    while (now() < end) {
      if (this.phase === 'screen') { if (!this.screenStep()) this.startRace(); }
      else if (this.phase === 'race') this.raceStep();
      else if (this.phase === 'final') this.finalStep();
      else return;
    }
  }
  screenStep() {
    const s = this.seedQueue.shift();
    if (!s) return false;
    const a = this.app.get(s.key), cand = { fam: s.fam, fr: s.fr, p: s.p, trims: [] };
    const ev = this.evaluate(cand, [this.mid]);
    if (ev) a.starts.push({ cand, cost: ev.cost, origin: s.origin });
    if (ev && (!this.preview || ev.cost < this.preview.cost)) this.preview = { srcs: ev.srcs, cost: ev.cost };
    return true;
  }
  /** every approach that fits gets its population: best starts + variants of the best + random */
  startRace() {
    for (const a of this.app.values()) {
      if (!a.starts.length) { a.status = 'out'; a.out = { round: 0, why: 'passt nicht auf die Fläche' }; continue; }
      a.starts.sort((x, y) => x.cost - y.cost);
      const s0 = a.starts[0].cand, zeros = new Array(2 * this.nChans(a.fam, s0.p, a.fr)).fill(0);
      const t = { fam: a.fam, fr: a.fr, p: s0.p, trims: zeros };
      const isl = this.makeIsland(a, t), NP = isl.NP;
      const k = Math.min(a.starts.length, Math.ceil(NP / 2));
      for (let i = 0; i < k; i++) isl.add(this.encode(Object.assign({}, a.starts[i].cand, { trims: zeros }), a.vars), a.starts[i].origin);
      const near = Math.min(NP - k, Math.ceil(NP / 4));
      if (near > 0) isl.addAround(isl.queue[0].x, near, 1);
      isl.addRandom(NP - k - near);
      a.status = 'race';
    }
    const fams = new Set([...this.app.values()].map(a => a.fam));
    for (const f of fams) if (![...this.app.values()].some(a => a.fam === f && a.status === 'race')) this.skipped.push({ fam: f, why: 'passt nicht auf die Aufstellfläche' });
    this.startRound(0);
  }
  startRound(r) {
    const act = this.active();
    if (!act.length) { this.phase = 'done'; return; }
    this.phase = 'race'; this.round = r; this.turn = 0;
    act.forEach(a => { a.roundStart = a.island.units; });
    if (r >= FREE_FROM) this.seedFree();
  }
  frees() { return [...this.app.values()].filter(a => a.fam === 'free' && a.status === 'final' && a.island && !a.island.idle); }
  raceStep() {
    // Freiform starts early (from the current leaders) and breeds alongside the race
    const fr = this.round >= FREE_FROM ? this.frees() : [];
    if (fr.length && this.rnd() < FREE_SHARE) {
      if (++this.iter % 150 === 0) this.seedFree();
      const f = fr.find(a => !a.island.best && a.island.queue.length) || fr[Math.floor(this.rnd() * fr.length)];
      this.breed(f.island, POLISH_FINAL); return;
    }
    const budget = ROUNDS[this.round].budget * this.scale;
    const todo = this.active().filter(a => !a.island.idle && a.island.units - a.roundStart < budget);
    if (!todo.length) { this.endRound(); return; }
    this.breed(todo[this.turn++ % todo.length].island, POLISH_RACE);
  }
  /** memetic step: the population evolves, its best also gets polished directly (cheap: DSP-only
      moves reuse the cached layout) – that is what makes the first seconds fast */
  breed(isl, pPolish) {
    if (isl.best && !isl.queue.length && !isl.polished && this.rnd() < pPolish) {
      const u = isl.units; isl.polishStep(false);
      if (isl.units > u) return;
    }
    isl.step();
  }
  endRound() {
    const r = this.round, R = ROUNDS[r];
    const act = this.active();
    act.filter(a => !a.island.best).forEach(a => { a.status = 'out'; a.out = { round: r + 1, why: 'keine gültige Aufstellung gefunden' }; });
    const ok = act.filter(a => a.island.best).sort((x, y) => x.island.best.cost - y.island.best.cost);
    const keepN = Math.max(R.min, Math.ceil(ok.length * R.keep));
    const keep = new Set(ok.slice(0, keepN).map(a => a.key));
    if (r === 0) { const seen = new Set(); ok.forEach(a => { if (!seen.has(a.fam)) { seen.add(a.fam); keep.add(a.key); } }); }
    ok.forEach((a, i) => { if (!keep.has(a.key)) { a.status = 'out'; a.out = { round: r + 1, why: `Runde ${r + 1}: Platz ${i + 1} von ${ok.length}` }; } });
    if (r + 1 < ROUNDS.length) { this.startRound(r + 1); return; }
    // finals
    const fin = this.active().filter(a => a.island.best).sort((x, y) => x.island.best.cost - y.island.best.cost);
    fin.forEach((a, i) => { if (i < FINALISTS) a.status = 'final'; else { a.status = 'out'; a.out = { round: ROUNDS.length, why: `Runde ${ROUNDS.length}: Platz ${i + 1} von ${fin.length}` }; } });
    this.phase = 'final'; this.round = ROUNDS.length;
    this.seedFree();
  }
  /** Freiform populations from the best finalists: same genes + one move (x/y) per stack */
  seedFree() {
    const leads = this.active().filter(a => a.fam !== 'free' && a.island.best).sort((x, y) => x.island.best.cost - y.island.best.cost).slice(0, FREE_SLOTS);
    leads.forEach((lead, k) => {
      const key = k ? 'free:' + (k + 1) : 'free', lb = lead.island.best;
      let fa = this.app.get(key);
      if (fa && fa.srcKey === lead.key) {
        // migration: the original found something better – offer it to the Freiform population
        if (fa.migrated !== lb.id) { fa.migrated = lb.id; fa.island.add(this.toFree(fa, lb), 'migrant'); }
        return;
      }
      if (fa && fa.island.best && fa.island.best.cost <= lb.cost + 1e-6) return;
      if ([...this.app.values()].some(o => o.fam === 'free' && o.key !== key && o.srcKey === lead.key && o.status === 'final')) return;
      const des = this.build(lb.cand);
      const nSt = new Set(des.boxes.map(b => SG.footprintKey(b.x, b.y, b.rot, this.ctx.d))).size;
      const t = { fam: 'free', src: lead.fam, fr: lead.fr, p: lb.cand.p, trims: new Array(lb.cand.trims.length).fill(0), offs: new Array(2 * nSt).fill(0) };
      fa = { key, fam: 'free', fr: lead.fr, label: 'Freiform aus ' + FAM[lead.fam].label.replace(/ \(.*\)/, '') + ' · ' + lead.label,
        nSeeds: 0, nRand: 0, starts: [], status: 'final', out: null, srcKey: lead.key, migrated: lb.id, roundStart: 0 };
      this.app.delete(key); this.app.set(key, fa);
      const isl = this.makeIsland(fa, t);
      const top = lead.island.pop.slice().sort((x, y) => x.cost - y.cost).slice(0, Math.ceil(isl.NP / 2));
      top.forEach(m => isl.add(this.toFree(fa, m), 'migrant'));
      // half small moves of a few stacks, half bold moves of all (more room to explore)
      const rest = isl.NP - top.length, xb = this.toFree(fa, lb);
      isl.addAround(xb, Math.ceil(rest / 2), 0.6);
      isl.addSpread(xb, rest - Math.ceil(rest / 2), 0.05);
    });
  }
  toFree(fa, m) { return this.encode(Object.assign({}, m.cand, { fam: 'free', src: fa.tmpl.src, offs: fa.tmpl.offs }), fa.vars); }
  finalStep() {
    this.iter++;
    if (this.iter % 150 === 0) this.seedFree();
    // a new population (Freiform) first evaluates its starting members
    const fresh = this.active().find(a => !a.island.best && a.island.queue.length);
    if (fresh) { fresh.island.step(); return; }
    const fin = this.active().filter(a => a.island.best && !a.island.idle);
    if (!fin.length) { this.phase = 'done'; return; }
    const cmin = Math.min(...fin.map(a => a.island.best.cost));
    const tau = Math.max(0.5, 0.2 * Math.abs(cmin));
    const w = fin.map(a => 0.1 + Math.exp(-(a.island.best.cost - cmin) / tau) + (a.fam === 'free' ? 0.4 : 0));
    let r = this.rnd() * w.reduce((x, y) => x + y, 0), pick = fin[fin.length - 1];
    for (let i = 0; i < fin.length; i++) { r -= w[i]; if (r <= 0) { pick = fin[i]; break; } }
    this.breed(pick.island, POLISH_FINAL);
  }
  sinceImprove() { return this.phase === 'final' || this.phase === 'done' ? (now() - this.lastImprove) / 1000 : 0; }

  /* ---------- reporting */
  entry(a) {
    const m = a.island && a.island.best; if (!m) return null;
    return { id: m.id, fam: a.fam, cand: m.cand, cost: m.cost, ms: m.ev.ms, srcs: m.ev.srcs, origin: m.origin, gen: m.gen };
  }
  describe(e, a) {
    if (this.descCache.has(e.id)) return this.descCache.get(e.id);
    const ctx = this.cx(e.cand.fr), fam = e.fam === 'free' ? e.cand.src : e.fam, F = FAM[fam];
    const srcs = e.srcs.map(s => SG.makeSource(s));
    SG.normalizeDelays(srcs);
    const summary = this.scorer.summary(e.ms);
    const met = SG.computeMetrics(srcs, SG.bandFreqs(this.goal.band[0], this.goal.band[1]), ctx.c);
    const band = SG.bandSummary(met, this.goal.band[0], this.goal.band[1]);
    const des = F.build(ctx, e.cand.p);
    let explain = F.explain(ctx, e.cand.p, des);
    if (e.cand.fr === 'P') explain = [`Gerade aufgestellt (parallel zur Aufstellfläche) – das Publikum liegt ${fmt(Math.abs(this.ctx.steer), 0)}° seitlich, die Richtwirkung deckt das trotzdem ab.`].concat(explain);
    if (e.fam === 'free') {
      const moved = [];
      for (let i = 0; i < e.cand.offs.length / 2; i++) { const dx = e.cand.offs[2 * i], dy = e.cand.offs[2 * i + 1]; if (Math.hypot(dx, dy) > 0.05) moved.push(`Stack ${i + 1}: ${dx >= 0 ? '+' : '−'}${fmt(Math.abs(dx), 2)} / ${dy >= 0 ? '+' : '−'}${fmt(Math.abs(dy), 2)} m`); }
      explain = [`Freiform: ausgehend von „${F.label}“ verschiebt die Evolution einzelne Stacks und passt die DSP-Werte neu an – über die Lehrbuch-Regeln hinaus.`]
        .concat(moved.length ? ['Verschoben (x / y): ' + moved.join(' · ')] : ['Noch keine Verschiebung besser als das Original.'], explain.slice(0, 2));
    }
    explain.push(band.bw_mean >= 300 ? 'Ergebnis im Band: praktisch rundstrahlend.'
      : `Ergebnis im Band: −6-dB-Öffnung ${Math.round(band.bw_min)}–${Math.round(band.bw_max)}°, hinten ${band.rear_worst <= 0 ? '−' + fmt(-band.rear_worst, 0) : '+' + fmt(band.rear_worst, 0)} dB (schlechteste Frequenz).`);
    if (ctx.dsp !== 'none') {
      const chs = new Map(); srcs.forEach(s => { if (!chs.has(s.channel)) chs.set(s.channel, s); });
      const g = v => (v < -0.05 ? '−' : '') + fmt(Math.abs(v), 1);
      explain.push('DSP: ' + [...chs.entries()].sort((x, y) => x[0] - y[0]).map(([k, s]) => `K${k} ${fmt(s.delay_ms, 2)} ms, ${g(s.gain_db)} dB${s.polarity < 0 ? ', invertiert' : ''}`).join(' · ') + '.');
    }
    const isl = a && a.island;
    if (isl) explain.push(`Evolution: ${isl.gen} Generation${isl.gen === 1 ? '' : 'en'} mit ${isl.NP} Varianten${isl.restarts ? `, ${isl.restarts}× aufgefrischt` : ''} · dieser Kandidat: ${ORIGIN[e.origin] || e.origin}${e.gen ? ` (Generation ${e.gen})` : ''}.`);
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    srcs.forEach(s => SG.boxCorners(s.x, s.y, s.rot_deg, ctx.w, ctx.d).forEach(([x, y]) => { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }));
    const d = {
      id: e.id, fam: e.fam, key: a ? a.key : e.fam, variant: a ? a.label : '',
      label: e.fam === 'free' ? 'Freiform (aus ' + F.label.replace(/ \(.*\)/, '') + ')' : F.label,
      cost: e.cost, summary, band, explain, srcs, channels: new Set(srcs.map(s => s.channel)).size, nBoxes: srcs.length, size: [x1 - x0, y1 - y0],
      gen: isl ? isl.gen : 0, np: isl ? isl.NP : 0, origin: e.origin,
    };
    this.descCache.set(e.id, d);
    if (this.descCache.size > 300) this.descCache.delete(this.descCache.keys().next().value);
    return d;
  }
  snapshot() {
    const ctx = this.ctx, all = [...this.app.values()];
    const fin = all.filter(a => a.status === 'final' && a.island);
    const base = { mode: 'design', phase: this.phase === 'screen' ? 'seed' : this.phase, stage: this.phase, round: this.round, rounds: ROUNDS.length,
      evals: this.evals, elapsed: this.elapsed(), sinceImprove: this.sinceImprove(),
      seedDone: this.seedTotal - this.seedQueue.length, seedTotal: this.seedTotal, skipped: this.skipped, hist: this.hist(),
      aim: ctx.aim, steer: ctx.steer, thetaHalf: ctx.thetaHalf, omni: ctx.omni,
      gen: fin.length ? Math.max(...fin.map(a => a.island.gen)) : 0,
      counts: { total: all.length, race: all.filter(a => a.status === 'race').length, final: fin.length, out: all.filter(a => a.status === 'out').length } };
    // protocol: every approach with its status and how far its population got
    const rank = a => a.status === 'final' ? 0 : a.status === 'race' ? 1 : a.status === 'screen' ? 2 : 3;
    const costOf = a => a.island && a.island.best ? a.island.best.cost : a.starts.length ? Math.min(...a.starts.map(s => s.cost)) : null;
    base.protocol = all.map(a => ({ key: a.key, fam: a.fam, famLabel: a.fam === 'free' ? 'Freiform' : FAM[a.fam].label, label: a.label, status: a.status,
      cost: costOf(a), rough: !(a.island && a.island.best), spent: a.island ? Math.round(a.island.units) : 0,
      gen: a.island ? a.island.gen : 0, np: a.island ? a.island.size : 0, restarts: a.island ? a.island.restarts : 0,
      starts: a.nSeeds + a.nRand, why: a.out ? a.out.why : '', leader: a.key === this.bestKey }))
      .sort((x, y) => rank(this.app.get(x.key)) - rank(this.app.get(y.key)) || (x.cost == null) - (y.cost == null) || (x.cost || 0) - (y.cost || 0));
    if (this.phase === 'screen') return Object.assign(base, { results: [], pops: [], preview: this.preview || null });
    // populations (live view): the active ones, best first
    base.pops = all.filter(a => (a.status === 'race' || a.status === 'final') && a.island && a.island.size)
      .sort((x, y) => (x.island.best ? x.island.best.cost : Infinity) - (y.island.best ? y.island.best.cost : Infinity)).slice(0, 8)
      .map(a => ({ key: a.key, fam: a.fam, label: a.label, status: a.status, gen: a.island.gen, costs: a.island.costs().slice(0, 24).map(c => Math.round(c * 1000) / 1000) }));
    // results: best approach per topology (finalists first)
    const byFam = new Map();
    all.filter(a => a.island && a.island.best).forEach(a => { const f = a.fam; if (!byFam.has(f) || a.island.best.cost < byFam.get(f).island.best.cost) byFam.set(f, a); });
    const results = [...byFam.values()].map(a => Object.assign({ status: a.status }, this.describe(this.entry(a), a))).sort((x, y) => x.cost - y.cost);
    return Object.assign(base, { results, bestCost: results.length ? results[0].cost : null });
  }
}

/* ===================================================================== setup mode */
/* Keep the user's layout: check polarity per channel, then a population around the setup
   (like Subarray's "continue from the current setup") evolves the DSP per channel and,
   if allowed, small moves of unpinned stacks; the best gets polished now and then.     */
export class SetupOptimizer extends Base {
  constructor(zones, goal, sources, opts) {
    super(zones, goal);
    this.opts = Object.assign({ move: false, maxMove: 1.5 }, opts || {});
    this.dsp = goal.dsp || 'full';
    const on = sources.filter(s => s.enabled).map(s => Object.assign(SG.makeSource(s), { pinned: !!s.pinned }));
    if (!on.length) throw new Error('Keine aktiven Boxen zum Verbessern.');
    if (on.some(s => !s.channel)) SG.assignChannels(on);
    this.src0 = on;
    this.chs = [...new Set(on.map(s => s.channel))].sort((a, b) => a - b);
    this.base = this.chs.map(c => { const s = on.find(b => b.channel === c); return { ch: c, delay: s.delay_ms, gain: s.gain_db, pol: s.polarity }; });
    const st = SG.stacks(on, goal.box_d);
    this.stacks = st.map(g => ({ idx: g.idx, movable: this.opts.move && !g.idx.some(i => on[i].pinned) }));
    this.movable = this.stacks.filter(s => s.movable);
    const place = zones.filter(z => z.kind === 'place' && SG.zones.area(z) > 0);
    this.ctx = { place, nogo: zones.filter(z => z.kind === 'nogo'), w: goal.box_w, d: goal.box_d, H: 99 };
    const inPlace = (x, y) => place.some(z => SG.zones.contains(z, x, y));
    this.placeOk = this.stacks.map(s => !place.length || s.idx.every(i => { const b = on[i]; return SG.boxCorners(b.x, b.y, b.rot_deg, goal.box_w * 0.98, goal.box_d * 0.98).every(([x, y]) => inPlace(x, y)); }));
    this.cur = { trims: new Array(2 * this.chs.length).fill(0), pols: this.base.map(b => b.pol), offs: new Array(2 * this.movable.length).fill(0) };
    const ev = this.evaluate(this.cur);
    this.cost0 = ev ? ev.cost : Infinity;
    this.best = { id: this.nextId++, cand: this.cur, cost: this.cost0, ms: ev && ev.ms, srcs: ev && ev.srcs };
    this.noteBest(this.cost0);
    this.phase = 'pol'; this.polI = 0; this.island = null;
    this.descCache = null;
  }
  srcsOf(c) {
    const on = this.src0.map(s => SG.makeSource(s));
    this.base.forEach((b, k) => {
      const d = Math.max(0, b.delay + (this.dsp === 'full' ? c.trims[2 * k] : 0));
      const g = Math.min(0, Math.max(-24, b.gain + (this.dsp !== 'none' ? c.trims[2 * k + 1] : 0)));
      on.forEach(s => { if (s.channel === b.ch) { s.delay_ms = d; s.gain_db = g; s.polarity = c.pols[k]; } });
    });
    this.movable.forEach((st, m) => st.idx.forEach(i => { on[i].x += c.offs[2 * m]; on[i].y += c.offs[2 * m + 1]; }));
    return on;
  }
  evaluate(c) {
    const srcs = this.srcsOf(c);
    if (this.movable.length && c.offs.some(v => v !== 0)) {
      const { w, d } = this.ctx;
      if (SG.collisions(srcs, w, d).size) return null;
      for (let m = 0; m < this.movable.length; m++) {
        const si = this.stacks.indexOf(this.movable[m]);
        for (const i of this.movable[m].idx) {
          const b = srcs[i];
          const pts = SG.boxCorners(b.x, b.y, b.rot_deg, w * 0.98, d * 0.98);
          if (pts.some(([x, y]) => this.ctx.nogo.some(z => SG.zones.contains(z, x, y)))) return null;
          if (this.placeOk[si] && this.ctx.place.length && !pts.every(([x, y]) => this.ctx.place.some(z => SG.zones.contains(z, x, y)))) return null;
        }
      }
    }
    const r = this.scoreSrcs(srcs, this.allT);
    return { cost: r.cost, ms: r.ms, srcs };
  }
  vars() {
    const v = [];
    for (let k = 0; k < this.chs.length; k++) {
      if (this.dsp === 'full' && this.chs.length > 1) v.push({ t: 'dt', k, lo: -10, hi: 10, ilo: -1, ihi: 1, step: 0.6, min: 0.02 });
      if (this.dsp !== 'none' && this.chs.length > 1) v.push({ t: 'dg', k, lo: -12, hi: 0, ilo: -2, ihi: 0, step: 1.5, min: 0.1 });
    }
    for (let m = 0; m < this.movable.length; m++) for (const ax of [0, 1]) v.push({ t: 'off', i: 2 * m + ax, lo: -this.opts.maxMove, hi: this.opts.maxMove, ilo: -0.2, ihi: 0.2, step: 0.3, min: 0.02 });
    return v;
  }
  get(c, v) { return v.t === 'off' ? c.offs[v.i] : c.trims[v.t === 'dt' ? 2 * v.k : 2 * v.k + 1]; }
  accept(c, ev) {
    if (ev && ev.cost < this.best.cost - 1e-5) { this.best = { id: this.nextId++, cand: c, cost: ev.cost, ms: ev.ms, srcs: ev.srcs }; this.noteBest(ev.cost); return true; }
    return false;
  }
  startEvolution() {
    const vars = this.vars();
    if (!vars.length) { this.phase = 'done'; return; }
    const pols = this.best.cand.pols.slice(), nT = 2 * this.chs.length, nO = 2 * this.movable.length;
    const decode = x => {
      const c = { trims: new Array(nT).fill(0), pols, offs: new Array(nO).fill(0) };
      vars.forEach((v, j) => { if (v.t === 'off') c.offs[v.i] = x[j]; else c.trims[v.t === 'dt' ? 2 * v.k : 2 * v.k + 1] = x[j]; });
      return c;
    };
    const isl = this.island = new Island({ vars, NP: popSize(vars.length), rnd: this.rnd, nextId: () => this.nextId++, decode,
      evaluate: c => this.evaluate(c), onBest: m => { if (m.cost < this.best.cost - 1e-5) { this.best = { id: m.id, cand: m.cand, cost: m.cost, ms: m.ev.ms, srcs: m.ev.srcs }; this.noteBest(m.cost); } } });
    const x0 = Float64Array.from(vars, v => this.get(this.best.cand, v));
    isl.add(x0, 'seed');
    isl.addAround(x0, isl.NP - 1, 0.04);
    this.phase = 'evo';
  }
  step(ms) {
    const end = now() + ms;
    while (now() < end) {
      if (this.phase === 'pol') {
        if (this.dsp === 'none' || this.chs.length < 2 || this.polI >= this.chs.length) { this.startEvolution(); continue; }
        const c = { trims: this.best.cand.trims.slice(), pols: this.best.cand.pols.slice(), offs: this.best.cand.offs.slice() };
        c.pols[this.polI] *= -1; this.polI++;
        this.accept(c, this.evaluate(c));
        continue;
      }
      if (this.phase !== 'evo') return;
      const isl = this.island;
      if (isl.idle) { this.phase = 'done'; return; }
      if (this.rnd() < 0.2 && !isl.queue.length) isl.polishStep(false); else isl.step();
    }
  }
  snapshot() {
    const b = this.best;
    let res = null;
    if (b && b.srcs) {
      const srcs = b.srcs.map(s => SG.makeSource(s));
      SG.normalizeDelays(srcs);
      res = { id: b.id, fam: 'setup', label: 'Dein Setup – verbessert', cost: b.cost, summary: this.scorer.summary(b.ms), srcs, channels: this.chs.length, nBoxes: srcs.length };
    }
    const isl = this.island;
    return { mode: 'setup', phase: this.phase, evals: this.evals, elapsed: this.elapsed(), sinceImprove: this.sinceImprove(), hist: this.hist(),
      cost0: this.cost0, bestCost: b ? b.cost : null, result: res, movable: this.movable.length,
      gen: isl ? isl.gen : 0, np: isl ? isl.NP : 0, restarts: isl ? isl.restarts : 0,
      pops: isl && isl.size ? [{ key: 'setup', fam: 'setup', label: 'Dein Setup', status: 'final', gen: isl.gen, costs: isl.costs().slice(0, 24).map(c => Math.round(c * 1000) / 1000) }] : [] };
  }
}
