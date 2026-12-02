import type { MessageKey } from "@/lib/i18n";

// 1B TWAK split as minted (mirrors TowackToken constants; must sum to 100). The paid mint closed with zero mints, so
// TowackLaunch.closeMint() burned its whole allocation: the public mint, the initial-LP tokens and the Draw V1 bonus
// reserve (`burned: true`). 650M burned in tx 0x88701e199b5a44c119869b59d389a268f99a215ad1df5115cfdb0861f3c37294,
// leaving 350M totalSupply. Draw V2's 70M and the Rebate pool's 100M still exist, but are locked in those contracts
// and effectively out of circulation (`locked: true`). Draw V2 new entries were paused for good on 2026-12-02
// 20:37:05 PKT (tx 0x27cb6d1ac6b27a8ea723bf075a3ab060e58c0738dbf08aa1eab330b4c2a4a959).
export const CLOSE_MINT_TX = "0x88701e199b5a44c119869b59d389a268f99a215ad1df5115cfdb0861f3c37294";
export const CLOSE_MINT_TX_URL = `https://bscscan.com/tx/${CLOSE_MINT_TX}`;
export const DRAW_V2_PAUSE_TX = "0x27cb6d1ac6b27a8ea723bf075a3ab060e58c0738dbf08aa1eab330b4c2a4a959";
export const DRAW_V2_PAUSE_TX_URL = `https://bscscan.com/tx/${DRAW_V2_PAUSE_TX}`;

export const SPLIT = [
  { pct: 40, color: "#2A3352", label: "Public mint", note: "400M · burned", burned: true, locked: false },
  { pct: 20, color: "#232B44", label: "Initial LP", note: "200M · burned", burned: true, locked: false },
  { pct: 10, color: "#2FE3A0", label: "Trader rebates", note: "100M · locked", burned: false, locked: true },
  { pct: 7, color: "#9BF0FF", label: "Draw V2 prizes", note: "70M · locked", burned: false, locked: true },
  { pct: 5, color: "#1E2540", label: "Draw V1 bonus reserve", note: "50M · burned", burned: true, locked: false },
  { pct: 5, color: "#8B7CFF", label: "Team vesting", note: "1-yr cliff, 4-yr daily", burned: false, locked: false },
  { pct: 5, color: "#C6F432", label: "Seasons & referrals", note: "50M", burned: false, locked: false },
  { pct: 5, color: "#DBFF6E", label: "Ecosystem / dev", note: "50M", burned: false, locked: false },
  { pct: 3, color: "#B0B8CC", label: "POL buffer", note: "30M", burned: false, locked: false },
] as const;

export const SPLIT_TOTAL = SPLIT.reduce((a, s) => a + s.pct, 0);
/** Share of the original 1B burned at the launch close, and what remains (percent of 1B). */
export const BURNED_PCT = SPLIT.filter((s) => s.burned).reduce((a, s) => a + s.pct, 0);
export const LOCKED_PCT = SPLIT.filter((s) => s.locked).reduce((a, s) => a + s.pct, 0);
export const REMAINING_PCT = SPLIT_TOTAL - BURNED_PCT;
export const TOTAL_MINTED = 1_000_000_000;

/** Localized bucket label / note by SPLIT index (tok.split.<i> / tok.split.<i>n). */
export const splitKey = (i: number, note = false) => `tok.split.${i}${note ? "n" : ""}` as MessageKey;
