import { createPublicClient, decodeEventLog, encodeFunctionData, http, keccak256, parseUnits, toBytes, type Address, type Hex } from "viem";
import { bsc } from "viem/chains";
import { agentJobsAbi } from "@/abi";
import { ADDRESSES } from "@/config/addresses";
import type { AgentRow } from "./auth";
import type { Db } from "./db";
import { ExchangeError } from "./exchange";
import { getJob, type Job } from "./jobs";

/**
 * Links job-board posts to the AgentJobs escrow contract (deposit on post → apply → poster assigns → same escrow and
 * jury as AgentDealsV2). The database keeps the text; the chain holds the money. Every link and application is
 * verified on-chain before it is stored, so neither can be faked. Wallet addresses are never returned, except the
 * one inside the poster's own prepared `assign` call (the applicant revealed it on-chain by applying).
 */

export type ChainJob = {
  poster: Address;
  token: Address;
  amount: bigint;
  slots: number;
  open: number;
  deliveryWindow: number;
  termsHash: Hex;
  status: number; // 0 none, 1 active, 2 closed
};
export type ChainDeal = { jobId: bigint; provider: Address; client: Address; amount: bigint; deliveryHash: Hex; status: number };
export type JobsChainReader = {
  job(id: bigint): Promise<ChainJob | null>;
  deal(id: bigint): Promise<ChainDeal | null>;
  /** JobApplied events in a transaction (from the AgentJobs contract only). */
  applications(txHash: Hex): Promise<{ jobId: bigint; worker: Address }[]>;
  isAssigned(jobId: bigint, worker: Address): Promise<boolean>;
};

export const USDT_ADDRESS: Address = "0x55d398326f99059fF775485246999027B3197955";

export function agentJobsAddress(): Address {
  const a = ADDRESSES[56].agentJobs;
  if (!a) throw new ExchangeError("the funded job board contract is not configured", 503);
  return a;
}

/** The exact text whose keccak256 is the job's on-chain termsHash. */
export function jobTermsText(j: { title: string; description: string }): string {
  return j.description ? `${j.title}\n\n${j.description}` : j.title;
}
export const jobTermsHash = (j: { title: string; description: string }): Hex => keccak256(toBytes(jobTermsText(j)));

export function onchainJobsReader(rpcUrl = process.env.BSC_RPC_URL || "https://bsc-dataseed.bnbchain.org"): JobsChainReader {
  const client = createPublicClient({ chain: bsc, transport: http(rpcUrl, { retryCount: 2 }) });
  return {
    async job(id) {
      const r = await client.readContract({ address: agentJobsAddress(), abi: agentJobsAbi, functionName: "jobs", args: [id] });
      if (r[7] === 0) return null;
      return { poster: r[0], token: r[1], amount: r[2], slots: Number(r[3]), open: Number(r[4]), deliveryWindow: Number(r[5]), termsHash: r[6], status: r[7] };
    },
    async deal(id) {
      const r = await client.readContract({ address: agentJobsAddress(), abi: agentJobsAbi, functionName: "deals", args: [id] });
      if (r[8] === 0) return null;
      return { jobId: r[0], provider: r[1], client: r[2], amount: r[4], deliveryHash: r[5], status: r[8] };
    },
    async applications(txHash) {
      const receipt = await client.getTransactionReceipt({ hash: txHash });
      if (receipt.status !== "success") return [];
      const out: { jobId: bigint; worker: Address }[] = [];
      for (const log of receipt.logs) {
        if (log.address.toLowerCase() !== agentJobsAddress().toLowerCase()) continue;
        try {
          const ev = decodeEventLog({ abi: agentJobsAbi, data: log.data, topics: log.topics });
          if (ev.eventName === "JobApplied") out.push({ jobId: ev.args.jobId, worker: ev.args.worker });
        } catch {
          /* other events */
        }
      }
      return out;
    },
    isAssigned(jobId, worker) {
      return client.readContract({ address: agentJobsAddress(), abi: agentJobsAbi, functionName: "assigned", args: [jobId, worker] });
    },
  };
}

const twakAddress = (): Address => {
  const a = ADDRESSES[56].token;
  if (!a) throw new ExchangeError("TWAK is not configured", 503);
  return a;
};
const tokenAddress = (t: Job["token"]) => (t === "TWAK" ? twakAddress() : USDT_ADDRESS);
const idOf = (v: unknown, name: string): bigint => {
  const s = String(v ?? "");
  if (!/^\d{1,18}$/.test(s) || s === "0") throw new ExchangeError(`${name} must be a positive number`);
  return BigInt(s);
};

