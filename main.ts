// Zech's nonogram solver for make.fun nonogram-solver-01-run-20261202.
// Cell-based search: DP line solving (placement counting, never enumerating
// placements) iterated to a fixed point, then MRV cell branching with forward
// checking. Fully deterministic: fixed iteration orders, fixed node budgets
// scaled by puzzle area, no clock, no randomness, no environment reads.
//
// Input:  /input/<id>/puzzle.txt  ("W H", H row-clue lines, W column-clue
//          lines; an empty clue line is "0").
// Output: /output/<id>/solution.txt, H lines of exactly W chars ('#' / '.').
// Locally: MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Counts of line placements are capped: only zero vs non-zero and relative
// size matter for forced cells and MRV, so capping keeps numbers exact.
const CAP = 1e9;
const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// ---------------------------------------------------------------------------
// Line analysis: given one line's clue blocks and its known cells, count the
// placements consistent with the known cells (prefix/suffix DP over blocks),
// and for every cell how many of those placements fill it / leave it empty.
// Returns null when no placement is consistent (contradiction).
// ---------------------------------------------------------------------------
// DP scratch buffers, pooled across calls: lineInfo is called thousands of
// times per puzzle and allocating its (n+1)*(k+1) tables every time dominates
// the per-node cost. Single-threaded and non-reentrant, so one pool is safe;
// only cntFill/cntEmpty are returned, and those are fresh per call.
let poolCap = 0;
let poolF = null;
let poolG = null;
let poolPe = null;

function lineInfo(clue, known) {
  const n = known.length;
  const k = clue.length;
  const stride = k + 1;
  const at = (i, j) => i * stride + j;
  const need = (n + 1) * stride;
  if (need > poolCap) {
    poolCap = need;
    poolF = new Float64Array(need);
    poolG = new Float64Array(need);
  }
  if (poolPe === null || poolPe.length < n + 1) poolPe = new Int32Array(n + 1);
  const F = poolF;
  const G = poolG;
  const pe = poolPe;
  F.fill(0, 0, need);
  G.fill(0, 0, need);
  F[at(0, 0)] = 1;
  // Prefix sums of forced-empty cells, so a block's cells can be checked O(1).
  pe[0] = 0;
  for (let i = 0; i < n; i++) pe[i + 1] = pe[i] + (known[i] === EMPTY ? 1 : 0);
  for (let i = 1; i <= n; i++) {
    F[at(i, 0)] = known[i - 1] !== FILLED ? F[at(i - 1, 0)] : 0;
    for (let j = 1; j <= k; j++) {
      let v = 0;
      if (known[i - 1] !== FILLED) v += F[at(i - 1, j)];
      const L = clue[j - 1];
      if (i >= L) {
        const s = i - L; // block j-1 starts at s
        if (pe[i] - pe[s] === 0) {
          if (s === 0) {
            if (j === 1) v += 1;
          } else if (known[s - 1] !== FILLED) {
            v += F[at(s - 1, j - 1)];
          }
        }
      }
      F[at(i, j)] = v > CAP ? CAP : v;
    }
  }
  // G[i][j]: placements of blocks j..k-1 inside cells i..n-1.
  G[at(n, k)] = 1;
  for (let i = n - 1; i >= 0; i--) {
    G[at(i, k)] = known[i] !== FILLED ? G[at(i + 1, k)] : 0;
    for (let j = k - 1; j >= 0; j--) {
      let v = 0;
      if (known[i] !== FILLED) v += G[at(i + 1, j)];
      const L = clue[j];
      if (i + L <= n && pe[i + L] - pe[i] === 0) {
        const e = i + L; // gap cell after the block
        if (e === n) {
          if (j === k - 1) v += 1;
        } else if (known[e] !== FILLED) {
          v += G[at(e + 1, j + 1)];
        }
      }
      G[at(i, j)] = v > CAP ? CAP : v;
    }
  }
  const total = F[at(n, k)];
  if (total === 0) return null;

  const cntFill = new Float64Array(n);
  const cntEmpty = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let e = 0;
    if (known[i] !== FILLED) {
      for (let j = 0; j <= k; j++) {
        const a = F[at(i, j)];
        if (a === 0) continue;
        const b = G[at(i + 1, j)];
        if (b === 0) continue;
        e += a * b;
        if (e > CAP) e = CAP;
      }
    }
    cntEmpty[i] = e;
  }
  // Every placement that fills cell i has exactly one block covering i.
  for (let j = 0; j < k; j++) {
    const L = clue[j];
    for (let s = 0; s + L <= n; s++) {
      if (pe[s + L] - pe[s] !== 0) continue;
      let pre;
      if (s === 0) pre = j === 0 ? 1 : 0;
      else if (known[s - 1] !== FILLED) pre = F[at(s - 1, j)];
      else continue;
      if (pre === 0) continue;
      const e = s + L;
      let post;
      if (e === n) post = j === k - 1 ? 1 : 0;
      else if (known[e] !== FILLED) post = G[at(e + 1, j + 1)];
      else continue;
      if (post === 0) continue;
      const ways = pre * post > CAP ? CAP : pre * post;
      for (let t = s; t < s + L; t++) {
        const v = cntFill[t] + ways;
        cntFill[t] = v > CAP ? CAP : v;
      }
    }
  }
  return { total, cntFill, cntEmpty };
}

