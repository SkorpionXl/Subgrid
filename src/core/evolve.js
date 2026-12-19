/* SubGrid — evolution engine: one population ("island") per approach.

   Differential Evolution like Subarray (scipy), made self-adapting (JADE):
   - every child starts from its parent, is pulled towards one of the best few and pushed by
     the difference of two other members (current-to-pbest/1), then takes each gene either
     from that mutant or from the parent (binomial crossover) – good solutions get combined
   - the child replaces its parent only if it is at least as good (selection: the bad ones die)
   - step size F and crossover rate CR adapt to what worked in the last generation
   - an archive of replaced parents keeps the population diverse
   - converged or stuck: polish the best by pattern search (like Subarray's final Powell
     polish), then refresh the population – the best few stay, the rest is new blood
     (like Subarray's restart rounds)

   The island is generic: it knows a box of variables, a decoder x -> candidate and an
   evaluator candidate -> {cost, …} | null (null = layout not possible). */

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
function gauss(rnd) { let u = 0; while (u === 0) u = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd()); }
function cauchy(rnd, m, s) { return m + s * Math.tan(Math.PI * (rnd() - 0.5)); }

export const ORIGIN = {
  seed: 'Lehrbuch-Startpunkt', rand: 'Zufallsstart', near: 'Variante eines Startpunkts',
  child: 'Kreuzung + Mutation', polish: 'Feinschliff', migrant: 'übernommen vom Original',
};

/** population size: small problems need few members, big ones more – capped for speed */
export const popSize = (D, scale) => D === 0 ? 1 : Math.round(clamp(4 + 2 * D, 6, 20) * clamp(scale || 1, 0.75, 1.3));

export class Island {
  /**
   * @param {object} o
   * @param {{lo:number,hi:number,ilo?:number,ihi?:number,step:number,min:number}[]} o.vars
   *        search box; [ilo, ihi] = range for fresh random members, step/min = polish steps
   * @param {(x:Float64Array)=>object} o.decode
   * @param {(cand:object)=>({cost:number}|null)} o.evaluate
   * @param {()=>number} o.rnd seeded random numbers
   * @param {number} o.NP population size
   * @param {()=>number} o.nextId unique ids for members
   * @param {(m:object)=>void} [o.onBest] called whenever the island's best improves
   */
  constructor(o) {
    Object.assign(this, { vars: o.vars, decode: o.decode, evalCand: o.evaluate, rnd: o.rnd, nextId: o.nextId, onBest: o.onBest || (() => {}) });
    const v = this.vars;
    this.D = v.length;
    this.NP = Math.max(1, o.NP | 0);
    this.lo = Float64Array.from(v, q => q.lo); this.hi = Float64Array.from(v, q => q.hi);
    this.ilo = Float64Array.from(v, q => Math.max(q.lo, q.ilo != null ? q.ilo : q.lo));
    this.ihi = Float64Array.from(v, q => Math.min(q.hi, q.ihi != null ? q.ihi : q.hi));
    this.span = Float64Array.from(v, q => Math.max(1e-9, q.hi - q.lo));
    this.pop = []; this.queue = []; this.archive = [];
    this.muF = 0.5; this.muCR = 0.5; this.sF = []; this.sCR = [];
    this.gen = 0; this.inGen = 0; this.ti = 0; this.stall = 0; this.genBest = Infinity;
    this.units = 0; this.trials = 0; this.restarts = 0; this.retries = 3 * this.NP;
    this.mode = 'evolve';          // 'evolve' | 'polish'
    this.ps = null;                // pattern-search state on the best member
    this.best = null;
  }

