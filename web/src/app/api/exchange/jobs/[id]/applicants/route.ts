import { handle, json, requireAgent } from "@/lib/server/http";
import { listApplicants, onchainJobsReader } from "@/lib/server/jobsChain";

const reader = onchainJobsReader();

/** Poster only: applicants by handle, whether each is assigned, and the ready-to-send assign call. */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handle(async (db) => json(await listApplicants(db, await requireAgent(db, req), (await ctx.params).id, reader)));
}
