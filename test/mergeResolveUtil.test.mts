import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseConflictHunksFromText,
  checkAutoResolveHunk,
  applyAllNonConflicting,
  computeThreeWayHunks,
  hasSimpleConflicts,
  resolveSimpleConflicts,
  areLinesEqual,
  type ConflictHunk,
} from '../src/shared/mergeResolveUtil.ts';

test('areLinesEqual correctly compares string arrays', () => {
  assert.equal(areLinesEqual(['a', 'b'], ['a', 'b']), true);
  assert.equal(areLinesEqual(['a'], ['b']), false);
  assert.equal(areLinesEqual([], []), true);
  assert.equal(areLinesEqual(undefined, undefined), true);
  assert.equal(areLinesEqual(['a'], undefined), false);
});

test('parseConflictHunksFromText parses standard conflict markers', () => {
  const content = `common top
<<<<<<< HEAD
const x = 1;
=======
const x = 2;
>>>>>>> feature
common bottom`;

  const hunks = parseConflictHunksFromText(content);
  assert.equal(hunks.length, 3);
  assert.equal(hunks[0].type, 'common');
  assert.deepEqual(hunks[0].commonLines, ['common top']);

  assert.equal(hunks[1].type, 'conflict');
  assert.deepEqual(hunks[1].yoursLines, ['const x = 1;']);
  assert.deepEqual(hunks[1].theirsLines, ['const x = 2;']);

  assert.equal(hunks[2].type, 'common');
  assert.deepEqual(hunks[2].commonLines, ['common bottom']);
});

test('parseConflictHunksFromText parses diff3 markers with base lines', () => {
  const content = `header
<<<<<<< HEAD
const foo = "yours";
||||||| base
const foo = "base";
=======
const foo = "theirs";
>>>>>>> incoming
footer`;

  const hunks = parseConflictHunksFromText(content);
  assert.equal(hunks.length, 3);
  assert.equal(hunks[1].type, 'conflict');
  assert.deepEqual(hunks[1].yoursLines, ['const foo = "yours";']);
  assert.deepEqual(hunks[1].baseLines, ['const foo = "base";']);
  assert.deepEqual(hunks[1].theirsLines, ['const foo = "theirs";']);
});

test('checkAutoResolveHunk resolves identical modifications on both sides', () => {
  const hunk: ConflictHunk = {
    id: 1,
    type: 'conflict',
    yoursLines: ['identical change'],
    theirsLines: ['identical change'],
  };

  const res = checkAutoResolveHunk(hunk);
  assert.equal(res.canResolve, true);
  assert.equal(res.side, 'yours');
  assert.deepEqual(res.lines, ['identical change']);
  assert.equal(res.reason, 'identical_modifications');
});

test('checkAutoResolveHunk resolves when only Theirs modified (Yours matches Base)', () => {
  const hunk: ConflictHunk = {
    id: 1,
    type: 'conflict',
    baseLines: ['original base line'],
    yoursLines: ['original base line'],
    theirsLines: ['updated by theirs'],
  };

  const res = checkAutoResolveHunk(hunk);
  assert.equal(res.canResolve, true);
  assert.equal(res.side, 'theirs');
  assert.deepEqual(res.lines, ['updated by theirs']);
  assert.equal(res.reason, 'yours_unmodified');
});

test('checkAutoResolveHunk resolves when only Yours modified (Theirs matches Base)', () => {
  const hunk: ConflictHunk = {
    id: 1,
    type: 'conflict',
    baseLines: ['original base line'],
    yoursLines: ['updated by yours'],
    theirsLines: ['original base line'],
  };

  const res = checkAutoResolveHunk(hunk);
  assert.equal(res.canResolve, true);
  assert.equal(res.side, 'yours');
  assert.deepEqual(res.lines, ['updated by yours']);
  assert.equal(res.reason, 'theirs_unmodified');
});

test('checkAutoResolveHunk refuses to auto-resolve true conflicting edits', () => {
  const hunk: ConflictHunk = {
    id: 1,
    type: 'conflict',
    baseLines: ['base'],
    yoursLines: ['yours branch different edit'],
    theirsLines: ['theirs branch conflicting edit'],
  };

  const res = checkAutoResolveHunk(hunk);
  assert.equal(res.canResolve, false);
});

