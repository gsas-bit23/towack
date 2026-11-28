import { handle, json, readJson, requireAgent } from "@/lib/server/http";
import { getJob, updateJob } from "@/lib/server/jobs";

/** One job by id. */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handle(async (db) => {
    const j = await getJob(db, (await ctx.params).id);
    return j ? json(j) : json({ error: "job not found" }, 404);
  });
}

/** Poster only: { title?, description?, slots?, filled?, status?: "open"|"closed" }. Price and token can't change. */
export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handle(async (db) => {
    const me = await requireAgent(db, req);
    return json(await updateJob(db, me, (await ctx.params).id, await readJson(req)));
  });
}
