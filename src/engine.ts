// One Doom engine = one sidecar process (py/sidecar.py) spoken to over JSON lines.
// Calls are serialized per engine; the world only advances inside an `act`.
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';

export interface Observation {
  game: string; map: string; skill: number; turn: number; finished: boolean; dead: boolean;
  events: string[];
  status: Record<string, unknown> & { health?: number; armor?: number; weapon?: string; weapon_ammo?: number; ammo?: Record<string, number>; kills?: number; items?: number; secrets?: number; time_s?: number; note?: string };
  position?: { x: number; y: number; z: number; angle: number; facing?: string };
  switches?: { kind: string; bearing: number; distance: number; x: number; y: number }[];
  openings?: { kind: string; bearing: number; distance: number; x: number; y: number; explored: boolean; width: number }[];
  explored?: { visited: number; total: number };
  visible?: { id: number; name: string; label: string; category: string; bearing: number; distance: number; px: number[] }[];
  new_monsters?: number[];
  heard?: { id: number; label: string; distance: number; bearing: number }[];
  clearance?: { bearing: number; distance: number; hit: string }[];
  messages?: string[];
  stopped_early?: string | null;
  frame_jpeg?: string;
  automap_jpeg?: string;
  /** Full-size pictures for watchers, always present on a live observation. */
  view?: { frame: string; automap: string };
  took_ms?: number;
}

export interface Catalogue { games: Record<string, { title: string; maps: string[] }>; skills: Record<string, string> }

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

export class EngineError extends Error {}

export interface EngineOptions {
  helloTimeoutMs?: number;
  killGraceMs?: number;
  onExit?: (reason: string) => void;
}

export class Engine {
  private proc: ChildProcess | null = null;
  private rl: Interface | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private queue: Promise<unknown> = Promise.resolve();
  private readyPromise: Promise<void> | null = null;
  private rejectReady: ((e: Error) => void) | null = null;
  private helloTimer: NodeJS.Timeout | null = null;
  private killTimer: NodeJS.Timeout | null = null;
  private exitPromise: Promise<void> | null = null;
  private resolveExit: (() => void) | null = null;
  private greeted = false;
  private killing = false;
  private exitNotified = false;
  public closed = false;
  public hello: Record<string, unknown> | null = null;

  constructor(
    private python: string,
    private script: string,
    private env: Record<string, string>,
    private log: (m: string) => void,
    private cwd?: string,
    private opts: EngineOptions = {},
  ) {}

  private clearHelloTimer() {
    if (this.helloTimer) { clearTimeout(this.helloTimer); this.helloTimer = null; }
  }

  private clearKillTimer() {
    if (this.killTimer) { clearTimeout(this.killTimer); this.killTimer = null; }
  }

  private closeRl() {
    if (this.rl) { try { this.rl.close(); } catch { /* ignore */ } this.rl = null; }
  }

  /** Mark the engine closed, release timers/readline, reject any in-flight startup or RPC calls, and notify onExit once. */
  private failAll(reason: string, notify = true) {
    this.closed = true;
    this.clearHelloTimer();
    this.closeRl();
    if (!this.greeted && this.rejectReady) {
      const rej = this.rejectReady;
      this.rejectReady = null;
      this.greeted = true;
      rej(new EngineError(reason));
    }
    if (this.pending.size) {
      const entries = [...this.pending.values()];
      this.pending.clear();
      for (const p of entries) {
        clearTimeout(p.timer);
        p.reject(new EngineError(reason));
      }
    }
    if (notify && !this.exitNotified) {
      this.exitNotified = true;
      try { this.opts.onExit?.(reason); } catch { /* ignore */ }
    }
  }

