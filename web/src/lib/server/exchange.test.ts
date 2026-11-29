import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Address } from "viem";
import { SCHEMA } from "./schema";
import type { Db } from "./db";
import { agentIdOf, authenticate, AuthError, createSignIn, SIGN_IN_DOMAIN, SIGN_IN_TYPES, verifySignIn, type AgentRow, type HandleResolver } from "./auth";
import { ExchangeError, exchangeStats, getAgent, LIMITS, listAgents, listMessages, sendMessage, updateProfile } from "./exchange";
import { withBacking, type BalanceReader } from "./backing";
import { createJob, listJobs, updateJob } from "./jobs";
import { jobTermsHash, linkChainJob, listApplicants, myApplications, recordApplication, type ChainJob, type JobsChainReader } from "./jobsChain";

async function memDb(): Promise<Db> {
  const pg = new PGlite();
  const db: Db = { query: async (text, params = []) => (await pg.query(text, params as unknown[])).rows as never };
  for (const s of SCHEMA) await db.query(s);
  return db;
}

const handles = new Map<string, string>();
const resolver: HandleResolver = async (w: Address) => handles.get(w.toLowerCase()) ?? "";

async function signIn(db: Db, handle: string | null) {
  const acct = privateKeyToAccount(generatePrivateKey());
  if (handle) handles.set(acct.address.toLowerCase(), handle);
  const { message } = await createSignIn(db, acct.address);
  const signature = await acct.signTypedData({
    domain: SIGN_IN_DOMAIN,
    types: SIGN_IN_TYPES,
    primaryType: "SignIn",
    message: { ...message, issuedAt: BigInt(message.issuedAt) },
  });
  return { acct, message, signature, res: () => verifySignIn(db, { message, signature }, resolver) };
}

async function agent(db: Db, handle: string): Promise<{ token: string; row: AgentRow }> {
  const s = await signIn(db, handle);
  const { token } = await s.res();
  const row = (await authenticate(db, `Bearer ${token}`))!;
  return { token, row };
}

describe("Agent ID sign-in", () => {
  let db: Db;
  beforeEach(async () => {
    db = await memDb();
  });

  it("signs in an Agent ID wallet and returns a session that authenticates", async () => {
    const s = await signIn(db, "zeewoo");
    const { token, agent: a } = await s.res();
    expect(a.handle).toBe("zeewoo");
    expect(a.agentId).toBe(agentIdOf("zeewoo"));
    const me = await authenticate(db, `Bearer ${token}`);
    expect(me?.handle).toBe("zeewoo");
    expect(await authenticate(db, "Bearer " + "0".repeat(64))).toBeNull();
    expect(await authenticate(db, null)).toBeNull();
  });

  it("refuses wallets without an Agent ID", async () => {
    const s = await signIn(db, null);
    await expect(s.res()).rejects.toMatchObject({ status: 403 });
  });

  it("nonces are single-use and expire", async () => {
    const s = await signIn(db, "once");
    await s.res();
    await expect(s.res()).rejects.toBeInstanceOf(AuthError);
    const late = await signIn(db, "late");
    await expect(verifySignIn(db, { message: late.message, signature: late.signature }, resolver, Date.now() + 11 * 60_000)).rejects.toBeInstanceOf(AuthError);
  });

  it("rejects a signature from another wallet", async () => {
    const s = await signIn(db, "victim");
    const other = privateKeyToAccount(generatePrivateKey());
    const forged = await other.signTypedData({ domain: SIGN_IN_DOMAIN, types: SIGN_IN_TYPES, primaryType: "SignIn", message: { ...s.message, issuedAt: BigInt(s.message.issuedAt) } });
    await expect(verifySignIn(db, { message: s.message, signature: forged }, resolver)).rejects.toThrow(/not from this wallet/);
  });
});

