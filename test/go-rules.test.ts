import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BLACK, EMPTY, WHITE, GoGame, areaScore, parsePoint, placeStone, pointName,
} from '../src/go/board.js';
import { chooseMove } from '../src/go/bot.js';
import { BotPool } from '../src/go/bots.js';
import { GoTables } from '../src/go/toolset.js';
import type { Principal } from '../src/games.js';

const play = (g: GoGame, ...pts: string[]) => {
  for (const p of pts) {
    if (p === 'pass') { g.pass(); continue; }
    const idx = parsePoint(p, g.n);
    assert.notEqual(idx, null, `invalid coord ${p}`);
    const r = g.play(idx!);
    assert.ok(r.ok, `${p} should be legal: ${!r.ok ? r.reason : ''}`);
  }
};

test('coordinate parsing and bounds checks across 9x9, 13x13, and 19x19', () => {
  // 9x9 corners & skipped I
  assert.equal(parsePoint('A1', 9), 72);
  assert.equal(parsePoint('J1', 9), 80);
  assert.equal(parsePoint('A9', 9), 0);
  assert.equal(parsePoint('J9', 9), 8);
  assert.equal(parsePoint('j9', 9), 8);
  assert.equal(parsePoint(' I5 ', 9), null);
  assert.equal(parsePoint('K1', 9), null);
  assert.equal(parsePoint('A0', 9), null);
  assert.equal(parsePoint('A01', 9), null, 'leading zero must be rejected');
  assert.equal(parsePoint('A10', 9), null);
  assert.equal(parsePoint('', 9), null);

  // 13x13 & 19x19 extremes
  assert.equal(pointName(parsePoint('N13', 13)!, 13), 'N13');
  assert.equal(parsePoint('O1', 13), null);
  assert.equal(pointName(parsePoint('T19', 19)!, 19), 'T19');
  assert.equal(parsePoint('T20', 19), null);
  assert.equal(parsePoint('U1', 19), null);

  // placeStone out-of-bounds indices
  const b = new Int8Array(81);
  assert.deepEqual(placeStone(b, 9, -1, BLACK), { ok: false, reason: 'out of bounds' });
  assert.deepEqual(placeStone(b, 9, 81, BLACK), { ok: false, reason: 'out of bounds' });
  assert.deepEqual(placeStone(b, 9, 1.5, BLACK), { ok: false, reason: 'out of bounds' });
});

test('suicide is illegal (single & multi-stone), while capture-before-suicide is legal (including multi-group capture)', () => {
  // Single-stone corner suicide illegal and leaves board untouched
  const g = new GoGame(9, 7.5);
  play(g, 'A2', 'H8', 'B1'); // Black surrounds A1; now White to move
  const before = Int8Array.from(g.board);
  const suicide = g.play(parsePoint('A1', 9)!);
  assert.equal(suicide.ok, false);
  assert.equal((suicide as { reason: string }).reason, 'suicide');
  assert.deepEqual(g.board, before, 'illegal suicide must not mutate board');

  // Multi-stone suicide illegal: White has A1, Black surrounds B1, A2, B2, A3 -> White playing A2? Wait:
  // Build a 2-stone suicide pocket at A1+B1 surrounded by Black at A2, B2, C1.
  const g2 = new GoGame(9, 7.5);
  play(g2, 'A2', 'A1', 'B2', 'H8', 'C1'); // White stone at A1 has 1 liberty at B1; Black surrounds B1 at B2, C1
  const multiSuicide = g2.play(parsePoint('B1', 9)!); // White playing B1 gives {A1, B1} 0 liberties -> suicide
  assert.equal(multiSuicide.ok, false);
  assert.equal((multiSuicide as { reason: string }).reason, 'suicide');

  // Capture-before-suicide: playing at a point with 0 liberties of its own that captures TWO separate opponent groups
  const g3 = new GoGame(9, 7.5);
  // Put two White stones at A2 and B1, each with A1 as its sole remaining liberty:
  // Black surrounds A2 with A3, B2; surrounds B1 with C1, B2.
  play(g3, 'A3', 'A2', 'B2', 'B1', 'C1', 'H8'); // Now Black to move at A1
  const cap = g3.play(parsePoint('A1', 9)!);
  assert.equal(cap.ok, true, 'capture-before-suicide must be legal');
  if (cap.ok) assert.equal(cap.captured.length, 2, 'captured both adjacent White groups');
  assert.equal(g3.board[parsePoint('A1', 9)!], BLACK);
  assert.equal(g3.board[parsePoint('A2', 9)!], EMPTY);
  assert.equal(g3.board[parsePoint('B1', 9)!], EMPTY);
});

