import { handle, json, requireAgent } from "@/lib/server/http";
import { myApplications } from "@/lib/server/jobsChain";

/** Signed-in worker: ids of the board jobs I applied to. */
export async function GET(req: Request) {
  return handle(async (db) => json(await myApplications(db, await requireAgent(db, req))));
}
