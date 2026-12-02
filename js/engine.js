/*
 * engine.js — CIRCUITBOSS battle engine. Pure logic, no DOM: the browser UI
 * (game.js) drives it, and tests/engine-tests.js plays full battles with it
 * in Node. The boss "brain" is injected as a callback brain(bitsObject) ->
 * actionCode, so the exact same engine runs on:
 *   - the JS mirror brains            (MIRROR mode)
 *   - the NAND netlist simulator      (local circuit mode / verification)
 *   - on-chain processor.eval()       (LIVE mode, via chain.js)
 *
 * RULES (from CONCEPT.md):
 *   Player: HP 100, Energy 0..5.
 *     STRIKE   — 10 damage, +1 energy
 *     GUARD    — incoming boss damage halved this round, +1 energy
 *     CHARGE   — +2 energy
 *     OVERLOAD — costs 3 energy (energy -> 0), 26 damage
 *   Each round: the game state is encoded into the 7-bit input vector, the
 *   boss circuit evaluates it, and the 2 output bits pick the boss action:
 *     0 DEFEND (damage the boss takes this round is halved)
 *     1 ATTACK (boss.atk damage)   2 HEAVY (boss.heavy damage)
 *     3 HEAL   (boss restores 12 HP)
 *   Boss damage is halved (floor) when the player Guards.
 *   Score for a stage win = 250 + 5 * HP left + 15 * max(0, 20 - rounds).
 */
