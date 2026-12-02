/*
 * config.js — CIRCUITBOSS on-chain configuration.
 *
 * === TapeOut touchpoint (configuration gate) ===
 * Everything on-chain is driven from this one object. While `processorAddress`
 * and the circuit IDs are EMPTY, the game runs in honest MIRROR mode: boss
 * brains are computed by the local JS mirrors / NAND netlist simulator, which
 * the test-suite proves bit-for-bit identical to the circuits. After the
 * tape-out session (create the CIRCUITBOSS processor via the TapeOut factory
 * on X Layer mainnet, tape out the 5 boss circuits, deploy GameHall), fill in:
 *
 *   processorAddress — the CIRCUITBOSS TapeOut processor contract (X Layer)
 *   circuitIds       — the numeric circuit id of each boss on that processor
 *   gameHallAddress  — the deployed GameHall leaderboard contract
 *
 * With those set, the game switches to LIVE mode: every round, the boss
 * action is decided by a real processor.eval(circuitId, bits) eth_call.
 */
window.GAME_CONFIG = {
  chainId: 196, // X Layer mainnet
  chainName: 'X Layer',
  rpcUrl: 'https://rpc.xlayer.tech',
  explorerUrl: 'https://www.oklink.com/xlayer', // OKLink block explorer

  processorAddress: '', // TODO after tape-out: '0x...'
  circuitIds: {
    SENTRY: '',
    WARDEN: '',
    ARBITER: '',
    EXECUTIONER: '',
    PROCESSOR: ''
  },
  gameHallAddress: '' // TODO after deploy: '0x...'
};

/** LIVE mode requires a processor address AND every boss circuit id. */
window.isLiveConfigured = function (cfg) {
  cfg = cfg || window.GAME_CONFIG;
  if (!cfg.processorAddress) return false;
  return Object.keys(cfg.circuitIds).every(function (k) {
    return cfg.circuitIds[k] !== '' && cfg.circuitIds[k] !== null && cfg.circuitIds[k] !== undefined;
  });
};

/** The on-chain leaderboard needs only the GameHall address. */
window.isHallConfigured = function (cfg) {
  cfg = cfg || window.GAME_CONFIG;
  return !!cfg.gameHallAddress;
};
