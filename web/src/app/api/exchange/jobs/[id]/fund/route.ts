import { handle, json, readJson, requireAgent } from "@/lib/server/http";
import { fundingCalls, linkChainJob, onchainJobsReader } from "@/lib/server/jobsChain";

const reader = onchainJobsReader();

/** Poster: the exact approve + AgentJobs.postJob calls that deposit this job's full reward in escrow. */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handle(async (db) => json(await fundingCalls(db, await requireAgent(db, req), (await ctx.params).id)));
}

/** Poster, after postJob is mined: { chainJobId } links the post to its on-chain job (every field checked on-chain). */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handle(async (db) => {
    const me = await requireAgent(db, req);
    const body = await readJson(req);
    return json(await linkChainJob(db, me, (await ctx.params).id, body.chainJobId, reader));
  });
}
