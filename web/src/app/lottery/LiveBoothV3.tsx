"use client";

// TowackDrawV3 booth: two-step spin → claim with a client-side commit secret (no Chainlink, gas only).
// Rendered by LotteryBooth ONLY when addresses.drawV3 is set (empty until deployed), so the live site keeps DrawV2.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatEther, zeroAddress, type Address, type Hex } from "viem";
import { usePublicClient, useReadContract, useReadContracts, useSignMessage, useWriteContract } from "wagmi";
import { agentIdAbi, towackDrawV3Abi, towackTokenAbi } from "@/abi";
import { AnimatedNumber, Skeleton } from "@/components/motion";
import { ShareButton, type WheelStatus } from "@/components/PrizeBooth";
import { AgentPathToggle } from "@/components/AgentPath";
import { RiskLine } from "@/components/RiskNote";
import { NeedsWallet, RpcErrorNotice, TxNotice } from "@/components/status";
import { Button, Pill, inputClass } from "@/components/ui";
import { useTowack } from "@/lib/chain";
import {
  SPIN_STATE,
  SPIN_STATUS,
  commitOf,
  keyFromSignature,
  keyMessage,
  loadKey,
  loadSecret,
  previewPrize,
  recoverSecret,
  saveKey,
  saveSecret,
  secretFor,
} from "@/lib/drawV3";
import { fmt18 } from "@/lib/format";
import { useLocale } from "@/lib/i18n";
import { POOL_EV_PCT, POOL_MAX_ENTRY_PCT, POOL_MIN_ENTRY, POOL_NO_WIN_ID, POOL_PRIZES } from "@/lib/poolPrizes";
import { poolShareText } from "@/lib/prizeText";
import { useTx } from "@/lib/tx";
import { E18, MIN_WEI, PoolStat, PoolWheelStage, parseAmount } from "./LotteryBooth";

// [player, amount, commit, spinBlock, status, prizeId, bnbCap]
type SpinV3 = readonly [Address, bigint, Hex, bigint, number, number, bigint];

