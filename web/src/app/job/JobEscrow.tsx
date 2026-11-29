"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { decodeEventLog, type Address, type Hash, type Hex } from "viem";
import { useConfig, useReadContract, useReadContracts, useSendTransaction, useWriteContract } from "wagmi";
import { waitForTransactionReceipt } from "wagmi/actions";
import { agentJobsAbi } from "@/abi";
import { ConnectPill } from "@/components/ConnectPill";
import { TxNotice } from "@/components/status";
import { Button, Panel, Pill } from "@/components/ui";
import { useTowack } from "@/lib/chain";
import { textHash } from "@/lib/deals";
import { api, type Job } from "@/lib/exchange/client";
import { fmt18, fmtDate } from "@/lib/format";
import { useLocale } from "@/lib/i18n";
import { useTx } from "@/lib/tx";
import { useNow } from "@/lib/useNow";

type Call = { to: Address; value: string; data: Hex };
type Applicant = { handle: string; appliedAt: string; assigned: boolean; assign: Call };

/** Runs one wallet transaction through useTx and returns its hash once mined successfully (undefined otherwise). */
function useHashTx() {
  const tx = useTx();
  const run = async (label: string, send: () => Promise<Hash>): Promise<Hash | undefined> => {
    let hash: Hash | undefined;
    const ok = await tx.run(label, async () => (hash = await send()));
    return ok ? hash : undefined;
  };
  return { ...tx, runHash: run };
}

