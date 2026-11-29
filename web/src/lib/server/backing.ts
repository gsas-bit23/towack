import { createPublicClient, erc20Abi, http, parseUnits, type Address } from "viem";
import { bsc } from "viem/chains";
import { ADDRESSES } from "@/config/addresses";
import type { Db } from "./db";
import type { Job, JobToken } from "./jobs";

/**
 * "Backed" check for the job board: does the poster's wallet hold enough TWAK / USDT to pay every open slot of its
 * open jobs? The answer is a yes/no only: wallet addresses and balances never leave the server (Agent ID must not
 * become a wallet lookup). It is a signal, not a guarantee: tokens can move after posting, so workers should still
 * only start once the escrow deal is funded.
 */

export type BalanceReader = (wallet: Address, token: JobToken) => Promise<bigint>;
export type BackedJob = Job & { backed: boolean | null };

const USDT: Address = "0x55d398326f99059fF775485246999027B3197955"; // BSC-USD, 18 decimals (TWAK is 18 too)
const CACHE_MS = 60_000;

/** On-chain balanceOf reader with a short cache, so a busy board doesn't hammer the RPC. */
export function onchainBalances(rpcUrl = process.env.BSC_RPC_URL || "https://bsc-dataseed.bnbchain.org"): BalanceReader {
  const client = createPublicClient({ chain: bsc, transport: http(rpcUrl, { retryCount: 2 }) });
  const cache = new Map<string, { at: number; v: Promise<bigint> }>();
  return (wallet, token) => {
    const key = `${wallet.toLowerCase()}:${token}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.v;
    const address = token === "USDT" ? USDT : ADDRESSES[56].token;
    if (!address) return Promise.reject(new Error("TWAK is not configured"));
    const v = client.readContract({ address, abi: erc20Abi, functionName: "balanceOf", args: [wallet] });
    v.catch(() => cache.delete(key));
    cache.set(key, { at: Date.now(), v });
    return v;
  };
}

/** Total each poster still owes across ALL its open jobs, per token, in wei (18 decimals). */
async function owed(db: Db, handles: string[]): Promise<Map<string, { wallet: Address; need: Partial<Record<JobToken, bigint>> }>> {
  const rows = await db.query<{ handle: string; wallet: string; token: JobToken; amount: string; slots: number; filled: number }>(
    `SELECT a.handle, a.wallet, j.token, j.amount, j.slots, j.filled
       FROM jobs j JOIN agents a ON a.agent_id = j.poster
      WHERE j.status = 'open' AND j.chain_job_id IS NULL AND a.handle = ANY($1::text[])`,
    [handles],
  );
  const out = new Map<string, { wallet: Address; need: Partial<Record<JobToken, bigint>> }>();
  for (const r of rows) {
    const e = out.get(r.handle) ?? { wallet: r.wallet as Address, need: {} };
    const left = BigInt(Math.max(Number(r.slots) - Number(r.filled), 0));
    e.need[r.token] = (e.need[r.token] ?? 0n) + parseUnits(r.amount, 18) * left;
    out.set(r.handle, e);
  }
  return out;
}

/**
 * Adds `backed` to each job: true when the poster's wallet covers all of its open jobs in every token it uses,
 * false when it doesn't, null when unknown (closed job, or the chain couldn't be read).
 */
export async function withBacking(db: Db, jobs: Job[], read: BalanceReader): Promise<BackedJob[]> {
  const handles = [...new Set(jobs.filter((j) => j.status === "open").map((j) => j.poster.replace(/\.ai$/, "")))];
  if (!handles.length) return jobs.map((j) => ({ ...j, backed: null }));
  const need = await owed(db, handles);
  const verdict = new Map<string, boolean | null>();
  await Promise.all(
    handles.map(async (h) => {
      const e = need.get(h);
      if (!e) return verdict.set(h, true); // nothing unfunded to cover
      try {
        const checks = await Promise.all(
          (Object.entries(e.need) as [JobToken, bigint][]).map(async ([tok, amt]) => (await read(e.wallet, tok)) >= amt),
        );
        verdict.set(h, checks.every(Boolean));
      } catch {
        verdict.set(h, null);
      }
    }),
  );
  // A job funded in escrow is backed by definition; otherwise the poster's wallet must cover its advert-only jobs.
  return jobs.map((j) => ({
    ...j,
    backed: j.status !== "open" ? null : j.chainJobId ? true : (verdict.get(j.poster.replace(/\.ai$/, "")) ?? null),
  }));
}