(function (global) {
  'use strict';

  var PLAYER_MAX_HP = 100;
  var ENERGY_MAX = 5;
  var OVERLOAD_COST = 3;
  var BOSS_HEAL = 12;
  var LOW_HP_RATIO = 0.3; // "low HP" inputs L / B trigger below 30%

  var MOVES = {
    STRIKE:   { id: 'STRIKE',   name: 'Strike',   key: '1', damage: 10, energyGain: 1, energyCost: 0, desc: 'Deal 10 damage. +1 Energy.' },
    GUARD:    { id: 'GUARD',    name: 'Guard',    key: '2', damage: 0,  energyGain: 1, energyCost: 0, desc: 'Halve the boss\'s damage this round. +1 Energy.' },
    CHARGE:   { id: 'CHARGE',   name: 'Charge',   key: '3', damage: 0,  energyGain: 2, energyCost: 0, desc: 'No attack. +2 Energy. Beware: bosses read this.' },
    OVERLOAD: { id: 'OVERLOAD', name: 'Overload', key: '4', damage: 26, energyGain: 0, energyCost: 3, desc: 'Costs 3 Energy (all of it). Deal 26 damage.' }
  };
  var MOVE_ORDER = ['STRIKE', 'GUARD', 'CHARGE', 'OVERLOAD'];

  function createBattle(boss) {
    return {
      bossId: boss.id,
      bossName: boss.name,
      stage: boss.stage,
      boss: boss,
      bossHp: boss.hp,
      bossMaxHp: boss.hp,
      playerHp: PLAYER_MAX_HP,
      playerMaxHp: PLAYER_MAX_HP,
      energy: 0,
      round: 1,
      lastPlayerMove: null, // move id used in the previous round (drives C)
      over: false,
      result: null,         // 'victory' | 'defeat'
      score: 0,
      log: []               // round records
    };
  }

  /**
   * Encode the decision-time state into the circuit's input bits.
   * L / B / E describe the state at the START of the round (before the
   * player's move resolves); G / M describe the move being played now;
   * C describes last round's move; P is the round parity (odd round -> 1).
   */
  function computeStateBits(state, moveId) {
    return {
      G: moveId === 'GUARD',
      L: state.playerHp < state.playerMaxHp * LOW_HP_RATIO,
      B: state.bossHp < state.bossMaxHp * LOW_HP_RATIO,
      E: state.energy >= OVERLOAD_COST,
      P: (state.round % 2) === 1,
      M: moveId === 'OVERLOAD',
      C: state.lastPlayerMove === 'CHARGE'
    };
  }

  function canPlay(state, moveId) {
    var move = MOVES[moveId];
    if (!move) return { ok: false, reason: 'unknown move' };
    if (state.over) return { ok: false, reason: 'battle is over' };
    if (move.energyCost > 0 && state.energy < move.energyCost) {
      return { ok: false, reason: 'needs ' + move.energyCost + ' energy' };
    }
    return { ok: true };
  }

  /**
   * Play one round. brainFn(bitsObject) must return the boss action 0..3 —
   * === TapeOut touchpoint === in LIVE mode this callback performs the
   * processor.eval(circuitId, bits) eth_call; in MIRROR mode it runs the
   * local mirror/netlist. Returns the round record (also appended to log).
   */
  function playRound(state, moveId, brainFn) {
    var legal = canPlay(state, moveId);
    if (!legal.ok) throw new Error('illegal move ' + moveId + ': ' + legal.reason);
    var move = MOVES[moveId];

    var bits = computeStateBits(state, moveId);
    var action = brainFn(bits) & 3;
    var actionName = ['DEFEND', 'ATTACK', 'HEAVY', 'HEAL'][action];

    // --- player move resolves (boss DEFEND halves the damage it takes) ---
    var dealt = move.damage;
    if (action === 0 && dealt > 0) dealt = Math.floor(dealt / 2);
    state.bossHp = Math.max(0, state.bossHp - dealt);
    if (move.energyCost > 0) state.energy = 0; // Overload spends the whole bar
    else state.energy = Math.min(ENERGY_MAX, state.energy + move.energyGain);

    var record = {
      round: state.round,
      move: moveId,
      bits: bits,
      action: action,
      actionName: actionName,
      playerDamageDealt: dealt,
      bossDamageDealt: 0,
      bossHealed: 0,
      bossActed: false
    };

    if (state.bossHp <= 0) {
      state.over = true;
      state.result = 'victory';
      record.outcome = 'victory';
    } else {
      // --- boss acts ---
      record.bossActed = true;
      if (action === 1 || action === 2) {
        var raw = action === 1 ? state.boss.atk : state.boss.heavy;
        var taken = moveId === 'GUARD' ? Math.floor(raw / 2) : raw;
        state.playerHp = Math.max(0, state.playerHp - taken);
        record.bossDamageDealt = taken;
      } else if (action === 3) {
        var healed = Math.min(BOSS_HEAL, state.bossMaxHp - state.bossHp);
        state.bossHp += healed;
        record.bossHealed = healed;
      }
      if (state.playerHp <= 0) {
        state.over = true;
        state.result = 'defeat';
        record.outcome = 'defeat';
      }
    }

    record.playerHpAfter = state.playerHp;
    record.bossHpAfter = state.bossHp;
    record.energyAfter = state.energy;
    state.log.push(record);
    state.lastPlayerMove = moveId;
    state.round += 1;
    if (state.result === 'victory') state.score = stageScore(state);
    return record;
  }

  /** Score for a won stage, from the finished battle state. */
  function stageScore(state) {
    var roundsPlayed = state.log.length;
    return 250 + state.playerHp * 5 + Math.max(0, 20 - roundsPlayed) * 15;
  }

  /* ------------------------- save / persistence ------------------------- */
  /* Storage is injected ({getItem,setItem}) so Node tests can use a shim   */
  /* and the browser passes localStorage.                                   */

  var SAVE_KEY = 'circuitboss-save-v1';

  function defaultSave() {
    return {
      unlockedStage: 1,                    // highest stage the player may enter
      clearedStages: {},                   // stage -> true
      bestStageScores: {},                 // stage -> best score
      campaignScore: 0,                    // sum of best stage scores
      totalRounds: 0,                      // rounds across best runs (for submit)
      localLeaderboard: [],                // [{score, bosses, rounds, date}]
      settings: { volume: 0.7, muted: false, musicVolume: 0.35, animSpeed: 1 }
    };
  }

  function createSaveStore(storage) {
    var data = defaultSave();
    try {
      var raw = storage.getItem(SAVE_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        data = Object.assign(defaultSave(), parsed);
        data.settings = Object.assign(defaultSave().settings, parsed.settings || {});
      }
    } catch (e) { /* corrupted save -> start fresh */ }

    function persist() {
      try { storage.setItem(SAVE_KEY, JSON.stringify(data)); } catch (e) { /* full/blocked storage: non-fatal */ }
    }

    return {
      data: data,
      persist: persist,
      isUnlocked: function (stage) { return stage <= data.unlockedStage; },
      /** Record a stage victory; returns {isNewBest, campaignScore}. */
      recordVictory: function (stage, score, rounds) {
        var prev = data.bestStageScores[stage] || 0;
        var isNewBest = score > prev;
        if (isNewBest) data.bestStageScores[stage] = score;
        data.clearedStages[stage] = true;
        if (stage + 1 > data.unlockedStage && stage < 5) data.unlockedStage = stage + 1;
        if (stage === 5) data.unlockedStage = 5;
        var sum = 0;
        Object.keys(data.bestStageScores).forEach(function (k) { sum += data.bestStageScores[k]; });
        data.campaignScore = sum;
        data.totalRounds += rounds;
        data.localLeaderboard.push({
          score: sum,
          bosses: Object.keys(data.clearedStages).length,
          rounds: rounds,
          date: new Date().toISOString()
        });
        data.localLeaderboard.sort(function (a, b) { return b.score - a.score; });
        data.localLeaderboard = data.localLeaderboard.slice(0, 10);
        persist();
        return { isNewBest: isNewBest, campaignScore: sum };
      },
      updateSettings: function (patch) {
        Object.assign(data.settings, patch);
        persist();
      },
      resetProgress: function () {
        var settings = data.settings;
        data = defaultSave();
        data.settings = settings;
        persist();
        this.data = data;
      }
    };
  }

  var api = {
    MOVES: MOVES,
    MOVE_ORDER: MOVE_ORDER,
    PLAYER_MAX_HP: PLAYER_MAX_HP,
    ENERGY_MAX: ENERGY_MAX,
    OVERLOAD_COST: OVERLOAD_COST,
    BOSS_HEAL: BOSS_HEAL,
    createBattle: createBattle,
    computeStateBits: computeStateBits,
    canPlay: canPlay,
    playRound: playRound,
    stageScore: stageScore,
    createSaveStore: createSaveStore,
    defaultSave: defaultSave,
    SAVE_KEY: SAVE_KEY
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.GameEngine = api;
})(typeof window !== 'undefined' ? window : globalThis);
