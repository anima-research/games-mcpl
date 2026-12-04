import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine, EngineError } from '../src/engine.js';
import { Games, type Principal } from '../src/games.js';
import type { Config } from '../src/config.js';
import { BotPool } from '../src/go/bots.js';
import { GoGame } from '../src/go/board.js';

const FAKE_SIDECAR = fileURLToPath(new URL('./fake_sidecar.py', import.meta.url));
const PYTHON = process.env.PYTHON ?? 'python3';

function makePyScript(dir: string, name: string, code: string): string {
  const p = join(dir, name);
  writeFileSync(p, code, 'utf8');
  return p;
}

function makeConfig(dataDir: string, sidecar: string): Config {
  return {
    port: 0,
    host: '127.0.0.1',
    publicUrl: 'http://127.0.0.1:0',
    dataDir,
    wadDir: null,
    python: PYTHON,
    sidecar,
    maxGames: 4,
    idleMinutes: 30,
    keepRecordings: 10,
    goBots: 1,
    authMode: 'dev',
    issuer: 'dev.local',
    jwksUrl: null,
    jwtSecret: null,
    audience: null,
    adminSubs: new Set(),
  };
}

const player: Principal = { sub: 'dev.local:alice', name: 'Alice', kind: 'agent', issuer: 'dev.local', admin: false };

test('Engine: missing binary (ENOENT) rejects promptly, marks closed, and cleans up helloTimer', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'games-eng-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const eng = new Engine(join(dir, 'no-such-python'), FAKE_SIDECAR, {}, () => {}, undefined, { helloTimeoutMs: 5000 });
  const t0 = Date.now();
  await assert.rejects(eng.start(), EngineError);
  assert.equal(eng.closed, true);
  assert.ok(Date.now() - t0 < 1000, 'spawn error must settle immediately without waiting for helloTimeoutMs');
});

test('Engine: failed hello, hello timeout, mid-call crash, and start-after-kill all reject cleanly without zombies', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'games-eng-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. Hello returns ok: false and lingers -> Engine rejects and kills it
  const badHello = makePyScript(dir, 'bad_hello.py', `
import json, sys, time
sys.stdout.write(json.dumps({"id": None, "ok": False, "error": "import failed: vizdoom"}) + "\\n")
sys.stdout.flush()
time.sleep(10)
`);
  const e1 = new Engine(PYTHON, badHello, {}, () => {}, undefined, { killGraceMs: 120 });
  await assert.rejects(e1.start(), /import failed: vizdoom/);
  assert.equal(e1.closed, true);
  await e1.close(1000);

  // 2. Hello timeout kills hanging child
  const hangHello = makePyScript(dir, 'hang_hello.py', `
import time
time.sleep(10)
`);
  const e2 = new Engine(PYTHON, hangHello, {}, () => {}, undefined, { helloTimeoutMs: 120, killGraceMs: 120 });
  await assert.rejects(e2.start(), /did not start in time/);
  assert.equal(e2.closed, true);
  await e2.close(1000);

  // 3. Sidecar crashes mid-request -> pending call rejects immediately, onExit fires once
  const crashOnAct = makePyScript(dir, 'crash_act.py', `
import json, os, sys
sys.stdout.write(json.dumps({"id": None, "ok": True, "result": {"hello": "crash"}}) + "\\n")
sys.stdout.flush()
for line in sys.stdin:
    req = json.loads(line)
    if req.get("op") == "crash":
        os._exit(139)
    sys.stdout.write(json.dumps({"id": req.get("id"), "ok": True, "result": {"ok": True}}) + "\\n")
    sys.stdout.flush()
`);
  const exits: string[] = [];
  const e3 = new Engine(PYTHON, crashOnAct, {}, () => {}, undefined, { onExit: (r) => exits.push(r) });
  await e3.start();
  assert.deepEqual(await e3.call('ping'), { ok: true });
  await assert.rejects(e3.call('crash', {}, 5000), /engine exited/);
  assert.equal(e3.closed, true);
  assert.equal(exits.length, 1, 'onExit must fire exactly once');
  // Subsequent calls reject immediately without EPIPE crash
  await assert.rejects(e3.call('ping'), /not running/);

  // 4. Calling start() after kill() rejects without spawning a child
  const e4 = new Engine(PYTHON, FAKE_SIDECAR, {}, () => {});
  e4.kill();
  assert.equal(e4.closed, true);
  await assert.rejects(e4.start(), /closed/);
});