  /* ---------------------------------------------------------------- filling */
  /** queue a known point (start value, migrant) for evaluation */
  add(x, origin) { this.queue.push({ x: this.clip(Float64Array.from(x)), origin: origin || 'seed' }); }
  /** queue n fresh random members, Latin-hypercube spread over the start ranges */
  addRandom(n) {
    if (n <= 0) return;
    const D = this.D, cols = [];
    for (let j = 0; j < D; j++) {
      const perm = []; for (let i = 0; i < n; i++) perm.push(i);
      for (let i = n - 1; i > 0; i--) { const k = Math.floor(this.rnd() * (i + 1)); [perm[i], perm[k]] = [perm[k], perm[i]]; }
      cols.push(perm);
    }
    for (let i = 0; i < n; i++) {
      const x = new Float64Array(D);
      for (let j = 0; j < D; j++) x[j] = this.ilo[j] + (cols[j][i] + this.rnd()) / n * (this.ihi[j] - this.ilo[j]);
      this.queue.push({ x, origin: 'rand', retry: true });
    }
  }
  /** queue n variants of x0: each changes a few genes by about k polish steps (few genes at a
      time keep layouts possible – and crossover later combines the changes that worked) */
  addAround(x0, n, k) {
    const D = this.D, pg = clamp(4 / Math.max(1, D), 0.25, 1);
    for (let i = 0; i < n; i++) {
      const x = Float64Array.from(x0), jr = Math.floor(this.rnd() * D);
      for (let j = 0; j < D; j++) if (j === jr || this.rnd() < pg) x[j] += gauss(this.rnd) * (k || 1) * this.vars[j].step;
      this.queue.push({ x: this.clip(x), origin: 'near', retry: true, around: x0, spread: k });
    }
  }
  /** queue n members around x0 with every gene moved (spread = fraction of its range, like
      Subarray's population around a known solution) – bolder than addAround */
  addSpread(x0, n, spread) {
    for (let i = 0; i < n; i++) {
      const x = Float64Array.from(x0, (v, j) => v + gauss(this.rnd) * spread * this.span[j]);
      this.queue.push({ x: this.clip(x), origin: 'near', retry: true, around: x0, spread: -spread });
    }
  }
  clip(x) { for (let j = 0; j < this.D; j++) x[j] = clamp(x[j], this.lo[j], this.hi[j]); return x; }

  /* ---------------------------------------------------------------- stepping */
  get size() { return this.pop.length; }
  /** nothing left to do: no variables, or no member could be placed */
  get idle() { return !this.queue.length && (this.D === 0 || this.pop.length === 0); }

  /** one evaluation (or a cheap bookkeeping move); returns true if the island's best improved */
  step() {
    if (this.queue.length) return this.stepQueue();
    if (this.idle) return false;
    if (this.mode === 'polish' || this.pop.length < 4) return this.polishStep(true);
    return this.trial();
  }

  run(x, origin) {
    const cand = this.decode(x), ev = this.evalCand(cand);
    this.units += ev ? 1 : 0.3;
    if (!ev) return null;
    return { id: this.nextId(), x, cand, ev, cost: ev.cost, origin, gen: this.gen };
  }
  stepQueue() {
    const q = this.queue.shift(), m = this.run(q.x, q.origin);
    if (!m) {
      // a fresh member landed on an impossible layout: draw another one (limited)
      if (q.retry && this.retries-- > 0) {
        if (q.around) { if (q.spread < 0) this.addSpread(q.around, 1, -q.spread); else this.addAround(q.around, 1, q.spread); }
        else this.addRandom(1);
      }
      return false;
    }
    if (this.pop.length < this.NP) { this.pop.push(m); return this.noteMember(m); }
    // population full (migrant / refill): replace the worst member if better
    let wi = 0; for (let i = 1; i < this.pop.length; i++) if (this.pop[i].cost > this.pop[wi].cost) wi = i;
    if (m.cost < this.pop[wi].cost) { this.pop[wi] = m; return this.noteMember(m); }
    return false;
  }
  noteMember(m) {
    if (!this.best || m.cost < this.best.cost - 1e-9) {
      this.best = m; this.ps = null; this.onBest(m);
      return true;
    }
    return false;
  }

