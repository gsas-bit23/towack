> **LIVE (29 Nov 2026, 2:55 AM PKT).** TowackDrawV3 is at [`0x9939784783B3b3D6448b581dCeBC48a4310BfB4c`](https://bscscan.com/address/0x9939784783B3b3D6448b581dCeBC48a4310BfB4c#code) (Sourcify exact_match + BscScan verified), seeded with 10,000,000 TWAK. Do **not** re-run `run()`. The paid mint closed with zero mints at 19:17:44 PKT on 30 Nov 2026; `closeMint()` burned 650M TWAK at 19:37:36 PKT ([tx](https://bscscan.com/tx/0x88701e199b5a44c119869b59d389a268f99a215ad1df5115cfdb0861f3c37294)). The site merge on `chore/post-mint-and-draw-v3` sets this address as the live /lottery booth. **Update (2 Dec 2026, 8:37 PM PKT):** DrawV2 entries were paused for good via Timelock `execute` ([tx](https://bscscan.com/tx/0x27cb6d1ac6b27a8ea723bf075a3ab060e58c0738dbf08aa1eab330b4c2a4a959)); `entriesPaused=true` and the 70M is permanently locked. `/lottery?v2=1` still shows the paused booth (claims only). DrawV2 / Launch / Timelock were not modified by the V3 deploy.

# Draw V3 migration plan (TowackDrawV3, free randomness)

Status: **plan only. Nothing here has been deployed or broadcast.** `script/DeployDrawV3Mainnet.s.sol` is compile-only;
it has never been run against mainnet.

On-chain facts below were read with read-only `eth_call`s on BSC mainnet on 2026-11-29, around block 136,297,000.

## 1. Facts that decide what can be migrated

| Question | Answer (on-chain) |
|---|---|
| DrawV2 `0xdf4499f5690474F502a774eCF6B93E73f57944C8` owner | **TimelockController `0x6E908eE594B447efe7C70A50b17E9d583e674D60`** (not the deployer) |
| Timelock min delay | **172,800 s = 48 h**. Deployer `0x38A0…6776` holds PROPOSER_ROLE and EXECUTOR_ROLE (no open executor); it does not hold DEFAULT_ADMIN_ROLE (self-administered) |
| DrawV2 owner powers | **Only `setEntriesPaused(bool)`.** DrawV2 has **no withdraw, sweep, rescue or migrate function**. The source NatSpec says so, and `test_OwnerCannotWithdraw` checks it |
| DrawV2 TWAK balance | 70,000,000 TWAK. reservedTwak = 0, outstandingTwak = 0, spinCount = 1. BNB pot = 0 |
| AgentDeals V1 `0xc16a…361f` draw address | `address public immutable drawV2`, set to DrawV2 |
| AgentDealsV2 `0xE3dE…EAE3` draw address | `address public immutable drawV2` = `0xdf44…44C8`, read back from chain |
| AgentDeals owner | none (both contracts have no owner and no setters) |
| Deployer BNB | 0.000170793 BNB |
| Deployer TWAK | 122,938,000 TWAK |
| BSC gas price (observed) | 0.05 gwei |
| BSC block time | ≈ 0.45 s (450 s per 1,000 blocks) |
| EIP-2935 history contract `0x0000F908…2935` | **live on BSC**: it returned the correct hash for a block 1,000 blocks back and reverted for one 9,000 blocks back (8,191-block ring buffer) |

### What follows from those facts

1. **The 70M TWAK pool cannot be moved out of DrawV2.** No function exists that sends TWAK out of DrawV2 except
   paying prizes. The Timelock cannot add one, because DrawV2 is not upgradeable. "Migrate the ~70M pool" is not possible.
2. **Do not pause DrawV2 as a "migration step".** Pausing it would make the 70M permanently unusable, since there
   would be no spins and no withdrawal. That is strictly worse than leaving it running.
3. **AgentDeals V1 and V2 cannot be repointed.** Their `drawV2` is `immutable` and they have no owner, so their
   0.2% TWAK fee keeps going to DrawV2 (via `seed`) for as long as those contracts are used. Options:
   - **(a) Leave them.** Fees keep topping up DrawV2's pool, which is still playable.
   - **(b) Deploy AgentDealsV3** (the same AgentDealsV2 source with `drawV2_ = TowackDrawV3`) and move the website and
     MCP to it. Open deals on the old contracts finish there. Nobody can stop them, and their fees still go to
     DrawV2. V3 is a drop-in fee sink: `test_RealAgentDealsSeedsV3` runs a real `AgentDeals` against V3.
   - (c) Off-chain: the treasury forwards an equal share to V3 by hand. This needs no contract, but it relies on trust.
4. **V3 needs its own pool.** Possible sources are deployer TWAK (122.9M, much of it earmarked as seasons / ecosystem /
   POL buffer, so the owner decides), and later inflows through `seed()`. V3 adds `sweep`, which DrawV2 lacks, so a
   future V4 migration *will* be possible. See §3.

**Recommendation (at V3 deploy):** run both. Keep DrawV2 live, unpaused and reachable, because its 70M is only usable through spins.
Launch V3 with a separately funded pool. Decide on AgentDealsV3 separately.

**Superseded:** Mateen later approved the Timelock pause. It was scheduled on 2026-12-01 04:17:58 PKT ([tx](https://bscscan.com/tx/0xd6bcfd739d9283ef2f0679d48d01f5a58dc40cb66488a5e5a557b6b066fb888e)) and executed on 2026-12-02 20:37:05 PKT ([tx](https://bscscan.com/tx/0x27cb6d1ac6b27a8ea723bf075a3ab060e58c0738dbf08aa1eab330b4c2a4a959)). DrawV2 is paused for good; Draw V3 is the only active Draw.

## 2. TowackDrawV3 design summary

- Prize table, MIN_ENTRY (100 TWAK), max entry (0.5% of free pool), the 10× reservation, the BNB bonus (2% / 1%
  scaled by entry / maxEntry) and EV 95% are **identical to DrawV2**.
- `spin(amount, commit)` with `commit = keccak256(abi.encode(secret, msg.sender))`. It requires an Agent ID
  (`balanceOf > 0`). This is new: DrawV2 itself was not Agent ID gated. It reserves 10 × entry and stores `spinBlock`.
- `claim(spinId, secret)`: requires `block.number > spinBlock + 1` and checks the commit. Then
  `random = keccak256(abi.encode(secret, blockhash(spinBlock+1), spinId, player))`. It pays TWAK (and BNB) **in the
  same tx**. Anyone holding the secret may submit it, and the prize always goes to the player. If the player rejects
  the BNB push, the BNB is booked to `owedBnb` and pulled later with `claimBnb()`.
- Block hash comes from native `BLOCKHASH` (≤ 256 blocks ≈ 2 min on BSC), then from EIP-2935 (≤ 8,191 blocks
  ≈ 61 min). `blockHashOf` gives the history call a fixed gas budget and reverts when the caller supplies too
  little gas. That stops a griefer from starving the lookup into a false "unavailable" and expiring a winner's
  spin (`test_ExpireCannotBeGasStarved`).
- **Expiry = forfeit (no refund).** The player knows the result one block after spinning, before claiming. Any
  refund on expiry is therefore a free option:

  | refund share r on expiry | player's best-response return |
  |---|---|
  | 100% (full refund) | E[max(m, 1)] = **132%**, so the pool is drained |
  | r < 50% | 95% + 21% × r (r > 23.8% flips the edge) |
  | **0% (chosen)** | **95%**. Withholding is worth exactly the 0× outcome, so it never helps |

  Tradeoff: an honest player who loses the secret or misses the ≈ 1 h window loses the entry. Mitigations:
  - the frontend saves the secret before sending the tx;
  - it auto-claims wins;
  - the secret can be rebuilt from a wallet signature.

  `expire(id)` (anyone) and an automatic FIFO cleanup inside `spin` (≤ 3 steps) release reservations of abandoned
  spins, so 0× spins nobody claims don't lock pool capacity.
- Residual trust: the BSC validator sealing block `spinBlock + 1` could grind that block's hash **if** it also knows
  the secret (it is the player or colludes). This is bounded by MAX_PAYOUT_BPS: one 10× win is at most 5% of free TWAK.
- Owner (deployed with owner = the same 48 h Timelock) can only:
  1. `setEntriesPaused`. Claims and expiry keep working while paused.
  2. `sweep(to)`. This moves **free** TWAK/BNB only, never reserved or owed funds, and only after spins have been
     paused for **7 days**. In practice the earliest sweep is ≥ 48 h + 7 d + 48 h after the decision.

Gas (forge gas report, BSC prices are approximate):

| call | gas (median) | at 0.05 gwei | at 0.1 gwei | at 1 gwei |
|---|---|---|---|---|
| `spin` | ≈ 158k (+21k tx base) | 0.000009 BNB | 0.000018 BNB | 0.00018 BNB |
| `claim` | ≈ 73k (+21k) | 0.000005 BNB | 0.000009 BNB | 0.00009 BNB |
| deploy TowackDrawV3 | 1,869,359 | 0.0000935 BNB | 0.000187 BNB | 0.00187 BNB |

A V3 spin costs no Chainlink fee, so per-spin cost drops from VRF fee + gas to gas only.

## 3. Deploy + migration steps (for the owner; do not run without the owner's go)

All steps run from deployer `0x38A0f77Dad60B34cF5cD39305687e354696a6776`. Gas figures are measured: forge gas report
for V3, and mainnet receipts for AgentDeals and `approve`.

| # | Step | Gas | BNB @0.05 | @0.1 gwei | @1 gwei |
|---|---|---|---|---|---|
| 1 | Dry run: `forge script script/DeployDrawV3Mainnet.s.sol --sig "dryRun()" --rpc-url bsc_mainnet` (simulation; refuses `--broadcast`) | 0 | 0 | 0 | 0 |
| 2 | Deploy `TowackDrawV3(TIMELOCK, TWAK, AGENT_ID)` (`run()` with `TOWACK_MAINNET_GO`) | 1,869,359 | 0.000093 | 0.000187 | 0.00187 |
| 3 | Optional seed in the same script (`SEED_TWAK=<amount>`): `approve` + `seed` | ≈ 156,000 | 0.000008 | 0.000016 | 0.00016 |
| 4 | Verify source (Sourcify / BscScan standard-JSON, as for AgentDeals) | 0 | 0 | 0 | 0 |
| 5 | Set `drawV3` in `web/src/config/addresses.json` (chain 56) or `NEXT_PUBLIC_TOWACK_56_DRAW_V3`. `/lottery` switches to V3; keep a link to DrawV2 so its 70M stays playable | 0 | 0 | 0 | 0 |
| 6 | Optional: deploy AgentDealsV3 (AgentDealsV2 source, `drawV2_ = V3`), then point the website and MCP at it | 2,077,132 | 0.000104 | 0.000208 | 0.00208 |
| 7 | Do **not** pause DrawV2 (§1.2). If ever wanted anyway: Timelock `schedule` + `execute` after 48 h | ≈ 150,000 | 0.000008 | 0.000015 | 0.00015 |

Totals:
- **Steps 2–3: ≈ 2.03M gas.** That is 0.00010 BNB @0.05 gwei, 0.00020 BNB @0.1 gwei, 0.0020 BNB @1 gwei.
- **Steps 2–3 + 6: ≈ 4.10M gas.** That is 0.00021 BNB @0.05 gwei, 0.00041 BNB @0.1 gwei, 0.0041 BNB @1 gwei.

Forge also needs balance for each tx's gas *limit* (≈ 1.3 × used) at submission.

**Deployer balance check:** the deployer has 0.000171 BNB, against 0.00026 BNB needed (2.03M × 1.3 × 0.1 gwei).
- It is **not enough** for steps 2–3 at 0.1 gwei.
- At today's 0.05 gwei it covers step 2 alone (0.00012 BNB with the 1.3× limit), with almost no margin.
- The script's `GAS_RESERVE` is 0.0004 BNB.

**Top-ups:**
- **At least 0.0005 BNB** for V3 + seed at ≤ 0.1 gwei.
- **0.001 BNB** if AgentDealsV3 is deployed too.
- **0.006 BNB** to be safe at 1 gwei.

## 4. Open risks

- DrawV2's 70M stays stranded unless people keep spinning it, and VRF fees stay on that path.
- Fee inflows from AgentDeals V1/V2 keep going to DrawV2 (immutable).
- If a BSC hard fork removed EIP-2935, the claim window would fall to 256 blocks (≈ 2 min). Expiry adapts
  automatically, but the UX would suffer.
- Forfeit-on-expiry can cost honest users their entry if they lose the secret and their wallet signs
  non-deterministically, so recovery fails.
- Validator grinding (above) is bounded but not zero.
- Not audited.
