(function () {
  'use strict';

  var SIZE = 15;
  var TOTAL = 225;
  var NAME = { qin: '秦', fan: '范' };
  var cfg = window.QF_CONFIG || {};
  var qs = new URLSearchParams(location.search);
  if (qs.get('role') === 'qin' || qs.get('role') === 'fan') cfg.role = qs.get('role');
  if (qs.get('token')) cfg.token = qs.get('token');
  if (qs.get('pi')) cfg.piWs = qs.get('pi');
  if (qs.get('pih')) cfg.piHttp = qs.get('pih');
  if (qs.get('mqtt')) cfg.mqttUrl = qs.get('mqtt');
  var storedRole = null;
  try { storedRole = localStorage.getItem('qf_app_role'); } catch (e) {}
  var role = (cfg.role === 'qin' || cfg.role === 'fan') ? cfg.role : (storedRole === 'qin' || storedRole === 'fan' ? storedRole : '');
  var other = role === 'qin' ? 'fan' : 'qin';
  var TOKEN = cfg.token || '';
  var PI_HTTP = cfg.piHttp || '';
  var MQTT_BASE = 'qinfan/' + TOKEN;
  var FAST = qs.get('fast') === '1';
  var INVITE_TTL = 120000;
  var MAX_REC_SEC = 30;
  var LEVEL_NAMES = ['', '入门', '简单', '普通', '困难', '大师'];

  var view = 'main';
  var transport = null;
  var state = null;
  var piState = null;
  var piChats = [];
  var peerChats = [];
  var practice = null;
  var practiceTimer = null;
  var hover = null;
  var geo = { size: 0, pad: 0, gap: 0 };
  var bootFailed = false;
  var toastTimer = null;
  var hintTimer = null;

  var pi = { ws: null, ready: false, reconnectAttempts: 0, reconnectTimer: null };
  var peer = {
    client: null, connected: false, isHost: role === 'fan', host: null,
    lastSeen: 0, hbTimer: null, aiTimer: null,
    incomingInvite: null, outgoingInvite: null
  };

  var recording = false;
  var mediaRecorder = null;
  var recStream = null;
  var recChunks = [];
  var recStart = 0;
  var recTimer = null;

  function byId(id) { return document.getElementById(id); }

  function randId() {
    var s = '';
    for (var i = 0; i < 10; i++) s += Math.floor(Math.random() * 16).toString(16);
    return s;
  }

  function getSecret() {
    var key = 'qf_secret_' + TOKEN + '_' + role;
    try {
      var v = localStorage.getItem(key);
      if (v && v.length >= 16) return v;
    } catch (e) {}
    var bytes = new Uint8Array(16);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(bytes);
    else for (var i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
    var s = Array.prototype.map.call(bytes, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
    try { localStorage.setItem(key, s); } catch (e) {}
    return s;
  }

  function showToast(text, ms) {
    var el = byId('toast');
    if (!el) return;
    el.textContent = text || '';
    el.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.add('hidden'); }, ms || 3200);
  }

  function setHint(text) {
    var el = byId('recHint');
    if (!el) return;
    el.textContent = text || '';
    if (hintTimer) { clearTimeout(hintTimer); hintTimer = null; }
    if (text) hintTimer = setTimeout(function () { hintTimer = null; el.textContent = ''; }, 8000);
  }

  function formatTime(ts) {
    var d = new Date(ts || Date.now());
    var h = d.getHours();
    var m = d.getMinutes();
    return (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m;
  }

  function normalizeChat(msg) {
    if (msg && msg.type === 'audio' && typeof msg.src === 'string' && msg.src.charAt(0) === '/') {
      msg.src = PI_HTTP + msg.src;
    }
    return msg;
  }

  function currentChats() {
    if (transport === 'pi') return piChats;
    if (transport === 'peer') return peerChats;
    return [];
  }

  function computeProb(board, turnIdx, winnerIdx) {
    try { return window.QFEval.estimate(board, turnIdx, winnerIdx); }
    catch (e) { return { qin: 50, fan: 50 }; }
  }

  function emptyMainState() {
    return {
      board: new Array(TOTAL).fill(0), moves: [], turn: 'qin', starter: 'qin',
      status: 'playing', winner: null, winLine: null, drawOffer: null, nextStarter: 'qin',
      score: { qin: 0, fan: 0, draws: 0, games: 0 }, prob: { qin: 52, fan: 48 },
      online: { qin: false, fan: false }, aiEnabled: false, invite: null, inviteSent: null
    };
  }

  function aiEnabledForMe() {
    if (!state) return false;
    if (transport === 'peer') return !!(state.aiEnabled && state.aiEnabled[role]);
    return !!state.aiEnabled;
  }

  function canMoveNow() {
    if (view === 'practice') return !!(practice && practice.status === 'playing' && practice.turn === 'me');
    if (!state || state.status !== 'playing' || state.turn !== role) return false;
    if (transport === 'pi') return true;
    if (transport === 'peer') return peerOnline();
    return false;
  }

  function myStoneIsBlack() {
    if (view === 'practice') return true;
    return !!(state && state.starter === role);
  }

  function isConnected() {
    if (transport === 'pi') return !!(pi.ready && pi.ws && pi.ws.readyState === 1);
    if (transport === 'peer') return !!peer.connected;
    return false;
  }


  // ---------------- local Rapfi WASM engine (phone) ----------------
  var wasmQueue = [];
  var wasm = { inst: null, loading: null, pending: null, buf: '', failed: false };
  var liteInst = null;
  var fullState = { inst: null, loading: null, failed: false, progress: -1 };

  function loadWasmEngine() {
    if (wasm.inst) return Promise.resolve(wasm.inst);
    if (wasm.failed) return Promise.reject(new Error('wasm disabled'));
    if (wasm.loading) return wasm.loading;
    wasm.loading = new Promise(function (resolve, reject) {
      if (typeof window.Rapfi === 'undefined') { wasm.failed = true; reject(new Error('no rapfi wasm')); return; }
      try {
        window.Rapfi({
          locateFile: function (path) {
            if (/\.wasm$/.test(path)) return 'rapfi.wasm';
            if (/\.data$/.test(path)) return 'rapfi.data';
            return path;
          },
          onReceiveStdout: function (s) { if (FAST) console.log('[wasm-out] ' + s); onWasmStdout(s); },
          onReceiveStderr: function (s) { if (FAST) console.log('[wasm-err] ' + s); },
          onExit: function (c) {
            if (FAST) console.log('[wasm-exit] ' + c);
            if (wasm.inst === liteInst) {
              wasm.inst = null;
              wasm.loading = null;
            }
            if (wasm.pending) {
              var p = wasm.pending;
              wasm.pending = null;
              p.finish(null);
              setTimeout(wasmNext, 10);
            }
          },
          setStatus: function () {}
        }).then(function (mod) {
          liteInst = mod;
          if (wasm.inst === null) wasm.inst = mod;
          if (window.console) console.log('[wasm] engine ready');
          resolve(mod);
        }).catch(function (e) {
          wasm.loading = null;
          wasm.failed = true;
          if (window.console) console.error('[wasm] load failed: ' + (e && e.message ? e.message : e));
          reject(e);
        });
      } catch (e) {
        wasm.loading = null;
        wasm.failed = true;
        if (window.console) console.error('[wasm] init exception: ' + (e && e.message ? e.message : e));
        reject(e);
      }
    });
    return wasm.loading;
  }

  function wasmNext() {
    if (wasm.pending || !wasmQueue.length) return;
    maybeActivateFull();
    var req = wasmQueue.shift();
    if (req.done) { setTimeout(wasmNext, 10); return; }
    if (wasm.failed) { req.finish(null); setTimeout(wasmNext, 10); return; }
    if (!wasm.inst) {
      var loadWait = FAST ? 15000 : (req.timeoutTurn <= 500 ? 3200 : 4500);
      req.loadTimer = setTimeout(function () {
        if (req.done) return;
        req.finish(null);
        setTimeout(wasmNext, 10);
      }, loadWait);
    }
    loadWasmEngine().then(function (mod) {
      if (req.loadTimer) { clearTimeout(req.loadTimer); req.loadTimer = null; }
      if (req.done) return;
      if (wasm.pending) { wasmQueue.unshift(req); return; }
      wasm.pending = req;
      wasm.buf = '';
      var lines = ['START 15', 'INFO RULE 0', 'INFO TIMEOUT_TURN ' + req.timeoutTurn, 'INFO THREAD_NUM 1'];
      if (!req.moves.length) {
        lines.push('BEGIN');
      } else {
        lines.push('BOARD');
        for (var i = 0; i < req.moves.length; i++) {
          var m = req.moves[i];
          lines.push(m.c + ',' + m.r + ',' + (m.p === req.player ? 1 : 2));
        }
        lines.push('DONE');
      }
      req.timer = setTimeout(function () {
        if (FAST) console.log('[wasm] request timeout now=' + Date.now());
        if (wasm.pending === req) {
          wasm.pending = null;
          req.finish(null);
          setTimeout(wasmNext, 10);
        }
      }, req.timeoutTurn + 6000);
      var big = lines.join(String.fromCharCode(10));
      var triggers = 5;
      var fired = 0;
      (function fire() {
        if (wasm.pending !== req || req.done) return;
        try { mod.sendCommand(fired === 0 ? big : ''); } catch (e) {}
        fired++;
        if (fired < triggers) req.sendTimer = setTimeout(fire, 25);
      })();
    }).catch(function (e) {
      if (window.console) console.error('[wasm] request setup failed: ' + (e && e.message ? e.message : e));
      req.finish(null);
      setTimeout(wasmNext, 10);
    });
  }

  function handleWasmLine(line) {
    var t = String(line || '').trim();
    if (!t) return false;
    var m = t.match(/^(-?\d+)\s*,\s*(-?\d+)$/);
    if (!m) return false;
    if (FAST) console.log('[wasm] coord line ' + t + ' pending=' + (!!wasm.pending) + ' now=' + Date.now());
    var req = wasm.pending;
    if (!req || req.done) return false;
    wasm.pending = null;
    req.finish({ r: parseInt(m[2], 10), c: parseInt(m[1], 10) });
    setTimeout(wasmNext, 40);
    return true;
  }

  function onWasmStdout(s) {
    if (!wasm.pending) return;
    var lines = String(s).split(/[\r\n]+/);
    for (var i = 0; i < lines.length; i++) {
      if (handleWasmLine(lines[i])) return;
    }
  }

  function wasmBestMove(moves, player, timeoutTurn) {
    return new Promise(function (resolve) {
      var req = {
        moves: moves, player: player, timeoutTurn: timeoutTurn, done: false,
        finish: function (result) {
          if (req.done) return;
          req.done = true;
          clearTimeout(req.timer);
          clearTimeout(req.sendTimer);
          clearTimeout(req.loadTimer);
          resolve(result);
        }
      };
      wasmQueue.push(req);
      wasmNext();
    });
  }


  function updateFullButton() {
    var btn = byId('btnFullEngine');
    if (!btn) return;
    if (fullState.inst) {
      btn.textContent = '满血引擎：开';
      btn.classList.add('btn-on');
      btn.disabled = false;
    } else if (fullState.loading) {
      btn.textContent = fullState.progress >= 0 ? ('满血引擎：下载中 ' + fullState.progress + '%') : '满血引擎：下载中…';
      btn.disabled = true;
      btn.classList.remove('btn-on');
    } else if (fullState.failed) {
      btn.textContent = '满血引擎：下载失败，点击重试';
      btn.disabled = false;
      btn.classList.remove('btn-on');
    } else {
      btn.textContent = '满血引擎：未下载（点击下载）';
      btn.disabled = false;
      btn.classList.remove('btn-on');
    }
  }

  function maybeActivateFull() {
    if (fullState.inst && !wasm.pending && wasm.inst !== fullState.inst) {
      wasm.inst = fullState.inst;
      wasm.loading = null;
      wasm.failed = false;
      wasm.buf = '';
      if (window.console) console.log('[wasm] active engine = full');
    }
  }

  function loadFullEngine() {
    if (fullState.inst) { maybeActivateFull(); updateFullButton(); return Promise.resolve(fullState.inst); }
    if (fullState.loading) return fullState.loading;
    fullState.failed = false;
    fullState.progress = -1;
    updateFullButton();
    var p = fetch('rapfi-full.js', { credentials: 'same-origin' }).then(function (r) {
      if (!r.ok) throw new Error('full js ' + r.status);
      return r.text();
    }).then(function (code) {
      var factory = new Function(code + String.fromCharCode(10) + ';return Rapfi;')();
      if (typeof factory !== 'function') throw new Error('full factory missing');
      return factory({
        locateFile: function (path) {
          if (path.indexOf('.wasm') >= 0) return 'rapfi-full.wasm';
          if (path.indexOf('.data') >= 0) return 'rapfi-full.data';
          return path;
        },
        onReceiveStdout: function (s) { if (FAST) console.log('[wasm-full-out] ' + s); onWasmStdout(s); },
        onReceiveStderr: function (s) { if (FAST) console.log('[wasm-full-err] ' + s); },
        onExit: function (c) {
          if (FAST) console.log('[wasm-full-exit] ' + c);
          var wasActive = (wasm.inst === fullState.inst);
          fullState.inst = null;
          if (wasActive) {
            if (liteInst) { wasm.inst = liteInst; wasm.loading = null; wasm.buf = ''; }
            else { wasm.inst = null; wasm.loading = null; }
          }
          if (wasm.pending) {
            var rq = wasm.pending;
            wasm.pending = null;
            rq.finish(null);
            setTimeout(wasmNext, 10);
          }
          updateFullButton();
        },
        setStatus: function (s) {
          var st = String(s || '');
          var i1 = st.indexOf('(');
          var i2 = st.indexOf('/');
          var i3 = st.indexOf(')');
          if (i1 >= 0 && i2 > i1 && i3 > i2) {
            var loaded = Number(st.slice(i1 + 1, i2));
            var total = Number(st.slice(i2 + 1, i3));
            if (total > 0) {
              var pct = Math.max(0, Math.min(100, Math.round(loaded / total * 100)));
              if (pct !== fullState.progress) {
                fullState.progress = pct;
                updateFullButton();
              }
            }
          }
        }
      });
    }).then(function (mod) {
      fullState.inst = mod;
      fullState.loading = null;
      fullState.progress = 100;
      try { localStorage.setItem('qf_full_engine', '1'); } catch (e) {}
      if (window.console) console.log('[wasm] full engine ready');
      if (window.console) console.log('[wasm] 满血引擎就绪');
      showToast('满血引擎已就绪，后续走棋使用 NNUE', 3200);
      updateFullButton();
      maybeActivateFull();
      return mod;
    }).catch(function (e) {
      fullState.loading = null;
      fullState.failed = true;
      if (window.console) console.error('[wasm] 满血引擎加载失败: ' + (e && e.message ? e.message : e));
      updateFullButton();
      throw e;
    });
    fullState.loading = p;
    return p;
  }

  function movesToBoard(moves) {
    var b = new Array(TOTAL).fill(0);
    for (var i = 0; i < moves.length; i++) b[moves[i].r * SIZE + moves[i].c] = moves[i].p;
    return b;
  }

  function computeBestMoveAsync(moves, player, opts) {
    opts = opts || {};
    var timeoutTurn = opts.timeoutTurn || 1000;
    var fallbackOpts = opts.fallback || { budget: 300, maxDepth: 4 };
    function fallbackMove() {
      var board = movesToBoard(moves);
      var idx = null;
      try { idx = window.QFAI.bestMove(board, player, fallbackOpts); } catch (e) { idx = null; }
      if (idx === null || idx === undefined) return null;
      return { r: Math.floor(idx / SIZE), c: idx % SIZE };
    }
    return wasmBestMove(moves, player, timeoutTurn).then(function (mv) {
      if (mv && mv.r >= 0 && mv.r < SIZE && mv.c >= 0 && mv.c < SIZE) {
        var occupied = false;
        for (var i = 0; i < moves.length; i++) {
          if (moves[i].r === mv.r && moves[i].c === mv.c) { occupied = true; break; }
        }
        if (!occupied) return mv;
      }
      return fallbackMove();
    }).catch(function () {
      return fallbackMove();
    });
  }

  // ---------------- local AI practice ----------------

  function freshPractice(level) {
    var lvl = level || parseInt(localStorage.getItem('qf_practice_level') || '3', 10) || 3;
    if (lvl < 1 || lvl > 5) lvl = 3;
    return {
      board: new Array(TOTAL).fill(0), moves: [], turn: 'me', status: 'playing',
      winner: null, winLine: null, score: { me: 0, ai: 0, draws: 0, games: 0 }, level: lvl
    };
  }

  function loadPractice() {
    try {
      var s = JSON.parse(localStorage.getItem('qf_local_practice') || 'null');
      if (s && Array.isArray(s.board) && s.board.length === TOTAL && s.score &&
          typeof s.score.games === 'number' && typeof s.level === 'number') {
        if (s.level < 1 || s.level > 5) s.level = 3;
        return s;
      }
    } catch (e) {}
    return freshPractice();
  }

  function savePractice() {
    if (!practice) return;
    try {
      localStorage.setItem('qf_local_practice', JSON.stringify(practice));
      localStorage.setItem('qf_practice_level', String(practice.level));
    } catch (e) {}
  }

  function practiceProb() {
    var wi = practice.status === 'me_win' ? 1 : practice.status === 'ai_win' ? 2 : practice.status === 'draw' ? 3 : 0;
    return computeProb(practice.board, practice.turn === 'me' ? 1 : 2, wi);
  }

  function practiceEnd(result, line) {
    if (practice.status !== 'playing') return;
    if (result === 'draw') {
      practice.status = 'draw';
      practice.winner = null;
      practice.winLine = null;
      practice.score.draws++;
      practice.score.games++;
    } else {
      practice.status = result === 'me' ? 'me_win' : 'ai_win';
      practice.winner = result;
      practice.winLine = line || null;
      practice.score[result]++;
      practice.score.games++;
    }
  }

  function practiceCandidates(board) {
    var mark = new Uint8Array(TOTAL);
    var stones = 0;
    for (var i = 0; i < TOTAL; i++) {
      if (!board[i]) continue;
      stones++;
      var r = Math.floor(i / SIZE), c = i % SIZE;
      var r0 = Math.max(0, r - 2), r1 = Math.min(SIZE - 1, r + 2);
      var c0 = Math.max(0, c - 2), c1 = Math.min(SIZE - 1, c + 2);
      for (var rr = r0; rr <= r1; rr++) for (var cc = c0; cc <= c1; cc++) {
        var j = rr * SIZE + cc;
        if (!board[j]) mark[j] = 1;
      }
    }
    if (!stones) return [7 * SIZE + 7];
    var out = [];
    for (var k = 0; k < TOTAL; k++) if (mark[k]) out.push(k);
    return out;
  }

  function practiceDelay(level) {
    if (FAST) return 250;
    var base = [0, 220, 350, 450, 600, 800][level] || 450;
    var range = [0, 450, 700, 900, 1300, 2200][level] || 800;
    var d = base + Math.floor(Math.random() * range);
    if (level >= 4 && Math.random() < 0.15) d += 700;
    return d;
  }

  function choosePracticeMoveSync(board, level) {
    var pAI = 2;
    var pHuman = 1;
    var wm = window.QFAI.findWinningCells(board, pAI);
    if (wm.length) return wm[0];
    var blk = window.QFAI.findWinningCells(board, pHuman);
    if (blk.length) return blk[0];
    if (level >= 3) {
      var opts;
      if (level === 3) opts = { budget: 100, maxDepth: 2, vcf: false };
      else if (level === 4) opts = { budget: 350, maxDepth: 4, vcf: true };
      else opts = { budget: 1400, maxDepth: 8, vcf: true };
      var mv = window.QFAI.bestMove(board, 2, opts);
      if (mv !== null && mv !== undefined && board[mv] === 0) return mv;
    }
    var cand = practiceCandidates(board);
    if (!cand.length) return null;
    var scored = [];
    for (var i = 0; i < cand.length; i++) {
      var idx = cand[i];
      var r = Math.floor(idx / SIZE), c = idx % SIZE;
      var s = window.QFAI.pointScore(board, r, c, pAI) + window.QFAI.pointScore(board, r, c, pHuman) * (level === 1 ? 0.45 : 0.75);
      scored.push([idx, s]);
    }
    scored.sort(function (a, b) { return b[1] - a[1]; });
    if (level === 1) {
      if (Math.random() < 0.45) return cand[Math.floor(Math.random() * cand.length)];
      var top = Math.min(scored.length, 14);
      return scored[Math.floor(Math.random() * top)][0];
    }
    var top2 = Math.min(scored.length, 4);
    if (Math.random() < 0.35) return scored[Math.floor(Math.random() * top2)][0];
    return scored[0][0];
  }

  function applyPracticeMove(who, r, c) {
    if (!practice || practice.status !== 'playing' || practice.turn !== who) return;
    if (!Number.isInteger(r) || !Number.isInteger(c) || r < 0 || r >= SIZE || c < 0 || c >= SIZE) return;
    var idx = r * SIZE + c;
    if (practice.board[idx] !== 0) return;
    var val = who === 'me' ? 1 : 2;
    practice.board[idx] = val;
    practice.moves.push({ r: r, c: c, p: val });
    var line = window.QFEval.winLineAt(practice.board, idx, val);
    if (line) practiceEnd(who, line);
    else if (practice.moves.length >= TOTAL) practiceEnd('draw', null);
    else practice.turn = who === 'me' ? 'ai' : 'me';
    savePractice();
    if (view === 'practice') renderState();
    if (view === 'practice' && practice.status === 'playing' && practice.turn === 'ai') schedulePracticeAiIfNeeded();
  }

  function practiceHumanMove(r, c) {
    if (!practice || practice.status !== 'playing' || practice.turn !== 'me') return;
    applyPracticeMove('me', r, c);
  }

  function schedulePracticeAiIfNeeded() {
    if (practiceTimer || !practice || practice.status !== 'playing' || practice.turn !== 'ai') return;
    var wait = practiceDelay(practice.level);
    practiceTimer = setTimeout(function () {
      practiceTimer = null;
      if (!practice || practice.status !== 'playing' || practice.turn !== 'ai' || view !== 'practice') return;
      var lvl = practice.level;
      if (lvl >= 4) {
        var timeoutTurn = lvl === 4 ? 450 : 1500;
        var movesCopy = practice.moves.slice();
        computeBestMoveAsync(movesCopy, 2, {
          timeoutTurn: timeoutTurn,
          fallback: lvl === 4 ? { budget: 350, maxDepth: 4 } : { budget: 900, maxDepth: 6 }
        }).then(function (mv) {
          if (!practice || practice.status !== 'playing' || practice.turn !== 'ai' || view !== 'practice') return;
          if (mv && mv.r >= 0 && mv.r < SIZE && mv.c >= 0 && mv.c < SIZE && practice.board[mv.r * SIZE + mv.c] === 0) {
            applyPracticeMove('ai', mv.r, mv.c);
          } else {
            var idx2 = choosePracticeMoveSync(practice.board, lvl);
            if (idx2 !== null && idx2 !== undefined && practice.board[idx2] === 0) applyPracticeMove('ai', Math.floor(idx2 / SIZE), idx2 % SIZE);
          }
        });
      } else {
        var idx = choosePracticeMoveSync(practice.board, lvl);
        if (idx === null || idx === undefined) return;
        if (practice.board[idx] !== 0) return;
        applyPracticeMove('ai', Math.floor(idx / SIZE), idx % SIZE);
      }
    }, wait);
  }

  function practiceRestart() {
    if (!practice || practice.status === 'playing') return;
    if (practiceTimer) { clearTimeout(practiceTimer); practiceTimer = null; }
    practice.board = new Array(TOTAL).fill(0);
    practice.moves = [];
    practice.turn = 'me';
    practice.status = 'playing';
    practice.winner = null;
    practice.winLine = null;
    savePractice();
    if (view === 'practice') renderState();
  }

  function practiceResign() {
    if (!practice || practice.status !== 'playing') return;
    if (practiceTimer) { clearTimeout(practiceTimer); practiceTimer = null; }
    practiceEnd('ai', null);
    savePractice();
    if (view === 'practice') renderState();
  }

  function enterPractice() {
    if (!practice) practice = loadPractice();
    view = 'practice';
    byId('gate').classList.add('hidden');
    renderState();
    schedulePracticeAiIfNeeded();
  }

  function exitPractice() {
    if (practiceTimer) { clearTimeout(practiceTimer); practiceTimer = null; }
    view = 'main';
    renderAll();
    updateInviteModal();
  }

  // ---------------- MQTT peer transport (no Pi) ----------------

  function newHostGame(starter) {
    return {
      board: new Array(TOTAL).fill(0), moves: [], turn: starter, starter: starter,
      status: 'playing', winner: null, winLine: null, drawOffer: null
    };
  }

  function freshPeerHost() {
    return {
      game: newHostGame('qin'), nextStarter: 'qin',
      score: { qin: 0, fan: 0, draws: 0, games: 0 },
      aiEnabled: { qin: false, fan: false }, chats: []
    };
  }

  function loadPeerHost() {
    try {
      var s = JSON.parse(localStorage.getItem('qf_peer_host') || 'null');
      if (s && s.game && Array.isArray(s.game.board) && s.game.board.length === TOTAL && s.score) {
        if (!s.aiEnabled) s.aiEnabled = { qin: false, fan: false };
        if (!Array.isArray(s.chats)) s.chats = [];
        peer.host = s;
        return;
      }
    } catch (e) {}
    peer.host = freshPeerHost();
  }

  function peerSaveHost() {
    if (!peer.host) return;
    try { localStorage.setItem('qf_peer_host', JSON.stringify(peer.host)); } catch (e) {}
  }

  function peerOnline() {
    return !!(peer.connected && peer.lastSeen && (Date.now() - peer.lastSeen < 9500));
  }

  function publishEv(obj) {
    if (!peer.connected || !peer.client) return false;
    try { peer.client.publish(MQTT_BASE + '/ev', JSON.stringify(obj)); return true; }
    catch (e) { return false; }
  }

  function peerWireState() {
    var h = peer.host;
    var g = h.game;
    var wi = g.status === 'qin_win' ? 1 : g.status === 'fan_win' ? 2 : g.status === 'draw' ? 3 : 0;
    return {
      board: g.board, moves: g.moves, turn: g.turn, starter: g.starter, status: g.status,
      winner: g.winner, winLine: g.winLine, drawOffer: g.drawOffer, nextStarter: h.nextStarter,
      score: h.score, aiEnabled: { qin: !!h.aiEnabled.qin, fan: !!h.aiEnabled.fan },
      prob: computeProb(g.board, g.turn === 'qin' ? 1 : 2, wi)
    };
  }

  function decoratePeerState(w) {
    var st = w;
    st.online = { qin: false, fan: false };
    st.online[role] = true;
    st.online[other] = peerOnline();
    st.invite = null;
    st.inviteSent = null;
    if (!st.prob) {
      var wi = st.status === 'qin_win' ? 1 : st.status === 'fan_win' ? 2 : st.status === 'draw' ? 3 : 0;
      st.prob = computeProb(st.board, st.turn === 'qin' ? 1 : 2, wi);
    }
    if (!st.aiEnabled || typeof st.aiEnabled !== 'object') st.aiEnabled = { qin: false, fan: false };
    return st;
  }

  function peerSyncHost() {
    if (!peer.isHost || !peer.host) return;
    peerSaveHost();
    state = decoratePeerState(peerWireState());
    publishEv({ t: 'state', state: peerWireState() });
    if (view === 'main') renderState();
    updatePill();
    updateInviteModal();
  }

  function peerSendChats() {
    if (!peer.isHost || !peer.connected) return;
    publishEv({ t: 'chats', chats: peerChats });
  }

  function peerHostAddChat(msg) {
    if (!peer.isHost) return;
    normalizeChat(msg);
    peerChats.push(msg);
    while (peerChats.length > 100) peerChats.shift();
    var audioIdx = [];
    for (var i = 0; i < peerChats.length; i++) if (peerChats[i].type === 'audio') audioIdx.push(i);
    while (audioIdx.length > 12) {
      var rem = audioIdx.shift();
      peerChats.splice(rem, 1);
      for (var j = 0; j < audioIdx.length; j++) audioIdx[j]--;
    }
    peerSaveHost();
    publishEv({ t: 'chat', msg: msg });
    if (view === 'main') appendChat(msg);
  }

  function peerEndHost(result, line) {
    var h = peer.host, g = h.game;
    if (g.status !== 'playing') return;
    g.drawOffer = null;
    if (result === 'draw') {
      g.status = 'draw'; g.winner = null; g.winLine = null;
      h.score.draws++; h.score.games++;
      h.nextStarter = g.starter === 'qin' ? 'fan' : 'qin';
    } else {
      g.status = result === 'qin' ? 'qin_win' : 'fan_win';
      g.winner = result;
      g.winLine = line || null;
      h.score[result]++; h.score.games++;
      h.nextStarter = result === 'qin' ? 'fan' : 'qin';
    }
    peerHostAddChat({ id: randId(), type: 'system', text: result === 'draw' ? '本局和棋' : '本局' + NAME[result] + '获胜', ts: Date.now() });
  }

  function peerApplyMove(who, r, c) {
    var h = peer.host, g = h.game;
    if (!h || g.status !== 'playing' || g.turn !== who) return;
    if (!Number.isInteger(r) || !Number.isInteger(c) || r < 0 || r >= SIZE || c < 0 || c >= SIZE) return;
    var idx = r * SIZE + c;
    if (g.board[idx] !== 0) return;
    var p = who === 'qin' ? 1 : 2;
    g.board[idx] = p;
    g.moves.push({ r: r, c: c, p: p });
    g.drawOffer = null;
    var line = window.QFEval.winLineAt(g.board, idx, p);
    if (line) peerEndHost(who, line);
    else if (g.moves.length >= TOTAL) peerEndHost('draw', null);
    else g.turn = who === 'qin' ? 'fan' : 'qin';
    peerSyncHost();
    peerMaybeAiMove();
  }

  function peerHostRestart() {
    var h = peer.host;
    if (!h || h.game.status === 'playing') return;
    if (peer.aiTimer) { clearTimeout(peer.aiTimer); peer.aiTimer = null; }
    h.game = newHostGame(h.nextStarter);
    peerSyncHost();
    peerMaybeAiMove();
  }

  function peerMaybeAiMove() {
    if (!peer.isHost || !peer.host) return;
    var h = peer.host, g = h.game;
    if (g.status !== 'playing' || peer.aiTimer) return;
    var t = g.turn;
    if (!h.aiEnabled[t]) return;
    var wait = FAST ? 100 : (900 + Math.floor(Math.random() * 2400));
    if (!FAST && Math.random() < 0.2) wait += 800 + Math.floor(Math.random() * 1500);
    peer.aiTimer = setTimeout(function () {
      peer.aiTimer = null;
      var hh = peer.host, gg = hh.game;
      if (gg.status !== 'playing' || gg.turn !== t || !hh.aiEnabled[t]) return;
      var movesCopy = gg.moves.slice();
      var timeoutTurn = FAST ? 250 : 1200;
      computeBestMoveAsync(movesCopy, t === 'qin' ? 1 : 2, {
        timeoutTurn: timeoutTurn,
        fallback: FAST ? { budget: 300, maxDepth: 4 } : { budget: 900, maxDepth: 6 }
      }).then(function (mv) {
        var h2 = peer.host;
        if (!h2 || !h2.game) return;
        var g2 = h2.game;
        if (g2.status !== 'playing' || g2.turn !== t || !h2.aiEnabled[t]) return;
        if (!mv || mv.r < 0 || mv.r >= SIZE || mv.c < 0 || mv.c >= SIZE) return;
        if (g2.board[mv.r * SIZE + mv.c] !== 0) return;
        peerApplyMove(t, mv.r, mv.c);
      });
    }, wait);
  }

  function peerHandleIntent(msg) {
    if (!peer.isHost || !peer.host || !msg) return;
    var who = msg.role;
    if (who !== 'qin' && who !== 'fan') return;
    var h = peer.host, g = h.game;
    var intent = msg.intent;
    if (intent === 'move') {
      peerApplyMove(who, msg.r, msg.c);
    } else if (intent === 'restart') {
      peerHostRestart();
    } else if (intent === 'resign') {
      if (g.status === 'playing') {
        peerEndHost(who === 'qin' ? 'fan' : 'qin', null);
        peerSyncHost();
      }
    } else if (intent === 'draw_offer') {
      if (g.status === 'playing' && !g.drawOffer) {
        g.drawOffer = { by: who };
        peerSyncHost();
      }
    } else if (intent === 'draw_accept') {
      if (g.status === 'playing' && g.drawOffer && g.drawOffer.by !== who) {
        peerEndHost('draw', null);
        peerSyncHost();
      }
    } else if (intent === 'draw_decline') {
      if (g.drawOffer && g.drawOffer.by !== who) {
        g.drawOffer = null;
        peerSyncHost();
      }
    } else if (intent === 'chat') {
      var text = typeof msg.text === 'string' ? msg.text.trim().slice(0, 500) : '';
      if (text) peerHostAddChat({ id: randId(), type: 'text', role: who, text: text, ts: Date.now() });
    } else if (intent === 'audio') {
      if (typeof msg.dataUrl === 'string' && msg.dataUrl.length < 2500000) {
        peerHostAddChat({ id: randId(), type: 'audio', role: who, src: msg.dataUrl, dur: Number(msg.dur) || 0, ts: Date.now() });
      }
    } else if (intent === 'ai_toggle') {
      h.aiEnabled[who] = !!msg.on;
      if (!msg.on && peer.aiTimer && g.turn === who) {
        clearTimeout(peer.aiTimer);
        peer.aiTimer = null;
      }
      peerSyncHost();
      peerMaybeAiMove();
    } else if (intent === 'invite_accept') {
      if (g.status !== 'playing') peerHostRestart();
      else { peerSyncHost(); peerMaybeAiMove(); }
    }
  }

  function peerReceiveInvite(msg) {
    if (!msg || msg.to !== role || msg.from !== other) return;
    if (!msg.expiresAt || Date.now() >= msg.expiresAt) return;
    peer.incomingInvite = { id: msg.id, from: msg.from, expiresAt: msg.expiresAt };
    updateInviteModal();
  }

  function peerSendInvite() {
    if (!peer.connected) { showToast('未连接，无法发送邀请'); return; }
    var id = randId();
    var expiresAt = Date.now() + INVITE_TTL;
    var payload = { id: id, from: role, to: other, expiresAt: expiresAt };
    peer.outgoingInvite = payload;
    publishEv({ t: 'invite', id: id, from: role, to: other, expiresAt: expiresAt });
    try { peer.client.publish(MQTT_BASE + '/invite/' + other, JSON.stringify(payload)); } catch (e) {}
    showToast('已发出邀请，等待' + NAME[other] + '回应…');
    renderState();
    setTimeout(function () {
      if (peer.outgoingInvite && peer.outgoingInvite.id === id) {
        peer.outgoingInvite = null;
        if (view === 'main') renderState();
      }
    }, INVITE_TTL + 100);
  }

  function onPeerMessage(topic, msg) {
    if (!msg || typeof msg !== 'object') return;
    if (topic === MQTT_BASE + '/invite/' + role) {
      peerReceiveInvite(msg);
      return;
    }
    if (topic !== MQTT_BASE + '/ev') return;
    var t = msg.t;
    if (!t) return;
    if (t === 'hb' || t === 'hello') {
      if (msg.role === other) {
        peer.lastSeen = Date.now();
        if (t === 'hello') {
          if (peer.isHost) {
            peerBroadcastHostAll();
          } else {
            publishEv({ t: 'hello', role: role });
          }
        }
        updatePresence();
      }
      return;
    }
    if (t === 'state') {
      if (!peer.isHost && msg.state) {
        peer.lastSeen = Date.now();
        state = decoratePeerState(msg.state);
        if (view === 'main') renderState();
        updatePill();
        updateInviteModal();
      }
      return;
    }
    if (t === 'chats') {
      if (!peer.isHost && Array.isArray(msg.chats)) {
        peer.lastSeen = Date.now();
        peerChats = msg.chats.map(normalizeChat);
        if (view === 'main') renderChats();
      }
      return;
    }
    if (t === 'chat') {
      if (!peer.isHost && msg.msg) {
        peer.lastSeen = Date.now();
        normalizeChat(msg.msg);
        peerChats.push(msg.msg);
        if (view === 'main') appendChat(msg.msg);
      }
      return;
    }
    if (t === 'intent') {
      if (peer.isHost && msg.role === other) {
        peer.lastSeen = Date.now();
        peerHandleIntent(msg);
      }
      return;
    }
    if (t === 'invite') {
      peerReceiveInvite(msg);
      return;
    }
    if (t === 'invite_reply') {
      if (msg.to === role && msg.from === other) {
        peer.lastSeen = Date.now();
        if (peer.outgoingInvite && (!msg.id || msg.id === peer.outgoingInvite.id)) {
          peer.outgoingInvite = null;
          showToast(NAME[other] + (msg.accept ? ' 接受了邀请' : ' 忽略了邀请'));
        }
        if (msg.accept && peer.isHost) {
          if (peer.host && peer.host.game.status !== 'playing') peerHostRestart();
          else if (peer.host) { peerSyncHost(); peerMaybeAiMove(); }
        }
        if (view === 'main') renderState();
      }
      return;
    }
  }

  function peerBroadcastHostAll() {
    if (!peer.isHost || !peer.host || !peer.connected) return;
    peerSyncHost();
    peerSendChats();
  }

  function connectPeer() {
    if (peer.client) return;
    if (typeof mqtt === 'undefined') {
      bootFailed = true;
      transport = null;
      updatePill();
      return;
    }
    if (peer.isHost) loadPeerHost();
    peerChats = peer.isHost ? peer.host.chats : [];
    try {
      peer.client = mqtt.connect(cfg.mqttUrl, {
        clientId: 'qf-' + role + '-' + randId(),
        keepalive: 30,
        reconnectPeriod: 2500,
        connectTimeout: 8000,
        clean: true
      });
    } catch (e) {
      bootFailed = true;
      transport = null;
      updatePill();
      return;
    }
    peer.client.on('connect', function () {
      peer.connected = true;
      bootFailed = false;
      if (transport !== 'pi') transport = 'peer';
      try {
        peer.client.subscribe([MQTT_BASE + '/ev', MQTT_BASE + '/invite/' + role], function () {});
      } catch (e) {}
      if (peer.isHost) {
        state = decoratePeerState(peerWireState());
        peerSyncHost();
        peerSendChats();
      } else if (!state || !state.online) {
        state = decoratePeerState(emptyMainState());
      }
      publishEv({ t: 'hello', role: role });
      if (!peer.hbTimer) {
        peer.hbTimer = setInterval(function () { publishEv({ t: 'hb', role: role }); }, 3000);
      }
      byId('gate').classList.add('hidden');
      hideGateApp();
      updatePill();
      if (view === 'main') { renderState(); renderChats(); }
      updateInviteModal();
    });
    peer.client.on('message', function (topic, payload) {
      try { onPeerMessage(topic, JSON.parse(payload.toString())); } catch (e) {}
    });
    peer.client.on('close', function () {
      peer.connected = false;
      if (transport === 'peer') { updatePill(); if (view === 'main') renderState(); }
    });
    peer.client.on('error', function () {});
  }

  function startPeerMode() {
    hideGateApp();
    bootFailed = false;
    if (!state) state = decoratePeerState(emptyMainState());
    updatePill();
    if (view === 'main') { renderState(); renderChats(); }
    connectPeer();
    setTimeout(function () {
      if (!peer.connected && !transport) {
        bootFailed = true;
        updatePill();
        if (view === 'main') renderState();
      }
    }, 9000);
  }

  // ---------------- invites (shared pi / peer) ----------------

  function currentIncomingInvite() {
    if (transport === 'pi' && state && state.invite && Date.now() < state.invite.expiresAt) {
      return { id: state.invite.id, from: state.invite.from, expiresAt: state.invite.expiresAt };
    }
    if (transport === 'peer' && peer.incomingInvite && Date.now() < peer.incomingInvite.expiresAt) {
      return peer.incomingInvite;
    }
    return null;
  }

  function currentOutgoingInvite() {
    if (transport === 'pi' && state && state.inviteSent && Date.now() < state.inviteSent.expiresAt) return state.inviteSent;
    if (transport === 'peer' && peer.outgoingInvite && Date.now() < peer.outgoingInvite.expiresAt) return peer.outgoingInvite;
    return null;
  }

  function updateInviteModal() {
    var modal = byId('inviteModal');
    if (!modal) return;
    var inv = currentIncomingInvite();
    if (!inv) {
      modal.classList.add('hidden');
      if (peer.incomingInvite && Date.now() >= peer.incomingInvite.expiresAt) peer.incomingInvite = null;
      return;
    }
    modal.classList.remove('hidden');
    byId('inviteFrom').textContent = NAME[inv.from] + ' 邀请你对战！';
    var left = Math.max(0, Math.ceil((inv.expiresAt - Date.now()) / 1000));
    byId('inviteCount').textContent = '有效期剩余 ' + left + ' 秒';
  }

  function acceptInvite() {
    var inv = currentIncomingInvite();
    if (!inv) { updateInviteModal(); return; }
    if (transport === 'pi') {
      sendPi({ type: 'invite_accept' });
    } else if (transport === 'peer') {
      publishEv({ t: 'invite_reply', from: role, to: other, id: inv.id, accept: true });
      peer.incomingInvite = null;
      if (peer.isHost) {
        if (peer.host && peer.host.game.status !== 'playing') peerHostRestart();
        else if (peer.host) { peerSyncHost(); peerMaybeAiMove(); }
      }
      showToast('已接受邀请');
    } else {
      showToast('尚未连接');
    }
    try { if (window.QFNative && window.QFNative.clearInvite) window.QFNative.clearInvite(); } catch (e) {}
    if (view === 'practice') { if (practiceTimer) { clearTimeout(practiceTimer); practiceTimer = null; } view = 'main'; }
    renderAll();
    updateInviteModal();
  }

  function declineInvite() {
    var inv = currentIncomingInvite();
    if (!inv) { updateInviteModal(); return; }
    if (transport === 'pi') {
      sendPi({ type: 'invite_decline' });
    } else if (transport === 'peer') {
      publishEv({ t: 'invite_reply', from: role, to: other, id: inv.id, accept: false });
      peer.incomingInvite = null;
      updateInviteModal();
    }
    try { if (window.QFNative && window.QFNative.clearInvite) window.QFNative.clearInvite(); } catch (e) {}
  }

  // ---------------- Pi (树莓派) transport ----------------

  var lastError = '';

  function showGate(text) {
    byId('gate').classList.remove('hidden');
    byId('gateText').textContent = text || '正在连接…';
    byId('gateActions').innerHTML = '';
  }

  function hideGateApp() {
    byId('gate').classList.add('hidden');
    byId('app').classList.remove('hidden');
  }

  function sendPi(obj) {
    if (!pi.ws || pi.ws.readyState !== 1) { showToast('未连接树莓派'); return false; }
    try { pi.ws.send(JSON.stringify(obj)); return true; } catch (e) { return false; }
  }

  function onPiReady() {
    hideGateApp();
    bootFailed = false;
    transport = 'pi';
    state = piState;
    updatePill();
    if (view === 'main') { renderState(); renderChats(); }
    updateInviteModal();
  }

  function connectPi(timeoutMs) {
    return new Promise(function (resolve) {
      var done = false;
      var ws;
      try { ws = new WebSocket(cfg.piWs); } catch (e) { resolve(false); return; }
      pi.ws = ws;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        try { ws.close(); } catch (e) {}
        resolve(false);
      }, timeoutMs || 5000);
      ws.onopen = function () {
        ws.send(JSON.stringify({ type: 'join', token: TOKEN, role: role, secret: getSecret() }));
      };
      ws.onmessage = function (ev) {
        var m;
        try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (m.type === 'init') {
          if (!done) { done = true; clearTimeout(timer); resolve(true); }
          pi.ready = true;
          pi.reconnectAttempts = 0;
          piState = m.state;
          piChats = (m.chats || []).map(normalizeChat);
          onPiReady();
        } else if (m.type === 'state') {
          piState = m.state;
          if (transport === 'pi') {
            state = piState;
            updatePill();
            updateInviteModal();
            if (view === 'main') renderState();
          }
        } else if (m.type === 'chat') {
          normalizeChat(m.msg);
          piChats.push(m.msg);
          if (transport === 'pi' && view === 'main') appendChat(m.msg);
        } else if (m.type === 'error') {
          lastError = m.message || m.code || '连接失败';
          if (!done) {
            done = true;
            clearTimeout(timer);
            try { ws.close(); } catch (e) {}
            resolve(false);
          } else {
            showToast(lastError, 4000);
          }
        }
      };
      ws.onclose = function () {
        if (!done) { done = true; clearTimeout(timer); resolve(false); return; }
        if (pi.ws !== ws) return;
        if (transport === 'pi' || pi.ready) {
          pi.ready = false;
          pi.ws = null;
          transport = null;
          if (!state) state = emptyMainState();
          updatePill();
          if (view === 'main') renderState();
          schedulePiReconnect();
        }
      };
      ws.onerror = function () {};
    });
  }

  function schedulePiReconnect() {
    if (pi.reconnectTimer) return;
    pi.reconnectAttempts++;
    if (pi.reconnectAttempts > 2) {
      pi.reconnectAttempts = 0;
      startPeerMode();
      return;
    }
    pi.reconnectTimer = setTimeout(function () {
      pi.reconnectTimer = null;
      connectPi(3500).then(function (ok) {
        if (!ok) schedulePiReconnect();
      });
    }, 1200);
  }

  // ---------------- rendering ----------------

  function updatePill() {
    var el = byId('conn');
    if (!el) return;
    var txt;
    if (transport === 'pi') txt = '在线 · 树莓派';
    else if (transport === 'peer' && peer.connected) txt = peerOnline() ? '直连 · 无树莓派' : '直连 · 等待对方';
    else if (peer.connected) txt = '直连 · 等待对方';
    else if (bootFailed) txt = '离线 · 仅本地';
    else txt = '连接中…';
    el.textContent = txt;
  }

  function updatePresence() {
    if (transport !== 'peer' || !state) return;
    state.online = { qin: false, fan: false };
    state.online[role] = true;
    state.online[other] = peerOnline();
    if (view === 'main') renderState();
    updatePill();
  }

  function renderAll() {
    renderState();
    renderChats();
  }

  function setProbText(prob, leftName, rightName) {
    byId('probQin').textContent = leftName + ' ' + prob.qin + '%';
    byId('probFan').textContent = rightName + ' ' + prob.fan + '%';
    byId('probQinBar').style.width = prob.qin + '%';
    byId('probFanBar').style.width = prob.fan + '%';
  }

  function renderState() {
    if (!state && view !== 'practice') return;
    if (view === 'practice') {
      if (!practice) practice = loadPractice();
      var p = practice;
      byId('nameLeft').textContent = NAME[role];
      byId('nameRight').textContent = 'AI';
      byId('scoreText').textContent = p.score.me + ' : ' + p.score.ai;
      var qPct = p.score.games > 0 ? Math.round(p.score.me / p.score.games * 100) : 0;
      var aPct = p.score.games > 0 ? Math.round(p.score.ai / p.score.games * 100) : 0;
      byId('historyText').textContent = '练手局数 ' + p.score.games + ' · ' + NAME[role] + ' ' + p.score.me + ' 胜(' + qPct + '%) · AI ' + p.score.ai + ' 胜(' + aPct + '%) · 和 ' + p.score.draws;
      setProbText(practiceProb(), NAME[role], 'AI');
      var pst = byId('statusText');
      if (p.status === 'playing') {
        pst.textContent = p.turn === 'me' ? 'AI对练 · 轮到你落子（黑）' : 'AI对练 · AI 思考中（白）…';
      } else if (p.status === 'draw') pst.textContent = 'AI对练 · 本局和棋';
      else if (p.winner === 'me') pst.textContent = 'AI对练 · 你赢了！';
      else pst.textContent = 'AI对练 · AI 获胜';
      byId('btnDraw').classList.add('hidden');
      byId('btnResign').disabled = p.status !== 'playing';
      byId('btnRestart').classList.toggle('hidden', p.status === 'playing');
      byId('btnAi').classList.add('hidden');
      byId('btnInvite').classList.add('hidden');
      var pcBtn = byId('btnPractice');
      pcBtn.classList.remove('hidden');
      pcBtn.textContent = '退出对练';
      pcBtn.classList.add('btn-on');
      byId('diffRow').classList.remove('hidden');
      byId('diffSelect').value = String(p.level);
      byId('chatPanel').classList.add('hidden');
      byId('offerBox').classList.add('hidden');
      byId('offerBox').innerHTML = '';
      updateInviteModal();
      drawBoard();
      return;
    }

    var s = state;
    byId('nameLeft').textContent = '秦';
    byId('nameRight').textContent = '范';
    byId('scoreText').textContent = s.score.qin + ' : ' + s.score.fan;
    var qinPct = s.score.games > 0 ? Math.round(s.score.qin / s.score.games * 100) : 0;
    var fanPct = s.score.games > 0 ? Math.round(s.score.fan / s.score.games * 100) : 0;
    byId('historyText').textContent = '总对局 ' + s.score.games + ' · 秦 ' + s.score.qin + ' 胜(' + qinPct + '%) · 范 ' + s.score.fan + ' 胜(' + fanPct + '%) · 和 ' + s.score.draws;
    setProbText(s.prob || { qin: 50, fan: 50 }, '秦', '范');

    var oppOnline = !!(s.online && s.online[other]);
    var myAi = aiEnabledForMe();
    var playing = s.status === 'playing';
    var st = byId('statusText');
    if (transport === 'peer' && !peerOnline() && playing) {
      st.textContent = '对方离线 · 等待上线（可先 AI对练）';
    } else if (playing) {
      if (s.turn === role) {
        if (myAi) st.textContent = 'AI 代打思考中（' + (s.starter === role ? '黑' : '白') + '）…';
        else st.textContent = '轮到你落子（' + (s.starter === role ? '黑' : '白') + '）';
      } else {
        st.textContent = '等待' + NAME[other] + '落子（' + (s.starter === other ? '黑' : '白') + '）';
      }
      if (!oppOnline && transport === 'pi') st.textContent += ' · 对方离线';
    } else if (s.status === 'draw') st.textContent = '本局和棋';
    else if (s.winner === role) st.textContent = '你赢了！';
    else st.textContent = '对方获胜';

    byId('btnDraw').classList.remove('hidden');
    byId('btnDraw').disabled = !playing || !!s.drawOffer;
    byId('btnResign').disabled = !playing;
    byId('btnRestart').classList.toggle('hidden', playing);
    var aiBtn = byId('btnAi');
    aiBtn.classList.remove('hidden');
    aiBtn.textContent = 'AI 代打：' + (myAi ? '开' : '关');
    aiBtn.classList.toggle('btn-on', myAi);
    var invBtn = byId('btnInvite');
    invBtn.classList.remove('hidden');
    invBtn.textContent = currentOutgoingInvite() ? '已邀请 · 再邀' : '邀请对战';
    invBtn.disabled = !isConnected();
    invBtn.classList.toggle('btn-on', !!currentOutgoingInvite());
    var pcBtnMain = byId('btnPractice');
    pcBtnMain.classList.remove('hidden');
    pcBtnMain.textContent = 'AI对练';
    pcBtnMain.classList.remove('btn-on');
    byId('diffRow').classList.add('hidden');
    byId('chatPanel').classList.remove('hidden');

    var offer = byId('offerBox');
    offer.innerHTML = '';
    if (s.drawOffer && s.drawOffer.by !== role) {
      offer.classList.remove('hidden');
      var span = document.createElement('span');
      span.textContent = NAME[s.drawOffer.by] + ' 请求和棋';
      var ok = document.createElement('button');
      ok.type = 'button';
      ok.textContent = '同意';
      ok.onclick = function () { sendMainAction('draw_accept'); };
      var no = document.createElement('button');
      no.type = 'button';
      no.textContent = '拒绝';
      no.onclick = function () { sendMainAction('draw_decline'); };
      offer.appendChild(span);
      offer.appendChild(ok);
      offer.appendChild(no);
    } else if (s.drawOffer && s.drawOffer.by === role) {
      offer.classList.remove('hidden');
      var span2 = document.createElement('span');
      span2.textContent = '已请求和棋，等待对方回应…';
      offer.appendChild(span2);
    } else {
      offer.classList.add('hidden');
    }

    drawBoard();
  }

  function viewBoard() { return view === 'practice' && practice ? practice.board : (state ? state.board : []); }
  function viewMoves() { return view === 'practice' && practice ? practice.moves : (state ? state.moves : []); }
  function viewWinLine() { return view === 'practice' && practice ? practice.winLine : (state ? state.winLine : null); }

  function computeGeo() {
    var wrap = document.querySelector('.board-wrap');
    var size = wrap.clientWidth;
    if (!size) return null;
    var pad = Math.max(14, size * 0.05);
    return { size: size, pad: pad, gap: (size - 2 * pad) / (SIZE - 1) };
  }

  function drawStone(ctx, x, y, r, kind) {
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.55)';
    ctx.shadowBlur = Math.max(2, r * 0.45);
    ctx.shadowOffsetY = Math.max(1, r * 0.18);
    var gr = ctx.createRadialGradient(x - r * 0.35, y - r * 0.4, r * 0.08, x, y, r * 1.05);
    if (kind === 'black') {
      gr.addColorStop(0, '#6a6a6a');
      gr.addColorStop(0.35, '#2c2c2c');
      gr.addColorStop(0.75, '#111111');
      gr.addColorStop(1, '#030303');
    } else {
      gr.addColorStop(0, '#ffffff');
      gr.addColorStop(0.45, '#f1ecdf');
      gr.addColorStop(0.85, '#cfc5ae');
      gr.addColorStop(1, '#a99f88');
    }
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = gr;
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
    ctx.lineWidth = Math.max(1, r * 0.06);
    ctx.strokeStyle = kind === 'black' ? 'rgba(255,255,255,0.10)' : 'rgba(60,48,30,0.45)';
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(x - r * 0.32, y - r * 0.36, r * 0.22, 0, Math.PI * 2);
    ctx.fillStyle = kind === 'black' ? 'rgba(255,255,255,0.18)' : 'rgba(255,255,255,0.55)';
    ctx.fill();
    ctx.restore();
  }

  function drawBoard() {
    if (!state) return;
    var canvas = byId('board');
    var g = computeGeo();
    if (!g) return;
    geo = g;
    var dpr = window.devicePixelRatio || 1;
    var px = Math.round(g.size * dpr);
    if (canvas.width !== px || canvas.height !== px) {
      canvas.width = px;
      canvas.height = px;
    }
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, g.size, g.size);

    var bg = ctx.createLinearGradient(0, 0, g.size, g.size);
    bg.addColorStop(0, '#3b2a1c');
    bg.addColorStop(0.5, '#2b1d12');
    bg.addColorStop(1, '#1e130b');
    ctx.fillStyle = bg;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(0, 0, g.size, g.size, Math.min(12, g.size * 0.018));
    else ctx.rect(0, 0, g.size, g.size);
    ctx.fill();

    var vig = ctx.createRadialGradient(g.size * 0.5, g.size * 0.45, g.size * 0.15, g.size * 0.5, g.size * 0.5, g.size * 0.78);
    vig.addColorStop(0, 'rgba(255,220,170,0.07)');
    vig.addColorStop(0.6, 'rgba(0,0,0,0)');
    vig.addColorStop(1, 'rgba(0,0,0,0.42)');
    ctx.fillStyle = vig;
    ctx.fillRect(0, 0, g.size, g.size);

    ctx.strokeStyle = 'rgba(222,178,104,0.42)';
    ctx.lineWidth = Math.max(1, g.gap * 0.028);
    ctx.beginPath();
    for (var i = 0; i < SIZE; i++) {
      var p = g.pad + i * g.gap;
      ctx.moveTo(g.pad, p);
      ctx.lineTo(g.size - g.pad, p);
      ctx.moveTo(p, g.pad);
      ctx.lineTo(p, g.size - g.pad);
    }
    ctx.stroke();
    ctx.strokeStyle = 'rgba(236,196,124,0.72)';
    ctx.lineWidth = Math.max(1.2, g.gap * 0.045);
    ctx.strokeRect(g.pad, g.pad, g.size - 2 * g.pad, g.size - 2 * g.pad);

    var stars = [[3, 3], [3, 11], [11, 3], [11, 11], [7, 7]];
    ctx.fillStyle = 'rgba(240,200,128,0.9)';
    for (i = 0; i < stars.length; i++) {
      ctx.beginPath();
      ctx.arc(g.pad + stars[i][1] * g.gap, g.pad + stars[i][0] * g.gap, Math.max(2, g.gap * 0.085), 0, Math.PI * 2);
      ctx.fill();
    }

    var fs = Math.max(7, Math.min(11, g.gap * 0.24));
    ctx.font = fs + 'px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.fillStyle = 'rgba(222,186,126,0.55)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    var letters = 'ABCDEFGHIJKLMNO';
    for (i = 0; i < SIZE; i++) {
      ctx.fillText(letters.charAt(i), g.pad + i * g.gap, g.pad * 0.48);
      ctx.fillText(String(SIZE - i), g.pad * 0.46, g.pad + i * g.gap);
    }

    var board = viewBoard();
    var R = g.gap * 0.44;
    for (var idx = 0; idx < TOTAL; idx++) {
      var v = board[idx];
      if (!v) continue;
      var r = Math.floor(idx / SIZE);
      var c = idx % SIZE;
      drawStone(ctx, g.pad + c * g.gap, g.pad + r * g.gap, R, v === 1 ? 'black' : 'white');
    }

    if (hover && canMoveNow() && board[hover.r * SIZE + hover.c] === 0) {
      var hv = myStoneIsBlack() ? 1 : 2;
      ctx.save();
      ctx.globalAlpha = 0.32;
      drawStone(ctx, g.pad + hover.c * g.gap, g.pad + hover.r * g.gap, R, hv === 1 ? 'black' : 'white');
      ctx.restore();
    }

    var vMoves = viewMoves();
    if (vMoves && vMoves.length) {
      var lm = vMoves[vMoves.length - 1];
      var lx = g.pad + lm.c * g.gap;
      var ly = g.pad + lm.r * g.gap;
      ctx.save();
      ctx.shadowColor = 'rgba(255,80,60,0.9)';
      ctx.shadowBlur = Math.max(4, R * 0.8);
      ctx.strokeStyle = '#ff6a55';
      ctx.lineWidth = Math.max(1.5, R * 0.16);
      ctx.beginPath();
      ctx.arc(lx, ly, R * 0.42, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(lx, ly, Math.max(1.8, R * 0.13), 0, Math.PI * 2);
      ctx.fillStyle = '#ffe2b0';
      ctx.fill();
      ctx.restore();
    }

    var vLine = viewWinLine();
    if (vLine && vLine.length >= 2) {
      var a = vLine[0];
      var b = vLine[vLine.length - 1];
      var ar = Math.floor(a / SIZE), ac = a % SIZE;
      var br = Math.floor(b / SIZE), bc = b % SIZE;
      ctx.save();
      ctx.shadowColor = '#ff4b36';
      ctx.shadowBlur = Math.max(8, g.gap * 0.7);
      ctx.strokeStyle = 'rgba(255,104,80,0.95)';
      ctx.lineWidth = Math.max(2, g.gap * 0.14);
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(g.pad + ac * g.gap, g.pad + ar * g.gap);
      ctx.lineTo(g.pad + bc * g.gap, g.pad + br * g.gap);
      ctx.stroke();
      ctx.restore();
    }
  }

  function cellFromEvent(e) {
    if (!geo.gap) return null;
    var canvas = byId('board');
    var rect = canvas.getBoundingClientRect();
    var x = e.clientX - rect.left;
    var y = e.clientY - rect.top;
    var c = Math.round((x - geo.pad) / geo.gap);
    var r = Math.round((y - geo.pad) / geo.gap);
    if (r < 0 || r >= SIZE || c < 0 || c >= SIZE) return null;
    var dx = x - (geo.pad + c * geo.gap);
    var dy = y - (geo.pad + r * geo.gap);
    if (Math.sqrt(dx * dx + dy * dy) > geo.gap * 0.55) return null;
    return { r: r, c: c };
  }

  // ---------------- chat rendering ----------------

  function renderChats() {
    var list = byId('chatList');
    if (!list) return;
    list.innerHTML = '';
    var arr = currentChats();
    for (var i = 0; i < arr.length; i++) appendChat(arr[i], true);
    list.scrollTop = list.scrollHeight;
  }

  function appendChat(msg, noScroll) {
    var list = byId('chatList');
    if (!list) return;
    var row;
    if (msg.type === 'system') {
      row = document.createElement('div');
      row.className = 'chat-sys';
      row.textContent = msg.text;
    } else {
      row = document.createElement('div');
      row.className = 'chat-row ' + (msg.role === role ? 'mine' : 'theirs');
      var meta = document.createElement('div');
      meta.className = 'chat-meta';
      var nm = document.createElement('span');
      nm.textContent = NAME[msg.role] || '';
      nm.style.color = msg.role === 'qin' ? '#c94a3d' : '#2f6db5';
      var tm = document.createElement('span');
      tm.textContent = formatTime(msg.ts);
      meta.appendChild(nm);
      meta.appendChild(tm);
      row.appendChild(meta);
      if (msg.type === 'text') {
        var bubble = document.createElement('div');
        bubble.className = 'bubble';
        bubble.textContent = msg.text;
        row.appendChild(bubble);
      } else if (msg.type === 'audio') {
        var bubbleA = document.createElement('div');
        bubbleA.className = 'bubble audio-bubble';
        var au = document.createElement('audio');
        au.controls = true;
        au.preload = 'none';
        au.setAttribute('playsinline', '');
        au.src = msg.src;
        bubbleA.appendChild(au);
        if (msg.dur) {
          var d = document.createElement('span');
          d.className = 'dur';
          d.textContent = Math.round(msg.dur) + '″';
          bubbleA.appendChild(d);
        }
        row.appendChild(bubbleA);
      }
    }
    list.appendChild(row);
    while (list.children.length > 110) list.removeChild(list.firstChild);
    if (!noScroll) list.scrollTop = list.scrollHeight;
  }

  // ---------------- main actions ----------------

  function mergeInto(dst, src) {
    for (var k in src) if (Object.prototype.hasOwnProperty.call(src, k)) dst[k] = src[k];
    return dst;
  }

  function sendMainAction(intent, extra) {
    var msg = extra ? mergeInto({}, extra) : {};
    msg.intent = intent;
    msg.role = role;
    if (transport === 'pi') {
      var m = {};
      for (var k in msg) if (k !== 'intent' && k !== 'role') m[k] = msg[k];
      m.type = intent;
      return sendPi(m);
    }
    if (transport === 'peer') {
      if (peer.isHost) { peerHandleIntent(msg); return true; }
      return publishEv(mergeInto({ t: 'intent' }, msg));
    }
    showToast('尚未连接');
    return false;
  }

  function submitTextChat() {
    if (view !== 'main') return;
    var input = byId('chatInput');
    var text = input.value.trim();
    if (!text) return;
    if (transport === 'pi') {
      if (sendPi({ type: 'chat', text: text })) input.value = '';
      return;
    }
    if (transport === 'peer') {
      if (sendMainAction('chat', { text: text })) input.value = '';
      return;
    }
    showToast('尚未连接，消息未发送');
  }

  // ---------------- voice ----------------

  function pickMime() {
    if (typeof MediaRecorder === 'undefined') return '';
    var cands = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
    for (var i = 0; i < cands.length; i++) {
      if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(cands[i])) return cands[i];
    }
    return '';
  }

  function stopStream() {
    if (recStream) {
      try { recStream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
      recStream = null;
    }
  }

  function stopRec() {
    if (!recording) return;
    recording = false;
    if (recTimer) { clearInterval(recTimer); recTimer = null; }
    byId('btnMic').textContent = '🎤';
    byId('btnMic').classList.remove('recording');
    try {
      if (mediaRecorder && mediaRecorder.state !== 'inactive') mediaRecorder.stop();
      else stopStream();
    } catch (e) { stopStream(); }
    setHint('');
  }

  function submitVoice(blob, mime, dur) {
    var fr = new FileReader();
    fr.onload = function () {
      var s = String(fr.result || '');
      var comma = s.indexOf(',');
      if (comma < 0) return;
      if (transport === 'pi') {
        if (sendPi({ type: 'audio', data: s.slice(comma + 1), mime: mime, dur: dur })) setHint('语音已发送');
        else setHint('连接已断开，语音未发送');
      } else if (transport === 'peer') {
        var ok;
        if (peer.isHost) { peerHandleIntent({ role: role, intent: 'audio', dataUrl: s, dur: dur }); ok = true; }
        else ok = publishEv({ t: 'intent', role: role, intent: 'audio', dataUrl: s, dur: dur });
        setHint(ok ? '语音已发送' : '连接已断开，语音未发送');
      } else {
        setHint('尚未连接，语音未发送');
      }
    };
    fr.readAsDataURL(blob);
  }

  function startRec() {
    if (recording) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
      setHint('当前环境不支持录音');
      return;
    }
    if (!isConnected() && transport !== 'peer') {
      setHint('尚未连接，稍后再试');
      return;
    }
    navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      recStream = stream;
      recChunks = [];
      var mime = pickMime();
      try {
        mediaRecorder = mime ? new MediaRecorder(stream, { mimeType: mime, audioBitsPerSecond: 32000 }) : new MediaRecorder(stream);
      } catch (err) {
        try { mediaRecorder = new MediaRecorder(stream); } catch (e2) { stopStream(); setHint('录音初始化失败'); return; }
      }
      mediaRecorder.ondataavailable = function (ev) {
        if (ev.data && ev.data.size) recChunks.push(ev.data);
      };
      mediaRecorder.onstop = function () {
        var type = mediaRecorder.mimeType || 'audio/webm';
        var chunks = recChunks;
        recChunks = [];
        stopStream();
        if (!chunks.length) return;
        var blob = new Blob(chunks, { type: type });
        if (blob.size > 2 * 1024 * 1024) { setHint('语音太长了'); return; }
        var dur = Math.min(MAX_REC_SEC, (Date.now() - recStart) / 1000);
        submitVoice(blob, type, dur);
      };
      recStart = Date.now();
      mediaRecorder.start();
      recording = true;
      byId('btnMic').textContent = '■ 发送';
      byId('btnMic').classList.add('recording');
      setHint('录音中 0 秒，再点一次发送');
      recTimer = setInterval(function () {
        var sec = Math.floor((Date.now() - recStart) / 1000);
        setHint('录音中 ' + sec + ' 秒，再点一次发送');
        if (sec >= MAX_REC_SEC) stopRec();
      }, 250);
    }).catch(function (err) {
      var text = '无法使用麦克风';
      if (err && err.name === 'NotAllowedError') text = '你拒绝了麦克风权限，请允许后再试';
      else if (err && err.name === 'NotFoundError') text = '没有找到麦克风';
      setHint(text);
    });
  }

  // ---------------- native bridge ----------------

  window.QFOnNativeInvite = function (data) {
    if (!data || data.to !== role || !data.expiresAt || Date.now() >= data.expiresAt) return;
    if (transport !== 'pi') {
      peer.incomingInvite = { id: data.id, from: data.from, expiresAt: data.expiresAt };
      updateInviteModal();
    }
  };

  // ---------------- init ----------------

  function init() {
    byId('btnPractice').onclick = function () {
      if (view === 'practice') exitPractice();
      else enterPractice();
    };
    byId('btnInvite').onclick = function () {
      if (view !== 'main') return;
      if (transport === 'pi') sendPi({ type: 'invite_send' });
      else if (transport === 'peer') peerSendInvite();
      else showToast('尚未连接');
    };
    byId('btnAi').onclick = function () {
      var on = !aiEnabledForMe();
      if (view === 'practice') return;
      if (transport === 'pi') sendPi({ type: 'ai_toggle', on: on });
      else if (transport === 'peer') sendMainAction('ai_toggle', { on: on });
      else showToast('尚未连接');
    };
    byId('btnDraw').onclick = function () {
      if (view === 'practice') return;
      sendMainAction('draw_offer');
    };
    byId('btnResign').onclick = function () {
      if (!window.confirm('确定认输吗？')) return;
      if (view === 'practice') practiceResign();
      else sendMainAction('resign');
    };
    byId('btnRestart').onclick = function () {
      if (view === 'practice') practiceRestart();
      else sendMainAction('restart');
    };
    byId('btnInviteAccept').onclick = function () { acceptInvite(); };
    byId('btnInviteDecline').onclick = function () { declineInvite(); };
    byId('diffSelect').onchange = function () {
      if (!practice) practice = loadPractice();
      practice.level = parseInt(byId('diffSelect').value, 10) || 3;
      savePractice();
      if (view === 'practice') renderState();
    };
    byId('btnMic').onclick = function () {
      if (recording) stopRec();
      else startRec();
    };
    byId('chatForm').onsubmit = function (e) {
      e.preventDefault();
      submitTextChat();
    };

    var canvas = byId('board');
    canvas.addEventListener('pointermove', function (e) {
      if (e.pointerType === 'touch') return;
      var cell = cellFromEvent(e);
      if (!cell || !canMoveNow() || viewBoard()[cell.r * SIZE + cell.c] !== 0) cell = null;
      var changed = (!cell && hover) || (cell && (!hover || cell.r !== hover.r || cell.c !== hover.c));
      hover = cell;
      if (changed) drawBoard();
    });
    canvas.addEventListener('pointerleave', function () {
      if (hover) { hover = null; drawBoard(); }
    });
    canvas.addEventListener('click', function (e) {
      var cell = cellFromEvent(e);
      if (!cell) return;
      if (view === 'practice') {
        practiceHumanMove(cell.r, cell.c);
        hover = null;
        return;
      }
      if (!canMoveNow()) return;
      if (viewBoard()[cell.r * SIZE + cell.c] !== 0) return;
      hover = null;
      sendMainAction('move', { r: cell.r, c: cell.c });
    });

    if (window.ResizeObserver) {
      new ResizeObserver(function () { drawBoard(); }).observe(document.querySelector('.board-wrap'));
    }
    window.addEventListener('resize', function () { drawBoard(); });
    window.addEventListener('orientationchange', function () { setTimeout(drawBoard, 200); });

    setInterval(updatePresence, 2000);
    setInterval(updateInviteModal, 500);
    setInterval(function () {
      if (transport === 'pi' && pi.ready && pi.ws && pi.ws.readyState === 1) {
        try { pi.ws.send('{"type":"ping"}'); } catch (e) {}
      }
    }, 25000);

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && transport === null && !pi.ready && role && TOKEN) {
        if (!peer.client) {
          connectPi(3000).then(function (ok) { if (!ok) startPeerMode(); });
        }
      }
    });

    var btnSwitch = byId('btnRoleSwitch');
    if (btnSwitch && role) {
      btnSwitch.classList.remove('hidden');
      btnSwitch.textContent = '身份：' + NAME[role] + ' · 切换';
      btnSwitch.onclick = function () {
        if (!window.confirm('切换身份需要重新进入，确定吗？')) return;
        try { localStorage.removeItem('qf_app_role'); } catch (e) {}
        location.reload();
      };
    }
    var rq = byId('roleQin'), rf = byId('roleFan');
    if (rq) rq.onclick = function () { window.QFPickRole('qin'); };
    if (rf) rf.onclick = function () { window.QFPickRole('fan'); };
    var btnFull = byId('btnFullEngine');
    if (btnFull) {
      btnFull.onclick = function () {
        if (fullState.inst || fullState.loading) return;
        loadFullEngine().catch(function () {});
      };
      updateFullButton();
    }
    boot();
  }

  window.QFPickRole = function (r) {
    if (r !== 'qin' && r !== 'fan') return;
    try { localStorage.setItem('qf_app_role', r); } catch (e) {}
    try { if (window.QFNative && window.QFNative.setRole) window.QFNative.setRole(r); } catch (e) {}
    location.reload();
  };

  function showRolePicker() {
    byId('gate').classList.add('hidden');
    byId('app').classList.add('hidden');
    var rg = byId('roleGate');
    if (rg) rg.classList.remove('hidden');
  }

  function boot() {
    if (!TOKEN) { showGate('配置缺失'); return; }
    if (!role) { showRolePicker(); return; }
    try { if (window.QFNative && window.QFNative.setRole) window.QFNative.setRole(role); } catch (e) {}
    if (qs.get('role') === 'qin' || qs.get('role') === 'fan') {
      // test / legacy URL with explicit role: keep old behavior when ?pi= is supplied
    }
    if (qs.get('pi')) {
      showGate('正在连接…');
      connectPi(4500).then(function (ok) {
        if (ok) return;
        startPeerMode();
        if (lastError) showToast(lastError, 5000);
      });
      return;
    }
    hideGateApp();
    startPeerMode();
    setTimeout(function () { try { loadWasmEngine().catch(function () {}); } catch (e) {} }, 2500);
    setTimeout(function () {
      try {
        if (!fullState.inst && !fullState.loading) loadFullEngine().catch(function () {});
      } catch (e) {}
    }, 3200);
  }

  window.QFDebugInfo = function () { return { wasmLoaded: !!wasm.inst, engine: wasm.inst && fullState.inst && wasm.inst === fullState.inst ? 'full' : (wasm.inst ? 'lite' : 'none'), fullReady: !!fullState.inst, fullProgress: fullState.progress, role: role, transport: transport, pendingWasm: !!wasm.pending, queue: wasmQueue.length }; };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
