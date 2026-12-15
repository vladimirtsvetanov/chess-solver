// Stockfish 19 (WebAssembly) wrapper speaking UCI over a Web Worker.
// Uses the multi-threaded build when the page is cross-origin isolated
// (served by server.js), otherwise the single-threaded one.

const BASE = new URL('../vendor/stockfish/', import.meta.url);

export class Engine {
  constructor() {
    this.worker = null;
    this.ready = false;
    this.listeners = new Set();
    this.searching = false;
    this.pending = null;      // search to start after the current one stops
    this.current = null;      // { id, fen }
    this.searchId = 0;
    this.lines = [];
    this.multiPV = 3;
    this.threads = 1;
    this.flavor = '';
  }

  onUpdate(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(ev) { for (const fn of this.listeners) fn(ev); }

  async init() {
    const threaded = self.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined';
    const file = threaded ? 'stockfish-19-lite.js' : 'stockfish-19-lite-single.js';
    this.flavor = threaded ? 'многонишков' : 'еднонишков';
    this.threads = threaded ? Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 2) - 1)) : 1;
    this.worker = new Worker(new URL(file, BASE));
    this.worker.onmessage = (e) => this.handle(String(e.data));
    this.worker.onerror = (e) => this.emit({ type: 'error', message: e.message || 'Двигателят не се зареди' });
    await this.waitFor('uciok', 'uci', 30000);
    this.send(`setoption name Threads value ${this.threads}`);
    this.send('setoption name Hash value 64');
    this.send('setoption name UCI_ShowWDL value true');
    this.send(`setoption name MultiPV value ${this.multiPV}`);
    await this.waitFor('readyok', 'isready', 30000);
    this.ready = true;
    this.emit({ type: 'ready', flavor: this.flavor, threads: this.threads });
  }

  send(cmd) { this.worker?.postMessage(cmd); }

  waitFor(token, cmd, timeout) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.waiter = null; reject(new Error('Двигателят не отговаря')); }, timeout);
      this.waiter = { token, resolve: () => { clearTimeout(t); this.waiter = null; resolve(); } };
      this.send(cmd);
    });
  }

  setMultiPV(n) {
    this.multiPV = n;
    if (!this.ready) return;
    const resume = this.current;
    this.stop();
    this.send(`setoption name MultiPV value ${n}`);
    if (resume) this.analyze(resume.fen, resume.limits);
  }

  /** Start analysing a position; any running search is replaced. */
  analyze(fen, limits = { movetime: 3000 }) {
    if (!this.ready) { this.queued = { fen, limits }; return; }
    const job = { id: ++this.searchId, fen, limits };
    if (this.searching) {
      this.pending = job;
      this.send('stop');
    } else {
      this.start(job);
    }
  }

  start(job) {
    this.current = job;
    this.lines = [];
    this.searching = true;
    this.send(`position fen ${job.fen}`);
    const l = job.limits;
    if (l.infinite) this.send('go infinite');
    else this.send(`go${l.depth ? ' depth ' + l.depth : ''}${l.movetime ? ' movetime ' + l.movetime : ''}`);
    this.emit({ type: 'start', id: job.id, fen: job.fen });
  }

  stop() {
    this.pending = null;
    this.current = null;
    if (this.searching) this.send('stop');
  }

  handle(line) {
    if (this.waiter && line.startsWith(this.waiter.token)) { this.waiter.resolve(); return; }
    if (line.startsWith('info') && line.includes(' pv ')) {
      if (!this.current || this.pending) return;
      const info = parseInfo(line);
      if (!info) return;
      this.lines[info.multipv - 1] = info;
      this.emit({ type: 'info', id: this.current.id, fen: this.current.fen, info, lines: this.lines.filter(Boolean) });
    } else if (line.startsWith('bestmove')) {
      this.searching = false;
      const done = this.current;
      if (this.pending) {
        const job = this.pending;
        this.pending = null;
        this.start(job);
        return;
      }
      if (done) {
        const best = line.split(/\s+/)[1];
        this.emit({ type: 'done', id: done.id, fen: done.fen, best, lines: this.lines.filter(Boolean) });
      }
    }
  }
}

function parseInfo(line) {
  const t = line.split(/\s+/);
  const info = { multipv: 1, depth: 0, pv: [] };
  for (let i = 1; i < t.length; i++) {
    switch (t[i]) {
      case 'depth': info.depth = +t[++i]; break;
      case 'seldepth': info.seldepth = +t[++i]; break;
      case 'multipv': info.multipv = +t[++i]; break;
      case 'nodes': info.nodes = +t[++i]; break;
      case 'nps': info.nps = +t[++i]; break;
      case 'time': info.time = +t[++i]; break;
      case 'wdl': info.wdl = [+t[i + 1], +t[i + 2], +t[i + 3]]; i += 3; break;
      case 'score':
        info.scoreType = t[++i];
        info.score = +t[++i];
        if (t[i + 1] === 'lowerbound' || t[i + 1] === 'upperbound') info.bound = t[++i];
        break;
      case 'pv': info.pv = t.slice(i + 1); i = t.length; break;
      default: break;
    }
  }
  if (!info.pv.length || info.bound) return null;
  return info;
}