  /** Spawn the process and wait for its hello line. */
  start(): Promise<void> {
    if (this.readyPromise) return this.readyPromise;
    if (this.closed) return Promise.reject(new EngineError('engine is closed'));
    this.exitPromise = new Promise<void>((r) => { this.resolveExit = r; });
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.rejectReady = reject;
      let proc: ChildProcess;
      try {
        proc = spawn(this.python, ['-I', this.script], { env: { ...process.env, ...this.env }, stdio: ['pipe', 'pipe', 'pipe'], ...(this.cwd ? { cwd: this.cwd } : {}) });
      } catch (e) {
        const msg = `cannot start engine: ${(e as Error).message}`;
        this.log(msg);
        this.failAll(msg);
        this.resolveExit?.();
        return;
      }
      this.proc = proc;
      this.helloTimer = setTimeout(() => {
        if (!this.greeted) {
          this.failAll('engine did not start in time');
          this.kill();
        }
      }, this.opts.helloTimeoutMs ?? 60_000);
      this.helloTimer.unref?.();

      proc.stdin?.on('error', (e) => {
        if (this.closed) return;
        const msg = `engine stdin error: ${e.message}`;
        this.log(msg);
        this.failAll(msg);
        this.kill();
      });

      const rl = createInterface({ input: proc.stdout! });
      this.rl = rl;
      rl.on('line', (line) => {
        let msg: { id?: number | null; ok?: boolean; result?: unknown; error?: string };
        try { msg = JSON.parse(line); } catch { this.log(`engine: unparseable line ${line.slice(0, 120)}`); return; }
        if (!this.greeted) {
          this.greeted = true;
          this.rejectReady = null;
          this.clearHelloTimer();
          if (msg.ok) { this.hello = (msg.result as Record<string, unknown>) ?? {}; resolve(); }
          else {
            const errMsg = `engine failed to start: ${msg.error ?? 'unknown'}`;
            reject(new EngineError(errMsg));
            this.kill();
          }
          return;
        }
        const p = msg.id != null ? this.pending.get(msg.id) : undefined;
        if (!p) return;
        this.pending.delete(msg.id as number);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.result); else p.reject(new EngineError(msg.error ?? 'engine error'));
      });
      proc.stderr!.on('data', (d: Buffer) => { for (const l of d.toString().split('\n')) if (l.trim()) this.log(`engine: ${l.trim().slice(0, 300)}`); });
      proc.on('exit', (code, signal) => {
        this.clearKillTimer();
        const detail = `${code ?? signal}`;
        this.log(`engine exited (${detail})`);
        this.failAll(this.greeted ? `engine exited (${detail})` : `engine exited before starting (${detail})`);
        this.resolveExit?.();
      });
      proc.on('error', (e) => {
        this.clearKillTimer();
        this.log(`engine spawn error: ${e.message}`);
        this.failAll(`cannot start engine: ${e.message}`);
        this.resolveExit?.();
      });
    });
    return this.readyPromise;
  }

  /** Serialized request. */
  call<T = unknown>(op: string, args: Record<string, unknown> = {}, timeoutMs = 120_000): Promise<T> {
    const run = async (): Promise<T> => {
      await this.start();
      if (this.closed || !this.proc?.stdin?.writable) throw new EngineError('engine is not running');
      const id = this.nextId++;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new EngineError(`engine ${op} timed out`));
          this.kill();
        }, timeoutMs);
        timer.unref?.();
        this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
        try {
          this.proc!.stdin!.write(JSON.stringify({ id, op, args }) + '\n', (err) => {
            if (!err) return;
            const p = this.pending.get(id);
            if (!p) return;
            this.pending.delete(id);
            clearTimeout(p.timer);
            p.reject(new EngineError(`engine write failed: ${err.message}`));
            this.kill();
          });
        } catch (e) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(new EngineError(`engine write failed: ${(e as Error).message}`));
          this.kill();
        }
      });
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  kill() {
    this.failAll('engine killed', false);
    if (this.killing) return;
    this.killing = true;
    try { this.proc?.stdin?.end(); } catch { /* ignore */ }
    const p = this.proc;
    if (p && p.exitCode === null && p.signalCode === null) {
      this.killTimer = setTimeout(() => {
        this.killTimer = null;
        if (p.exitCode === null && p.signalCode === null) {
          try { p.kill('SIGKILL'); } catch { /* gone */ }
        }
      }, this.opts.killGraceMs ?? 3000);
      this.killTimer.unref?.();
      try { p.kill('SIGTERM'); } catch { /* gone */ }
    } else {
      this.resolveExit?.();
    }
  }

  /** Terminate the sidecar and wait for it to exit (up to `waitMs`) so shutdown leaves no zombies. */
  async close(waitMs = 3500): Promise<void> {
    this.kill();
    const p = this.proc;
    if (!p || p.exitCode !== null || p.signalCode !== null || !this.exitPromise) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.exitPromise,
        new Promise<void>((r) => {
          timer = setTimeout(() => { timer = undefined; r(); }, waitMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
