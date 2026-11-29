import { handle, json, readJson, requireAgent } from "@/lib/server/http";
import { onchainJobsReader, recordApplication } from "@/lib/server/jobsChain";

const reader = onchainJobsReader();

/** Worker, after AgentJobs.applyFor is mined: { txHash } records the application (verified from the tx's event). */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handle(async (db) => {
    const me = await requireAgent(db, req);
    const body = await readJson(req);
    return json(await recordApplication(db, me, (await ctx.params).id, body.txHash, reader));
  });
}