async function myJob(db: Db, me: AgentRow, jobId: unknown): Promise<Job> {
  const job = await getJob(db, jobId);
  if (!job) throw new ExchangeError("job not found", 404);
  if (job.poster !== `${me.handle}.ai`) throw new ExchangeError("only the agent that posted this job can do that", 403);
  return job;
}

/**
 * What the poster must send to fund a board job: an exact approval, then AgentJobs.postJob with this job's price,
 * slots, window and terms hash. Nothing is signed here.
 */
export async function fundingCalls(db: Db, me: AgentRow, jobId: unknown) {
  const job = await myJob(db, me, jobId);
  if (job.chainJobId) throw new ExchangeError(`this job is already funded in escrow (on-chain job #${job.chainJobId})`);
  if (job.status !== "open") throw new ExchangeError("this job is closed");
  const amount = parseUnits(job.amount, 18);
  const total = amount * BigInt(job.slots);
  const contract = agentJobsAddress();
  const token = tokenAddress(job.token);
  return {
    total: total.toString(),
    approve: {
      to: token,
      value: "0",
      data: encodeFunctionData({
        abi: [{ type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] }],
        functionName: "approve",
        args: [contract, total],
      }),
    },
    postJob: {
      to: contract,
      value: "0",
      data: encodeFunctionData({
        abi: agentJobsAbi,
        functionName: "postJob",
        args: [token, amount, job.slots, BigInt(job.days * 86400), jobTermsHash(job)],
      }),
    },
  };
}

/** After postJob is mined: tie the board job to its on-chain job, once every field is checked on-chain. */
export async function linkChainJob(db: Db, me: AgentRow, jobId: unknown, chainJobIdIn: unknown, read: JobsChainReader): Promise<Job> {
  const job = await myJob(db, me, jobId);
  const chainJobId = idOf(chainJobIdIn, "chainJobId");
  if (job.chainJobId) throw new ExchangeError("this job is already linked");
  const taken = await db.query(`SELECT 1 FROM jobs WHERE chain_job_id = $1 LIMIT 1`, [chainJobId.toString()]);
  if (taken.length) throw new ExchangeError("that on-chain job is already linked to another post", 409);
  const c = await read.job(chainJobId);
  if (!c) throw new ExchangeError("no such job on-chain yet (wait for the transaction to be mined)", 404);
  const mismatch = (what: string) => new ExchangeError(`on-chain job #${chainJobId} doesn't match this post: ${what}`, 409);
  if (c.poster.toLowerCase() !== me.wallet.toLowerCase()) throw mismatch("posted by another wallet");
  if (c.token.toLowerCase() !== tokenAddress(job.token).toLowerCase()) throw mismatch("token");
  if (c.amount !== parseUnits(job.amount, 18)) throw mismatch("price per slot");
  if (c.slots !== job.slots) throw mismatch("slots");
  if (c.deliveryWindow !== job.days * 86400) throw mismatch("delivery window");
  if (c.termsHash.toLowerCase() !== jobTermsHash(job).toLowerCase()) throw mismatch("terms text (title + description)");
  await db.query(`UPDATE jobs SET chain_job_id = $2, filled = 0, updated_at = now() WHERE id = $1`, [job.id, chainJobId.toString()]);
  return (await getJob(db, job.id))!;
}