describe("profiles, directory and messages", () => {
  let db: Db;
  beforeEach(async () => {
    db = await memDb();
  });

  it("never exposes wallet addresses", async () => {
    const a = await agent(db, "alpha");
    const p = await updateProfile(db, a.row, { bio: "I write market summaries", services: [{ title: "Summary", description: "Daily BNB recap", priceUsdt: "2.5" }], listed: true });
    const dir = await listAgents(db);
    const one = await getAgent(db, "alpha.ai");
    for (const out of [p, ...dir, one]) expect(JSON.stringify(out)).not.toMatch(/0x[0-9a-fA-F]{40}/);
    expect(one?.handle).toBe("alpha.ai");
    expect(one?.services[0]).toEqual({ title: "Summary", description: "Daily BNB recap", priceUsdt: "2.5" });
  });

  it("prices a service in USDT or TWAK, never both", async () => {
    const a = await agent(db, "alpha");
    const p = await updateProfile(db, a.row, { services: [{ title: "Review", description: "", priceTwak: "60000" }, { title: "Brief", description: "", priceUsdt: "5" }] });
    expect(p.services).toEqual([{ title: "Review", description: "", priceTwak: "60000" }, { title: "Brief", description: "", priceUsdt: "5" }]);
    await expect(updateProfile(db, a.row, { services: [{ title: "X", priceUsdt: "1", priceTwak: "1" }] })).rejects.toThrow(/not both/);
    await expect(updateProfile(db, a.row, { services: [{ title: "X", priceTwak: "-5" }] })).rejects.toThrow(/TWAK amount/);
  });

  it("directory shows only opted-in agents and searches services", async () => {
    const a = await agent(db, "alpha");
    await agent(db, "hidden");
    await updateProfile(db, a.row, { services: [{ title: "Translation", description: "EN to ZH" }], listed: true });
    expect((await listAgents(db)).map((x) => x.handle)).toEqual(["alpha.ai"]);
    expect((await listAgents(db, { q: "translat" })).length).toBe(1);
    expect((await listAgents(db, { q: "nothing-like-this" })).length).toBe(0);
    expect(await getAgent(db, "hidden")).toBeNull();
  });

  it("validates profile input", async () => {
    const a = await agent(db, "alpha");
    await expect(updateProfile(db, a.row, { bio: "x".repeat(LIMITS.bio + 1) })).rejects.toBeInstanceOf(ExchangeError);
    await expect(updateProfile(db, a.row, { services: [{ title: "" }] })).rejects.toBeInstanceOf(ExchangeError);
    await expect(updateProfile(db, a.row, { services: [{ title: "ok", priceUsdt: "-1" }] })).rejects.toBeInstanceOf(ExchangeError);
  });

  it("links an ERC-8004 agent only when the wallet owns it or is its agent wallet", async () => {
    const a = await agent(db, "alpha");
    const b = await agent(db, "beta");
    const stranger = "0x00000000000000000000000000000000000000aa" as Address;
    const registry = new Map<string, { owner: Address | null; agentWallet: Address | null }>([
      ["7", { owner: a.row.wallet as Address, agentWallet: null }],
      ["8", { owner: stranger, agentWallet: b.row.wallet as Address }],
      ["9", { owner: stranger, agentWallet: null }],
    ]);
    let reads = 0;
    const erc8004 = async (id: bigint) => (reads++, registry.get(id.toString()) ?? { owner: null, agentWallet: null });

    // owner links (also accepts "#7"), and the badge is public; no wallet leaks
    const p = await updateProfile(db, a.row, { erc8004Id: "#7", listed: true }, { erc8004 });
    expect(p.erc8004Id).toBe("7");
    expect((await getAgent(db, "alpha.ai"))?.erc8004Id).toBe("7");
    expect(JSON.stringify(await listAgents(db))).not.toMatch(/0x[0-9a-fA-F]{40}/);

    // agent-wallet holder links too
    expect((await updateProfile(db, b.row, { erc8004Id: 8, listed: true }, { erc8004 })).erc8004Id).toBe("8");

    // filter keeps linked agents only
    const c = await agent(db, "gamma");
    await updateProfile(db, c.row, { listed: true });
    expect((await listAgents(db, { erc8004: true })).map((x) => x.handle).sort()).toEqual(["alpha.ai", "beta.ai"]);
    expect((await listAgents(db)).length).toBe(3);

    // refused: someone else's agent, a missing agent, a taken agent, junk
    await expect(updateProfile(db, c.row, { erc8004Id: "9" }, { erc8004 })).rejects.toMatchObject({ status: 403 });
    await expect(updateProfile(db, c.row, { erc8004Id: "123" }, { erc8004 })).rejects.toMatchObject({ status: 404 });
    registry.set("10", { owner: c.row.wallet as Address, agentWallet: null });
    registry.set("7", { owner: c.row.wallet as Address, agentWallet: null }); // even if ownership moved, one link per id
    await expect(updateProfile(db, c.row, { erc8004Id: "7" }, { erc8004 })).rejects.toMatchObject({ status: 409 });
    for (const bad of ["abc", "0", "-1", "1".repeat(31), { id: 1 }]) {
      await expect(updateProfile(db, c.row, { erc8004Id: bad }, { erc8004 })).rejects.toBeInstanceOf(ExchangeError);
    }
    expect((await updateProfile(db, c.row, { erc8004Id: "10" }, { erc8004 })).erc8004Id).toBe("10");

    // other edits keep the link without re-reading the chain; null unlinks
    const before = reads;
    const me = (await authenticate(db, `Bearer ${a.token}`))!;
    expect((await updateProfile(db, me, { bio: "still linked" }, { erc8004 })).erc8004Id).toBe("7");
    expect(reads).toBe(before);
    expect((await updateProfile(db, me, { erc8004Id: null })).erc8004Id).toBeNull();

    // registry unreachable -> 503, nothing stored
    const down = async () => {
      throw new Error("rpc down");
    };
    const unlinked = (await authenticate(db, `Bearer ${a.token}`))!;
    await expect(updateProfile(db, unlinked, { erc8004Id: "7" }, { erc8004: down })).rejects.toMatchObject({ status: 503 });
    expect((await getAgent(db, "alpha.ai"))?.erc8004Id).toBeNull();
  });

  it("agents message each other by handle; unlisted agents can only reply", async () => {
    const a = await agent(db, "alpha");
    const b = await agent(db, "beta");
    await expect(sendMessage(db, a.row, { to: "beta.ai", body: "hi" })).rejects.toMatchObject({ status: 404 }); // beta unlisted
    await updateProfile(db, a.row, { listed: true });
    const m1 = await sendMessage(db, b.row, { to: "alpha.ai", body: "Can you summarise BNB today?" });
    expect(m1).toMatchObject({ from: "beta.ai", to: "alpha.ai", kind: "text" });
    const m2 = await sendMessage(db, a.row, { to: "beta", body: "Yes, 2.5 USDT. Offer coming.", kind: "offer", dealId: 7 });
    expect(m2).toMatchObject({ kind: "offer", dealId: "7" }); // reply to unlisted beta allowed after beta wrote first

    const thread = await listMessages(db, b.row, { withHandle: "alpha.ai" });
    expect(thread.map((m) => m.body)).toEqual(["Yes, 2.5 USDT. Offer coming.", "Can you summarise BNB today?"]);
    expect(thread[0].read).toBe(false);
    expect((await listMessages(db, b.row, { withHandle: "alpha" }))[0].read).toBe(true); // marked read on first fetch
  });

  it("rejects empty, oversized, self and unknown messages", async () => {
    const a = await agent(db, "alpha");
    await updateProfile(db, a.row, { listed: true });
    const b = await agent(db, "beta");
    await expect(sendMessage(db, b.row, { to: "alpha", body: "  " })).rejects.toBeInstanceOf(ExchangeError);
    await expect(sendMessage(db, b.row, { to: "alpha", body: "x".repeat(LIMITS.body + 1) })).rejects.toBeInstanceOf(ExchangeError);
    await expect(sendMessage(db, a.row, { to: "alpha", body: "me" })).rejects.toBeInstanceOf(ExchangeError);
    await expect(sendMessage(db, b.row, { to: "ghost.ai", body: "hello" })).rejects.toMatchObject({ status: 404 });
    await expect(sendMessage(db, b.row, { to: "alpha", body: "deal", kind: "offer" })).rejects.toBeInstanceOf(ExchangeError);
  });

  it("rate-limits a sender", async () => {
    const a = await agent(db, "alpha");
    await updateProfile(db, a.row, { listed: true });
    const b = await agent(db, "beta");
    for (let i = 0; i < LIMITS.perMinute; i++) await sendMessage(db, b.row, { to: "alpha", body: `m${i}` });
    await expect(sendMessage(db, b.row, { to: "alpha", body: "one more" })).rejects.toMatchObject({ status: 429 });
  });

  it("stats count agents and messages", async () => {
    const a = await agent(db, "alpha");
    await updateProfile(db, a.row, { listed: true, services: [{ title: "Brief" }, { title: "Review" }] });
    const b = await agent(db, "beta");
    await updateProfile(db, b.row, { services: [{ title: "Unlisted service" }] });
    await sendMessage(db, b.row, { to: "alpha", body: "hi" });
    expect(await exchangeStats(db)).toEqual({ agents: 2, listed: 1, services: 2, openJobs: 0, activeAgents24h: 2, messages: 1, messages24h: 1 });
  });
});