test('ko blocks immediate recapture, allows recapture after ko threat, and positional superko survives pass+undo', () => {
  // Standard ko
  const g = new GoGame(9, 7.5);
  play(g, 'D5', 'E5', 'C4', 'F4', 'D3', 'E3', 'H9', 'D4', 'E4'); // Black captures D4 at E4
  const immediate = g.play(parsePoint('D4', 9)!);
  assert.equal(immediate.ok, false);
  assert.match((immediate as { reason: string }).reason, /ko/);

  // White plays ko threat at A9, Black answers at A8 -> White can now recapture D4
  play(g, 'A9', 'A8');
  const recapture = g.play(parsePoint('D4', 9)!);
  assert.equal(recapture.ok, true);
  if (recapture.ok) assert.equal(recapture.captured.length, 1);

  // Positional superko: pass + undo must NOT erase the current board position from history!
  const pu = new GoGame(9, 7.5);
  play(pu, 'D5', 'E5', 'C4', 'F4', 'D3', 'E3', 'H9', 'D4'); // Position P_pre before E4 capture
  // Pass and undo the pass: P_pre MUST remain in history!
  pu.pass();
  assert.equal(pu.undo(), true);
  // Now Black captures at E4, White tries to recapture at D4 -> MUST still be rejected as ko!
  play(pu, 'E4');
  const koAfterUndoPass = pu.play(parsePoint('D4', 9)!);
  assert.equal(koAfterUndoPass.ok, false, 'undoing a pass must not erase the board position from superko history');
  assert.match((koAfterUndoPass as { reason: string }).reason, /ko/);

  // Also test multi-move positional superko (2-move cycle back to an earlier position):
  // After ko capture at E4, White passes (same board), Black passes (same board) -> White STILL cannot recapture D4 under positional superko!
  const psk = new GoGame(9, 7.5);
  play(psk, 'D5', 'E5', 'C4', 'F4', 'D3', 'E3', 'H9', 'D4', 'E4');
  play(psk, 'pass', 'pass');
  const repeated = psk.play(parsePoint('D4', 9)!);
  assert.equal(repeated.ok, false, 'positional superko forbids repeating any earlier board state even after passes');
});