  /** one DE child: current-to-pbest/1 with archive, binomial crossover, greedy selection */
  trial() {
    const P = this.pop, n = P.length, D = this.D, rnd = this.rnd;
    const i = this.ti++ % n, xi = P[i].x;
    const CR = clamp(this.muCR + 0.1 * gauss(rnd), 0, 1);
    let F = 0; for (let k = 0; k < 20 && F <= 0; k++) F = cauchy(rnd, this.muF, 0.1);
    F = clamp(F, 0.05, 1);
    const order = P.map((m, k) => k).sort((a, b) => P[a].cost - P[b].cost);
    const pb = order[Math.floor(rnd() * Math.max(2, Math.round(0.2 * n)))];
    let r1 = i; while (r1 === i) r1 = Math.floor(rnd() * n);
    const nA = n + this.archive.length;
    let r2 = i; for (let k = 0; k < 50 && (r2 === i || r2 === r1); k++) r2 = Math.floor(rnd() * nA);
    const x1 = P[r1].x, x2 = r2 < n ? P[r2].x : this.archive[r2 - n], xp = P[pb].x;
    const u = new Float64Array(D), jr = Math.floor(rnd() * D);
    for (let j = 0; j < D; j++) {
      if (j !== jr && rnd() >= CR) { u[j] = xi[j]; continue; }
      let v = xi[j] + F * (xp[j] - xi[j]) + F * (x1[j] - x2[j]);
      if (v < this.lo[j]) v = (this.lo[j] + xi[j]) / 2; else if (v > this.hi[j]) v = (this.hi[j] + xi[j]) / 2;
      u[j] = v;
    }
    const m = this.run(u, 'child');
    this.trials++;
    let improved = false;
    if (m && m.cost <= P[i].cost) {
      if (m.cost < P[i].cost) {
        this.sF.push(F); this.sCR.push(CR);
        this.archive.push(P[i].x);
        if (this.archive.length > this.NP) this.archive.splice(Math.floor(rnd() * this.archive.length), 1);
      }
      P[i] = m;
      improved = this.noteMember(m);
    }
    if (++this.inGen >= n) this.endGeneration();
    return improved;
  }
  endGeneration() {
    this.gen++; this.inGen = 0;
    if (this.sCR.length) {
      const c = 0.1, mCR = this.sCR.reduce((a, b) => a + b, 0) / this.sCR.length;
      const s1 = this.sF.reduce((a, b) => a + b, 0), s2 = this.sF.reduce((a, b) => a + b * b, 0);
      this.muCR = (1 - c) * this.muCR + c * mCR;
      this.muF = (1 - c) * this.muF + c * (s2 / Math.max(1e-12, s1));
    }
    this.sF = []; this.sCR = [];
    const b = this.best ? this.best.cost : Infinity;
    if (b < this.genBest - 1e-6) { this.genBest = b; this.stall = 0; } else this.stall++;
    // converged (members all alike) or stuck: polish the best, then refresh
    if (this.diversity() < 2e-3 || this.stall >= 10 + Math.min(10, this.D)) { this.mode = 'polish'; this.ps = null; }
  }
  /** mean spread of the members, relative to each variable's range */
  diversity() {
    const P = this.pop, n = P.length; if (n < 2 || !this.D) return 0;
    let s = 0;
    for (let j = 0; j < this.D; j++) {
      let m = 0; for (const p of P) m += p.x[j]; m /= n;
      let v = 0; for (const p of P) v += (p.x[j] - m) ** 2;
      s += Math.sqrt(v / n) / this.span[j];
    }
    return s / this.D;
  }

  /** the best member is polished down to the finest steps (until a better one appears) */
  get polished() { const b = this.best; return !b || !this.D || (!!this.ps && this.ps.id === b.id && this.ps.steps.every((s, k) => s < this.vars[k].min)); }
  /** one pattern-search move on the best member (coordinate steps that halve when nothing helps);
      fromStep: the population's own schedule – when done, refresh the population */
  polishStep(fromStep) {
    const b = this.best; if (!b || !this.D) return false;
    if (!this.ps || this.ps.id !== b.id) this.ps = { id: b.id, steps: this.vars.map(v => v.step), i: 0, fails: 0 };
    const ps = this.ps, D = this.D;
    // all steps below their resolution: the best is polished – refresh the population
    if (ps.steps.every((s, k) => s < this.vars[k].min)) {
      if (fromStep) this.restart();
      return false;
    }
    let k = ps.i % D; ps.i++;
    for (let t = 0; t < D && ps.steps[k] < this.vars[k].min; t++) { k = ps.i % D; ps.i++; }
    let improved = false;
    for (const dir of [1, -1]) {
      const x = Float64Array.from(b.x); x[k] = clamp(x[k] + dir * ps.steps[k], this.lo[k], this.hi[k]);
      if (x[k] === b.x[k]) continue;
      const m = this.run(x, 'polish');
      if (m && m.cost < b.cost - 1e-6) {
        const bi = this.pop.indexOf(b); if (bi >= 0) this.pop[bi] = m; else this.pop.push(m);
        const keep = { steps: ps.steps, i: ps.i, fails: 0 };
        improved = this.noteMember(m);
        this.ps = Object.assign({ id: m.id }, keep);
        break;
      }
    }
    if (!improved) { ps.fails++; if (ps.fails >= D) { ps.steps = ps.steps.map(s => s * 0.5); ps.fails = 0; } }
    return improved;
  }

  /** refresh: the best few stay, the rest is new blood (around the best + random) */
  restart() {
    const P = this.pop.slice().sort((a, b) => a.cost - b.cost), keep = Math.max(2, Math.round(0.2 * this.NP));
    this.pop = P.slice(0, keep);
    const fresh = this.NP - this.pop.length, near = Math.ceil(fresh / 2);
    if (this.best) this.addAround(this.best.x, near, 1.5);
    this.addRandom(fresh - near);
    this.archive = []; this.muF = 0.5; this.muCR = 0.5; this.stall = 0; this.genBest = this.best ? this.best.cost : Infinity;
    this.mode = 'evolve'; this.ps = null; this.restarts++; this.retries = 3 * this.NP;
  }

  /** sorted costs of the members (population view) */
  costs() { return this.pop.map(m => m.cost).sort((a, b) => a - b); }
}