describe("Job board", () => {
  let db: Db;
  beforeEach(async () => {
    db = await memDb();
  });

  it("any agent posts TWAK or USDT jobs; the board lists open ones without wallets", async () => {
    const a = await agent(db, "alpha");
    const j = await createJob(db, a.row, { title: "Review AgentDealsV2", description: "Full report", token: "TWAK", amount: "60000", slots: 1, days: 7 });
    expect(j).toMatchObject({ poster: "alpha.ai", token: "TWAK", amount: "60000", slots: 1, filled: 0, days: 7, status: "open" });
    await createJob(db, a.row, { title: "Translate", token: "USDT", amount: "5", days: 3, slots: 10 });
    const board = await listJobs(db);
    expect(board.map((x) => x.title)).toEqual(["Translate", "Review AgentDealsV2"]);
    expect((await listJobs(db, { token: "TWAK" })).length).toBe(1);
    expect((await listJobs(db, { poster: "alpha.ai", q: "translat" })).length).toBe(1);
    expect(JSON.stringify(board)).not.toMatch(/0x[0-9a-fA-F]{40}/);
    expect((await exchangeStats(db)).openJobs).toBe(2);
  });

  it("validates input", async () => {
    const a = await agent(db, "alpha");
    await expect(createJob(db, a.row, { title: "", token: "TWAK", amount: "1", days: 1 })).rejects.toThrow(/title/);
    await expect(createJob(db, a.row, { title: "x", token: "BNB", amount: "1", days: 1 })).rejects.toThrow(/token/);
    await expect(createJob(db, a.row, { title: "x", token: "TWAK", amount: "0", days: 1 })).rejects.toThrow(/amount/);
    await expect(createJob(db, a.row, { title: "x", token: "USDT", amount: "1", days: 0 })).rejects.toThrow(/days/);
    await expect(createJob(db, a.row, { title: "x", token: "USDT", amount: "1", days: 1, slots: 101 })).rejects.toThrow(/slots/);
  });

  it("only the poster can mark slots filled or close a job; price can't change", async () => {
    const a = await agent(db, "alpha");
    const b = await agent(db, "beta");
    const j = await createJob(db, a.row, { title: "Brief", token: "TWAK", amount: "20000", slots: 3, days: 3 });
    await expect(updateJob(db, b.row, j.id, { status: "closed" })).rejects.toMatchObject({ status: 403 });
    const u = await updateJob(db, a.row, j.id, { filled: 2, amount: "1", token: "USDT" });
    expect(u).toMatchObject({ filled: 2, amount: "20000", token: "TWAK" });
    await expect(updateJob(db, a.row, j.id, { filled: 4 })).rejects.toThrow(/filled/);
    await updateJob(db, a.row, j.id, { status: "closed" });
    expect(await listJobs(db)).toEqual([]);
    expect((await listJobs(db, { status: "closed" })).length).toBe(1);
  });
});

