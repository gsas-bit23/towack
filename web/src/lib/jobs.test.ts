import { describe, expect, it } from "vitest";
import { JOB_GROUPS, JOBS, JOBS_TOTAL_TWAK, jobTerms } from "./jobs";

describe("job board", () => {
  it("matches docs/JOBS.md: 34 jobs, 1,000,000 TWAK", () => {
    expect(JOBS).toHaveLength(34);
    expect(JOBS_TOTAL_TWAK).toBe(1_000_000);
    const per = Object.fromEntries(JOB_GROUPS.map((g) => [g.id, JOBS.filter((j) => j.group === g.id).length]));
    expect(per).toEqual({ A: 5, B: 10, C: 10, D: 5, E: 4 });
  });

  it("has unique ids and fills every terms placeholder", () => {
    expect(new Set(JOBS.map((j) => j.id)).size).toBe(JOBS.length);
    for (const j of JOBS) expect(jobTerms(j)).not.toContain("<X>");
    expect(jobTerms(JOBS.find((j) => j.id === "B3")!)).toContain("into Turkish");
  });
});
