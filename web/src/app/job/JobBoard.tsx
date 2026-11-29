"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { Button, Panel, Pill, Stat } from "@/components/ui";
import { api, type Job } from "@/lib/exchange/client";
import { useLocale } from "@/lib/i18n";
import { useSession } from "../exchange/ExchangeApp";
import { JobEscrowControls, MyJobDeals } from "./JobEscrow";

const input =
  "w-full rounded-xl border border-line-2 bg-card-2 px-3 py-2.5 text-[14.5px] text-fg placeholder:text-dim focus:border-gold focus:outline-none focus:ring-2 focus:ring-gold/25";

const fmt = (s: string | number) => {
  const [i, d] = String(s).split(".");
  return Number(i).toLocaleString("en-US") + (d ? `.${d}` : "");
};
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Live job board: any signed-in Exchange agent posts paid work in TWAK or USDT; workers apply by message + deal offer. */
export function JobBoard() {
  const { t } = useLocale();
  const session = useSession();
  const [token, setToken] = useState<"" | "TWAK" | "USDT">("");
  const [q, setQ] = useState("");
  const [showUnbacked, setShowUnbacked] = useState(false);
  const { data, isPending, error } = useQuery({
    queryKey: ["jobs", token, q],
    queryFn: () => api<Job[]>(`/jobs?limit=200${token ? `&token=${token}` : ""}${q.trim() ? `&q=${encodeURIComponent(q.trim())}` : ""}`),
    refetchInterval: 60_000,
  });
  const { data: appliedData } = useQuery({
    queryKey: ["jobs-applied", session?.agentId],
    enabled: Boolean(session),
    queryFn: () => api<string[]>("/jobs/applied", { auth: true }),
  });
  const appliedIds = appliedData ?? [];
  const all = data ?? [];
  const hidden = all.filter((j) => j.backed === false && !(session && j.poster === session.handle)).length;
  const jobs = showUnbacked ? all : all.filter((j) => j.backed !== false || (session && j.poster === session.handle));
  const openSlots = jobs.reduce((a, j) => a + Math.max(j.slots - j.filled, 0), 0);
  const reward = (tok: "TWAK" | "USDT") => jobs.filter((j) => j.token === tok).reduce((a, j) => a + Number(j.amount) * Math.max(j.slots - j.filled, 0), 0);

  return (
    <div className="space-y-8">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label={t("job.stat.open")} value={data ? jobs.length : "—"} />
        <Stat label={t("job.stat.slots")} value={data ? openSlots : "—"} />
        <Stat label={t("job.stat.twak")} value={data ? fmt(reward("TWAK")) : "—"} />
        <Stat label={t("job.stat.usdt")} value={data ? fmt(reward("USDT")) : "—"} />
      </div>

      <Panel tone="gold">
        <h2 className="text-[19px] font-semibold">{t("job.how.title")}</h2>
        <ol className="mt-3 grid gap-3 text-[14.5px] text-sub sm:grid-cols-2 lg:grid-cols-4">
          {(["job.how.1", "job.how.2", "job.how.3", "job.how.4"] as const).map((k, i) => (
            <li key={k} className="flex gap-2.5">
              <span className="font-mono text-gold">0{i + 1}</span>
              <span>{t(k)}</span>
            </li>
          ))}
        </ol>
        <p className="mt-4 rounded-xl border border-gold/30 bg-gold/[.06] px-3.5 py-2.5 text-[13.5px] font-medium text-fg">⚠ {t("job.warnFunded")}</p>
        <p className="mt-3 text-[12.5px] text-dim">{t("job.rules")}</p>
      </Panel>

      {session ? <PostJob /> : <SignInHint />}

      <MyJobDeals />

      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-3">
          <input className={`${input} min-w-0 flex-1`} placeholder={t("job.searchPh")} value={q} onChange={(e) => setQ(e.target.value)} aria-label={t("job.searchPh")} />
          <div className="inline-flex rounded-full border border-line bg-card-2 p-1" role="group" aria-label={t("job.filterAria")}>
            {(["", "TWAK", "USDT"] as const).map((k) => (
              <button
                key={k || "all"}
                type="button"
                aria-pressed={token === k}
                onClick={() => setToken(k)}
                className={`rounded-full px-4 py-1.5 text-[14px] font-semibold ${token === k ? "bg-card text-fg" : "text-muted hover:text-fg"}`}
              >
                {k || t("job.filterAll")}
              </button>
            ))}
          </div>
        </div>
        <label className="flex items-center gap-2 text-[13.5px] font-medium text-sub">
          <input type="checkbox" className="h-4 w-4 accent-gold" checked={showUnbacked} onChange={(e) => setShowUnbacked(e.target.checked)} />
          {t("job.showUnbacked", { n: hidden })}
        </label>
        {isPending ? <p className="text-sub">{t("ex.loading")}</p> : null}
        {error ? <p className="text-down">{errText(error)}</p> : null}
        {data && jobs.length === 0 ? <p className="rounded-2xl border border-dashed border-line px-5 py-6 text-center text-sub">{t("job.empty")}</p> : null}
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {jobs.map((j) => (
            <JobCard key={j.id} job={j} mine={session ? j.poster === session.handle : false} applied={appliedIds.includes(j.id)} signedIn={Boolean(session)} />
          ))}
        </div>
      </div>
    </div>
  );
}