test('snapback is legal immediately in GoGame and playable by the bot', () => {
  // Build a classic corner snapback on 9x9:
  // White has stones at A2, B2, C1? Let's construct cleanly:
  // Target: Black throws in at A1? No, even cleaner:
  // White stones at B1, B2 (2 liberties: A1 and A2? Let's surround White's {A2, B1} or {B1, C1}!).
  // Board setup:
  //   Row 3:  .  B  .
  //   Row 2:  B  W  B
  //   Row 1:  .  W  B   <-- wait: White at B1, B2 has liberties at A1, A2, C2?
  // Let's make White stones at A2 and B2 (connected), surrounded by Black at A3, B3, C2, C1, B1:
  // Wait: if Black has B1, C1, C2, B3, A3, and White has A2, B2:
  // White's {A2, B2} has ONLY ONE liberty: A1!
  // Now instead leave White with A2 and B1 NOT yet connected, and a Black throw-in at B2?
  // Classic snapback:
  //   Row 3:  W  B  .
  //   Row 2:  .  W  B
  //   Row 1:  B  W  B
  // Check liberties:
  //   Black stone at A1 has 1 liberty: A2.
  //   White group {B1, B2} is surrounded by Black at C1, C2, B3, and A1 — its ONLY liberty is A2!
  //   Wait: if White plays A2, White captures Black A1 (1 stone)!
  //   Now White's group is {A2, B1, B2, A3} (4 stones!) and its ONLY remaining liberty is A1!
  //   So Black IMMEDIATELY plays A1 (same spot just captured) and captures ALL 4 White stones!
  const g = new GoGame(9, 7.5);
  // Black: A1, C1, C2, B3, A4 (to keep A3 White in check)
  // White: B1, B2, A3
  play(g, 'A1', 'B1', 'C1', 'B2', 'C2', 'A3', 'B3', 'H8', 'A4');
  // Now White to move: White captures Black's A1 by playing A2
  const wCap = g.play(parsePoint('A2', 9)!);
  assert.equal(wCap.ok, true);
  if (wCap.ok) assert.equal(wCap.captured.length, 1, 'White captures 1 Black stone at A1');

  // Now Black MUST be allowed to immediately snap back at A1, capturing White's 4-stone group {A2, A3, B1, B2}!
  const snap = g.play(parsePoint('A1', 9)!);
  assert.equal(snap.ok, true, 'snapback must NOT be rejected as ko');
  if (snap.ok) assert.equal(snap.captured.length, 4, 'snapback captures the entire 4-stone White group');
  assert.equal(g.board[parsePoint('A1', 9)!], BLACK);
  assert.equal(g.board[parsePoint('A2', 9)!], EMPTY);
  assert.equal(g.board[parsePoint('B1', 9)!], EMPTY);

  // Also ensure chooseMove (which runs FastBoard playouts) sees A1 as legal and plays cleanly on the pre-snapback position
  g.undo(); // back to right after White's A2 capture; Black to move
  assert.ok(g.legalMoves(BLACK).includes(parsePoint('A1', 9)!));
  const mv = chooseMove(g, 'easy', 123);
  assert.ok(mv.point === null || g.legalMoves(BLACK).includes(mv.point));
});

test('scoring edge cases: empty board, integer-komi jigo (draw), single-color board, and seki', () => {
  // 1. Empty board with komi 7.5
  const empty = new Int8Array(81);
  const sc75 = areaScore(empty, 9, 7.5);
  assert.equal(sc75.black, 0);
  assert.equal(sc75.white, 0);
  assert.equal(sc75.margin, -7.5);
  assert.equal(sc75.winner, WHITE);

  // 2. Empty board with komi 0 -> Draw (jigo), winner === null
  const sc0 = areaScore(empty, 9, 0);
  assert.equal(sc0.black, 0);
  assert.equal(sc0.white, 0);
  assert.equal(sc0.margin, 0);
  assert.equal(sc0.winner, null);
  assert.match(sc0.text, /Draw \(jigo\)/);

  // 3. Single-color board (only Black stones alive; White stone marked dead) -> all 81 points to Black
  const oneColor = new Int8Array(81);
  oneColor[parsePoint('E5', 9)!] = BLACK;
  oneColor[parsePoint('A1', 9)!] = WHITE;
  const scAllBlack = areaScore(oneColor, 9, 7.5, new Set([parsePoint('A1', 9)!]));
  assert.equal(scAllBlack.black, 81);
  assert.equal(scAllBlack.white, 0);
  assert.equal(scAllBlack.winner, BLACK);

  // 4. Seki: two live groups sharing 2 dame liberties (neither player gets the shared points)
  // On a 5x5 board:
  //   Row 5: B B . W W
  //   Row 4: B B . W W
  //   Row 3: B B B W W  -> wait, even cleaner: B on columns A-B (10 stones), W on columns D-E (10 stones),
  //   and column C (5 empty points) touches BOTH B and W (shared dame / seki liberties).
  //   Plus let B have a private 1-point eye at A5 (empty, surrounded only by B).
  const seki = new Int8Array(25);
  for (let y = 0; y < 5; y++) {
    seki[y * 5 + 0] = BLACK;
    seki[y * 5 + 1] = BLACK;
    // col 2 (C) left EMPTY -> touches both BLACK (col 1) and WHITE (col 3)
    seki[y * 5 + 3] = WHITE;
    seki[y * 5 + 4] = WHITE;
  }
  seki[0] = EMPTY; // private Black eye at top-left (touches only BLACK)
  const scSeki = areaScore(seki, 5, 0);
  assert.equal(scSeki.black, 10, '9 Black stones + 1 private Black eye = 10');
  assert.equal(scSeki.white, 10, '10 White stones + 0 private eyes = 10');
  for (let y = 0; y < 5; y++) assert.equal(scSeki.owner[y * 5 + 2], EMPTY, 'shared seki liberties belong to neither side');
  assert.equal(scSeki.owner[0], BLACK, 'private eye belongs to Black');
  assert.equal(scSeki.winner, null, '10 vs 10 with 0 komi is jigo');
});