// ---------------------------------------------------------------------------
// One puzzle: propagation to a fixed point plus MRV cell branching.
// ---------------------------------------------------------------------------
function solvePuzzle(W, H, rowClues, colClues, nodeBudget) {
  const grid = new Int8Array(W * H); // 0 unknown, 1 filled, 2 empty
  const trail = []; // cell indices fixed since the last undo mark
  let unknownCount = W * H;
  let nodes = 0;
  let exhausted = false;

  // Scratch buffers reused by line extraction.
  const rowBuf = new Int8Array(W);
  const colBuf = new Int8Array(H);

  // Solve one line (row y < H, else column x = id - H). Applies forced cells,
  // records them on the trail, enqueues the crossing lines that changed.
  // Returns false on contradiction.
  function solveLine(id, queue, inQueue) {
    const isRow = id < H;
    const len = isRow ? W : H;
    const clue = isRow ? rowClues[id] : colClues[id - H];
    const buf = isRow ? rowBuf : colBuf;
    if (isRow) {
      for (let x = 0; x < W; x++) buf[x] = grid[id * W + x];
    } else {
      const x = id - H;
      for (let y = 0; y < H; y++) buf[y] = grid[y * W + x];
    }
    const info = lineInfo(clue, buf);
    if (info === null) return false;
    for (let i = 0; i < len; i++) {
      if (buf[i] !== UNKNOWN) continue;
      let v = 0;
      if (info.cntFill[i] === 0) v = EMPTY;
      else if (info.cntEmpty[i] === 0) v = FILLED;
      if (v === 0) continue;
      const cell = isRow ? id * W + i : i * W + (id - H);
      grid[cell] = v;
      trail.push(cell);
      unknownCount--;
      const cross = isRow ? H + i : i;
      if (!inQueue[cross]) {
        inQueue[cross] = 1;
        queue.push(cross);
      }
    }
    return true;
  }

  // Propagate the given starting lines to a fixed point. False = contradiction.
  function propagate(start) {
    const queue = start.slice();
    const inQueue = new Uint8Array(W + H);
    for (const id of queue) inQueue[id] = 1;
    for (let q = 0; q < queue.length; q++) {
      const id = queue[q];
      inQueue[id] = 0;
      if (!solveLine(id, queue, inQueue)) return false;
    }
    return true;
  }

  // Pick the unknown cell with minimum remaining values: the cell whose row
  // and column placement counts leave the fewest options (sum of the smaller
  // side of each line's split), tie-broken by how closely the two lines agree
  // on the cell, then by scan order. Two stages, to keep the per-node cost
  // low: first the most constrained line (fewest unknown cells), then full
  // row+column placement counts only for its most promising few cells.
  function pickCell() {
    // Stage 1: most constrained line, by unknown-cell count.
    let bestLine = -1;
    let bestUnk = Infinity;
    for (let y = 0; y < H; y++) {
      let u = 0;
      for (let x = 0; x < W; x++) if (grid[y * W + x] === UNKNOWN) u++;
      if (u > 0 && u < bestUnk) {
        bestUnk = u;
        bestLine = y;
      }
    }
    for (let x = 0; x < W; x++) {
      let u = 0;
      for (let y = 0; y < H; y++) if (grid[y * W + x] === UNKNOWN) u++;
      if (u > 0 && u < bestUnk) {
        bestUnk = u;
        bestLine = H + x;
      }
    }
    if (bestLine < 0) return -1;
    const isRow = bestLine < H;
    const len = isRow ? W : H;
    const clue = isRow ? rowClues[bestLine] : colClues[bestLine - H];
    const buf = isRow ? rowBuf : colBuf;
    if (isRow) {
      for (let x = 0; x < W; x++) buf[x] = grid[bestLine * W + x];
    } else {
      const x = bestLine - H;
      for (let y = 0; y < H; y++) buf[y] = grid[y * W + x];
    }
    const info = lineInfo(clue, buf);
    if (info === null) return -1;
    // Stage 2: the line's most promising few unknown cells, ranked by its own
    // placement split, then full cross-line placement counts for each.
    const cands = [];
    for (let i = 0; i < len; i++) {
      if (buf[i] !== UNKNOWN) continue;
      cands.push([Math.min(info.cntFill[i], info.cntEmpty[i]), i]);
    }
    cands.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const top = cands.slice(0, 5);
    let best = -1;
    let bestAmb = Infinity;
    let bestAgree = Infinity;
    for (const [, i] of top) {
      const cell = isRow ? bestLine * W + i : i * W + (bestLine - H);
      const y = Math.floor(cell / W);
      const x = cell % W;
      // Cross line's placement counts.
      const crossClue = isRow ? colClues[x] : rowClues[y];
      const crossBuf = isRow ? colBuf : rowBuf;
      const crossLen = isRow ? H : W;
      if (isRow) {
        for (let yy = 0; yy < H; yy++) crossBuf[yy] = grid[yy * W + x];
      } else {
        for (let xx = 0; xx < W; xx++) crossBuf[xx] = grid[y * W + xx];
      }
      const cross = lineInfo(crossClue, crossBuf.slice(0, crossLen));
      if (cross === null) continue;
      const rf = isRow ? info.cntFill[i] : cross.cntFill[y];
      const re = isRow ? info.cntEmpty[i] : cross.cntEmpty[y];
      const cf = isRow ? cross.cntFill[y] : info.cntFill[i];
      const ce = isRow ? cross.cntEmpty[y] : info.cntEmpty[y];
      const amb = Math.min(rf, re) + Math.min(cf, ce);
      const agree = Math.abs(rf / (rf + re) - cf / (cf + ce));
      if (amb < bestAmb || (amb === bestAmb && agree < bestAgree)) {
        best = cell;
        bestAmb = amb;
        bestAgree = agree;
      }
    }
    return best;
  }

  function dfs() {
    if (unknownCount === 0) return true;
    if (nodes >= nodeBudget) {
      exhausted = true;
      return false;
    }
    nodes++;
    const cell = pickCell();
    if (cell < 0) return false; // no move but cells unknown: contradiction
    const y = Math.floor(cell / W);
    const x = cell % W;
    for (const v of [FILLED, EMPTY]) {
      const mark = trail.length;
      const markUnknown = unknownCount;
      grid[cell] = v;
      trail.push(cell);
      unknownCount--;
      const ok = propagate([y, H + x]);
      if (ok && dfs()) return true;
      for (let t = trail.length - 1; t >= mark; t--) grid[trail[t]] = UNKNOWN;
      trail.length = mark;
      unknownCount = markUnknown;
      if (exhausted) return false;
    }
    return false;
  }

  const allLines = [];
  for (let id = 0; id < W + H; id++) allLines.push(id);
  const ok = propagate(allLines);
  const solved = ok && dfs();
  return { grid, solved };
}