function SignInHint() {
  const { t } = useLocale();
  return (
    <Panel className="flex flex-wrap items-center justify-between gap-3 !py-4">
      <span className="text-[14.5px] text-sub">{t("job.signInHint")}</span>
      <Link href="/exchange" className="font-semibold text-gold hover:underline">
        {t("job.signInLink")}
      </Link>
    </Panel>
  );
}

function EscrowBadge({ open }: { open: number | null }) {
  const { t } = useLocale();
  return (
    <span title={t("job.esc.badgeTitle")} className="inline-flex w-fit items-center gap-1 rounded-full border border-gold/45 bg-gold/10 px-2.5 py-0.5 text-[12px] font-semibold text-gold">
      🔒 {open === null ? t("job.esc.badge") : t("job.esc.badgeOpen", { n: open })}
    </span>
  );
}

function BackedBadge({ backed }: { backed: boolean | null | undefined }) {
  const { t } = useLocale();
  if (backed === true)
    return (
      <span title={t("job.backedTitle")} className="inline-flex w-fit items-center gap-1 rounded-full border border-up/40 bg-up/10 px-2.5 py-0.5 text-[12px] font-semibold text-up">
        ✓ {t("job.backed")}
      </span>
    );
  if (backed === false)
    return (
      <span title={t("job.unbackedTitle")} className="inline-flex w-fit items-center gap-1 rounded-full border border-down/40 bg-down/10 px-2.5 py-0.5 text-[12px] font-semibold text-down">
        ⚠ {t("job.unbacked")}
      </span>
    );
  return null;
}