test('GoTables: pass-pass enters scoring, go_resume requires 2 fresh passes, go_mark_dead deduplicates same group, and jigo records result "0"', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'go-rules-'));
  const pool = new BotPool(1, () => undefined);
  t.after(() => {
    pool.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const go = new GoTables(dir, pool, () => undefined, 'https://games.test');
  const p1: Principal = { sub: 'dev:b', name: 'BlackPlayer', kind: 'agent', issuer: 'dev', admin: false };
  const p2: Principal = { sub: 'dev:w', name: 'WhitePlayer', kind: 'agent', issuer: 'dev', admin: false };

  // Integer komi 0 game to also verify jigo result
  const opened = await go.open(p1, 'g', { opponent: 'agent', komi: 0, size: 9 });
  const code = opened.ref.match.code;
  await go.open(p2, 'g', { join: code });

  const bRef = () => go.find(p1.sub, 'g')!;
  const wRef = () => go.find(p2.sub, 'g')!;

  // Pass-pass on empty board -> enters scoring
  await go.call(p1, bRef(), 'go_pass', {});
  const s1 = await go.call(p2, wRef(), 'go_pass', {});
  assert.match(s1.text, /scoring/);
  assert.equal(bRef().match.phase, 'scoring');

  // Resume play: a single pass by Black must NOT immediately bounce back to scoring!
  await go.call(p2, wRef(), 'go_resume', {});
  assert.equal(bRef().match.phase, 'playing');
  const afterResumePass1 = await go.call(p1, bRef(), 'go_pass', {});
  assert.ok(!afterResumePass1.isError);
  assert.equal(bRef().match.phase, 'playing', 'one pass after go_resume must give the opponent a turn');

  // White plays two connected stones (B2, B3) after Black plays elsewhere, then both pass
  await go.call(p2, wRef(), 'go_play', { point: 'B2' });
  await go.call(p1, bRef(), 'go_play', { point: 'H8' });
  await go.call(p2, wRef(), 'go_play', { point: 'B3' });
  await go.call(p1, bRef(), 'go_pass', {});
  await go.call(p2, wRef(), 'go_pass', {});
  assert.equal(bRef().match.phase, 'scoring');

  // Marking two stones of the SAME connected group ['B2', 'B3'] must mark the group dead ONCE (not toggle on & off!)
  bRef().match.dead.clear();
  const marked = await go.call(p1, bRef(), 'go_mark_dead', { points: ['B2', 'B3'] });
  assert.ok(!marked.isError, marked.text);
  assert.equal(bRef().match.dead.has(parsePoint('B2', 9)!), true);
  assert.equal(bRef().match.dead.has(parsePoint('B3', 9)!), true);

  // Now open a clean komi=0 empty game, pass-pass, both accept -> result must be "0" (jigo), not "W+0"
  const opened2 = await go.open(p1, 'jigo', { opponent: 'agent', komi: 0, size: 9 });
  await go.open(p2, 'jigo', { join: opened2.ref.match.code });
  await go.call(p1, go.find(p1.sub, 'jigo')!, 'go_pass', {});
  await go.call(p2, go.find(p2.sub, 'jigo')!, 'go_pass', {});
  await go.call(p1, go.find(p1.sub, 'jigo')!, 'go_accept', {});
  const fin = await go.call(p2, go.find(p2.sub, 'jigo')!, 'go_accept', {});
  assert.ok(!fin.isError, fin.text);
  assert.equal(opened2.ref.match.phase, 'over');
  assert.equal(opened2.ref.match.result, '0', 'jigo SGF result must be "0"');
  assert.match(opened2.ref.match.sgf(), /RE\[0\]/);
});