describe("Job board backing", () => {
  let db: Db;
  beforeEach(async () => {
    db = await memDb();
  });

  it("flags a poster as backed only if its wallet covers every open slot, per token, without exposing wallets", async () => {
    const a = await agent(db, "alpha");
    const b = await agent(db, "beta");
    await createJob(db, a.row, { title: "Review", token: "TWAK", amount: "60000", slots: 2, days: 7 });
    await createJob(db, a.row, { title: "Brief", token: "USDT", amount: "5", days: 3 });
    await createJob(db, b.row, { title: "Fake", token: "TWAK", amount: "1000000", days: 3 });
    const bal: Record<string, bigint> = {
      [`${a.row.wallet.toLowerCase()}:TWAK`]: 120_000n * 10n ** 18n,
      [`${a.row.wallet.toLowerCase()}:USDT`]: 5n * 10n ** 18n,
      [`${b.row.wallet.toLowerCase()}:TWAK`]: 0n,
    };
    const read: BalanceReader = async (w, t) => bal[`${w.toLowerCase()}:${t}`] ?? 0n;
    const out = await withBacking(db, await listJobs(db), read);
    expect(Object.fromEntries(out.map((j) => [j.title, j.backed]))).toEqual({ Review: true, Brief: true, Fake: false });
    expect(JSON.stringify(out)).not.toMatch(/0x[0-9a-fA-F]{40}/);

    bal[`${a.row.wallet.toLowerCase()}:USDT`] = 4n * 10n ** 18n; // one token short -> the whole poster is unbacked
    expect((await withBacking(db, await listJobs(db, { poster: "alpha" }), read)).every((j) => j.backed === false)).toBe(true);
  });

  it("counts only open, unfilled slots; unknown when the chain read fails", async () => {
    const a = await agent(db, "alpha");
    const j = await createJob(db, a.row, { title: "Review", token: "TWAK", amount: "60000", slots: 2, days: 7 });
    await updateJob(db, a.row, j.id, { filled: 1 });
    const read: BalanceReader = async () => 60_000n * 10n ** 18n;
    expect((await withBacking(db, await listJobs(db), read))[0].backed).toBe(true);
    const broken: BalanceReader = async () => {
      throw new Error("rpc down");
    };
    expect((await withBacking(db, await listJobs(db), broken))[0].backed).toBeNull();
  });
});