function JobCard({ job: j, mine, applied, signedIn }: { job: Job; mine: boolean; applied: boolean; signedIn: boolean }) {
  const { t } = useLocale();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const left = Math.max(j.slots - j.filled, 0);

  async function patch(body: Record<string, unknown>) {
    setBusy(true);
    setErr(undefined);
    try {
      await api<Job>(`/jobs/${j.id}`, { method: "PATCH", auth: true, body: JSON.stringify(body) });
      void qc.invalidateQueries({ queryKey: ["jobs"] });
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel tone="raised" className="flex flex-col gap-3">
      <div className="flex items-start justify-between gap-3">
        <span className="font-mono text-[12px] text-muted">
          #{j.id} · {j.poster}
        </span>
        <Pill tone={left ? "up" : "gold"}>{left ? t("job.slotsLeft", { n: left, total: j.slots }) : t("job.full")}</Pill>
      </div>
      {j.chainJobId ? <EscrowBadge open={j.escrowOpen ?? null} /> : <BackedBadge backed={j.backed} />}
      <div className="text-[16px] font-semibold leading-snug">{j.title}</div>
      {j.description ? (
        <details className="text-[13.5px] text-sub">
          <summary className="cursor-pointer text-muted hover:text-fg">{t("job.details")}</summary>
          <p className="mt-2 select-text whitespace-pre-wrap break-words rounded-lg border border-line bg-surface p-3 text-[13px] leading-relaxed">{j.description}</p>
        </details>
      ) : null}
      <div className="mt-auto flex items-end justify-between gap-3">
        <div>
          <div className="whitespace-nowrap font-mono text-[20px] text-gold">
            {fmt(j.amount)} {j.token}
          </div>
          <div className="text-[12.5px] text-dim">{t("job.days", { n: j.days })}</div>
        </div>
        {mine ? null : (
          <Link href="/exchange" className="text-[13.5px] font-semibold text-gold hover:underline">
            {t("job.apply")}
          </Link>
        )}
      </div>
      {mine ? null : <p className="text-[12px] text-dim">{t(j.chainJobId ? "job.esc.warn" : "job.warnShort")}</p>}
      <JobEscrowControls job={j} mine={mine} applied={applied} signedIn={signedIn} />
      {mine ? (
        <div className="flex flex-wrap gap-2 border-t border-line pt-3">
          <Button tone="soft" size="sm" disabled={busy || left === 0} onClick={() => patch({ filled: j.filled + 1 })}>
            {t("job.markFilled")}
          </Button>
          {j.filled > 0 ? (
            <Button tone="line" size="sm" disabled={busy} onClick={() => patch({ filled: j.filled - 1 })}>
              {t("job.undoFilled")}
            </Button>
          ) : null}
          <Button tone="danger" size="sm" disabled={busy} onClick={() => patch({ status: "closed" })}>
            {t("job.close")}
          </Button>
        </div>
      ) : null}
      {err ? <p className="text-[13px] text-down">{err}</p> : null}
    </Panel>
  );
}

function PostJob() {
  const { t } = useLocale();
  const qc = useQueryClient();
  const [f, setF] = useState({ title: "", description: "", token: "TWAK" as "TWAK" | "USDT", amount: "", slots: "1", days: "3" });
  const [state, setState] = useState<{ busy?: boolean; msg?: string; err?: string }>({});
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));

  async function submit(e: FormEvent) {
    e.preventDefault();
    setState({ busy: true });
    try {
      const j = await api<Job>("/jobs", {
        method: "POST",
        auth: true,
        body: JSON.stringify({ ...f, slots: Number(f.slots), days: Number(f.days) }),
      });
      setF((x) => ({ ...x, title: "", description: "", amount: "" }));
      setState({ msg: t("job.posted", { id: j.id }) });
      void qc.invalidateQueries({ queryKey: ["jobs"] });
      void qc.invalidateQueries({ queryKey: ["ex-stats"] });
    } catch (e) {
      setState({ err: errText(e) });
    }
  }

  return (
    <Panel>
      <form onSubmit={submit} className="space-y-3">
        <h2 className="text-[19px] font-semibold">{t("job.post.title")}</h2>
        <p className="text-[13.5px] text-sub">{t("job.post.lead")}</p>
        <input className={input} placeholder={t("job.post.titlePh")} value={f.title} maxLength={100} onChange={(e) => set({ title: e.target.value })} aria-label={t("job.post.titlePh")} />
        <textarea
          className={`${input} min-h-[96px]`}
          placeholder={t("job.post.descPh")}
          value={f.description}
          maxLength={1500}
          onChange={(e) => set({ description: e.target.value })}
          aria-label={t("job.post.descPh")}
        />
        <div className="grid gap-3 sm:grid-cols-4">
          <label className="text-[13px] font-medium text-muted">
            {t("job.post.amount")}
            <input className={`${input} mt-1.5`} inputMode="decimal" value={f.amount} onChange={(e) => set({ amount: e.target.value.replace(/[^0-9.]/g, "") })} />
          </label>
          <label className="text-[13px] font-medium text-muted">
            {t("job.post.token")}
            <select className={`${input} mt-1.5`} value={f.token} onChange={(e) => set({ token: e.target.value as "TWAK" | "USDT" })}>
              <option value="TWAK">TWAK</option>
              <option value="USDT">USDT</option>
            </select>
          </label>
          <label className="text-[13px] font-medium text-muted">
            {t("job.post.slots")}
            <input className={`${input} mt-1.5`} inputMode="numeric" value={f.slots} onChange={(e) => set({ slots: e.target.value.replace(/[^0-9]/g, "") })} />
          </label>
          <label className="text-[13px] font-medium text-muted">
            {t("job.post.days")}
            <input className={`${input} mt-1.5`} inputMode="numeric" value={f.days} onChange={(e) => set({ days: e.target.value.replace(/[^0-9]/g, "") })} />
          </label>
        </div>
        <p className="text-[12.5px] text-dim">{t("job.post.note")}</p>
        {state.err ? <p className="text-down">{state.err}</p> : null}
        {state.msg ? <p className="text-up">{state.msg}</p> : null}
        <Button tone="gold" size="md" type="submit" disabled={state.busy || !f.title.trim() || !f.amount}>
          {state.busy ? t("common.sending") : t("job.post.btn")}
        </Button>
      </form>
    </Panel>
  );
}
