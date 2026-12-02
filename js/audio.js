/*
 * audio.js — procedural WebAudio SFX + music for CIRCUITBOSS.
 * No audio assets: every sound is synthesized (oscillators + filtered noise),
 * which keeps the game a fully static, dependency-free package.
 * Settings (volume / musicVolume / muted) come from the save store.
 */
(function (global) {
  'use strict';

  var ctx = null;
  var sfxGain = null;
  var musicGain = null;
  var musicTimer = null;
  var musicStep = 0;
  var settings = { volume: 0.7, musicVolume: 0.35, muted: false };

  function ensureCtx() {
    if (ctx) { if (ctx.state === 'suspended') ctx.resume(); return ctx; }
    var AC = global.AudioContext || global.webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
    sfxGain = ctx.createGain();
    sfxGain.connect(ctx.destination);
    musicGain = ctx.createGain();
    musicGain.connect(ctx.destination);
    applySettings();
    return ctx;
  }

  function applySettings() {
    if (!ctx) return;
    var t = ctx.currentTime;
    sfxGain.gain.setTargetAtTime(settings.muted ? 0 : settings.volume * 0.5, t, 0.02);
    musicGain.gain.setTargetAtTime(settings.muted ? 0 : settings.musicVolume * 0.22, t, 0.02);
  }

  function setSettings(patch) {
    Object.assign(settings, patch || {});
    applySettings();
  }

  function tone(freq, dur, type, vol, when, slideTo) {
    if (!ensureCtx()) return;
    var t0 = ctx.currentTime + (when || 0);
    var o = ctx.createOscillator();
    var g = ctx.createGain();
    o.type = type || 'square';
    o.frequency.setValueAtTime(freq, t0);
    if (slideTo) o.frequency.exponentialRampToValueAtTime(Math.max(20, slideTo), t0 + dur);
    g.gain.setValueAtTime(vol || 0.5, t0);
    g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
    o.connect(g); g.connect(sfxGain);
    o.start(t0); o.stop(t0 + dur + 0.02);
  }

  function noise(dur, vol, freq, when) {
    if (!ensureCtx()) return;
    var t0 = ctx.currentTime + (when || 0);
    var len = Math.max(1, Math.floor(ctx.sampleRate * dur));
    var buf = ctx.createBuffer(1, len, ctx.sampleRate);
    var d = buf.getChannelData(0);
    for (var i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
    var src = ctx.createBufferSource(); src.buffer = buf;
    var f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = freq || 1200; f.Q.value = 0.8;
    var g = ctx.createGain(); g.gain.value = vol || 0.4;
    src.connect(f); f.connect(g); g.connect(sfxGain);
    src.start(t0);
  }

  var SFX = {
    click:    function () { tone(660, 0.06, 'square', 0.25); },
    strike:   function () { noise(0.12, 0.5, 2400); tone(180, 0.12, 'sawtooth', 0.3, 0, 60); },
    hit:      function () { noise(0.15, 0.55, 700); tone(120, 0.15, 'triangle', 0.4, 0, 50); },
    guard:    function () { tone(320, 0.15, 'sine', 0.4); tone(480, 0.18, 'sine', 0.3, 0.05); },
    charge:   function () { tone(220, 0.3, 'sawtooth', 0.22, 0, 880); },
    overload: function () { tone(90, 0.4, 'sawtooth', 0.5, 0, 40); noise(0.35, 0.6, 3000, 0.05); tone(1200, 0.25, 'square', 0.2, 0.02, 200); },
    defend:   function () { tone(240, 0.12, 'triangle', 0.35); },
    heal:     function () { tone(520, 0.12, 'sine', 0.3); tone(660, 0.12, 'sine', 0.3, 0.09); tone(880, 0.2, 'sine', 0.3, 0.18); },
    heavy:    function () { tone(70, 0.35, 'sawtooth', 0.55, 0, 30); noise(0.3, 0.6, 500); },
    victory:  function () { [523, 659, 784, 1046].forEach(function (f, i) { tone(f, 0.22, 'square', 0.3, i * 0.11); }); },
    defeat:   function () { [392, 330, 262, 196].forEach(function (f, i) { tone(f, 0.3, 'triangle', 0.35, i * 0.14); }); },
    unlock:   function () { tone(784, 0.12, 'square', 0.3); tone(1175, 0.25, 'square', 0.3, 0.1); }
  };

  function play(name) {
    if (!SFX[name]) return;
    if (!ensureCtx()) return;
    SFX[name]();
  }

  /* ---- procedural music: slow minor arpeggio over a bass pulse ---- */
  var ARP = [110, 131, 165, 196, 165, 131, 98, 131];   // A minor-ish roots
  var LEAD = [440, 523, 659, 523, 587, 440, 392, 440];  // sparse lead line
  function musicTick() {
    if (!ctx) return;
    var i = musicStep++;
    var t0 = ctx.currentTime;
    // bass
    var o = ctx.createOscillator(), g = ctx.createGain();
    o.type = 'triangle'; o.frequency.value = ARP[i % ARP.length];
    g.gain.setValueAtTime(0.5, t0);
    g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.42);
    o.connect(g); g.connect(musicGain); o.start(t0); o.stop(t0 + 0.45);
    // lead every other step
    if (i % 2 === 0) {
      var o2 = ctx.createOscillator(), g2 = ctx.createGain();
      o2.type = 'sine'; o2.frequency.value = LEAD[(i / 2) % LEAD.length];
      g2.gain.setValueAtTime(0.28, t0);
      g2.gain.exponentialRampToValueAtTime(0.001, t0 + 0.4);
      o2.connect(g2); g2.connect(musicGain); o2.start(t0); o2.stop(t0 + 0.42);
    }
  }
  function startMusic() {
    if (!ensureCtx() || musicTimer) return;
    musicTimer = setInterval(musicTick, 430);
  }
  function stopMusic() {
    if (musicTimer) { clearInterval(musicTimer); musicTimer = null; }
  }

  var api = {
    play: play,
    setSettings: setSettings,
    getSettings: function () { return Object.assign({}, settings); },
    startMusic: startMusic,
    stopMusic: stopMusic,
    unlock: function () { ensureCtx(); } // call from a user gesture
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.GameAudio = api;
})(typeof window !== 'undefined' ? window : globalThis);