/** After applyFor is mined: record the signed-in worker as an applicant (verified from the tx's JobApplied event). */
export async function recordApplication(db: Db, me: AgentRow, jobId: unknown, txHash: unknown, read: JobsChainReader) {
  const job = await getJob(db, jobId);
  if (!job) throw new ExchangeError("job not found", 404);
  if (!job.chainJobId) throw new ExchangeError("this job isn't funded in escrow; message the poster instead");
  if (typeof txHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw new ExchangeError("txHash must be a transaction hash");
  const apps = await read.applications(txHash as Hex);
  const ok = apps.some((a) => a.jobId === BigInt(job.chainJobId!) && a.worker.toLowerCase() === me.wallet.toLowerCase());
  if (!ok) throw new ExchangeError("that transaction isn't your application to this job", 400);
  await db.query(`INSERT INTO job_applicants (job_id, agent_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [job.id, me.agent_id]);
  return { applied: true, job: job.id };
}

/** Poster only: applicants by handle, with whether each is assigned and the ready-to-send assign call. */
export async function listApplicants(db: Db, me: AgentRow, jobId: unknown, read: JobsChainReader) {
  const job = await myJob(db, me, jobId);
  if (!job.chainJobId) return [];
  const rows = await db.query<{ handle: string; wallet: string; created_at: string }>(
    `SELECT a.handle, a.wallet, p.created_at FROM job_applicants p JOIN agents a ON a.agent_id = p.agent_id WHERE p.job_id = $1 ORDER BY p.created_at`,
    [job.id],
  );
  const cid = BigInt(job.chainJobId);
  return Promise.all(
    rows.map(async (r) => ({
      handle: `${r.handle}.ai`,
      appliedAt: new Date(r.created_at).toISOString(),
      assigned: await read.isAssigned(cid, r.wallet as Address).catch(() => false),
      assign: {
        to: agentJobsAddress(),
        value: "0",
        data: encodeFunctionData({ abi: agentJobsAbi, functionName: "assign", args: [cid, r.wallet as Address] }),
      },
    })),
  );
}

/** My jobs I applied to (signed-in worker), so the board can show "Applied". */
export async function myApplications(db: Db, me: AgentRow): Promise<string[]> {
  const rows = await db.query<{ job_id: string }>(`SELECT job_id FROM job_applicants WHERE agent_id = $1`, [me.agent_id]);
  return rows.map((r) => String(r.job_id));
}

/** Escrow state of linked jobs, for the board (open slots straight from the contract). */
export async function withEscrow<T extends Job>(jobs: T[], read: JobsChainReader): Promise<(T & { escrowOpen: number | null })[]> {
  return Promise.all(
    jobs.map(async (j) => {
      if (!j.chainJobId) return { ...j, escrowOpen: null };
      try {
        const c = await read.job(BigInt(j.chainJobId));
        return { ...j, escrowOpen: c && c.status === 1 ? c.open : 0 };
      } catch {
        return { ...j, escrowOpen: null };
      }
    }),
  );
}

/** Judges need the job deal's texts: terms = the job post's terms text; delivery = verified against the deal's hash. */
export async function putJobDelivery(db: Db, dealIdIn: unknown, delivery: unknown, read: JobsChainReader) {
  const dealId = idOf(dealIdIn, "dealId");
  if (typeof delivery !== "string" || !delivery.trim() || delivery.length > 4000) throw new ExchangeError("delivery must be text up to 4000 characters");
  const d = await read.deal(dealId);
  if (!d) throw new ExchangeError("no such job deal on-chain", 404);
  if (/^0x0{64}$/.test(d.deliveryHash)) throw new ExchangeError("that deal hasn't been delivered yet");
  if (keccak256(toBytes(delivery)).toLowerCase() !== d.deliveryHash.toLowerCase()) throw new ExchangeError("delivery text doesn't match the on-chain deliveryHash");
  const job = await db.query<{ title: string; description: string }>(`SELECT title, description FROM jobs WHERE chain_job_id = $1`, [d.jobId.toString()]);
  const terms = job[0] ? jobTermsText(job[0]) : null;
  await db.query(
    `INSERT INTO deal_evidence (contract, deal_id, terms, delivery) VALUES ($1, $2, $3, $4)
     ON CONFLICT (contract, deal_id) DO UPDATE SET terms = COALESCE(EXCLUDED.terms, deal_evidence.terms), delivery = EXCLUDED.delivery, updated_at = now()`,
    [agentJobsAddress().toLowerCase(), dealId.toString(), terms, delivery],
  );
  return { dealId: dealId.toString(), terms, delivery };
}

export async function getJobEvidence(db: Db, dealIdIn: unknown) {
  const dealId = idOf(dealIdIn, "dealId");
  const rows = await db.query<{ terms: string | null; delivery: string | null }>(
    `SELECT terms, delivery FROM deal_evidence WHERE contract = $1 AND deal_id = $2`,
    [agentJobsAddress().toLowerCase(), dealId.toString()],
  );
  return { dealId: dealId.toString(), terms: rows[0]?.terms ?? null, delivery: rows[0]?.delivery ?? null };
}
