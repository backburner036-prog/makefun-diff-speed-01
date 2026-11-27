// Fast drop-in for makefun-diff 1.0.0: run(input) returns exactly what
// makefun-diff's diffPatch returns for { old, new }, but faster.
//
// Same rule, reimplemented without allocation in the hot loop:
//  - lines are interned to small ints (one Map for "\n"-terminated lines,
//    one for a bare last line, so "x" and "x\n" stay different ids),
//  - the common prefix/suffix are stripped on the int arrays,
//  - Myers's greedy search runs on Int32Array V-vectors (one per depth d),
//    with the same candidate validity and the same deletion tie-break as
//    makefun-diff 1.0.0, and the script is recovered by backtracking over
//    the stored V-vectors, recomputing each step's choice the same way,
//  - the patch (header, hunks, 3 lines of context, runs <= 6 kept lines
//    apart sharing a hunk, "%" after a line with no trailing newline) is
//    built exactly as the reference builds it.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/**
 * The runs of the edit script of a[px..px+N) into b[py..py+M):
 * [{ k, c }] (k = KEEP/DELETE/INSERT), in order, same runs as
 * makefun-diff 1.0.0's editRuns on the same lines.
 */
function myersRuns(a, b, px, py, N, M) {
  if (N === 0) return M === 0 ? [] : [{ k: INSERT, c: M }];
  if (M === 0) return [{ k: DELETE, c: N }];

  const maxD = N + M;
  // hist[d] is the V-vector at depth d: hist[d][k + d] is X, the old lines
  // consumed by the furthest path of d edits on diagonal k (X - Y = k),
  // or -1 when no path of d edits reaches k. X = oldPos + 1 of the
  // reference, so a path's Y is X - k.
  const hist = new Array(maxD + 1);

  // d = 0: the snake from (0, 0).
  let v = new Int32Array(1);
  let x = 0;
  while (x < N && x < M && a[px + x] === b[py + x]) x++;
  v[0] = x;
  hist[0] = v;
  if (x === N && x === M) return [{ k: KEEP, c: N }];

  let D = -1;
  let kF = 0;
  for (let d = 1; d <= maxD; d++) {
    const cur = new Int32Array(2 * d + 1);
    const prev = hist[d - 1];
    const plen = prev.length; // 2d - 1
    let done = false;
    for (let k = -d, idx = 0; k <= d; k += 2, idx += 2) {
      // Deletion candidate: from diagonal k - 1, prev index idx - 2.
      // Insertion candidate: from diagonal k + 1, prev index idx.
      // A deletion is valid when it consumes an old line (xp < N); an
      // insertion when it consumes a new line (xp - k <= M). The
      // deletion wins when its X is >= the insertion's X (tie-break).
      let xDel = -1;
      let xIns = -1;
      let delOK = false;
      let insOK = false;
      if (idx >= 2) {
        const xp = prev[idx - 2];
        if (xp !== -1 && xp < N) { delOK = true; xDel = xp + 1; }
      }
      if (idx < plen) {
        const xp = prev[idx];
        if (xp !== -1 && xp - k <= M) { insOK = true; xIns = xp; }
      }
      if (!delOK && !insOK) { cur[idx] = -1; continue; }
      let xx;
      if (delOK && (!insOK || xDel >= xIns)) xx = xDel;
      else xx = xIns;
      // The snake on diagonal k: Y = X - k, so Y < M is X < M + k.
      const lim = M + k;
      while (xx < N && xx < lim && a[px + xx] === b[py + xx - k]) xx++;
      cur[idx] = xx;
      if (xx === N && xx === lim) { D = d; kF = k; done = true; break; }
    }
    hist[d] = cur;
    if (done) break;
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Backtrack from (D, kF), recomputing each step's choice exactly as
  // the forward pass made it. rev holds [kind, count] pairs, last first.
  const rev = [];
  let k = kF;
  x = hist[D][kF + D];
  for (let d = D; d >= 1; d--) {
    const prev = hist[d - 1];
    const plen = prev.length;
    const idx = k + d; // index of (d, k) in cur; candidates at idx - 2 / idx
    let xDel = -1;
    let xIns = -1;
    let delOK = false;
    let insOK = false;
    if (idx >= 2) {
      const xp = prev[idx - 2];
      if (xp !== -1 && xp < N) { delOK = true; xDel = xp + 1; }
    }
    if (idx < plen) {
      const xp = prev[idx];
      if (xp !== -1 && xp - k <= M) { insOK = true; xIns = xp; }
    }
    let isDel;
    let xPrev;
    if (delOK && (!insOK || xDel >= xIns)) { isDel = true; xPrev = prev[idx - 2]; }
    else { isDel = false; xPrev = prev[idx]; }
    const preX = isDel ? xPrev + 1 : xPrev;
    const snake = x - preX;
    if (snake > 0) rev.push(KEEP, snake);
    rev.push(isDel ? DELETE : INSERT, 1);
    x = xPrev;
    k = isDel ? k - 1 : k + 1;
  }
  if (x > 0) rev.push(KEEP, x);

  const runs = [];
  for (let i = rev.length - 2; i >= 0; i -= 2) {
    const kind = rev[i];
    const cnt = rev[i + 1];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.k === kind) last.c += cnt;
    else runs.push({ k: kind, c: cnt });
  }
  return runs;
}