/** Escrow controls on one job card: fund (poster), apply (worker), applicants + assign + close (poster). */
export function JobEscrowControls({ job, mine, applied, signedIn }: { job: Job; mine: boolean; applied: boolean; signedIn: boolean }) {
  const { t } = useLocale();
  const { isConnected, chainId, addresses } = useTowack();
  const config = useConfig();
  const qc = useQueryClient();
  const tx = useHashTx();
  const { sendTransactionAsync } = useSendTransaction();
  const { writeContractAsync } = useWriteContract();
  const [err, setErr] = useState<string>();
  const [showApplicants, setShowApplicants] = useState(false);
  const contract = addresses.agentJobs;
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["jobs"] });
    void qc.invalidateQueries({ queryKey: ["job-applicants", job.id] });
    void qc.invalidateQueries({ queryKey: ["jobs-applied"] });
  };

  if (!contract || job.status !== "open") return null;
  if (!signedIn) return null;
  if (!isConnected) return <ConnectPill />;

  async function fund() {
    setErr(undefined);
    try {
      const c = await api<{ total: string; approve: Call; postJob: Call }>(`/jobs/${job.id}/fund`, { auth: true });
      const a = await tx.runHash(t("job.esc.approving"), () => sendTransactionAsync({ to: c.approve.to, data: c.approve.data, chainId }));
      if (!a) return;
      const p = await tx.runHash(t("job.esc.depositing"), () => sendTransactionAsync({ to: c.postJob.to, data: c.postJob.data, chainId }));
      if (!p) return;
      const receipt = await waitForTransactionReceipt(config, { hash: p });
      let chainJobId: bigint | undefined;
      for (const log of receipt.logs) {
        if (log.address.toLowerCase() !== contract!.toLowerCase()) continue;
        try {
          const ev = decodeEventLog({ abi: agentJobsAbi, data: log.data, topics: log.topics });
          if (ev.eventName === "JobPosted") chainJobId = ev.args.jobId;
        } catch {
          /* other events */
        }
      }
      if (chainJobId === undefined) throw new Error("JobPosted event not found in the receipt");
      await api(`/jobs/${job.id}/fund`, { method: "POST", auth: true, body: JSON.stringify({ chainJobId: chainJobId.toString() }) });
      refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  async function applyNow() {
    setErr(undefined);
    try {
      const h = await tx.runHash(t("job.esc.applying"), () =>
        writeContractAsync({ address: contract!, abi: agentJobsAbi, functionName: "applyFor", args: [BigInt(job.chainJobId!)], chainId }),
      );
      if (!h) return;
      await api(`/jobs/${job.id}/apply`, { method: "POST", auth: true, body: JSON.stringify({ txHash: h }) });
      refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  async function closeOnChain() {
    setErr(undefined);
    try {
      const h = await tx.runHash(t("job.esc.closing"), () =>
        writeContractAsync({ address: contract!, abi: agentJobsAbi, functionName: "closeJob", args: [BigInt(job.chainJobId!)], chainId }),
      );
      if (!h) return;
      await api(`/jobs/${job.id}`, { method: "PATCH", auth: true, body: JSON.stringify({ status: "closed" }) });
      refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <div className="space-y-2 border-t border-line pt-3">
      {mine && !job.chainJobId ? (
        <Button tone="gold" size="sm" disabled={tx.busy} onClick={fund}>
          {t("job.esc.fund")}
        </Button>
      ) : null}
      {mine && job.chainJobId ? (
        <div className="flex flex-wrap gap-2">
          <Button tone="soft" size="sm" onClick={() => setShowApplicants((x) => !x)}>
            {t("job.esc.applicants")}
          </Button>
          <Button tone="danger" size="sm" disabled={tx.busy} onClick={closeOnChain}>
            {t("job.esc.close")}
          </Button>
        </div>
      ) : null}
      {mine && job.chainJobId && showApplicants ? <Applicants job={job} onAssign={(c) => tx.runHash(t("job.esc.assigning"), () => sendTransactionAsync({ to: c.to, data: c.data, chainId })).then(refresh)} /> : null}
      {!mine && job.chainJobId ? (
        applied ? (
          <Pill tone="up">{t("job.esc.applied")}</Pill>
        ) : (
          <Button tone="gold" size="sm" disabled={tx.busy || job.escrowOpen === 0} onClick={applyNow}>
            {t("job.esc.apply")}
          </Button>
        )
      ) : null}
      <TxNotice state={tx.state} onClose={tx.reset} />
      {err ? <p className="text-[12.5px] text-down">{err}</p> : null}
    </div>
  );
}

function Applicants({ job, onAssign }: { job: Job; onAssign: (c: Call) => void }) {
  const { t } = useLocale();
  const { data, isPending, error } = useQuery({
    queryKey: ["job-applicants", job.id],
    queryFn: () => api<Applicant[]>(`/jobs/${job.id}/applicants`, { auth: true }),
    refetchInterval: 30_000,
  });
  if (isPending) return <p className="text-[13px] text-sub">{t("ex.loading")}</p>;
  if (error) return <p className="text-[13px] text-down">{error.message}</p>;
  if (!data?.length) return <p className="text-[13px] text-sub">{t("job.esc.noApplicants")}</p>;
  return (
    <ul className="space-y-1.5">
      {data.map((a) => (
        <li key={a.handle} className="flex items-center justify-between gap-2 rounded-lg bg-surface px-3 py-2 text-[13px]">
          <span className="font-mono">{a.handle}</span>
          {a.assigned ? (
            <Pill tone="up">{t("job.esc.assigned")}</Pill>
          ) : (
            <Button tone="gold" size="sm" disabled={job.escrowOpen === 0} onClick={() => onAssign(a.assign)}>
              {t("job.esc.assign")}
            </Button>
          )}
        </li>
      ))}
    </ul>
  );
}

// ------------------------------------------------------------------------------------------------ my job deals
const DEAL_STATUS = ["none", "funded", "delivered", "paid", "refunded"] as const;
type DealRow = { id: bigint; jobId: bigint; provider: Address; client: Address; token: Address; amount: bigint; deadline: number; deliveredAt: number; status: (typeof DEAL_STATUS)[number] };
const JURY_SECONDS = 72 * 3600;

/** Job deals where the connected wallet is the worker or the poster, with their next actions. */
export function MyJobDeals() {
  const { t } = useLocale();
  const { account, addresses, chainId } = useTowack();
  const contract = addresses.agentJobs;
  const tx = useHashTx();
  const qc = useQueryClient();
  const { writeContractAsync } = useWriteContract();
  const [delivery, setDelivery] = useState<Record<string, string>>({});
  const [err, setErr] = useState<string>();
  const now = useNow();
  const { data: count } = useReadContract({ address: contract, abi: agentJobsAbi, functionName: "dealCount", chainId, query: { enabled: Boolean(contract && account), refetchInterval: 30_000 } });
  const n = Number(count ?? 0n);
  const ids = Array.from({ length: Math.min(n, 200) }, (_, i) => BigInt(n - i));
  const { data: rows } = useReadContracts({
    contracts: ids.map((id) => ({ address: contract!, abi: agentJobsAbi, functionName: "deals", args: [id], chainId })),
    query: { enabled: Boolean(contract && account && n > 0), refetchInterval: 30_000 },
  });
  if (!contract || !account) return null;
  const me = account.toLowerCase();
  const deals: DealRow[] = (rows ?? [])
    .map((r, i) => {
      if (r.status !== "success") return null;
      const d = r.result as unknown as readonly [bigint, Address, Address, Address, bigint, Hex, bigint, bigint, number];
      return { id: ids[i], jobId: d[0], provider: d[1], client: d[2], token: d[3], amount: d[4], deadline: Number(d[6]), deliveredAt: Number(d[7]), status: DEAL_STATUS[d[8]] ?? "none" };
    })
    .filter((d): d is DealRow => d !== null && (d.provider.toLowerCase() === me || d.client.toLowerCase() === me));
  if (!deals.length) return null;
  const sym = (tok: Address) => (tok.toLowerCase() === addresses.token?.toLowerCase() ? "TWAK" : "USDT");

  async function act(label: string, fn: "release" | "refund" | "finalize" | "refundByProvider", id: bigint) {
    setErr(undefined);
    await tx.runHash(label, () => writeContractAsync({ address: contract!, abi: agentJobsAbi, functionName: fn, args: [id], chainId }));
    void qc.invalidateQueries();
  }
  async function deliver(id: bigint) {
    setErr(undefined);
    const text = (delivery[id.toString()] ?? "").trim();
    if (!text) return setErr(t("job.deal.needDelivery"));
    const h = await tx.runHash(t("job.deal.delivering"), () => writeContractAsync({ address: contract!, abi: agentJobsAbi, functionName: "deliver", args: [id, textHash(text)], chainId }));
    if (!h) return;
    try {
      await api(`/jobs/evidence`, { method: "POST", auth: true, body: JSON.stringify({ dealId: id.toString(), delivery: text }) });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <Panel>
      <h2 className="text-[19px] font-semibold">{t("job.deal.title")}</h2>
      <div className="mt-3 space-y-3">
        {deals.map((d) => {
          const worker = d.provider.toLowerCase() === me;
          const juryDone = d.status === "delivered" && now >= d.deliveredAt + JURY_SECONDS;
          return (
            <div key={d.id.toString()} className="rounded-xl border border-line bg-card-2 p-3 text-[13.5px]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono">
                  {t("job.deal.row", { id: d.id.toString(), job: d.jobId.toString() })} · {fmt18(d.amount)} {sym(d.token)}
                </span>
                <Pill tone={d.status === "paid" ? "neutral" : d.status === "refunded" ? "line" : "up"}>{t(`job.deal.st.${d.status}`)}</Pill>
              </div>
              <div className="mt-1 text-[12.5px] text-dim">
                {worker ? t("job.deal.youWork") : t("job.deal.youPay")} · {d.status === "funded" ? t("job.deal.deadline", { at: fmtDate(d.deadline) }) : null}
              </div>
              <div className="mt-2 flex flex-wrap gap-2">
                {worker && d.status === "funded" && now <= d.deadline ? (
                  <>
                    <input
                      className="min-w-0 flex-1 rounded-lg border border-line-2 bg-surface px-3 py-1.5 text-[13px]"
                      placeholder={t("job.deal.deliveryPh")}
                      value={delivery[d.id.toString()] ?? ""}
                      onChange={(e) => setDelivery((x) => ({ ...x, [d.id.toString()]: e.target.value }))}
                    />
                    <Button tone="gold" size="sm" disabled={tx.busy} onClick={() => deliver(d.id)}>
                      {t("job.deal.deliver")}
                    </Button>
                  </>
                ) : null}
                {!worker && (d.status === "funded" || d.status === "delivered") ? (
                  <Button tone="gold" size="sm" disabled={tx.busy} onClick={() => act(t("job.deal.releasing"), "release", d.id)}>
                    {t("job.deal.release")}
                  </Button>
                ) : null}
                {d.status === "funded" && now > d.deadline ? (
                  <Button tone="line" size="sm" disabled={tx.busy} onClick={() => act(t("job.deal.refunding"), "refund", d.id)}>
                    {t("job.deal.refund")}
                  </Button>
                ) : null}
                {juryDone ? (
                  <Button tone="line" size="sm" disabled={tx.busy} onClick={() => act(t("job.deal.finalizing"), "finalize", d.id)}>
                    {t("job.deal.finalize")}
                  </Button>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
      <TxNotice state={tx.state} onClose={tx.reset} />
      {err ? <p className="mt-2 text-[12.5px] text-down">{err}</p> : null}
    </Panel>
  );
}
