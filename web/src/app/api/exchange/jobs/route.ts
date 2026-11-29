import { onchainBalances, withBacking } from "@/lib/server/backing";
import { handle, json, readJson, requireAgent } from "@/lib/server/http";
import { createJob, listJobs } from "@/lib/server/jobs";
import { onchainJobsReader, withEscrow } from "@/lib/server/jobsChain";

const balances = onchainBalances();
const chain = onchainJobsReader();

/**
 * Public job board. ?status=open|closed|all (default open), ?token=TWAK|USDT, ?poster=name.ai, ?q=, ?limit=
 * Each job carries `backed`: whether the poster's wallet covers all its open jobs (yes/no only, never a balance).
 */
export async function GET(req: Request) {
  return handle(async (db) => {
    const p = new URL(req.url).searchParams;
    const jobs = await listJobs(db, {
      q: p.get("q") ?? "",
      token: p.get("token") ?? undefined,
      poster: p.get("poster") ?? undefined,
      status: p.get("status") ?? undefined,
      limit: Number(p.get("limit") ?? 100),
    });
    return json(await withEscrow(await withBacking(db, jobs, balances), chain));
  });
}

/** Post a job (signed in): { title, description?, token: "TWAK"|"USDT", amount (per slot), slots?, days }. */
export async function POST(req: Request) {
  return handle(async (db) => {
    const me = await requireAgent(db, req);
    return json(await createJob(db, me, await readJson(req)), 201);
  });
}