/** make.fun's own patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const old = input.old;
  const neu = input.new;

  // Tokenize + intern. A text is cut after every "\n"; a last line with
  // no "\n" is a line too. Line i of the old text has its "\n" iff
  // i < oldNL (the index of the trailing "" part, or of the bare line).
  const op = old.split('\n');
  const np = neu.split('\n');
  const oldNL = op.length - 1;
  const newNL = np.length - 1;
  const n = oldNL + (op[oldNL] !== '' ? 1 : 0);
  const m = newNL + (np[newNL] !== '' ? 1 : 0);
  const oldBare = n > 0 && oldNL === n - 1;
  const newBare = m > 0 && newNL === m - 1;

  const map = new Map();
  const bareMap = new Map();
  let next = 0;
  const a = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const s = op[i];
    if (oldBare && i === n - 1) {
      let id = bareMap.get(s);
      if (id === undefined) { id = next++; bareMap.set(s, id); }
      a[i] = id;
    } else {
      let id = map.get(s);
      if (id === undefined) { id = next++; map.set(s, id); }
      a[i] = id;
    }
  }
  const b = new Int32Array(m);
  for (let j = 0; j < m; j++) {
    const s = np[j];
    if (newBare && j === m - 1) {
      let id = bareMap.get(s);
      if (id === undefined) { id = next++; bareMap.set(s, id); }
      b[j] = id;
    } else {
      let id = map.get(s);
      if (id === undefined) { id = next++; map.set(s, id); }
      b[j] = id;
    }
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  const minNM = n < m ? n : m;
  while (prefix < minNM && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push({ k: KEEP, c: prefix });
  runs.push(...myersRuns(a, b, prefix, prefix, n - prefix - suffix, m - prefix - suffix));
  if (suffix > 0) runs.push({ k: KEEP, c: suffix });

  // The change runs: each a stretch of deletions and insertions between
  // two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.k === KEEP) {
      o += r.c;
      p += r.c;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.k === DELETE) {
      c.dels += r.c;
      o += r.c;
      deleted += r.c;
    } else {
      c.ins += r.c;
      p += r.c;
      inserted += r.c;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  // A line as the patch writes it: its op, the line, a newline, and "%"
  // on a line of its own when it had none.
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(at < oldNL ? `=${op[at]}\n` : `=${op[at]}\n%\n`);
      for (let i = 0; i < c.dels; i++) {
        const li = c.o + i;
        out.push(li < oldNL ? `-${op[li]}\n` : `-${op[li]}\n%\n`);
      }
      for (let i = 0; i < c.ins; i++) {
        const li = c.p + i;
        out.push(li < newNL ? `+${np[li]}\n` : `+${np[li]}\n%\n`);
      }
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(at < oldNL ? `=${op[at]}\n` : `=${op[at]}\n%\n`);
  }
  return out.join('');
}
