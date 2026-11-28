import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import {
  commitOf,
  keyFromSignature,
  keyMessage,
  loadKey,
  loadSecret,
  prizeForWord,
  previewPrize,
  randomOf,
  recoverSecret,
  saveKey,
  saveSecret,
  secretFor,
} from "./drawV3";

// Vectors from `cast keccak $(cast abi-encode ...)` — the exact encodings TowackDrawV3.sol uses.
const S = "0x0000000000000000000000000000000000000000000000000000000000000001" as Hex;
const P = "0x00000000000000000000000000000000000000aa" as Address;
const H = "0x00000000000000000000000000000000000000000000000000000000000000bb" as Hex;

function memStore() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}

describe("drawV3 commit / random (matches Solidity)", () => {
  it("commitOf = keccak256(abi.encode(secret, player))", () => {
    expect(commitOf(S, P)).toBe("0xf28a97a57f6e98e528d06cfd912b1558885d800ffb32673ff157763eb04eca10");
  });

  it("randomOf = keccak256(abi.encode(secret, blockhash, spinId, player)) and lands tier 3 (slot 8524)", () => {
    expect(randomOf(S, H, 7n, P)).toBe("0x931e03cd6c90bba1227dcc9c6835a7c934813b081f1f741a7f88bfcd6ae7131c");
    expect(previewPrize(S, H, 7n, P)).toBe(3);
  });

  it("secretFor = keccak256(abi.encode(key, prev))", () => {
    expect(secretFor(H, 5n)).toBe("0xb495a7815b2faa69f1393f5c77390cd729bcf7cef160bb6feea6e292545cd7f7");
  });

  it("prizeForWord walks the DrawV2 table boundaries", () => {
    const firsts = [0n, 2_100n, 5_300n, 7_500n, 8_900n, 9_700n, 9_900n];
    firsts.forEach((w, id) => {
      expect(prizeForWord(w)).toBe(id);
      if (id > 0) expect(prizeForWord(w - 1n)).toBe(id - 1);
    });
    expect(prizeForWord(9_999n)).toBe(6);
    expect(prizeForWord(10_000n)).toBe(0);
  });
});

describe("drawV3 key + secret storage", () => {
  it("derives a stable key from a signature and a message bound to draw / player / chain", () => {
    const msg = keyMessage(P, P, 56);
    expect(msg).toContain("Chain: 56");
    expect(msg).toContain(P);
    expect(keyFromSignature("0x1234")).toBe(keyFromSignature("0x1234"));
  });

  it("recovers the secret by scanning prev", () => {
    const key = keyFromSignature("0xabcdef");
    const secret = secretFor(key, 41n);
    expect(recoverSecret(key, commitOf(secret, P), P, 100n)).toBe(secret);
    expect(recoverSecret(key, commitOf(secret, P), P, 40n)).toBeUndefined();
  });

  it("stores the key per player and secrets by commit (case-insensitive)", () => {
    const st = memStore();
    expect(loadKey(56, P, P, st)).toBeUndefined();
    saveKey(56, P, P, H, st);
    expect(loadKey(56, P, P, st)).toBe(H);
    const c = commitOf(S, P);
    saveSecret(56, P, c, S, st);
    expect(loadSecret(56, P, c.toUpperCase().replace("0X", "0x") as Hex, st)).toBe(S);
    expect(loadSecret(97, P, c, st)).toBeUndefined();
  });
});
