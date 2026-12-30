// Randomised checks of the 3-way merge and the commit graph against independent answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import * as path from 'path';
import { Repo, ext, web, rng } from './helpers/jetgit.mts';

const { computeThreeWayHunks, applyAllNonConflicting, parseConflictHunksFromText } = web.merge;
const text = (l: string[]) => l.map(x => x + '\n').join('');

function mutate(rand: ReturnType<typeof rng>, base: string[], who: string, rate: number): string[] {
  const out: string[] = [];
  base.forEach((l, i) => {
    const roll = rand.next();
    if (roll < rate) return;
    out.push(roll < rate * 2 ? `${who} edit ${i}` : l);
    if (rand.bool(rate)) for (let k = rand.int(3); k >= 0; k--) out.push(`${who} add ${i}.${k}`);
  });
  return out;
}

function sample(seed: number) {
  const rand = rng(seed);
  const base = Array.from({ length: 3 + rand.int(30) }, (_, i) => `l${i}`);
  const rate = 0.04 + rand.next() * 0.12;
  return { base, yours: mutate(rand, base, 'Y', rate), theirs: mutate(rand, base, 'T', rate) };
}

/** Fails with the smallest failing sample, which is far easier to read than the first. */
function forAll(count: number, check: (s: ReturnType<typeof sample>) => string | null) {
  let failures = 0;
  let best: { size: number; message: string } | null = null;
  for (let seed = 1; seed <= count; seed++) {
    const s = sample(seed);
    const problem = check(s);
    if (!problem) continue;
    failures++;
    const size = s.base.length + s.yours.length + s.theirs.length;
    if (!best || size < best.size) best = { size, message: `seed ${seed}: ${problem}\nbase:   ${s.base}\nyours:  ${s.yours}\ntheirs: ${s.theirs}` };
  }
  assert.equal(failures, 0, `${failures}/${count} samples fail. Smallest, ${best?.message}`);
}

test('3-way merge fuzz: no line of either side is lost or duplicated in the panes', () => {
  forAll(4000, ({ base, yours, theirs }) => {
    const hunks = computeThreeWayHunks(text(base), text(yours), text(theirs));
    const side = (key: string) => hunks.flatMap((h: any) => h.commonLines ?? h[key]).join('\n');
    if (side('yoursLines') !== text(yours)) return 'yours pane differs from the file';
    if (side('theirsLines') !== text(theirs)) return 'theirs pane differs from the file';
    return null;
  });
});

test('3-way merge fuzz: "apply all non-conflicting" agrees with git when git merges cleanly', () => {
  const r = new Repo();
  let clean = 0;
  forAll(300, ({ base, yours, theirs }) => {
    r.write('b', text(base)).write('y', text(yours)).write('t', text(theirs));
    const git = spawnSync('git', ['merge-file', '-p', 'y', 'b', 't'], { cwd: r.dir, encoding: 'utf8' });
    if (git.status !== 0) return null;
    clean++;
    const hunks = computeThreeWayHunks(text(base), text(yours), text(theirs));
    applyAllNonConflicting(hunks);
    const got = hunks.flatMap((h: any) => h.commonLines ?? h.resultLines).join('\n');
    return got === git.stdout ? null : `got ${got.split('\n')}\ngit: ${git.stdout.split('\n')}`;
  });
  assert.ok(clean > 30, `only ${clean} clean samples`);
});

test('3-way merge: a line removed on one side next to a block changed on the other', () => {
  const hunks = computeThreeWayHunks('a\nb\nc\nd\n', 'a\nc\nd\n', 'a\nb\nC1\nC2\nd\n');
  const pane = (k: string) => hunks.flatMap((h: any) => h.commonLines ?? h[k]).join('\n');
  assert.equal(pane('yoursLines'), 'a\nc\nd\n');
  assert.equal(pane('theirsLines'), 'a\nb\nC1\nC2\nd\n');
});

test('3-way merge: text that contains conflict-marker lookalikes', () => {
  const file = 'Title\n=======\nbody\n<<<<<<< HEAD\nyours\n=======\ntheirs\n>>>>>>> x\n=======\nend';
  const hunks = parseConflictHunksFromText(file);
  assert.deepEqual(hunks.map((h: any) => h.type), ['common', 'conflict', 'common']);
  assert.deepEqual(hunks[1].yoursLines, ['yours']);
});

test('3-way merge: 20 000 line files stay under 3 seconds', () => {
  const base = Array.from({ length: 20000 }, (_, i) => `row ${i}`);
  const yours = base.map((l, i) => (i === 5 || i === 19990 ? 'Y' + l : l));
  const theirs = base.map((l, i) => (i === 10000 ? 'T' + l : l));
  const t = Date.now();
  const hunks = computeThreeWayHunks(text(base), text(yours), text(theirs));
  assert.ok(Date.now() - t < 3000);
  assert.notEqual(hunks, null, 'falls back to 2-way markers, base is lost');
});

// --- Commit graph ---

function randomDag(seed: number, n: number) {
  const rand = rng(seed);
  // Row i may only point at later rows, like `git log --date-order`
  return Array.from({ length: n }, (_, i) => {
    const parents = new Set<string>();
    const count = i === n - 1 ? 0 : rand.bool(0.03) ? 0 : rand.bool(0.25) ? 2 + rand.int(3) : 1;
    for (let k = 0; k < count; k++) parents.add(`c${i + 1 + rand.int(Math.min(8, n - 1 - i))}`);
    return { hash: `c${i}`, parents: [...parents], authorDate: '', subject: '', refs: [] };
  });
}

test('graph fuzz: every parent can be reached by following the drawn lines', () => {
  for (let seed = 1; seed <= 400; seed++) {
    const commits = randomDag(seed, 40);
    const nodes = ext.buildGraph(commits);
    const row = new Map(commits.map((c, i) => [c.hash, i]));
    commits.forEach((c, i) => c.parents.forEach(p => {
      let cols = new Set([nodes[i].column]);
      const end = row.get(p)!;
      for (let r = i; r < end; r++) {
        cols = new Set(nodes[r].lines.filter((l: any) => cols.has(l.fromColumn)).map((l: any) => l.toColumn));
      }
      assert.ok(cols.has(nodes[end].column), `seed ${seed}: no line from ${c.hash} to ${p}`);
    }));
  }
});

test('graph: 20 000 commits with 200 parallel branches in under 5 seconds', () => {
  const commits = Array.from({ length: 20000 }, (_, i) => ({ hash: `c${i}`, parents: i + 200 < 20000 ? [`c${i + 200}`] : [], authorDate: '', subject: '', refs: [] }));
  const t = Date.now();
  assert.equal(ext.buildGraph(commits).length, 20000);
  assert.ok(Date.now() - t < 5000, `${Date.now() - t} ms`);
});
