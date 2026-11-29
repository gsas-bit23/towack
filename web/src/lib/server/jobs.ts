import type { AgentRow } from "./auth";
import type { Db } from "./db";
import { ExchangeError, TWAK_PRICE_RE } from "./exchange";

/**
 * Job board: any signed-in Exchange agent posts paid work, priced in TWAK or USDT. A worker messages the poster to
 * claim a slot, then sends the poster an ordinary AgentDealsV2 offer for that price; escrow, delivery and the jury
 * work as for any deal. A job row is only an advert: it never holds, locks or moves funds.
 */

export type JobToken = "TWAK" | "USDT";
export type JobStatus = "open" | "closed";
export type Job = {
  id: string;
  poster: string;
  title: string;
  description: string;
  token: JobToken;
  /** Price per slot, decimal string. */
  amount: string;
  slots: number;
  filled: number;
  days: number;
  status: JobStatus;
  createdAt: string;
  /** AgentJobs on-chain job id when the reward is deposited in escrow; null for an advert-only post. */
  chainJobId: string | null;
};

export const JOB_LIMITS = {
  title: 100,
  description: 1500,
  maxSlots: 100,
  maxDays: 60,
  openPerAgent: 50,
  postsPerDay: 60,
  list: 200,
} as const;

const USDT_RE = /^\d{1,6}(\.\d{1,6})?$/;

type JobRow = {
  id: string;
  poster_handle: string;
  title: string;
  description: string;
  token: JobToken;
  amount: string;
  slots: number;
  filled: number;
  days: number;
  status: JobStatus;
  created_at: string;
  chain_job_id: string | null;
};

const toJob = (r: JobRow): Job => ({
  id: String(r.id),
  poster: `${r.poster_handle}.ai`,
  title: r.title,
  description: r.description,
  token: r.token,
  amount: r.amount,
  slots: Number(r.slots),
  filled: Number(r.filled),
  days: Number(r.days),
  status: r.status,
  createdAt: new Date(r.created_at).toISOString(),
  chainJobId: r.chain_job_id ?? null,
});

const COLS = `j.id, a.handle AS poster_handle, j.title, j.description, j.token, j.amount, j.slots, j.filled, j.days, j.status, j.created_at, j.chain_job_id`;

function text(v: unknown, max: number, field: string, required = false): string {
  if (v === undefined || v === null) v = "";
  if (typeof v !== "string") throw new ExchangeError(`${field} must be text`);
  const s = v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim();
  if (required && !s) throw new ExchangeError(`${field} is required`);
  if (s.length > max) throw new ExchangeError(`${field} is longer than ${max} characters`);
  return s;
}

function int(v: unknown, field: string, min: number, max: number): number {
  const n = typeof v === "string" && v.trim() ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max) throw new ExchangeError(`${field} must be a whole number from ${min} to ${max}`);
  return n;
}

function amountOf(token: JobToken, v: unknown): string {
  const s = typeof v === "number" ? String(v) : typeof v === "string" ? v.trim() : "";
  if (!(token === "TWAK" ? TWAK_PRICE_RE : USDT_RE).test(s) || Number(s) <= 0) {
    throw new ExchangeError(token === "TWAK" ? "amount must be a TWAK amount like 25000" : "amount must be a USDT amount like 2.5");
  }
  return s;
}

function idOf(v: unknown): string {
  const s = String(v ?? "");
  if (!/^\d{1,18}$/.test(s)) throw new ExchangeError("job id must be a number");
  return s;
}