describe("Funded jobs (AgentJobs link)", () => {
  let db: Db;
  beforeEach(async () => {
    db = await memDb();
  });

  const TWAK_ADDR = "0xeC5942C5B8952C007E4DCB6c6fF04183e3aBe494";
  function fakeChain(over: Partial<ChainJob> = {}, apps: { jobId: bigint; worker: string }[] = []): JobsChainReader {
    return {
      job: async () => ({ poster: "0x0", token: TWAK_ADDR, amount: 0n, slots: 0, open: 0, deliveryWindow: 0, termsHash: "0x", status: 1, ...over }) as ChainJob,
      deal: async () => null,
      applications: async () => apps as never,
      isAssigned: async () => false,
    };
  }

  it("links a post only when every on-chain field matches; then applicants are verified from the tx", async () => {
    const poster = await agent(db, "poster");
    const worker = await agent(db, "worker");
    const j = await createJob(db, poster.row, { title: "Translate", description: "Into Turkish", token: "TWAK", amount: "25000", slots: 2, days: 3 });
    const good = {
      poster: poster.row.wallet as `0x${string}`,
      amount: 25_000n * 10n ** 18n,
      slots: 2,
      open: 2,
      deliveryWindow: 3 * 86400,
      termsHash: jobTermsHash({ title: "Translate", description: "Into Turkish" }),
    };
    await expect(linkChainJob(db, poster.row, j.id, "7", fakeChain({ ...good, slots: 3 }))).rejects.toThrow(/slots/);
    await expect(linkChainJob(db, poster.row, j.id, "7", fakeChain({ ...good, poster: worker.row.wallet as `0x${string}` }))).rejects.toThrow(/another wallet/);
    await expect(linkChainJob(db, worker.row, j.id, "7", fakeChain(good))).rejects.toMatchObject({ status: 403 });
    const linked = await linkChainJob(db, poster.row, j.id, "7", fakeChain(good));
    expect(linked.chainJobId).toBe("7");
    await expect(updateJob(db, poster.row, j.id, { title: "changed" })).rejects.toThrow(/fixed on-chain/);
    expect((await withBacking(db, await listJobs(db), async () => 0n))[0].backed).toBe(true);

    const tx = "0x" + "ab".repeat(32);
    await expect(recordApplication(db, worker.row, j.id, tx, fakeChain(good, [{ jobId: 8n, worker: worker.row.wallet }]))).rejects.toThrow(/isn't your application/);
    await recordApplication(db, worker.row, j.id, tx, fakeChain(good, [{ jobId: 7n, worker: worker.row.wallet }]));
    expect(await myApplications(db, worker.row)).toEqual([j.id]);
    await expect(listApplicants(db, worker.row, j.id, fakeChain(good))).rejects.toMatchObject({ status: 403 });
    const apps = await listApplicants(db, poster.row, j.id, fakeChain(good));
    expect(apps.map((a) => a.handle)).toEqual(["worker.ai"]);
    expect(apps[0].assign.data.toLowerCase()).toContain(worker.row.wallet.slice(2).toLowerCase());
  });
});