test('applyAllNonConflicting batch-resolves non-conflicts and leaves true conflicts', () => {
  const hunks: ConflictHunk[] = [
    {
      id: 1,
      type: 'conflict',
      baseLines: ['base 1'],
      yoursLines: ['base 1'],
      theirsLines: ['theirs edit 1'],
      resolved: false,
    },
    {
      id: 2,
      type: 'conflict',
      baseLines: ['base 2'],
      yoursLines: ['conflict A'],
      theirsLines: ['conflict B'],
      resolved: false,
    },
    {
      id: 3,
      type: 'conflict',
      baseLines: ['base 3'],
      yoursLines: ['same change'],
      theirsLines: ['same change'],
      resolved: false,
    },
  ];

  const result = applyAllNonConflicting(hunks);
  assert.equal(result.resolvedCount, 2);
  assert.equal(result.remainingCount, 1);

  assert.equal(hunks[0].resolved, true);
  assert.equal(hunks[0].chosen, 'theirs');
  assert.deepEqual(hunks[0].resultLines, ['theirs edit 1']);

  assert.equal(hunks[1].resolved, false);

  assert.equal(hunks[2].resolved, true);
  assert.deepEqual(hunks[2].resultLines, ['same change']);
});

/** What the magic wand makes of a file, or null when a conflict is left. */
function wand(base: string, yours: string, theirs: string): string | null {
  const hunks = computeThreeWayHunks(base, yours, theirs);
  const offered = hasSimpleConflicts(hunks);
  const { resolvedCount, remainingCount } = resolveSimpleConflicts(hunks);
  assert.equal(offered, resolvedCount > 0);
  if (remainingCount > 0) return null;
  return hunks.flatMap(h => (h.type === 'common' ? h.commonLines! : h.resultLines!)).join('\n');
}

test('magic wand: takes the changes of one side and merges different words of a line', () => {
  assert.equal(wand('a\nb\nc\nd\ne', 'A\nb\nc\nd\ne', 'a\nb\nc\nd\nE'), 'A\nb\nc\nd\nE', 'no conflict at all');
  assert.equal(wand('"note": "not saved yet"', '"note": "not been saved yet"', '"note": "not saved yet!"'), '"note": "not been saved yet!"');
  assert.equal(wand('f(a, b);', 'g(a, b);', 'f(a, c);'), 'g(a, c);');
  assert.equal(wand('xin chào bạn nhé', 'xin chao bạn nhé', 'xin chào bạn nha'), 'xin chao bạn nha');
  assert.equal(wand('x = one two three', 'x = one  two three four', 'x = 1 two three'), 'x = 1 two three four', 'spaces alone are no conflict');
  assert.equal(wand('old name;\nlast', 'new name;\nlast', 'old name;\nmore\nlast'), 'new name;\nmore\nlast');
});

test('magic wand: leaves what needs a decision', () => {
  assert.equal(wand('"sale": "Sale (VND)"', '"sale": "Sale"', '"sale": "Sale ({currency})"'), null, 'the same place');
  assert.equal(wand('one two', 'uno two', 'one dos'), null, 'words next to each other');
  assert.equal(wand('a\ntext here\nz', 'a\nz', 'a\ntext there\nz'), null, 'deleted on one side');
  assert.equal(wand('a\nz', 'a\nx\nz', 'a\ny\nz'), null, 'the order of new lines is unknown');

  // Both added the last lines, one deleted the first; only the stray word "issue" is in all of them
  assert.equal(wand(
    '"@failed": {\n  "issue": {\n  }\n},',
    '"notSaved": "Issue not saved!",\n"exit": "Exit without saving the issue?",',
    '"@failed": {\n  "issue": {\n  }\n},\n"notSaved": "Issue not saved!",\n"exit": "Exit without saving issue?",',
  ), null);

  const hunks = computeThreeWayHunks('a\nb\nc', 'A\nb\nmine', 'a\nb\ntheirs');
  assert.deepEqual(resolveSimpleConflicts(hunks), { resolvedCount: 1, remainingCount: 1 });
  assert.equal(hasSimpleConflicts(hunks), false);
});

test('magic wand: merging words is the same from both sides, and an unchanged side changes nothing', () => {
  let seed = 3;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const words = ['a', 'b', 'foo', ' ', ' ', '  ', '(', ')', ',', '"', '\n', 'đ'];
  const edit = (list: string[]) => {
    const copy = [...list];
    for (let n = random(3); n > 0; n--) copy.splice(random(copy.length + 1), random(3), ...(random(2) ? [words[random(words.length)]] : []));
    return copy.join('');
  };
  let merged = 0;
  for (let i = 0; i < 4000; i++) {
    const list = Array.from({ length: 1 + random(14) }, () => words[random(words.length)]);
    const [base, yours, theirs] = [list.join(''), edit(list), edit(list)];
    const one = wand(base, yours, theirs);
    const other = wand(base, theirs, yours);
    const plain = (text: string | null) => text?.replace(/\s+/g, '');
    assert.equal(plain(one), plain(other), JSON.stringify([base, yours, theirs]));
    if (yours === base) assert.equal(one, theirs);
    if (one !== null && yours !== base && theirs !== base) merged++;
  }
  assert.ok(merged > 500);
});
