/*
 * game.js — CIRCUITBOSS UI. Drives the pure engine (engine.js), renders the
 * arena + circuit viewer on canvas, and routes boss decisions through the
 * TapeOut touchpoint:
 *
 *   === TapeOut touchpoint (per round) ===
 *   bits = Engine.computeStateBits(battle, move)
 *   LIVE   : ChainAPI.evalCircuit(circuitId, packBits(bits))  [eth_call]
 *   MIRROR : boss.mirror(bits) + local NAND netlist simulation (proven equal)
 *
 * The mode badge and round log always state which source decided each round.
 */
(function () {
  'use strict';

  var Engine = window.GameEngine;
  var Brains = window.BossBrains;
  var Sim = window.CircuitSim;
  var Audio = window.GameAudio;
  var CFG = window.GAME_CONFIG;

  /* ------------------------------ state ------------------------------ */
  var store = Engine.createSaveStore(window.localStorage);
  Audio.setSettings(store.data.settings);

  var navStack = ['screen-title'];
  var currentBoss = null;     // boss def of the active battle
  var battle = null;          // engine battle state
  var busy = false;           // true while a round animates
  var paused = false;
  var lastBits = null;        // bits object of the last round (for Verify)
  var lastTrace = null;       // simulator trace of the last round (viewer)
  var lastDecision = null;    // {action, source, outputInt}
  var walletAddr = null;
  var settingsReturnToBattle = false;

  function $(id) { return document.getElementById(id); }
  function bossById(id) {
    for (var i = 0; i < Brains.BOSSES.length; i++) if (Brains.BOSSES[i].id === id) return Brains.BOSSES[i];
    return null;
  }
  function liveMode() { return window.isLiveConfigured(CFG); }
  function shortAddr(a) { return a ? a.slice(0, 6) + '…' + a.slice(-4) : '—'; }
  function explorerAddr(a) { return CFG.explorerUrl + '/address/' + a; }
  function wait(ms) {
    var speed = store.data.settings.animSpeed || 1;
    return new Promise(function (res) { setTimeout(res, ms / speed); });
  }

  /* --------------------------- navigation ---------------------------- */
  function showScreen(id) {
    document.querySelectorAll('.screen').forEach(function (s) { s.classList.remove('active'); });
    $(id).classList.add('active');
    if (navStack[navStack.length - 1] !== id) navStack.push(id);
    if (id === 'screen-title') { refreshTitle(); startBgAnim(); } else { stopBgAnim(); }
    if (id === 'screen-stages') renderStages();
    if (id === 'screen-leaderboard') renderLeaderboard();
    if (id === 'screen-settings') syncSettingsUI();
    window.scrollTo(0, 0);
  }
  function goBack() {
    navStack.pop();
    var target = navStack[navStack.length - 1] || 'screen-title';
    document.querySelectorAll('.screen').forEach(function (s) { s.classList.remove('active'); });
    $(target).classList.add('active');
    if (target === 'screen-title') { refreshTitle(); startBgAnim(); } else { stopBgAnim(); }
    if (target === 'screen-stages') renderStages();
    if (target === 'screen-battle' && settingsReturnToBattle) {
      settingsReturnToBattle = false;
      $('pause-overlay').classList.remove('hidden');
      paused = true;
    }
    window.scrollTo(0, 0);
  }

  /* ------------------------------ title ------------------------------ */
  function refreshTitle() {
    var live = liveMode();
    var badge = $('mode-badge');
    badge.textContent = live
      ? 'LIVE MODE — boss brains evaluated on X Layer'
      : 'MIRROR MODE — local circuit simulation (identical logic)';
    badge.className = 'mode-badge ' + (live ? 'live' : 'mirror');
    var cleared = Object.keys(store.data.clearedStages).length;
    $('title-best').textContent = store.data.campaignScore > 0
      ? 'Campaign score: ' + store.data.campaignScore + ' · Bosses cleared: ' + cleared + ' / 5'
      : '';
    $('wallet-status').textContent = walletAddr
      ? 'Wallet: ' + shortAddr(walletAddr) + ' (X Layer)'
      : 'Wallet: not connected (not needed to play)';
    $('btn-mute').textContent = store.data.settings.muted ? '🔇' : '🔊';
  }

  /* ---------------------------- stage map ---------------------------- */
  function renderStages() {
    $('campaign-score').textContent = store.data.campaignScore;
    var grid = $('stage-grid');
    grid.innerHTML = '';
    Brains.BOSSES.forEach(function (boss) {
      var unlocked = store.isUnlocked(boss.stage);
      var cleared = !!store.data.clearedStages[boss.stage];
      var best = store.data.bestStageScores[boss.stage];
      var gates = Brains.buildNetlist(boss).gates.length;
      var card = document.createElement('div');
      card.className = 'stage-card' + (unlocked ? '' : ' locked');
      card.style.setProperty('--boss-color', boss.color);
      card.innerHTML =
        '<div class="stage-num">STAGE ' + boss.stage + ' · ' + gates + ' NAND GATES</div>' +
        (cleared ? '<div class="cleared">✓ CLEARED</div>' : '') +
        '<h3>' + boss.name + '</h3>' +
        '<div class="stage-title">' + boss.title + '</div>' +
        '<div class="stage-stats">HP ' + boss.hp + ' · ATK ' + boss.atk + ' · HEAVY ' + boss.heavy + '<br>' +
        'Reads: ' + boss.inputsUsed.join(', ') + '</div>' +
        '<div class="stage-best">' + (best ? 'Best: ' + best : (unlocked ? 'Not cleared yet' : '🔒 Locked')) + '</div>';
      if (unlocked) {
        card.addEventListener('click', function () { Audio.play('click'); startBattle(boss); });
      }
      grid.appendChild(card);
    });
  }

  /* ----------------------------- battle ------------------------------ */
  function startBattle(boss) {
    currentBoss = boss;
    battle = Engine.createBattle(boss);
    busy = false; paused = false;
    lastBits = null; lastTrace = null; lastDecision = null;
    $('screen-battle').querySelector('#pause-overlay').classList.add('hidden');
    $('battle-stage-name').textContent = 'STAGE ' + boss.stage + ' — ' + boss.name;
    $('boss-hp-name').textContent = boss.name;
    $('round-log').innerHTML = '';
    $('btn-verify').disabled = true;
    logLine('sys', 'Battle started vs ' + boss.name + ' — ' + boss.tagline);
    logLine('sys', 'Brain inputs this boss reads: ' + boss.inputsUsed.join(', ') + '. Full diagram on the right.');
    var netlist = Brains.buildNetlist(boss);
    $('viewer-gates').textContent = '· ' + netlist.gates.length + ' gates';
    // idle viewer trace (all-zero inputs) so the diagram renders pre-round
    lastTrace = Sim.evaluateWithTrace(netlist, [0, 0, 0, 0, 0, 0, 0]);
    $('bits-line').textContent = 'bits: — → — (play a move)';
    $('boss-intent').textContent = '—';
    $('intent-line').textContent = 'The circuit decides after you move.';
    $('battle-message').textContent = boss.hint;
    renderChainPanel();
    updateBars();
    updateMoveButtons();
    showScreen('screen-battle');
    startArenaLoop();
  }

  function updateBars() {
    if (!battle) return;
    $('player-hp-text').textContent = battle.playerHp + ' / ' + battle.playerMaxHp;
    $('player-hp-fill').style.width = (battle.playerHp / battle.playerMaxHp * 100) + '%';
    $('player-en-text').textContent = battle.energy + ' / ' + Engine.ENERGY_MAX;
    $('player-en-fill').style.width = (battle.energy / Engine.ENERGY_MAX * 100) + '%';
    $('boss-hp-text').textContent = battle.bossHp + ' / ' + battle.bossMaxHp;
    $('boss-hp-fill').style.width = (battle.bossHp / battle.bossMaxHp * 100) + '%';
    $('battle-round').textContent = 'ROUND ' + battle.round;
    var bm = $('battle-mode');
    var live = liveMode();
    bm.textContent = live ? 'LIVE · ON-CHAIN' : 'MIRROR';
    bm.className = 'mode-badge ' + (live ? 'live' : 'mirror');
  }

  function updateMoveButtons() {
    document.querySelectorAll('#moves .move').forEach(function (btn) {
      var mv = btn.getAttribute('data-move');
      btn.disabled = busy || paused || !battle || battle.over || !Engine.canPlay(battle, mv).ok;
    });
  }

  function logLine(cls, text) {
    var log = $('round-log');
    var div = document.createElement('div');
    div.className = 'rl-' + cls;
    div.textContent = text;
    log.appendChild(div);
    log.scrollTop = log.scrollHeight;
  }

  function bitsString(bits) {
    return Brains.INPUT_NAMES.map(function (k) { return k + (bits[k] ? '1' : '0'); }).join(' ');
  }

  /**
   * === TapeOut touchpoint ===
   * Decide the boss action for this round's bits. LIVE: real eth_call to the
   * processor's eval(). MIRROR: local mirror brain (the netlist simulator
   * trace is always computed too — it drives the Circuit Viewer and is the
   * value the Verify button checks the chain against).
   */
  function decideAction(bits) {
    var netlist = Brains.buildNetlist(currentBoss);
    var trace = Sim.evaluateWithTrace(netlist, Sim.bitsFromState(bits));
    lastTrace = trace;
    var simOutput = trace.outputs[0] | (trace.outputs[1] << 1);
    var mirrorAction = currentBoss.mirror(bits);

    if (liveMode() && window.ChainAPI) {
      var circuitId = CFG.circuitIds[currentBoss.id];
      var bitsInt = Sim.packBits(bits);
      return window.ChainAPI.evalCircuit(circuitId, bitsInt).then(function (res) {
        return { action: res.action, outputInt: res.output, source: 'LIVE on-chain eval' };
      }).catch(function (err) {
        logLine('sys', '⚠ On-chain eval failed (' + (err && err.message ? err.message.slice(0, 80) : err) + ') — mirror used for this round.');
        return { action: mirrorAction, outputInt: simOutput, source: 'MIRROR (fallback)' };
      });
    }
    return Promise.resolve({ action: mirrorAction, outputInt: simOutput, source: 'MIRROR' });
  }

  function playMove(moveId) {
    if (busy || paused || !battle || battle.over) return;
    if (!Engine.canPlay(battle, moveId).ok) return;
    busy = true;
    updateMoveButtons();
    Audio.unlock();

    var bits = Engine.computeStateBits(battle, moveId);
    lastBits = bits;
    var roundNo = battle.round;

    decideAction(bits).then(function (decision) {
      lastDecision = decision;
      var rec = Engine.playRound(battle, moveId, function () { return decision.action; });

      // --- narrate + log the round (input bits, output bits, action) ---
      var outBits = (decision.outputInt & 1) + '' + ((decision.outputInt >> 1) & 1);
      $('bits-line').textContent = 'bits: ' + bitsString(bits) + '  →  out ' + outBits + '  =  ' + rec.actionName + '  [' + decision.source + ']';
      $('boss-intent').textContent = rec.actionName;
      $('intent-line').textContent =
        'eval(' + Sim.packBits(bits) + ') → ' + rec.actionName + ' · decided by ' + decision.source;
      logLine('head', '— Round ' + roundNo + ' —');
      logLine('you', 'You: ' + moveId + (rec.playerDamageDealt ? ' → ' + rec.playerDamageDealt + ' dmg' + (rec.action === 0 ? ' (boss DEFEND halved it)' : '') : ''));
      logLine('boss', currentBoss.name + ' [' + bitsString(bits) + ' → ' + outBits + ']: ' + rec.actionName +
        (rec.bossDamageDealt ? ' → ' + rec.bossDamageDealt + ' dmg to you' + (moveId === 'GUARD' ? ' (Guard halved it)' : '') : '') +
        (rec.bossHealed ? ' → healed ' + rec.bossHealed + ' HP' : '') +
        ' · ' + decision.source);
      $('btn-verify').disabled = !(liveMode() && window.ChainAPI);

      animateRound(moveId, rec).then(function () {
        updateBars();
        busy = false;
        if (battle.over) { finishBattle(); } else {
          $('battle-message').textContent = 'Choose your move.';
          updateMoveButtons();
        }
      });
    });
  }

  function finishBattle() {
    stopArenaLoop();
    var rounds = battle.log.length;
    if (battle.result === 'victory') {
      Audio.play('victory');
      var res = store.recordVictory(battle.stage, battle.score, rounds);
      if (battle.stage < 5) Audio.play('unlock');
      $('result-title').textContent = battle.stage === 5 ? '🏆 CAMPAIGN COMPLETE!' : 'VICTORY';
      $('result-title').style.color = 'var(--green)';
      $('result-sub').textContent = 'You out-read ' + currentBoss.name + '\'s circuit in ' + rounds + ' rounds.';
      $('result-breakdown').innerHTML =
        'Stage score: <b>' + battle.score + '</b><br>' +
        'HP remaining: <b>' + battle.playerHp + '</b> · Rounds: <b>' + rounds + '</b><br>' +
        'Campaign score: <b>' + res.campaignScore + '</b>' + (res.isNewBest ? ' · <b>New personal best!</b>' : '') + '<br>' +
        (battle.stage < 5 ? 'Next boss unlocked: <b>' + Brains.BOSSES[battle.stage].name + '</b>' : 'All five circuits defeated. You read every gate.');
      $('btn-next-stage').style.display = battle.stage < 5 ? '' : 'none';
      $('btn-record').style.display = window.isHallConfigured(CFG) ? '' : 'none';
      $('record-status').textContent = window.isHallConfigured(CFG)
        ? '' : 'On-chain recording activates once the GameHall contract is deployed (see About). Your score is saved locally.';
    } else {
      Audio.play('defeat');
      $('result-title').textContent = 'DEFEAT';
      $('result-title').style.color = 'var(--red)';
      $('result-sub').textContent = currentBoss.name + ' out-read you after ' + rounds + ' rounds. Study its circuit and try again.';
      $('result-breakdown').innerHTML =
        'Boss HP remaining: <b>' + battle.bossHp + ' / ' + battle.bossMaxHp + '</b><br>' +
        'Exploit hint: ' + currentBoss.hint;
      $('btn-next-stage').style.display = 'none';
      $('btn-record').style.display = 'none';
      $('record-status').textContent = '';
    }
    showScreen('screen-result');
  }

  /* --------------------------- chain panel --------------------------- */
  function renderChainPanel() {
    var live = liveMode();
    var cid = currentBoss ? CFG.circuitIds[currentBoss.id] : '';
    var html = '';
    html += 'Mode: <b>' + (live ? 'LIVE — on-chain eval' : 'MIRROR — local simulation') + '</b><br>';
    html += 'Processor: ' + (CFG.processorAddress
      ? '<a href="' + explorerAddr(CFG.processorAddress) + '" target="_blank" rel="noopener">' + shortAddr(CFG.processorAddress) + '</a>'
      : '<b>not configured yet</b>') + '<br>';
    html += 'Circuit (' + (currentBoss ? currentBoss.name : '—') + '): <b>' + (cid !== '' && cid !== undefined && cid !== null && cid !== '' ? cid : '—') + '</b><br>';
    html += 'GameHall: ' + (CFG.gameHallAddress
      ? '<a href="' + explorerAddr(CFG.gameHallAddress) + '" target="_blank" rel="noopener">' + shortAddr(CFG.gameHallAddress) + '</a>'
      : '<b>not deployed yet</b>') + '<br>';
    html += 'Chain: <b>' + CFG.chainName + ' (' + CFG.chainId + ')</b>';
    if (!live) html += '<br>Fill game/js/config.js after tape-out to go LIVE.';
    $('chain-panel').innerHTML = html;
  }

  /* ----------------------------- verify ------------------------------ */
  $('btn-verify').addEventListener('click', function () {
    if (!lastBits || !window.ChainAPI) return;
    var circuitId = CFG.circuitIds[currentBoss.id];
    var bitsInt = Sim.packBits(lastBits);
    var mirrorOut = lastDecision ? lastDecision.outputInt : null;
    $('btn-verify').disabled = true;
    $('btn-verify').textContent = 'VERIFYING…';
    window.ChainAPI.verifyOnChain(circuitId, bitsInt, mirrorOut).then(function (ok) {
      logLine('sys', ok
        ? '✓ VERIFIED on-chain: the real circuit agrees with the local result for bits ' + bitsString(lastBits) + '.'
        : '✗ MISMATCH: on-chain circuit disagrees with the local mirror for bits ' + bitsString(lastBits) + '!');
      $('battle-message').textContent = ok ? '✓ On-chain verification passed.' : '✗ Verification mismatch — see log.';
    }).catch(function (err) {
      logLine('sys', '⚠ Verify failed: ' + (err && err.message ? err.message.slice(0, 90) : err));
    }).finally(function () {
      $('btn-verify').disabled = false;
      $('btn-verify').textContent = 'VERIFY LAST ROUND ON-CHAIN';
    });
  });

  /* ---------------------------- wallet ------------------------------- */
  function connectWallet() {
    if (!window.ChainAPI) {
      $('wallet-status').textContent = 'On-chain library still loading or blocked — try again in a moment.';
      return Promise.resolve(null);
    }
    return window.ChainAPI.connectWallet().then(function (addr) {
      walletAddr = addr;
      Audio.play('unlock');
      refreshTitle();
      return addr;
    }).catch(function (err) {
      $('wallet-status').textContent = 'Wallet: ' + (err && err.message ? err.message.slice(0, 90) : 'connection rejected');
      return null;
    });
  }
  $('btn-connect').addEventListener('click', function () { Audio.unlock(); connectWallet(); });

  /* ------------------------- record on-chain ------------------------- */
  $('btn-record').addEventListener('click', function () {
    if (!window.ChainAPI) { $('record-status').textContent = 'On-chain library unavailable.'; return; }
    var rounds = battle.log.length;
    var campaign = store.data.campaignScore;
    $('record-status').textContent = 'Waiting for wallet…';
    var ready = walletAddr ? Promise.resolve(walletAddr) : connectWallet();
    ready.then(function (addr) {
      if (!addr) { $('record-status').textContent = 'Wallet not connected — victory not recorded on-chain.'; return null; }
      $('record-status').textContent = 'Submitting to GameHall…';
      return window.ChainAPI.submitVictory(battle.stage, campaign, rounds);
    }).then(function (hash) {
      if (!hash) return;
      $('record-status').innerHTML = '✓ Recorded on-chain. Tx: <a href="' + CFG.explorerUrl + '/tx/' + hash + '" target="_blank" rel="noopener" style="color:var(--cyan)">' + hash.slice(0, 14) + '…</a>';
      Audio.play('unlock');
    }).catch(function (err) {
      $('record-status').textContent = 'Recording failed: ' + (err && err.message ? err.message.slice(0, 110) : err);
    });
  });

  /* --------------------------- leaderboard --------------------------- */
  function renderLeaderboard() {
    var body = $('lb-body');
    body.innerHTML = '';
    if (window.isHallConfigured(CFG) && window.ChainAPI) {
      $('lb-source').textContent = 'Source: GameHall contract on X Layer (' + shortAddr(CFG.gameHallAddress) + ') — live on-chain data.';
      window.ChainAPI.readLeaderboard().then(function (rows) {
        if (!rows.length) { body.innerHTML = '<tr><td colspan="6">No victories recorded yet — be the first.</td></tr>'; return; }
        rows.forEach(function (r, i) {
          var tr = document.createElement('tr');
          tr.innerHTML = '<td>' + (i + 1) + '</td><td>' + shortAddr(r.player) + '</td><td>' + r.score +
            '</td><td>' + r.bossesDefeated + ' / 5</td><td>' + r.rounds + '</td><td>' +
            new Date(r.timestamp * 1000).toLocaleDateString() + '</td>';
          body.appendChild(tr);
        });
      }).catch(function () {
        body.innerHTML = '<tr><td colspan="6">Could not load the on-chain leaderboard (network error). Local results below.</td></tr>';
        renderLocalLeaderboard(body);
      });
    } else {
      $('lb-source').textContent = 'On-chain leaderboard activates once GameHall is deployed and set in game/js/config.js. Showing your local results:';
      renderLocalLeaderboard(body);
    }
  }
  function renderLocalLeaderboard(body) {
    var rows = store.data.localLeaderboard;
    if (!rows.length) { body.innerHTML = '<tr><td colspan="6">No victories yet — clear a boss first.</td></tr>'; return; }
    rows.forEach(function (r, i) {
      var tr = document.createElement('tr');
      tr.innerHTML = '<td>' + (i + 1) + '</td><td>YOU (local)</td><td>' + r.score + '</td><td>' +
        r.bosses + ' / 5</td><td>' + r.rounds + '</td><td>' + new Date(r.date).toLocaleDateString() + '</td>';
      body.appendChild(tr);
    });
  }
  $('btn-lb-refresh').addEventListener('click', function () { Audio.play('click'); renderLeaderboard(); });

  /* ---------------------------- settings ----------------------------- */
  function syncSettingsUI() {
    var s = store.data.settings;
    $('set-volume').value = s.volume;
    $('set-music-volume').value = s.musicVolume;
    $('set-muted').checked = !!s.muted;
    $('set-anim-speed').value = String(s.animSpeed || 1);
  }
  function bindSettings() {
    function apply() {
      var patch = {
        volume: parseFloat($('set-volume').value),
        musicVolume: parseFloat($('set-music-volume').value),
        muted: $('set-muted').checked,
        animSpeed: parseFloat($('set-anim-speed').value)
      };
      store.updateSettings(patch);
      Audio.setSettings(store.data.settings);
      refreshTitle();
    }
    ['set-volume', 'set-music-volume', 'set-muted', 'set-anim-speed'].forEach(function (id) {
      $(id).addEventListener('input', apply);
      $(id).addEventListener('change', apply);
    });
  }

  /* ------------------------- global wiring --------------------------- */
  function wire() {
    $('btn-play').addEventListener('click', function () { Audio.unlock(); Audio.play('click'); Audio.startMusic(); showScreen('screen-stages'); });
    $('btn-howto').addEventListener('click', function () { Audio.play('click'); showScreen('screen-howto'); });
    $('btn-leaderboard').addEventListener('click', function () { Audio.play('click'); showScreen('screen-leaderboard'); });
    $('btn-about').addEventListener('click', function () { Audio.play('click'); showScreen('screen-about'); });
    $('btn-settings').addEventListener('click', function () { Audio.play('click'); showScreen('screen-settings'); });
    document.querySelectorAll('[data-back]').forEach(function (b) {
      b.addEventListener('click', function () { Audio.play('click'); goBack(); });
    });
    $('btn-reset-progress').addEventListener('click', function () {
      if (window.confirm('Reset all progress, scores and unlocks?')) {
        store.resetProgress();
        Audio.setSettings(store.data.settings);
        renderStages(); refreshTitle();
      }
    });
    document.querySelectorAll('#moves .move').forEach(function (btn) {
      btn.addEventListener('click', function () { playMove(btn.getAttribute('data-move')); });
      btn.title = Engine.MOVES[btn.getAttribute('data-move')].desc;
    });
    $('btn-pause').addEventListener('click', openPause);
    $('btn-resume').addEventListener('click', closePause);
    $('btn-restart').addEventListener('click', function () { closePause(); startBattle(currentBoss); });
    $('btn-quit').addEventListener('click', function () {
      closePause(); stopArenaLoop();
      navStack = ['screen-title', 'screen-stages'];
      showScreen('screen-stages');
    });
    $('btn-pause-settings').addEventListener('click', function () {
      settingsReturnToBattle = true;
      $('pause-overlay').classList.add('hidden');
      showScreen('screen-settings');
    });
    $('btn-mute').addEventListener('click', function () {
      store.updateSettings({ muted: !store.data.settings.muted });
      Audio.setSettings(store.data.settings);
      $('btn-mute').textContent = store.data.settings.muted ? '🔇' : '🔊';
    });
    $('btn-next-stage').addEventListener('click', function () {
      var next = Brains.BOSSES[battle.stage]; // stages are 1-based; index = next stage
      if (next) { Audio.play('click'); startBattle(next); }
    });
    $('btn-replay').addEventListener('click', function () { Audio.play('click'); startBattle(currentBoss); });
    $('btn-to-stages').addEventListener('click', function () {
      navStack = ['screen-title', 'screen-stages'];
      showScreen('screen-stages');
    });
    $('btn-share').addEventListener('click', function () {
      var text = battle && battle.result === 'victory'
        ? 'I beat ' + currentBoss.name + ' (stage ' + battle.stage + '/5) in CIRCUITBOSS — a boss battler where every boss brain is a real TapeOut circuit on X Layer. Score: ' + battle.score + '. Read its gates. Exploit its logic.'
        : 'CIRCUITBOSS — every boss is a real TapeOut circuit on X Layer. Read its gates. Exploit its logic.';
      function done() { $('btn-share').textContent = '✓ COPIED'; setTimeout(function () { $('btn-share').textContent = '📋 COPY SHARE TEXT'; }, 1600); }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done).catch(function () { window.prompt('Copy your share text:', text); });
      } else { window.prompt('Copy your share text:', text); }
    });
    document.addEventListener('keydown', onKey);
    window.addEventListener('chain-ready', function () { refreshTitle(); if (battle) renderChainPanel(); });
    bindSettings();
  }

  function openPause() {
    if (!battle || battle.over) return;
    paused = true;
    $('pause-overlay').classList.remove('hidden');
    updateMoveButtons();
  }
  function closePause() {
    paused = false;
    $('pause-overlay').classList.add('hidden');
    updateMoveButtons();
  }

  function onKey(e) {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA')) return;
    var active = document.querySelector('.screen.active');
    if (!active) return;
    if (e.key === 'Escape' && active.id === 'screen-battle') {
      if (paused) closePause(); else openPause();
      return;
    }
    if (active.id === 'screen-battle') {
      var map = { '1': 'STRIKE', '2': 'GUARD', '3': 'CHARGE', '4': 'OVERLOAD' };
      if (map[e.key]) { e.preventDefault(); playMove(map[e.key]); }
    } else if (e.key === ' ' || e.key === 'Enter') {
      if (active.id === 'screen-title') { e.preventDefault(); $('btn-play').click(); }
      else if (active.id === 'screen-result') {
        e.preventDefault();
        if ($('btn-next-stage').style.display !== 'none' && battle && battle.result === 'victory') $('btn-next-stage').click();
        else $('btn-to-stages').click();
      }
    }
  }

  /* ==================== rendering: title background ==================== */
  var bgRaf = null;
  var bgPulses = [];
  function startBgAnim() {
    if (bgRaf) return;
    var c = $('bg-canvas');
    var ctx = c.getContext('2d');
    function frame() {
      bgRaf = requestAnimationFrame(frame);
      if (c.width !== c.clientWidth) { c.width = c.clientWidth; c.height = c.clientHeight; }
      var W = c.width, H = c.height;
      ctx.clearRect(0, 0, W, H);
      ctx.strokeStyle = 'rgba(57,208,255,0.13)';
      ctx.lineWidth = 1;
      var rows = 7;
      for (var i = 0; i < rows; i++) {
        var y = (H / rows) * i + 30;
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
        ctx.fillStyle = 'rgba(57,208,255,0.25)';
        for (var x = (i * 53) % 90; x < W; x += 130) ctx.fillRect(x, y - 2, 4, 4);
      }
      if (Math.random() < 0.06 && bgPulses.length < 14) {
        bgPulses.push({ x: -10, y: (Math.floor(Math.random() * rows)) * (H / rows) + 30, v: 1.5 + Math.random() * 2.5, amber: Math.random() < 0.3 });
      }
      bgPulses = bgPulses.filter(function (p) { return p.x < W + 12; });
      bgPulses.forEach(function (p) {
        p.x += p.v;
        ctx.fillStyle = p.amber ? '#ffb02e' : '#39d0ff';
        ctx.shadowColor = ctx.fillStyle; ctx.shadowBlur = 9;
        ctx.beginPath(); ctx.arc(p.x, p.y, 2.6, 0, 7); ctx.fill();
        ctx.shadowBlur = 0;
      });
    }
    bgRaf = requestAnimationFrame(frame);
  }
  function stopBgAnim() {
    if (bgRaf) { cancelAnimationFrame(bgRaf); bgRaf = null; }
  }

  /* ==================== rendering: arena ==================== */
  var arenaRaf = null;
  var arenaTime = 0;
  var anim = null;        // {actor:'player'|'boss', kind, rec, moveId, start, dur}
  var particles = [];
  var floaters = [];
  var flashPlayer = 0, flashBoss = 0;

  function startArenaLoop() {
    if (arenaRaf) return;
    var last = performance.now();
    function step(now) {
      arenaRaf = requestAnimationFrame(step);
      var dt = Math.min(60, now - last);
      last = now;
      arenaTime += dt;
      if (flashPlayer > 0) flashPlayer -= dt;
      if (flashBoss > 0) flashBoss -= dt;
      particles = particles.filter(function (p) { p.life -= dt; p.x += p.vx; p.y += p.vy; p.vy += 0.002 * dt; return p.life > 0; });
      floaters = floaters.filter(function (f) { f.life -= dt; f.y -= 0.03 * dt; return f.life > 0; });
      drawArena();
      drawCircuitViewer();
    }
    arenaRaf = requestAnimationFrame(step);
  }
  function stopArenaLoop() {
    if (arenaRaf) { cancelAnimationFrame(arenaRaf); arenaRaf = null; }
    anim = null; particles = []; floaters = [];
  }

  function spawnParticles(x, y, color, n, spread) {
    for (var i = 0; i < n; i++) {
      var a = Math.random() * Math.PI * 2, v = (0.02 + Math.random() * 0.09) * (spread || 1);
      particles.push({ x: x, y: y, vx: Math.cos(a) * v * 16, vy: Math.sin(a) * v * 16 - 0.4, life: 380 + Math.random() * 320, color: color, size: 1.5 + Math.random() * 2.5 });
    }
  }
  function spawnFloater(x, y, text, color) {
    floaters.push({ x: x, y: y, text: text, color: color, life: 950 });
  }

  async function animateRound(moveId, rec) {
    var bossX = 660, bossY = 300, playerX = 200, playerY = 300;
    // ---- player phase ----
    anim = { actor: 'player', kind: moveId, rec: rec, start: performance.now(), dur: 430 };
    if (moveId === 'STRIKE') Audio.play('strike');
    else if (moveId === 'OVERLOAD') Audio.play('overload');
    else if (moveId === 'GUARD') Audio.play('guard');
    else if (moveId === 'CHARGE') Audio.play('charge');
    await wait(250);
    if (rec.playerDamageDealt > 0) {
      flashBoss = 220;
      spawnParticles(bossX, bossY - 60, currentBoss.color, 16, 1);
      spawnFloater(bossX, bossY - 130, '-' + rec.playerDamageDealt, '#ffd7de');
      Audio.play('hit');
      $('battle-message').textContent = 'Your ' + moveId + ' hits for ' + rec.playerDamageDealt + (rec.action === 0 ? ' (boss DEFEND halved it)' : '') + '.';
    } else if (moveId === 'GUARD') {
      $('battle-message').textContent = 'You brace behind your guard.';
    } else if (moveId === 'CHARGE') {
      spawnParticles(playerX, playerY - 60, '#ffb02e', 10, 0.7);
      $('battle-message').textContent = 'You charge your energy cells.';
    }
    updateBars();
    await wait(230);
    if (battle.over) {
      // boss destroyed — death animation
      anim = { actor: 'boss', kind: 'DEATH', rec: rec, start: performance.now(), dur: 650 };
      spawnParticles(bossX, bossY - 60, '#ffffff', 30, 1.6);
      spawnParticles(bossX, bossY - 60, currentBoss.color, 24, 1.3);
      Audio.play('heavy');
      $('battle-message').textContent = currentBoss.name + ' has been destroyed!';
      await wait(680);
      anim = null;
      return;
    }
    // ---- boss phase ----
    if (rec.bossActed) {
      anim = { actor: 'boss', kind: rec.actionName, rec: rec, start: performance.now(), dur: 430 };
      if (rec.action === 0) Audio.play('defend');
      if (rec.action === 3) Audio.play('heal');
      await wait(250);
      if (rec.bossDamageDealt > 0) {
        flashPlayer = 220;
        spawnParticles(playerX, playerY - 60, '#39d0ff', 14, 1);
        spawnFloater(playerX, playerY - 130, '-' + rec.bossDamageDealt, '#ffe1a8');
        Audio.play(rec.action === 2 ? 'heavy' : 'hit');
        $('battle-message').textContent = currentBoss.name + ' uses ' + rec.actionName + ' — ' + rec.bossDamageDealt + ' damage' + (moveId === 'GUARD' ? ' (your Guard halved it)' : '') + '.';
      } else if (rec.action === 3) {
        spawnParticles(bossX, bossY - 70, '#3dffc8', 14, 0.8);
        spawnFloater(bossX, bossY - 140, '+' + rec.bossHealed + ' HP', '#3dffc8');
        $('battle-message').textContent = currentBoss.name + ' reroutes power and heals ' + rec.bossHealed + ' HP.';
      } else if (rec.action === 0) {
        $('battle-message').textContent = currentBoss.name + ' defends — its armor plates lock.';
      } else {
        $('battle-message').textContent = currentBoss.name + ' attacks.';
      }
      updateBars();
      await wait(230);
      if (battle.over) {
        anim = { actor: 'player', kind: 'DEATH', rec: rec, start: performance.now(), dur: 650 };
        $('battle-message').textContent = 'Your mech has fallen.';
        await wait(680);
      }
    }
    anim = null;
  }

  function drawArena() {
    var c = $('arena-canvas');
    if (!c || !battle) return;
    var ctx = c.getContext('2d');
    var W = c.width, H = c.height;
    var groundY = H * 0.8;
    // background
    var grad = ctx.createLinearGradient(0, 0, 0, H);
    grad.addColorStop(0, '#081a33'); grad.addColorStop(1, '#050b18');
    ctx.fillStyle = grad; ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = 'rgba(57,208,255,0.10)';
    ctx.lineWidth = 1;
    for (var gx = 0; gx < W; gx += 44) { ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, H); ctx.stroke(); }
    for (var gy = 0; gy < H; gy += 44) { ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(W, gy); ctx.stroke(); }
    ctx.strokeStyle = 'rgba(255,176,46,0.35)';
    ctx.beginPath(); ctx.moveTo(0, groundY); ctx.lineTo(W, groundY); ctx.stroke();

    var t = arenaTime / 1000;
    var bobP = Math.sin(t * 2.1) * 3;
    var bobB = Math.sin(t * 1.7 + 1) * 3;
    var playerX = 200, bossX = 660;
    var pLunge = 0, bLunge = 0, pAlpha = 1, bAlpha = 1, bSink = 0, pSink = 0;
    if (anim) {
      var p = Math.min(1, (performance.now() - anim.start) / (anim.dur / (store.data.settings.animSpeed || 1)));
      var swing = Math.sin(p * Math.PI);
      if (anim.actor === 'player' && (anim.kind === 'STRIKE' || anim.kind === 'OVERLOAD')) pLunge = swing * (anim.kind === 'OVERLOAD' ? 120 : 85);
      if (anim.actor === 'boss' && (anim.kind === 'ATTACK' || anim.kind === 'HEAVY')) bLunge = -swing * (anim.kind === 'HEAVY' ? 105 : 75);
      if (anim.kind === 'DEATH' && anim.actor === 'boss') { bAlpha = 1 - p; bSink = p * 26; }
      if (anim.kind === 'DEATH' && anim.actor === 'player') { pAlpha = 1 - p; pSink = p * 26; }
    }
    // shadows
    ctx.fillStyle = 'rgba(0,0,0,0.4)';
    ctx.beginPath(); ctx.ellipse(playerX + pLunge, groundY + 8, 62, 10, 0, 0, 7); ctx.fill();
    ctx.beginPath(); ctx.ellipse(bossX + bLunge, groundY + 8, 74, 11, 0, 0, 7); ctx.fill();

    drawPlayer(ctx, playerX + pLunge, groundY + bobP + pSink, {
      flash: flashPlayer > 0, alpha: pAlpha,
      guarding: anim && anim.actor === 'boss' && battle.lastPlayerMove === 'GUARD',
      charging: anim && anim.actor === 'player' && anim.kind === 'CHARGE'
    });
    ctx.save();
    ctx.globalAlpha = bAlpha;
    drawBossSprite(ctx, currentBoss, bossX + bLunge, groundY + bobB + bSink, {
      flash: flashBoss > 0, t: t,
      defending: anim && ((anim.actor === 'player' && anim.rec.action === 0) || (anim.actor === 'boss' && anim.kind === 'DEFEND')),
      healing: anim && anim.actor === 'boss' && anim.kind === 'HEAL'
    });
    ctx.restore();

    // particles + floaters
    particles.forEach(function (pt) {
      ctx.globalAlpha = Math.max(0, pt.life / 600);
      ctx.fillStyle = pt.color;
      ctx.fillRect(pt.x - pt.size / 2, pt.y - pt.size / 2, pt.size, pt.size);
    });
    ctx.globalAlpha = 1;
    ctx.font = 'bold 21px Consolas, monospace';
    ctx.textAlign = 'center';
    floaters.forEach(function (f) {
      ctx.globalAlpha = Math.max(0, f.life / 950);
      ctx.fillStyle = f.color;
      ctx.fillText(f.text, f.x, f.y);
    });
    ctx.globalAlpha = 1;
  }

  function drawPlayer(ctx, x, y, o) {
    ctx.save();
    ctx.translate(x, y);
    if (o.flash) { ctx.shadowColor = '#fff'; ctx.shadowBlur = 22; }
    // legs
    ctx.fillStyle = '#1d3247';
    ctx.fillRect(-26, -34, 16, 34); ctx.fillRect(10, -34, 16, 34);
    ctx.fillStyle = '#39d0ff';
    ctx.fillRect(-26, -6, 16, 3); ctx.fillRect(10, -6, 16, 3);
    // torso
    ctx.fillStyle = '#28455f';
    ctx.beginPath();
    ctx.moveTo(-34, -96); ctx.lineTo(34, -96); ctx.lineTo(26, -34); ctx.lineTo(-26, -34); ctx.closePath(); ctx.fill();
    ctx.strokeStyle = '#39d0ff'; ctx.lineWidth = 1.6; ctx.stroke();
    // core
    ctx.fillStyle = o.charging ? '#ffb02e' : '#3dffc8';
    ctx.beginPath(); ctx.arc(0, -66, o.charging ? 9 : 6.5, 0, 7); ctx.fill();
    // shoulder pads
    ctx.fillStyle = '#31597a';
    ctx.fillRect(-48, -100, 20, 14); ctx.fillRect(28, -100, 20, 14);
    // head + visor
    ctx.fillStyle = '#223d57';
    ctx.fillRect(-15, -126, 30, 26);
    ctx.fillStyle = '#39d0ff';
    ctx.fillRect(-11, -118, 22, 6);
    // blade arm (right)
    ctx.strokeStyle = '#9adcff'; ctx.lineWidth = 5;
    ctx.beginPath(); ctx.moveTo(38, -88); ctx.lineTo(66, -58); ctx.stroke();
    ctx.strokeStyle = '#eaf9ff'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(66, -58); ctx.lineTo(84, -44); ctx.stroke();
    ctx.restore();
    if (o.guarding) {
      ctx.save();
      ctx.strokeStyle = 'rgba(61,255,200,0.85)'; ctx.lineWidth = 3;
      ctx.shadowColor = '#3dffc8'; ctx.shadowBlur = 12;
      ctx.beginPath(); ctx.arc(x + 52, y - 66, 44, -1.15, 1.15); ctx.stroke();
      ctx.restore();
    }
    if (o.flash) {
      ctx.save(); ctx.globalAlpha = 0.35; ctx.fillStyle = '#fff';
      ctx.fillRect(x - 50, y - 130, 100, 132); ctx.restore();
    }
  }

  function drawBossSprite(ctx, boss, x, y, o) {
    ctx.save();
    ctx.translate(x, y);
    var col = boss.color, acc = boss.accent;
    if (o.flash) { ctx.shadowColor = '#fff'; ctx.shadowBlur = 24; }
    if (boss.id === 'SENTRY') {
      ctx.fillStyle = '#22303f'; ctx.fillRect(-52, -18, 104, 18); // treads
      ctx.fillStyle = col; for (var i = -3; i <= 3; i++) { ctx.beginPath(); ctx.arc(i * 15, -8, 5, 0, 7); ctx.fill(); }
      ctx.fillStyle = acc; ctx.beginPath(); ctx.arc(0, -34, 40, Math.PI, 0); ctx.fill(); // dome
      ctx.strokeStyle = col; ctx.stroke();
      ctx.fillStyle = '#101c2a'; ctx.fillRect(-16, -96, 32, 30); // head block
      ctx.fillStyle = '#ff5470'; ctx.beginPath(); ctx.arc(0, -80, 8 + Math.sin(o.t * 3) * 1.5, 0, 7); ctx.fill();
      ctx.strokeStyle = col; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(0, -96); ctx.lineTo(24, -122); ctx.stroke();
      ctx.fillStyle = col; ctx.beginPath(); ctx.arc(24, -124, 4, 0, 7); ctx.fill();
    } else if (boss.id === 'WARDEN') {
      ctx.fillStyle = acc; // big shield
      ctx.beginPath(); ctx.moveTo(-58, -118); ctx.lineTo(-14, -118); ctx.lineTo(-14, -16); ctx.quadraticCurveTo(-36, 2, -58, -16); ctx.closePath(); ctx.fill();
      ctx.strokeStyle = col; ctx.lineWidth = 2.4; ctx.stroke();
      ctx.fillStyle = col; ctx.beginPath(); ctx.arc(-36, -66, 11, 0, 7); ctx.fill();
      ctx.fillStyle = '#2a3d55'; ctx.fillRect(2, -104, 52, 88); // body
      ctx.strokeStyle = acc; ctx.strokeRect(2, -104, 52, 88);
      ctx.fillStyle = col; ctx.beginPath(); ctx.arc(28, -122, 13, 0, 7); ctx.fill(); // head orb
      ctx.fillStyle = '#0a1526'; ctx.beginPath(); ctx.arc(28, -122, 6, 0, 7); ctx.fill();
      ctx.fillStyle = acc; ctx.fillRect(-2, -30, 60, 10); // base
    } else if (boss.id === 'ARBITER') {
      ctx.fillStyle = '#2a3d55';
      ctx.fillRect(-50, -120, 13, 120); ctx.fillRect(37, -120, 13, 120); // pillars
      ctx.fillStyle = acc; ctx.fillRect(-58, -132, 116, 12); // beam
      ctx.strokeStyle = col; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(-44, -120); ctx.lineTo(-44, -92); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(44, -120); ctx.lineTo(44, -92); ctx.stroke();
      ctx.fillStyle = acc; // scale pans
      ctx.beginPath(); ctx.arc(-44, -86, 13, 0.25, Math.PI - 0.25); ctx.fill();
      ctx.beginPath(); ctx.arc(44, -86, 13, 0.25, Math.PI - 0.25); ctx.fill();
      ctx.fillStyle = col; ctx.beginPath(); ctx.arc(0, -66, 17 + Math.sin(o.t * 2) * 1.6, 0, 7); ctx.fill(); // central eye
      ctx.fillStyle = '#0a1526'; ctx.beginPath(); ctx.arc(0, -66, 7, 0, 7); ctx.fill();
      ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(2, -69, 2.4, 0, 7); ctx.fill();
    } else if (boss.id === 'EXECUTIONER') {
      ctx.fillStyle = '#33222b'; ctx.fillRect(-46, -96, 92, 78); // bulky body
      ctx.strokeStyle = acc; ctx.lineWidth = 2; ctx.strokeRect(-46, -96, 92, 78);
      ctx.fillStyle = acc; ctx.fillRect(-46, -96, 92, 12);
      ctx.fillStyle = '#241820'; ctx.fillRect(-17, -128, 34, 32); // head
      ctx.fillStyle = '#ff5470'; ctx.fillRect(-11, -117, 22, 5); // visor
      ctx.strokeStyle = col; ctx.lineWidth = 4; // horns
      ctx.beginPath(); ctx.moveTo(-17, -124); ctx.lineTo(-30, -140); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(17, -124); ctx.lineTo(30, -140); ctx.stroke();
      ctx.strokeStyle = '#8d99a8'; ctx.lineWidth = 6; // axe arm
      ctx.beginPath(); ctx.moveTo(-46, -80); ctx.lineTo(-76, -52); ctx.stroke();
      ctx.fillStyle = '#c8d6e5';
      ctx.beginPath(); ctx.moveTo(-76, -78); ctx.quadraticCurveTo(-98, -52, -76, -26); ctx.quadraticCurveTo(-88, -52, -76, -78); ctx.fill();
      ctx.fillStyle = col; ctx.beginPath(); ctx.arc(0, -58, 8, 0, 7); ctx.fill(); // core
      ctx.fillStyle = '#241820'; ctx.fillRect(-40, -18, 22, 18); ctx.fillRect(18, -18, 22, 18); // legs
    } else { // THE PROCESSOR — floating ring core
      var r1 = 44 + Math.sin(o.t * 1.4) * 2;
      ctx.strokeStyle = acc; ctx.lineWidth = 5;
      ctx.beginPath(); ctx.arc(0, -74, r1 + 14, o.t * 0.4, o.t * 0.4 + 4.4); ctx.stroke();
      ctx.strokeStyle = col; ctx.lineWidth = 3.4;
      ctx.beginPath(); ctx.arc(0, -74, r1, -o.t * 0.7, -o.t * 0.7 + 5.2); ctx.stroke();
      ctx.fillStyle = '#0d2036'; ctx.beginPath(); ctx.arc(0, -74, 27, 0, 7); ctx.fill();
      ctx.strokeStyle = col; ctx.stroke();
      ctx.fillStyle = col; ctx.beginPath(); ctx.arc(0, -74, 13 + Math.sin(o.t * 2.6) * 2, 0, 7); ctx.fill();
      ctx.fillStyle = '#06251a'; ctx.beginPath(); ctx.arc(0, -74, 5.5, 0, 7); ctx.fill();
      for (var k = 0; k < 3; k++) { // orbiting nodes
        var a = o.t * 0.9 + k * 2.09;
        ctx.fillStyle = k === 0 ? '#ffb02e' : col;
        ctx.beginPath(); ctx.arc(Math.cos(a) * (r1 + 14), -74 + Math.sin(a) * (r1 + 14) * 0.42, 4.6, 0, 7); ctx.fill();
      }
      ctx.strokeStyle = acc; ctx.lineWidth = 3; // spire
      ctx.beginPath(); ctx.moveTo(0, -74 - r1 - 14); ctx.lineTo(0, -158); ctx.stroke();
      ctx.fillStyle = '#ffb02e'; ctx.beginPath(); ctx.arc(0, -162, 4.6, 0, 7); ctx.fill();
      ctx.fillStyle = '#22303f'; ctx.fillRect(-30, -14, 60, 9); // hover base shadow plate
    }
    ctx.restore();
    if (o.defending) {
      ctx.save();
      ctx.strokeStyle = 'rgba(255,176,46,0.9)'; ctx.lineWidth = 3;
      ctx.shadowColor = '#ffb02e'; ctx.shadowBlur = 12;
      ctx.beginPath(); ctx.arc(x - 58, y - 62, 52, Math.PI - 1.15, Math.PI + 1.15); ctx.stroke();
      ctx.restore();
    }
    if (o.healing) {
      ctx.save(); ctx.globalAlpha = 0.3; ctx.fillStyle = '#3dffc8';
      ctx.beginPath(); ctx.arc(x, y - 66, 66, 0, 7); ctx.fill(); ctx.restore();
    }
    if (o.flash) {
      ctx.save(); ctx.globalAlpha = 0.32; ctx.fillStyle = '#fff';
      ctx.fillRect(x - 62, y - 165, 124, 168); ctx.restore();
    }
  }

  /* ==================== rendering: circuit viewer ==================== */
  var viewerLayoutCache = {};
  function computeLayout(netlist) {
    var total = 2 + netlist.inputs.length + netlist.gates.length;
    var depth = new Array(total).fill(0);
    var pos = {};
    var i, g;
    for (i = 0; i < netlist.inputs.length; i++) pos[2 + i] = { x: 30, y: 0, input: i };
    var maxDepth = 0;
    for (i = 0; i < netlist.gates.length; i++) {
      g = netlist.gates[i];
      depth[g.out] = 1 + Math.max(depth[g.in[0]], depth[g.in[1]]);
      if (depth[g.out] > maxDepth) maxDepth = depth[g.out];
    }
    var byDepth = {};
    for (i = 0; i < netlist.gates.length; i++) {
      g = netlist.gates[i];
      var d = depth[g.out];
      if (!byDepth[d]) byDepth[d] = [];
      byDepth[d].push(g.out);
    }
    return { depth: depth, pos: pos, byDepth: byDepth, maxDepth: maxDepth };
  }

  function drawCircuitViewer() {
    var c = $('circuit-canvas');
    if (!c || !currentBoss || !lastTrace) return;
    var ctx = c.getContext('2d');
    var W = c.width, H = c.height;
    ctx.fillStyle = '#060f1e'; ctx.fillRect(0, 0, W, H);
    var netlist = Brains.buildNetlist(currentBoss);
    var layout = viewerLayoutCache[currentBoss.id];
    if (!layout) { layout = computeLayout(netlist); viewerLayoutCache[currentBoss.id] = layout; }
    var wires = lastTrace.wires;
    var padL = 46, padR = 58, padT = 26, padB = 20;
    var colW = (W - padL - padR) / Math.max(1, layout.maxDepth);
    var pos = {};
    var i, d, arr;
    // input nodes
    for (i = 0; i < netlist.inputs.length; i++) {
      pos[2 + i] = { x: padL - 16, y: padT + (H - padT - padB) * (i + 0.5) / netlist.inputs.length };
    }
    // gate nodes by depth column
    Object.keys(layout.byDepth).forEach(function (dk) {
      d = parseInt(dk, 10);
      arr = layout.byDepth[dk];
      arr.forEach(function (wire, j) {
        pos[wire] = { x: padL + d * colW, y: padT + (H - padT - padB) * (j + 0.5) / arr.length };
      });
    });
    // output nodes
    var outPos = netlist.outputRefs.map(function (w, j) {
      return { x: W - padR + 26, y: padT + (H - padT - padB) * (j + 0.5) / netlist.outputRefs.length, wire: w };
    });
    // wires
    netlist.gates.forEach(function (g) {
      var gp = pos[g.out];
      if (!gp) return;
      g.in.forEach(function (src, si) {
        var sp;
        if (src === 0 || src === 1) sp = { x: 8, y: gp.y + (si === 0 ? -5 : 5) };
        else sp = pos[src];
        if (!sp) return;
        var v = wires[src];
        ctx.strokeStyle = v ? 'rgba(57,208,255,0.85)' : 'rgba(90,120,160,0.30)';
        ctx.lineWidth = v ? 1.5 : 1;
        ctx.beginPath(); ctx.moveTo(sp.x, sp.y); ctx.lineTo(gp.x - 6, gp.y); ctx.stroke();
      });
    });
    // output wires
    outPos.forEach(function (op) {
      var sp = pos[op.wire];
      if (!sp) return;
      var v = wires[op.wire];
      ctx.strokeStyle = v ? 'rgba(61,255,200,0.9)' : 'rgba(90,120,160,0.3)';
      ctx.lineWidth = v ? 1.8 : 1;
      ctx.beginPath(); ctx.moveTo(sp.x, sp.y); ctx.lineTo(op.x - 8, op.y); ctx.stroke();
    });
    // gates
    var dense = netlist.gates.length > 80;
    var gw = dense ? 11 : 16, gh = dense ? 8 : 11;
    netlist.gates.forEach(function (g) {
      var gp = pos[g.out];
      if (!gp) return;
      var on = wires[g.out] === 1;
      ctx.fillStyle = on ? '#14425f' : '#0e1e33';
      ctx.strokeStyle = on ? '#39d0ff' : '#2a4a6b';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(gp.x - gw / 2, gp.y - gh / 2, gw, gh, 2);
      ctx.fill(); ctx.stroke();
    });
    // input labels + values
    ctx.font = 'bold 11px Consolas, monospace';
    ctx.textAlign = 'center';
    netlist.inputs.forEach(function (name, j) {
      var p = pos[2 + j];
      var v = wires[2 + j];
      ctx.fillStyle = v ? '#39d0ff' : '#3d5a78';
      ctx.beginPath(); ctx.arc(p.x, p.y, 8, 0, 7); ctx.fill();
      ctx.fillStyle = '#04101e';
      ctx.fillText(name, p.x, p.y + 3.5);
      ctx.fillStyle = v ? '#39d0ff' : '#54708e';
      ctx.fillText(String(v), p.x - 20, p.y + 3.5);
    });
    // constants legend
    ctx.fillStyle = '#54708e';
    ctx.textAlign = 'left';
    ctx.font = '10px Consolas, monospace';
    ctx.fillText('0/1 rails →', 2, 12);
    // outputs
    ctx.font = 'bold 11px Consolas, monospace';
    ctx.textAlign = 'center';
    outPos.forEach(function (op, j) {
      var v = wires[op.wire];
      ctx.fillStyle = v ? '#3dffc8' : '#274b3a';
      ctx.beginPath(); ctx.arc(op.x, op.y, 8, 0, 7); ctx.fill();
      ctx.fillStyle = '#04160e';
      ctx.fillText(String(v), op.x, op.y + 3.5);
      ctx.fillStyle = '#7d9bbd';
      ctx.fillText(netlist.outputs[j], op.x, op.y - 13);
    });
    // action readout
    var act = (wires[netlist.outputRefs[0]] | (wires[netlist.outputRefs[1]] << 1)) & 3;
    ctx.textAlign = 'right';
    ctx.font = 'bold 13px Consolas, monospace';
    ctx.fillStyle = '#ffb02e';
    ctx.fillText('→ ' + Brains.ACTIONS[act], W - 8, H - 6);
  }

  wire();
  refreshTitle();
  startBgAnim();
})();
