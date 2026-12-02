/*
 * chain.js — CIRCUITBOSS on-chain bridge (ES module, viem via CDN).
 *
 * === TapeOut touchpoints (LIVE mode) ===
 *  - evalCircuit():  processor.eval(circuitId, bits) via eth_call — this is
 *    the call that decides every boss action in LIVE mode. It is a read, so
 *    it needs no wallet and costs no gas.
 *  - verifyOnChain(): re-evaluates the same state on-chain (through the
 *    GameHall guardian function when deployed, else a direct eval) and
 *    compares it with the local mirror's answer.
 *  - submitVictory() / readLeaderboard(): GameHall contract writes/reads.
 *
 * If this module fails to load (CDN unreachable) or the config in config.js
 * is empty, window.ChainAPI stays undefined and the game runs in MIRROR mode
 * with an honest badge — playing never requires a wallet.
 */
import {
  createPublicClient, createWalletClient, custom, http, defineChain
} from 'https://esm.sh/viem@2';

const cfg = window.GAME_CONFIG;

const xLayer = defineChain({
  id: cfg.chainId,
  name: cfg.chainName,
  nativeCurrency: { name: 'OKB', symbol: 'OKB', decimals: 18 },
  rpcUrls: { default: { http: [cfg.rpcUrl] } },
  blockExplorers: { default: { name: 'OKLink', url: cfg.explorerUrl } }
});

const PROCESSOR_ABI = [
  {
    type: 'function', name: 'eval', stateMutability: 'view',
    inputs: [
      { name: 'circuitId', type: 'uint256' },
      { name: 'bits', type: 'uint256' }
    ],
    outputs: [{ name: '', type: 'uint256' }]
  }
];

const GAMEHALL_ABI = [
  {
    type: 'function', name: 'submitVictory', stateMutability: 'nonpayable',
    inputs: [
      { name: 'bossDefeated', type: 'uint256' },
      { name: 'score', type: 'uint256' },
      { name: 'rounds', type: 'uint256' }
    ],
    outputs: []
  },
  {
    type: 'function', name: 'getTopScores', stateMutability: 'view',
    inputs: [{ name: 'n', type: 'uint256' }],
    outputs: [{
      name: '', type: 'tuple[]',
      components: [
        { name: 'player', type: 'address' },
        { name: 'score', type: 'uint256' },
        { name: 'bossesDefeated', type: 'uint256' },
        { name: 'rounds', type: 'uint256' },
        { name: 'timestamp', type: 'uint256' }
      ]
    }]
  },
  {
    type: 'function', name: 'verifyBossDecision', stateMutability: 'view',
    inputs: [
      { name: 'processor', type: 'address' },
      { name: 'circuitId', type: 'uint256' },
      { name: 'bits', type: 'uint256' },
      { name: 'claimedOutput', type: 'uint256' }
    ],
    outputs: [{ name: '', type: 'bool' }]
  },
  {
    type: 'function', name: 'bossActionOnChain', stateMutability: 'view',
    inputs: [
      { name: 'processor', type: 'address' },
      { name: 'circuitId', type: 'uint256' },
      { name: 'bits', type: 'uint256' }
    ],
    outputs: [{ name: 'action', type: 'uint256' }]
  }
];

const publicClient = createPublicClient({ chain: xLayer, transport: http(cfg.rpcUrl) });

let walletAddress = null;

async function evalCircuit(circuitId, bitsInt) {
  const out = await publicClient.readContract({
    address: cfg.processorAddress,
    abi: PROCESSOR_ABI,
    functionName: 'eval',
    args: [BigInt(circuitId), BigInt(bitsInt)]
  });
  const output = Number(out);
  return { output, action: output & 3 };
}

async function verifyOnChain(circuitId, bitsInt, claimedOutput) {
  if (window.isHallConfigured(cfg)) {
    return await publicClient.readContract({
      address: cfg.gameHallAddress,
      abi: GAMEHALL_ABI,
      functionName: 'verifyBossDecision',
      args: [cfg.processorAddress, BigInt(circuitId), BigInt(bitsInt), BigInt(claimedOutput)]
    });
  }
  const { output } = await evalCircuit(circuitId, bitsInt);
  return (output & 3) === (claimedOutput & 3);
}

async function connectWallet() {
  if (!window.ethereum) throw new Error('No wallet found. Install OKX Wallet or MetaMask.');
  const accounts = await window.ethereum.request({ method: 'eth_requestAccounts' });
  if (!accounts || !accounts.length) throw new Error('Wallet returned no account.');
  // Make sure the wallet is on X Layer (196); ask it to switch/add otherwise.
  const current = await window.ethereum.request({ method: 'eth_chainId' });
  if (parseInt(current, 16) !== cfg.chainId) {
    try {
      await window.ethereum.request({
        method: 'wallet_switchEthereumChain',
        params: [{ chainId: '0x' + cfg.chainId.toString(16) }]
      });
    } catch (e) {
      if (e && e.code === 4902) {
        await window.ethereum.request({
          method: 'wallet_addEthereumChain',
          params: [{
            chainId: '0x' + cfg.chainId.toString(16),
            chainName: cfg.chainName,
            nativeCurrency: { name: 'OKB', symbol: 'OKB', decimals: 18 },
            rpcUrls: [cfg.rpcUrl],
            blockExplorerUrls: [cfg.explorerUrl]
          }]
        });
      } else { throw e; }
    }
  }
  walletAddress = accounts[0];
  return walletAddress;
}

async function submitVictory(bossDefeated, score, rounds) {
  if (!walletAddress) await connectWallet();
  const walletClient = createWalletClient({
    account: walletAddress, chain: xLayer, transport: custom(window.ethereum)
  });
  const hash = await walletClient.writeContract({
    address: cfg.gameHallAddress,
    abi: GAMEHALL_ABI,
    functionName: 'submitVictory',
    args: [BigInt(bossDefeated), BigInt(score), BigInt(rounds)]
  });
  await publicClient.waitForTransactionReceipt({ hash });
  return hash;
}

async function readLeaderboard() {
  const rows = await publicClient.readContract({
    address: cfg.gameHallAddress,
    abi: GAMEHALL_ABI,
    functionName: 'getTopScores',
    args: [10n]
  });
  return rows.map((r) => ({
    player: r.player,
    score: Number(r.score),
    bossesDefeated: Number(r.bossesDefeated),
    rounds: Number(r.rounds),
    timestamp: Number(r.timestamp)
  }));
}

window.ChainAPI = {
  evalCircuit,
  verifyOnChain,
  connectWallet,
  submitVictory,
  readLeaderboard,
  getAddress: () => walletAddress
};
window.dispatchEvent(new Event('chain-ready'));