export function LiveBoothV3({ amount, setAmount }: { amount: string; setAmount: (v: string) => void }) {
  const { chainId, addresses, account } = useTowack();
  const draw = addresses.drawV3!;
  const client = usePublicClient({ chainId });
  const { writeContractAsync } = useWriteContract();
  const { signMessageAsync } = useSignMessage();
  const tx = useTx();
  const { t } = useLocale();
  const [fresh, setFresh] = useState(false);
  const [recovered, setRecovered] = useState<Record<string, Hex>>({});
  const [preview, setPreview] = useState<{ spinId: bigint; prizeId: number } | undefined>();
  const [recoverMsg, setRecoverMsg] = useState<string | undefined>();
  const autoTried = useRef(new Set<string>());

  const c = { address: draw, abi: towackDrawV3Abi, chainId } as const;
  const { data, isError: poolErr, refetch } = useReadContracts({
    contracts: [
      { ...c, functionName: "availableTwak" },
      { ...c, functionName: "availableBnb" },
      { ...c, functionName: "maxEntry" },
      { ...c, functionName: "entriesPaused" },
      { ...c, functionName: "token" },
      { ...c, functionName: "bnbBonusPreview" },
      { ...c, functionName: "spinCount" },
      { ...c, functionName: "agentId" },
    ],
    query: { refetchInterval: 15_000 },
  });
  const r = <T,>(i: number) => data?.[i]?.result as T | undefined;
  const freeTwak = r<bigint>(0);
  const freeBnb = r<bigint>(1);
  const maxEntry = r<bigint>(2);
  const paused = r<boolean>(3);
  const token = r<Address>(4) ?? addresses.token;
  const bonus = r<readonly [bigint, bigint]>(5);
  const spinCount = r<bigint>(6);
  const gate = r<Address>(7);
  const gated = Boolean(gate && gate !== zeroAddress);

  const { data: me, refetch: refetchMe } = useReadContracts({
    contracts: [
      { ...c, functionName: "lastSpinOf", args: account ? [account] : undefined },
      { ...c, functionName: "owedBnb", args: account ? [account] : undefined },
      { address: token, abi: towackTokenAbi, functionName: "balanceOf", args: account ? [account] : undefined, chainId },
      { address: token, abi: towackTokenAbi, functionName: "allowance", args: account ? [account, draw] : undefined, chainId },
      { address: gated ? gate : undefined, abi: agentIdAbi, functionName: "balanceOf", args: account ? [account] : undefined, chainId },
    ],
    query: { enabled: Boolean(account && token), refetchInterval: 15_000 },
  });
  const lastSpin = me?.[0]?.result as bigint | undefined;
  const owedBnb = (me?.[1]?.result as bigint | undefined) ?? 0n;
  const myTwak = me?.[2]?.result as bigint | undefined;
  const allowance = me?.[3]?.result as bigint | undefined;
  const ids = me?.[4]?.result as bigint | undefined;
  const noAgentId = gated && ids !== undefined && ids === 0n;

  const { data: spinRaw, refetch: refetchSpin } = useReadContract({
    ...c,
    functionName: "spins",
    args: lastSpin ? [lastSpin] : undefined,
    query: {
      enabled: Boolean(lastSpin),
      refetchInterval: (q) => ((q.state.data as SpinV3 | undefined)?.[4] === SPIN_STATUS.pending ? 3_000 : 20_000),
    },
  });
  const s = spinRaw as SpinV3 | undefined;
  const pending = s?.[4] === SPIN_STATUS.pending;
  const { data: stateRaw, refetch: refetchState } = useReadContract({
    ...c,
    functionName: "spinState",
    args: lastSpin ? [lastSpin] : undefined,
    query: { enabled: Boolean(lastSpin && pending), refetchInterval: 1_500 },
  });
  const spinState = pending ? (stateRaw as number | undefined) : SPIN_STATE.none;

  // Secret for the current spin: from this browser's storage (keyed by the on-chain commit), or just recovered.
  const commit = s?.[2];
  const secret = useMemo(
    () => (commit && account ? (recovered[commit.toLowerCase()] ?? loadSecret(chainId, draw, commit)) : undefined),
    [commit, account, chainId, draw, recovered],
  );

  // Off-chain preview: as soon as block spinBlock + 1 exists, the result is fixed — land the wheel right away.
  useEffect(() => {
    if (!client || !s || !lastSpin || !secret || !account || !pending) return;
    if (spinState !== SPIN_STATE.claimable) return;
    if (preview?.spinId === lastSpin) return;
    let stop = false;
    client
      .getBlock({ blockNumber: s[3] + 1n })
      .then((b) => {
        if (!stop && b.hash) setPreview({ spinId: lastSpin, prizeId: previewPrize(secret, b.hash, lastSpin, account) });
      })
      .catch(() => {
        /* RPC hiccup: the claim button still works */
      });
    return () => {
      stop = true;
    };
  }, [client, s, lastSpin, secret, account, pending, spinState, preview]);

  const refreshAll = useCallback(() => {
    void refetch();
    void refetchMe();
    void refetchSpin();
    void refetchState();
  }, [refetch, refetchMe, refetchSpin, refetchState]);

  const claim = useCallback(
    async (id: bigint, sec: Hex) => {
      const ok = await tx.run(t("lot3.txClaim"), () => writeContractAsync({ ...c, functionName: "claim", args: [id, sec] }));
      if (ok) refreshAll();
      return ok;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tx.run, t, writeContractAsync, draw, chainId, refreshAll],
  );

  // Auto-claim winners once (a wallet prompt). 0× needs no claim: the entry already sits in the pool.
  const previewId = preview && lastSpin === preview.spinId ? preview.prizeId : undefined;
  useEffect(() => {
    if (!lastSpin || !secret || previewId === undefined || previewId === POOL_NO_WIN_ID) return;
    if (spinState !== SPIN_STATE.claimable || tx.busy) return;
    const k = `${draw}:${lastSpin}`;
    if (autoTried.current.has(k)) return;
    autoTried.current.add(k);
    void claim(lastSpin, secret);
  }, [lastSpin, secret, previewId, spinState, tx.busy, draw, claim]);

  async function ensureKey(): Promise<Hex | undefined> {
    if (!account) return undefined;
    const have = loadKey(chainId, draw, account);
    if (have) return have;
    try {
      const sig = await signMessageAsync({ message: keyMessage(draw, account, chainId) });
      const key = keyFromSignature(sig);
      saveKey(chainId, draw, account, key);
      return key;
    } catch {
      return undefined;
    }
  }

  const amountIn = parseAmount(amount);
  const poolOpen = maxEntry !== undefined ? maxEntry >= MIN_WEI : undefined;
  const tooSmall = amountIn !== undefined && amountIn < MIN_WEI;
  const tooBig = amountIn !== undefined && maxEntry !== undefined && amountIn > maxEntry;
  const tooMuch = amountIn !== undefined && myTwak !== undefined && amountIn > myTwak;
  const needsApproval = amountIn !== undefined && (allowance ?? 0n) < amountIn;
  const busySpin = pending && spinState !== SPIN_STATE.expired;
  const canSpin = Boolean(account && !paused && poolOpen && amountIn && !tooSmall && !tooBig && !tooMuch && !busySpin && !noAgentId);

  async function spin() {
    if (!canSpin || !amountIn || !account || !token) return;
    const key = await ensureKey();
    if (!key) return;
    // prev = lastSpinOf right before this spin: makes every secret unique and recoverable from the key.
    const prev = (await refetchMe()).data?.[0]?.result as bigint | undefined;
    const sec = secretFor(key, prev ?? 0n);
    const commit = commitOf(sec, account);
    saveSecret(chainId, draw, commit, sec); // before sending: a closed tab never loses it
    if (needsApproval) {
      const ok = await tx.run(t("lot.txApprove"), () =>
        writeContractAsync({ address: token, abi: towackTokenAbi, functionName: "approve", args: [draw, amountIn], chainId }),
      );
      if (!ok) return;
    }
    const ok = await tx.run(t("lot3.txSpin"), () => writeContractAsync({ ...c, functionName: "spin", args: [amountIn, commit] }));
    if (ok) {
      setFresh(true);
      setPreview(undefined);
      refreshAll();
    }
  }

  async function recover() {
    if (!s || !lastSpin || !account) return;
    setRecoverMsg(undefined);
    const key = await ensureKey();
    if (!key) return;
    const found = recoverSecret(key, s[2], account, lastSpin - 1n);
    if (found) {
      saveSecret(chainId, draw, s[2], found);
      setRecovered((m) => ({ ...m, [s[2].toLowerCase()]: found }));
    } else setRecoverMsg(t("lot3.recoverFail"));
  }

  const expire = () =>
    lastSpin && tx.run(t("lot3.txExpire"), () => writeContractAsync({ ...c, functionName: "expire", args: [lastSpin] })).then(refreshAll);
  const claimBnb = () => tx.run(t("lot3.txClaimBnb"), () => writeContractAsync({ ...c, functionName: "claimBnb" })).then(refreshAll);

  // Wheel: settled -> on-chain prize; pending + preview -> previewed prize (claim follows); else spinning.
  const settled = s?.[4] === SPIN_STATUS.settled;
  const expired = s?.[4] === SPIN_STATUS.expired || spinState === SPIN_STATE.expired;
  const shownPrize = settled ? s?.[5] : previewId;
  const status: WheelStatus = !s || s[4] === SPIN_STATUS.none || expired ? "none" : shownPrize !== undefined ? "assigned" : "waiting";
  const bnbFor = (id?: number) => (s && id === 6 ? s[6] : s && id === 5 ? s[6] / 2n : 0n);

  const chips: { label: string; v: bigint | undefined }[] = [
    { label: "100", v: MIN_WEI },
    { label: "1K", v: 1_000n * E18 },
    { label: "10K", v: 10_000n * E18 },
    { label: t("common.max"), v: maxEntry !== undefined && myTwak !== undefined ? (myTwak < maxEntry ? myTwak : maxEntry) : maxEntry },
  ];
  const warn = tooSmall
    ? t("lot.warnMin", { n: POOL_MIN_ENTRY })
    : tooBig
      ? t("lot.warnMax", { n: fmt18(maxEntry, 2), p: POOL_MAX_ENTRY_PCT })
      : tooMuch
        ? t("lot.warnBal")
        : undefined;

  const waitingNote = (
    <>
      {lastSpin ? <Pill tone="neutral">{t("lot.spinPill", { n: lastSpin.toString() })}</Pill> : null}{" "}
      {spinState === SPIN_STATE.waiting ? t("lot3.waitBlock") : null}
      {pending && !secret ? (
        <div className="mt-3 space-y-2">
          <p className="font-medium text-down">{t("lot3.noSecret")}</p>
          <Button tone="line" size="sm" className="min-h-11" disabled={tx.busy} onClick={recover}>
            {t("lot3.recover")}
          </Button>
          {recoverMsg ? <p className="text-sm text-muted">{recoverMsg}</p> : null}
        </div>
      ) : null}
    </>
  );

  return (
    <>
      {poolErr ? <RpcErrorNotice onRetry={() => void refetch()} label={t("lot.loadErr")} /> : null}
      <div className="grid grid-cols-2 gap-2.5 sm:gap-3 [&>*]:min-w-0">
        <PoolStat
          label={t("lot.freePool")}
          value={freeTwak !== undefined ? <AnimatedNumber value={Number(formatEther(freeTwak))} /> : poolErr ? "—" : <Skeleton className="h-6 w-28" label={t("lot.loadingPool")} />}
          sub="TWAK"
        />
        <PoolStat
          label={t("lot.bnbPot")}
          value={freeBnb !== undefined ? <AnimatedNumber value={Number(formatEther(freeBnb))} decimals={Number(formatEther(freeBnb)) ? 4 : 0} /> : "—"}
          sub={bonus ? t("lot.upToMax", { n: fmt18(bonus[0], 4) }) : "BNB"}
        />
        <PoolStat label={t("lot.entry")} value={`${POOL_MIN_ENTRY} – ${maxEntry !== undefined ? fmt18(maxEntry, 0) : "—"}`} sub={t("lot.entrySub")} />
        <PoolStat label={t("lot.evStat")} value={`${POOL_EV_PCT}%`} sub={spinCount !== undefined ? t("lot.spinsSoFar", { n: spinCount.toString() }) : t("lot.perSpin")} />
      </div>

      <div className="mt-6" data-pool-wheel>
        <PoolWheelStage
          status={status}
          prizeId={shownPrize}
          entry={s?.[1]}
          bnb={bnbFor(shownPrize)}
          salt={lastSpin ? Number(lastSpin % 1000n) : 0}
          fresh={fresh}
          idleNote={expired && lastSpin ? t("lot3.expiredIdle") : t("lot3.idle")}
          waitingNote={waitingNote}
          actions={
            s && shownPrize !== undefined ? (
              <>
                {pending && secret && spinState === SPIN_STATE.claimable ? (
                  <Button tone={shownPrize === POOL_NO_WIN_ID ? "line" : "gold"} size="sm" className="min-h-11" disabled={tx.busy} onClick={() => lastSpin && void claim(lastSpin, secret)}>
                    {tx.busy ? t("wallet.checkWallet") : shownPrize === POOL_NO_WIN_ID ? t("lot3.settleZero") : t("lot3.txClaim")}
                  </Button>
                ) : null}
                {settled ? <ShareButton prizeId={shownPrize} text={poolShareText(t, POOL_PRIZES[shownPrize] ?? POOL_PRIZES[POOL_NO_WIN_ID])} path="/lottery" /> : null}
              </>
            ) : undefined
          }
        />
        {pending && shownPrize === POOL_NO_WIN_ID ? <p className="mt-2 text-center text-sm font-medium text-muted">{t("lot3.zeroNote")}</p> : null}
        {expired && pending ? (
          <div className="mt-3 rounded-2xl border border-line bg-gold/5 px-4 py-3 text-center">
            <p className="font-medium">{t("lot3.expired")}</p>
            <Button tone="line" size="sm" className="mt-2 min-h-11" disabled={tx.busy} onClick={expire}>
              {t("lot3.txExpire")}
            </Button>
          </div>
        ) : null}
      </div>

      <div className="mt-2 border-t border-dashed border-line-2 pt-6">
        <NeedsWallet why={t("lot.connectWhy")} agent="lottery">
          {paused ? (
            <p className="rounded-2xl border border-line bg-gold/5 px-4 py-3 font-medium">{t("lot.paused")}</p>
          ) : poolOpen === false ? (
            <p className="rounded-2xl border border-line bg-gold/5 px-4 py-3 font-medium">{t("lot.tooSmall", { n: POOL_MIN_ENTRY })}</p>
          ) : noAgentId ? (
            <p className="rounded-2xl border border-line bg-gold/5 px-4 py-3 font-medium">{t("lot3.needId")}</p>
          ) : (
            <>
              <label className="block text-[13px] font-semibold uppercase tracking-[.15em] text-muted" htmlFor="pool-entry">
                {t("lot.toEnter")}
              </label>
              <input
                id="pool-entry"
                className={`${inputClass} mt-2 min-w-0`}
                inputMode="decimal"
                placeholder={t("lot.placeholder", { n: POOL_MIN_ENTRY })}
                value={amount}
                onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))}
              />
              <div className="mt-2 grid grid-cols-4 gap-2">
                {chips.map((ch) => (
                  <button
                    key={ch.label}
                    type="button"
                    disabled={ch.v === undefined}
                    onClick={() => ch.v !== undefined && setAmount(formatEther(ch.v))}
                    className="min-h-11 rounded-full border border-line bg-card font-display text-[15px] font-semibold disabled:opacity-40"
                  >
                    {ch.label}
                  </button>
                ))}
              </div>
              <p className="mt-2 text-sm font-medium text-muted">{t("lot.balance", { n: fmt18(myTwak, 2) })}</p>
              {warn ? <p className="mt-1 font-medium text-down">{warn}</p> : null}
              {busySpin ? <p className="mt-1 font-medium text-sub">{t("lot.stillLanding")}</p> : null}
              <Button tone="gold" size="lg" className="mt-4 min-h-14 w-full" disabled={!canSpin || tx.busy} onClick={spin}>
                {tx.busy ? t("wallet.checkWallet") : needsApproval && amountIn ? t("lot.btnApprove") : t("lot3.btnSpin")}
              </Button>
              <p className="mt-2 text-center text-[12.5px] text-muted">{t("lot3.entryNote")}</p>
              <AgentPathToggle flow="lottery" className="mt-3" />
            </>
          )}
          {owedBnb > 0n ? (
            <Button tone="soft" className="mt-4 w-full min-h-12" disabled={tx.busy} onClick={claimBnb}>
              {t("lot3.claimBnb", { n: fmt18(owedBnb, 5) })}
            </Button>
          ) : null}
        </NeedsWallet>
        <RiskLine className="mt-3" />
      </div>
      <TxNotice state={tx.state} onClose={tx.reset} />
    </>
  );
}
