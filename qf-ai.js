(function(){
'use strict';

var ev = window.QFEval;
var SIZE = 15;
var TOTAL = SIZE * SIZE;
var DIRS = [[0, 1], [1, 0], [1, 1], [1, -1]];
var SCORES = null;
var TIMEOUT = { timeout: true };
var INF = 1e12;
var WIN = 1e9;
var IS_NODE = false;
var BUDGET_MS = IS_NODE && Number(process.env.QF_AI_BUDGET) > 0 ? Number(process.env.QF_AI_BUDGET) : 1400;
var VCF_DEPTH = 12;
var nodeCount = 0;
var deadline = 0;

function classify(s) {
  if (s.indexOf('11111') >= 0) return 10000000;
  if (s.indexOf('011110') >= 0) return 500000;
  if (/11110|01111|11011|10111|11101/.test(s)) return 20000;
  if (/011100|001110|011010|010110/.test(s)) return 5000;
  if (/11100|00111|11010|01011|10110|01101|11001|10011/.test(s)) return 800;
  if (/011000|000110|001100|010100|001010|010010/.test(s)) return 100;
  if (/11000|00011|10100|00101|10010|01001|01010|10001/.test(s)) return 10;
  return 0;
}

function buildScores() {
  var arr = new Int32Array(19683);
  for (var code = 0; code < 19683; code++) {
    var n = code;
    var s = '';
    for (var k = 0; k < 9; k++) {
      s = (n % 3) + s;
      n = Math.floor(n / 3);
    }
    arr[code] = classify(s);
  }
  return arr;
}

function pointScore(board, r, c, p) {
  if (!SCORES) SCORES = buildScores();
  var total = 0;
  for (var d = 0; d < 4; d++) {
    var dr = DIRS[d][0];
    var dc = DIRS[d][1];
    var code = 0;
    for (var k = -4; k <= 4; k++) {
      var v;
      if (k === 0) {
        v = 1;
      } else {
        var rr = r + dr * k;
        var cc = c + dc * k;
        if (rr < 0 || rr >= SIZE || cc < 0 || cc >= SIZE) {
          v = 2;
        } else {
          var b = board[rr * SIZE + cc];
          v = b === p ? 1 : (b === 0 ? 0 : 2);
        }
      }
      code = code * 3 + v;
    }
    total += SCORES[code];
  }
  return total;
}

function collectCandidates(board) {
  var mark = new Uint8Array(TOTAL);
  var stones = 0;
  for (var i = 0; i < TOTAL; i++) {
    if (!board[i]) continue;
    stones++;
    var r = Math.floor(i / SIZE);
    var c = i % SIZE;
    var r0 = Math.max(0, r - 2);
    var r1 = Math.min(SIZE - 1, r + 2);
    var c0 = Math.max(0, c - 2);
    var c1 = Math.min(SIZE - 1, c + 2);
    for (var rr = r0; rr <= r1; rr++) {
      for (var cc = c0; cc <= c1; cc++) {
        var j = rr * SIZE + cc;
        if (!board[j]) mark[j] = 1;
      }
    }
  }
  if (!stones) return [7 * SIZE + 7];
  var out = [];
  for (var k = 0; k < TOTAL; k++) if (mark[k]) out.push(k);
  return out;
}

function ordered(board, p, limit) {
  var cand = collectCandidates(board);
  var opp = 3 - p;
  var scored = [];
  for (var i = 0; i < cand.length; i++) {
    var idx = cand[i];
    var r = Math.floor(idx / SIZE);
    var c = idx % SIZE;
    var s = pointScore(board, r, c, p) + pointScore(board, r, c, opp) * 0.9;
    scored.push([idx, s]);
  }
  scored.sort(function (a, b) { return b[1] - a[1]; });
  var out = [];
  var n = Math.min(scored.length, limit || 12);
  for (var k = 0; k < n; k++) out.push(scored[k][0]);
  return out;
}

function findWinningCells(board, p) {
  var cand = collectCandidates(board);
  var out = [];
  for (var i = 0; i < cand.length; i++) {
    var idx = cand[i];
    board[idx] = p;
    var w = ev.winLineAt(board, idx, p);
    board[idx] = 0;
    if (w) out.push(idx);
  }
  return out;
}

// board[idx] must already be p; returns empty cells that would complete five for p
function winningCellsAfter(board, idx, p) {
  var r = Math.floor(idx / SIZE);
  var c = idx % SIZE;
  var res = [];
  for (var d = 0; d < 4; d++) {
    var dr = DIRS[d][0];
    var dc = DIRS[d][1];
    for (var k = -4; k <= 4; k++) {
      if (k === 0) continue;
      var rr = r + k * dr;
      var cc = c + k * dc;
      if (rr < 0 || rr >= SIZE || cc < 0 || cc >= SIZE) continue;
      var e = rr * SIZE + cc;
      if (board[e] !== 0) continue;
      var dup = false;
      for (var j = 0; j < res.length; j++) if (res[j] === e) { dup = true; break; }
      if (dup) continue;
      board[e] = p;
      var w = ev.winLineAt(board, e, p);
      board[e] = 0;
      if (w) res.push(e);
    }
  }
  return res;
}

// Victory by Continuous Fours: returns winning move index for p, or -1
function vcfSearch(board, p, depth, endTime) {
  if (depth <= 0) return -1;
  if (Date.now() > endTime) return -1;
  var opp = 3 - p;
  var cand = collectCandidates(board);
  if (!cand.length) return -1;
  var scored = [];
  for (var i = 0; i < cand.length; i++) {
    var idx0 = cand[i];
    scored.push([idx0, pointScore(board, Math.floor(idx0 / SIZE), idx0 % SIZE, p)]);
  }
  scored.sort(function (a, b) { return b[1] - a[1]; });
  var limit = Math.min(scored.length, 16);

  // 1) immediate five
  for (i = 0; i < limit; i++) {
    var idx = scored[i][0];
    board[idx] = p;
    var won = ev.winLineAt(board, idx, p);
    board[idx] = 0;
    if (won) return idx;
  }

  // 2) defender's immediate winning cell(s) at this node
  var defWins = findWinningCells(board, opp);
  if (defWins.length >= 2) return -1;

  // 3) forcing moves: create four(s), forcing defender to block
  for (i = 0; i < limit; i++) {
    idx = scored[i][0];
    if (defWins.length === 1 && idx !== defWins[0]) continue;
    board[idx] = p;
    var wk = winningCellsAfter(board, idx, p);
    if (wk.length === 0) {
      board[idx] = 0;
      continue;
    }
    var result = -1;
    if (wk.length >= 2) {
      result = idx;
    } else {
      var blockCell = wk[0];
      board[blockCell] = opp;
      var oppWin = ev.winLineAt(board, blockCell, opp);
      if (!oppWin) {
        if (vcfSearch(board, p, depth - 1, endTime) !== -1) result = idx;
      }
      board[blockCell] = 0;
    }
    board[idx] = 0;
    if (result !== -1) return result;
    if (Date.now() > endTime) return -1;
  }
  return -1;
}

function evaluate(board, p) {
  var sc = ev.windowScores(board);
  var own = p === 1 ? sc[0] : sc[1];
  var oth = p === 1 ? sc[1] : sc[0];
  return own - oth * 1.1;
}

function negamax(board, p, depth, alpha, beta) {
  nodeCount++;
  if ((nodeCount & 63) === 0 && Date.now() > deadline) throw TIMEOUT;
  if (depth <= 0) return evaluate(board, p);
  var moves = ordered(board, p, depth >= 5 ? 8 : 9);
  if (!moves.length) return 0;
  var opp = 3 - p;
  var best = -INF;
  for (var i = 0; i < moves.length; i++) {
    var idx = moves[i];
    board[idx] = p;
    var win = ev.winLineAt(board, idx, p);
    var val;
    if (win) {
      val = WIN + depth;
    } else {
      val = -negamax(board, opp, depth - 1, -beta, -alpha);
    }
    board[idx] = 0;
    if (val > best) best = val;
    if (best > alpha) alpha = best;
    if (alpha >= beta) break;
  }
  return best;
}

function rootSearch(board, p, depth, prevList) {
  var cand = ordered(board, p, 12);
  if (prevList && prevList.length) {
    var prev = [];
    var seen = {};
    for (var i = 0; i < prevList.length; i++) {
      var pi = prevList[i][0];
      seen[pi] = true;
      if (cand.indexOf(pi) >= 0) prev.push(pi);
    }
    for (var j = 0; j < cand.length; j++) {
      if (!seen[cand[j]]) prev.push(cand[j]);
    }
    cand = prev;
  }
  var opp = 3 - p;
  var alpha = -INF;
  var list = [];
  for (var k = 0; k < cand.length; k++) {
    var idx = cand[k];
    board[idx] = p;
    var val;
    if (ev.winLineAt(board, idx, p)) {
      val = WIN + depth;
    } else {
      val = -negamax(board, opp, depth - 1, -INF, -alpha);
    }
    board[idx] = 0;
    list.push([idx, val]);
    if (val > alpha) alpha = val;
  }
  list.sort(function (a, b) { return b[1] - a[1]; });
  return list;
}

function bestMove(board, p, opts) {
  board = board.slice();
  opts = opts || {};
  var budget = opts.budget || BUDGET_MS;
  var maxDepth = opts.maxDepth || 8;
  var useVcf = opts.vcf !== false;
  var hardDeadline = Date.now() + budget;
  var cand = collectCandidates(board);
  if (!cand.length) return null;
  var empty = true;
  for (var e0 = 0; e0 < TOTAL; e0++) if (board[e0]) { empty = false; break; }
  if (empty) return 7 * SIZE + 7;

  // 1) my immediate win
  for (var i = 0; i < cand.length; i++) {
    var idx = cand[i];
    board[idx] = p;
    var w = ev.winLineAt(board, idx, p);
    board[idx] = 0;
    if (w) return idx;
  }

  // 2) opponent immediate wins
  var opp = 3 - p;
  var oppWins = [];
  for (i = 0; i < cand.length; i++) {
    idx = cand[i];
    board[idx] = opp;
    var ow = ev.winLineAt(board, idx, opp);
    board[idx] = 0;
    if (ow) oppWins.push(idx);
  }
  if (oppWins.length === 1) return oppWins[0];
  if (oppWins.length > 1) {
    var pick = oppWins[0];
    var bestS = -1;
    for (i = 0; i < oppWins.length; i++) {
      var r0 = Math.floor(oppWins[i] / SIZE);
      var c0 = oppWins[i] % SIZE;
      var s0 = pointScore(board, r0, c0, p);
      if (s0 > bestS) { bestS = s0; pick = oppWins[i]; }
    }
    return pick;
  }

  // 3) own VCF forced win
  var v = -1;
  if (useVcf) {
    var vcfBudget = Math.min(650, Math.floor(budget * 0.4));
    v = vcfSearch(board, p, VCF_DEPTH, Date.now() + vcfBudget);
    if (IS_NODE && process.env.QF_AI_DEBUG) console.error('[ai] ownVCF', v === -1 ? 'none' : v, (Date.now() - (hardDeadline - budget)) + 'ms');
    if (v !== -1) return v;
  }

  // 4) iterative deepening alpha-beta
  nodeCount = 0;
  deadline = hardDeadline;
  var ranked = [];
  var best = null;
  for (var depth = 2; depth <= maxDepth; depth += 2) {
    try {
      var list = rootSearch(board, p, depth, ranked);
      if (list.length) {
        ranked = list;
        best = list[0][0];
      }
      if (IS_NODE && process.env.QF_AI_DEBUG) console.error('[ai] depth', depth, 'done', (Date.now() - (hardDeadline - budget)) + 'ms', 'nodes', nodeCount, 'val', list.length ? list[0][1] : null);
      if (list.length && list[0][1] >= WIN) break;
    } catch (e) {
      if (e !== TIMEOUT) throw e;
      break;
    }
  }
  if (best === null) {
    var mvs = ordered(board, p, 1);
    best = mvs.length ? mvs[0] : null;
  }

  // 5) avoid moves that allow opponent a VCF forced win
  if (ranked.length) {
    var checks = Math.min(ranked.length, 6);
    var oppEnd = hardDeadline + Math.min(500, Math.floor(budget * 0.3));
    for (i = 0; i < checks; i++) {
      var ci = ranked[i][0];
      if (Date.now() > oppEnd) break;
      board[ci] = p;
      var bad = false;
      var oppNow = findWinningCells(board, opp);
      if (oppNow.length > 0) {
        bad = true;
      } else {
        if (useVcf) {
          var ov = vcfSearch(board, opp, 10, Math.min(oppEnd, Date.now() + 140));
          if (ov !== -1) bad = true;
        }
      }
      board[ci] = 0;
      if (!bad) return ci;
    }
  }
  return best;
}

window.QFAI = {
  bestMove: bestMove,
  pointScore: pointScore,
  vcfSearch: vcfSearch,
  winningCellsAfter: winningCellsAfter,
  findWinningCells: findWinningCells,
  BUDGET_MS: BUDGET_MS
};

})();