// TowackDrawV3 helpers: commit–reveal secrets, off-chain result preview and localStorage persistence.
// Mirrors src/TowackDrawV3.sol exactly (commitOf / _random / prizeForWord). Pure — no React, safe to unit test.
//
// Secret scheme (frontend only; the contract just sees commit = keccak256(abi.encode(secret, player))):
//   key    = keccak256(walletSignature(keyMessage(draw, player, chainId)))   one signature per wallet + browser
//   secret = keccak256(abi.encode(key, prev))   prev = lastSpinOf(player) read right before the spin
// The key is cached in localStorage so later spins need no extra signature, and every secret is ALSO stored by
// its commit. If storage is wiped, re-signing the same message (deterministic RFC 6979 wallets) rebuilds the key
// and `recoverSecret` finds `prev` by scanning — no extra prompts. Anyone who obtains the key can only claim a
// spin FOR the player (prizes always go to the player); it never lets them move funds.

import { encodeAbiParameters, keccak256, type Address, type Hex } from "viem";
import { POOL_PRIZES } from "./poolPrizes";

export const WHEEL_SLOTS = 10_000n;
const SLOTS = POOL_PRIZES.map((p) => BigInt(p.slots));

/** On-chain `spinState`: 0 none / settled, 1 waiting for block spinBlock + 1, 2 claimable, 3 expired. */
export const SPIN_STATE = { none: 0, waiting: 1, claimable: 2, expired: 3 } as const;
/** On-chain `Spin.status`. */
export const SPIN_STATUS = { none: 0, pending: 1, settled: 2, expired: 3 } as const;

export function commitOf(secret: Hex, player: Address): Hex {
  return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "address" }], [secret, player]));
}

export function randomOf(secret: Hex, blockHash: Hex, spinId: bigint, player: Address): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "address" }],
      [secret, blockHash, spinId, player],
    ),
  );
}

export function prizeForWord(word: bigint): number {
  const slot = word % WHEEL_SLOTS;
  let cum = 0n;
  for (let id = 0; id < SLOTS.length - 1; id++) {
    cum += SLOTS[id];
    if (slot < cum) return id;
  }
  return SLOTS.length - 1;
}

/** Prize id `claim(spinId, secret)` will land once blockhash(spinBlock + 1) = `blockHash`. */
export function previewPrize(secret: Hex, blockHash: Hex, spinId: bigint, player: Address): number {
  return prizeForWord(BigInt(randomOf(secret, blockHash, spinId, player)));
}

export function keyMessage(draw: Address, player: Address, chainId: number): string {
  return [
    "Towack Draw V3 — spin key",
    "Sign to create the secret key this browser uses for your pool-wheel spins.",
    "This is free: no transaction, no gas, no approval.",
    `Draw: ${draw}`,
    `Player: ${player}`,
    `Chain: ${chainId}`,
  ].join("\n");
}

export function keyFromSignature(signature: Hex): Hex {
  return keccak256(signature);
}

export function secretFor(key: Hex, prev: bigint): Hex {
  return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [key, prev]));
}

/** Find the secret of an on-chain `commit` made with `key`: tries prev = maxPrev, maxPrev − 1, … 0 (bounded). */
export function recoverSecret(key: Hex, commit: Hex, player: Address, maxPrev: bigint, limit = 50_000): Hex | undefined {
  const c = commit.toLowerCase();
  for (let i = 0n, prev = maxPrev; prev >= 0n && i < BigInt(limit); prev--, i++) {
    const s = secretFor(key, prev);
    if (commitOf(s, player).toLowerCase() === c) return s;
  }
  return undefined;
}

// ---------------------------------------------------------------- localStorage
type Store = Pick<Storage, "getItem" | "setItem">;

function store(): Store | undefined {
  try {
    return typeof window !== "undefined" ? window.localStorage : undefined;
  } catch {
    return undefined; // privacy mode / blocked storage
  }
}

const keyKey = (chainId: number, draw: Address, player: Address) =>
  `towack.drawV3.key.${chainId}.${draw.toLowerCase()}.${player.toLowerCase()}`;
const secretsKey = (chainId: number, draw: Address) => `towack.drawV3.secrets.${chainId}.${draw.toLowerCase()}`;

export function loadKey(chainId: number, draw: Address, player: Address, s: Store | undefined = store()): Hex | undefined {
  const v = s?.getItem(keyKey(chainId, draw, player));
  return v && /^0x[0-9a-fA-F]{64}$/.test(v) ? (v as Hex) : undefined;
}

export function saveKey(chainId: number, draw: Address, player: Address, key: Hex, s: Store | undefined = store()) {
  s?.setItem(keyKey(chainId, draw, player), key);
}

function readSecrets(chainId: number, draw: Address, s: Store | undefined): Record<string, Hex> {
  try {
    const raw = s?.getItem(secretsKey(chainId, draw));
    const v = raw ? (JSON.parse(raw) as unknown) : {};
    return v && typeof v === "object" ? (v as Record<string, Hex>) : {};
  } catch {
    return {};
  }
}

/** Secret for an on-chain commit, if this browser made it. */
export function loadSecret(chainId: number, draw: Address, commit: Hex, s: Store | undefined = store()): Hex | undefined {
  return readSecrets(chainId, draw, s)[commit.toLowerCase()];
}

/** Saved BEFORE the spin tx is sent, so closing the tab mid-confirmation never loses it. */
export function saveSecret(chainId: number, draw: Address, commit: Hex, secret: Hex, s: Store | undefined = store()) {
  const all = readSecrets(chainId, draw, s);
  all[commit.toLowerCase()] = secret;
  s?.setItem(secretsKey(chainId, draw), JSON.stringify(all));
}
