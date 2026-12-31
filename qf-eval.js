(function(){
'use strict';

var SIZE = 15;
var TOTAL = SIZE * SIZE;
var WEIGHT = [0, 1, 10, 120, 2000, 200000];
var TEMPO = 30;
var SCALE = 300;
var DIRS = [[0, 1], [1, 0], [1, 1], [1, -1]];

var WINDOWS = (function () {
  var list = [];
  function idx(r, c) { return r * SIZE + c; }
  var r, c;
  for (r = 0; r < SIZE; r++) for (c = 0; c + 4 < SIZE; c++) {
    list.push([idx(r, c), idx(r, c + 1), idx(r, c + 2), idx(r, c + 3), idx(r, c + 4)]);
  }
  for (c = 0; c < SIZE; c++) for (r = 0; r + 4 < SIZE; r++) {
    list.push([idx(r, c), idx(r + 1, c), idx(r + 2, c), idx(r + 3, c), idx(r + 4, c)]);
  }
  for (r = 0; r + 4 < SIZE; r++) for (c = 0; c + 4 < SIZE; c++) {
    list.push([idx(r, c), idx(r + 1, c + 1), idx(r + 2, c + 2), idx(r + 3, c + 3), idx(r + 4, c + 4)]);
  }
  for (r = 0; r + 4 < SIZE; r++) for (c = 4; c < SIZE; c++) {
    list.push([idx(r, c), idx(r + 1, c - 1), idx(r + 2, c - 2), idx(r + 3, c - 3), idx(r + 4, c - 4)]);
  }
  return list;
})();

function winLineAt(board, start, p) {
  var r = Math.floor(start / SIZE), c = start % SIZE;
  for (var d = 0; d < DIRS.length; d++) {
    var dr = DIRS[d][0], dc = DIRS[d][1];
    var cells = [start];
    for (var s = -1; s <= 1; s += 2) {
      var rr = r + s * dr, cc = c + s * dc;
      while (rr >= 0 && rr < SIZE && cc >= 0 && cc < SIZE && board[rr * SIZE + cc] === p) {
        cells.push(rr * SIZE + cc);
        rr += s * dr;
        cc += s * dc;
      }
    }
    if (cells.length >= 5) return cells;
  }
  return null;
}

function winningMoves(board, p) {
  var res = [];
  for (var i = 0; i < TOTAL; i++) {
    if (board[i] !== 0) continue;
    board[i] = p;
    var line = winLineAt(board, i, p);
    board[i] = 0;
    if (line) res.push(i);
  }
  return res;
}

function windowScores(board) {
  var s1 = 0, s2 = 0;
  for (var w = 0; w < WINDOWS.length; w++) {
    var win = WINDOWS[w];
    var a = 0, b = 0;
    for (var k = 0; k < 5; k++) {
      var v = board[win[k]];
      if (v === 1) a++; else if (v === 2) b++;
    }
    if (b === 0 && a > 0) s1 += WEIGHT[a];
    if (a === 0 && b > 0) s2 += WEIGHT[b];
  }
  return [s1, s2];
}

function clampPct(p1) {
  var q = Math.round(p1 * 100);
  if (q < 1) q = 1;
  if (q > 99) q = 99;
  return { qin: q, fan: 100 - q };
}

// winner: 0 = none (playing), 1 = qin, 2 = fan, 3 = draw
function estimate(board, turn, winner) {
  if (winner === 1) return { qin: 100, fan: 0 };
  if (winner === 2) return { qin: 0, fan: 100 };
  if (winner === 3) return { qin: 50, fan: 50 };
  var opp = 3 - turn;
  var wmTurn = winningMoves(board, turn);
  if (wmTurn.length > 0) {
    var pr = Math.min(0.99, 0.94 + 0.02 * wmTurn.length);
    return clampPct(turn === 1 ? pr : 1 - pr);
  }
  var wmOpp = winningMoves(board, opp);
  if (wmOpp.length >= 2) {
    return clampPct(opp === 1 ? 0.98 : 0.02);
  }
  var b = board;
  var tempoFor = turn;
  if (wmOpp.length === 1) {
    b = board.slice();
    b[wmOpp[0]] = turn;
    tempoFor = opp;
  }
  var sc = windowScores(b);
  var diff = sc[0] - sc[1] + (tempoFor === 1 ? TEMPO : -TEMPO);
  var p1 = 1 / (1 + Math.exp(-diff / SCALE));
  return clampPct(p1);
}

window.QFEval = { estimate: estimate, winLineAt: winLineAt, winningMoves: winningMoves, windowScores: windowScores, SIZE: SIZE };

})();