// ---------------------------------------------------------------------------
// Driver: read every puzzle, solve smallest first, always write a valid grid.
// ---------------------------------------------------------------------------
function readPuzzle(text) {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0].split(' ').map(Number);
  const clue = (l) => (l.trim() === '0' ? [] : l.trim().split(' ').map(Number));
  return {
    width,
    height,
    rows: lines.slice(1, 1 + height).map(clue),
    cols: lines.slice(1 + height, 1 + height + width).map(clue),
  };
}

const ids = readdirSync(I).sort();
const puzzles = ids.map((id) => {
  const p = readPuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
  return { id, ...p };
});
// Smallest first: easy points bank early, hard puzzles get the remaining budget.
puzzles.sort((a, b) => a.width * a.height - b.width * b.height);

for (const p of puzzles) {
  const area = p.width * p.height;
  // Deterministic node budget scaled by work size, never by the clock.
  // Hard puzzles exhaust it without solving (i005 unsolved even at 30k
  // nodes), so it also caps wasted time: the whole set stays well inside
  // the 60s wall even on a slower server.
  const nodeBudget = 150 + Math.floor(area / 4);
  const { grid, solved } = solvePuzzle(p.width, p.height, p.rows, p.cols, nodeBudget);
  const rows = [];
  for (let y = 0; y < p.height; y++) {
    let line = '';
    for (let x = 0; x < p.width; x++) {
      line += grid[y * p.width + x] === FILLED ? '#' : '.';
    }
    rows.push(line);
  }
  mkdirSync(join(O, p.id), { recursive: true });
  writeFileSync(join(O, p.id, 'solution.txt'), rows.join('\n') + '\n');
  if (!solved) {
    // Unsolved puzzles still get a valid-format grid (unknowns as '.').
    // Nothing is printed: output must stay byte-identical across runs.
  }
}