test('Engine: kill()/close() immediately rejects pending calls and escalates SIGKILL on SIGTERM-ignoring sidecar', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'games-eng-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const stubborn = makePyScript(dir, 'stubborn.py', `
import json, signal, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
sys.stdout.write(json.dumps({"id": None, "ok": True, "result": {"hello": "stubborn"}}) + "\\n")
sys.stdout.flush()
for line in sys.stdin:
    time.sleep(10)
`);
  const eng = new Engine(PYTHON, stubborn, {}, () => {}, undefined, { killGraceMs: 120 });
  await eng.start();
  const pendingCall = eng.call('act', {}, 10_000);
  // Give the request a moment to reach pending map
  await new Promise(r => setTimeout(r, 25));

  const t0 = Date.now();
  const closeP = eng.close(2000);
  // Pending call must reject promptly on kill(), without waiting for the 10s call timeout
  await assert.rejects(pendingCall, /engine killed/);
  assert.ok(Date.now() - t0 < 500, 'pending call must reject immediately on kill');
  await closeP;
  assert.equal(eng.closed, true);
});

test('Games: sidecar crash during act and while idle immediately cleans up session, and shutdown() reaps live sidecars', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'games-mgr-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. Normal start + act + shutdown with fake_sidecar.py
  const g1 = new Games(makeConfig(join(dir, 'd1'), FAKE_SIDECAR), () => {});
  const started = await g1.start(player, { game: 'freedoom1', map: 'E1M1' });
  assert.equal(g1.sessions.size, 1);
  assert.equal(started.session.status, 'running');
  await g1.act(player, [{ wait: 1 }], {});
  await g1.shutdown();
  assert.equal(g1.sessions.size, 0, 'shutdown must clear active sessions');
  assert.equal(g1.mine(player), null);
  assert.equal(started.session.engine.closed, true);

  // 2. Sidecar crashing mid-act immediately cleans up session instead of leaving it dangling
  const crashMidAct = makePyScript(dir, 'crash_mid_act.py', `
import json, os, sys
sys.stdout.write(json.dumps({"id": None, "ok": True, "result": {"hello": "fake"}}) + "\\n")
sys.stdout.flush()
for line in sys.stdin:
    req = json.loads(line)
    rid, op = req.get("id"), req.get("op")
    if op == "start":
        res = {"game": "freedoom1", "map": "E1M1", "skill": 3, "turn": 0, "finished": False, "dead": False, "events": [], "status": {"health": 100}}
        sys.stdout.write(json.dumps({"id": rid, "ok": True, "result": res}) + "\\n")
        sys.stdout.flush()
    elif op == "save":
        sys.stdout.write(json.dumps({"id": rid, "ok": True, "result": {"saved": False}}) + "\\n")
        sys.stdout.flush()
    elif op == "act":
        os._exit(1)
`);
  const g2 = new Games(makeConfig(join(dir, 'd2'), crashMidAct), () => {});
  t.after(() => g2.shutdown());
  await g2.start(player, { game: 'freedoom1', map: 'E1M1' });
  assert.equal(g2.sessions.size, 1);
  await assert.rejects(g2.act(player, [{ wait: 1 }], {}), /Game engine error/);
  assert.equal(g2.sessions.size, 0, 'crashed sidecar during act must remove dead session immediately');
  assert.equal(g2.mine(player), null);

  // 3. Sidecar crashing while idle triggers onExit and cleans up session promptly
  const crashWhenIdle = makePyScript(dir, 'crash_idle.py', `
import json, os, sys, threading, time
sys.stdout.write(json.dumps({"id": None, "ok": True, "result": {"hello": "fake"}}) + "\\n")
sys.stdout.flush()
for line in sys.stdin:
    req = json.loads(line)
    rid, op = req.get("id"), req.get("op")
    if op == "start":
        res = {"game": "freedoom1", "map": "E1M1", "skill": 3, "turn": 0, "finished": False, "dead": False, "events": [], "status": {"health": 100}}
        sys.stdout.write(json.dumps({"id": rid, "ok": True, "result": res}) + "\\n")
        sys.stdout.flush()
    elif op == "save":
        sys.stdout.write(json.dumps({"id": rid, "ok": True, "result": {"saved": False}}) + "\\n")
        sys.stdout.flush()
        threading.Timer(0.08, lambda: os._exit(1)).start()
`);
  const g3 = new Games(makeConfig(join(dir, 'd3'), crashWhenIdle), () => {});
  t.after(() => g3.shutdown());
  await g3.start(player, { game: 'freedoom1', map: 'E1M1' });
  assert.equal(g3.sessions.size, 1);
  const deadline = Date.now() + 1500;
  while (g3.sessions.size > 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
  assert.equal(g3.sessions.size, 0, 'sidecar crash while idle must clean up session via onExit');
});

test('BotPool: close() immediately rejects in-flight search without running fallback on main thread', async () => {
  const pool = new BotPool(1, () => undefined);
  const g = new GoGame(9, 7.5);
  const pending = pool.move(g, 'hard');
  await new Promise(r => setTimeout(r, 15));
  const t0 = Date.now();
  pool.close();
  await assert.rejects(pending, /shutting down/);
  assert.ok(Date.now() - t0 < 300, 'close() must reject immediately instead of running main-thread fallback');
});