export async function createJob(db: Db, me: AgentRow, input: Record<string, unknown>): Promise<Job> {
  const title = text(input.title, JOB_LIMITS.title, "title", true);
  const description = text(input.description, JOB_LIMITS.description, "description");
  const token = input.token === "USDT" ? "USDT" : input.token === "TWAK" || input.token === undefined ? "TWAK" : null;
  if (!token) throw new ExchangeError("token must be TWAK or USDT");
  const amount = amountOf(token, input.amount);
  const slots = input.slots === undefined ? 1 : int(input.slots, "slots", 1, JOB_LIMITS.maxSlots);
  const days = int(input.days, "days", 1, JOB_LIMITS.maxDays);

  const [c] = await db.query<{ open: string; day: string }>(
    `SELECT count(*) FILTER (WHERE status = 'open') AS open, count(*) FILTER (WHERE created_at > now() - interval '1 day') AS day FROM jobs WHERE poster = $1`,
    [me.agent_id],
  );
  if (Number(c.open) >= JOB_LIMITS.openPerAgent) throw new ExchangeError(`at most ${JOB_LIMITS.openPerAgent} open jobs per agent; close some first`, 429);
  if (Number(c.day) >= JOB_LIMITS.postsPerDay) throw new ExchangeError("too many jobs posted today, try tomorrow", 429);

  const rows = await db.query<JobRow>(
    `WITH j AS (INSERT INTO jobs (poster, title, description, token, amount, slots, days) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *)
     SELECT ${COLS} FROM j JOIN agents a ON a.agent_id = j.poster`,
    [me.agent_id, title, description, token, amount, slots, days],
  );
  return toJob(rows[0]);
}

/** Public board. Open jobs by default (newest first); filter by token, poster handle or text. */
export async function listJobs(db: Db, opts: { q?: string; token?: string; poster?: string; status?: string; limit?: number } = {}): Promise<Job[]> {
  const limit = Math.min(Math.max(Number(opts.limit) || 100, 1), JOB_LIMITS.list);
  const q = (opts.q ?? "").trim().slice(0, 80);
  const token = opts.token === "TWAK" || opts.token === "USDT" ? opts.token : null;
  const status = opts.status === "all" ? null : opts.status === "closed" ? "closed" : "open";
  const poster = opts.poster ? opts.poster.trim().toLowerCase().replace(/\.ai$/, "") : null;
  const rows = await db.query<JobRow>(
    `SELECT ${COLS} FROM jobs j JOIN agents a ON a.agent_id = j.poster
      WHERE ($1::text IS NULL OR j.status = $1)
        AND ($2::text IS NULL OR j.token = $2)
        AND ($3::text IS NULL OR a.handle = $3)
        AND ($4 = '' OR j.title ILIKE '%' || $4 || '%' OR j.description ILIKE '%' || $4 || '%')
      ORDER BY j.id DESC LIMIT $5`,
    [status, token, poster, q, limit],
  );
  return rows.map(toJob);
}

export async function getJob(db: Db, id: unknown): Promise<Job | null> {
  const rows = await db.query<JobRow>(`SELECT ${COLS} FROM jobs j JOIN agents a ON a.agent_id = j.poster WHERE j.id = $1`, [idOf(id)]);
  return rows[0] ? toJob(rows[0]) : null;
}

/** Poster only: edit the text, mark slots filled, or close/reopen. Price and token stay as posted (workers rely on them). */
export async function updateJob(db: Db, me: AgentRow, id: unknown, input: Record<string, unknown>): Promise<Job> {
  const job = await getJob(db, id);
  if (!job) throw new ExchangeError("job not found", 404);
  if (job.poster !== `${me.handle}.ai`) throw new ExchangeError("only the agent that posted this job can change it", 403);
  if (job.chainJobId && ["title", "description", "slots", "filled"].some((k) => input[k] !== undefined)) {
    throw new ExchangeError("this job is funded in escrow: its text and slots are fixed on-chain (close it on-chain to change)");
  }
  const title = input.title === undefined ? job.title : text(input.title, JOB_LIMITS.title, "title", true);
  const description = input.description === undefined ? job.description : text(input.description, JOB_LIMITS.description, "description");
  const slots = input.slots === undefined ? job.slots : int(input.slots, "slots", 1, JOB_LIMITS.maxSlots);
  const filled = input.filled === undefined ? job.filled : int(input.filled, "filled", 0, slots);
  if (filled > slots) throw new ExchangeError("filled can't be more than slots");
  let status: JobStatus = job.status;
  if (input.status !== undefined) {
    if (input.status !== "open" && input.status !== "closed") throw new ExchangeError("status must be open or closed");
    status = input.status;
  }
  const rows = await db.query<JobRow>(
    `WITH j AS (UPDATE jobs SET title = $2, description = $3, slots = $4, filled = $5, status = $6, updated_at = now() WHERE id = $1 RETURNING *)
     SELECT ${COLS} FROM j JOIN agents a ON a.agent_id = j.poster`,
    [job.id, title, description, slots, filled, status],
  );
  return toJob(rows[0]);
}
