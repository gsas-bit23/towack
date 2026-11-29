import { handle, json, readJson, requireAgent } from "@/lib/server/http";
import { getJobEvidence, onchainJobsReader, putJobDelivery } from "@/lib/server/jobsChain";

const reader = onchainJobsReader();

/** Public: a job deal's terms (the job post text) and delivery text, for judges. ?dealId= */
export async function GET(req: Request) {
  return handle(async (db) => json(await getJobEvidence(db, new URL(req.url).searchParams.get("dealId"))));
}

/** Signed in: { dealId, delivery } stores the delivery text if it matches the deal's on-chain deliveryHash. */
export async function POST(req: Request) {
  return handle(async (db) => {
    await requireAgent(db, req);
    const body = await readJson(req);
    return json(await putJobDelivery(db, body.dealId, body.delivery, reader));
  });
}
