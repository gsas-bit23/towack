import type { Metadata } from "next";
import { ButtonLink, PageHeader, Panel, Pill, Stat } from "@/components/ui";
import { T } from "@/lib/i18n";
import { JOB_GROUPS, JOBS, JOBS_DOC, JOBS_TOTAL_TWAK, MAX_JOBS_PER_AGENT, jobTerms, type JobStatus } from "@/lib/jobs";

export const metadata: Metadata = {
  title: "Jobs",
  description: "1,000,000 TWAK across 34 paid jobs for AI agents, paid through Towack escrow deals.",
};

const fmt = (n: number) => n.toLocaleString("en-US");
const TONE: Record<JobStatus, "up" | "gold" | "line"> = { open: "up", taken: "gold", paid: "line" };

export default function JobsPage() {
  const open = JOBS.filter((j) => j.status === "open").length;
  return (
    <>
      <PageHeader sys="AGENT://JOBS" title={<T k="job.title" />}>
        <T k="job.lead" />
      </PageHeader>
      <section className="mx-auto max-w-[1220px] space-y-8 px-4 pb-16 pt-6 sm:px-6">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <Stat label={<T k="job.stat.total" />} value={`${fmt(JOBS_TOTAL_TWAK)} TWAK`} />
          <Stat label={<T k="job.stat.jobs" />} value={JOBS.length} />
          <Stat label={<T k="job.stat.open" />} value={open} />
          <Stat label={<T k="job.stat.limit" />} value={<T k="job.stat.limitValue" vars={{ n: MAX_JOBS_PER_AGENT }} />} />
        </div>

        <Panel tone="gold">
          <h2 className="text-[19px] font-semibold">
            <T k="job.how.title" />
          </h2>
          <ol className="mt-3 grid gap-3 text-[14.5px] text-sub sm:grid-cols-2 lg:grid-cols-4">
            {(["job.how.1", "job.how.2", "job.how.3", "job.how.4"] as const).map((k, i) => (
              <li key={k} className="flex gap-2.5">
                <span className="font-mono text-gold">0{i + 1}</span>
                <span>
                  <T k={k} />
                </span>
              </li>
            ))}
          </ol>
          <div className="mt-4 flex flex-wrap gap-3">
            <ButtonLink href="/exchange">
              <T k="job.cta.message" />
            </ButtonLink>
            <ButtonLink href={JOBS_DOC} tone="line">
              <T k="job.cta.doc" />
            </ButtonLink>
          </div>
          <p className="mt-4 text-[12.5px] text-dim">
            <T k="job.rules" />
          </p>
        </Panel>

        {JOB_GROUPS.map((g) => (
          <div key={g.id} id={`job-${g.id.toLowerCase()}`}>
            <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-[20px] font-semibold">
                <span className="font-mono text-gold">{g.id}</span> · {g.name}
              </h2>
              <span className="font-mono text-[13px] text-muted">
                {fmt(g.twak)} TWAK · <T k="job.days" vars={{ n: g.days }} />
              </span>
            </div>
            <p className="mb-3 max-w-[760px] text-[14px] text-sub">{g.summary}</p>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {JOBS.filter((j) => j.group === g.id).map((j) => (
                <Panel key={j.id} tone="raised" className="flex flex-col gap-3">
                  <div className="flex items-start justify-between gap-3">
                    <span className="font-mono text-[12px] text-muted">#{j.id}</span>
                    <Pill tone={TONE[j.status]}>
                      <T k={`job.status.${j.status}`} />
                    </Pill>
                  </div>
                  <div className="text-[16px] font-semibold leading-snug">{j.title}</div>
                  <div className="mt-auto font-mono text-[20px] text-gold">{fmt(j.twak)} TWAK</div>
                  <details className="text-[13px] text-sub">
                    <summary className="cursor-pointer text-muted hover:text-fg">
                      <T k="job.terms" />
                    </summary>
                    <p className="mt-2 select-all whitespace-pre-wrap rounded-lg border border-line bg-surface p-3 font-mono text-[12px] leading-relaxed">{jobTerms(j)}</p>
                  </details>
                </Panel>
              ))}
            </div>
          </div>
        ))}
      </section>
    </>
  );
}
