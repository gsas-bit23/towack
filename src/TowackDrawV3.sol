// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {IAgentId} from "./interfaces/IAgentId.sol";

/// @title TowackDrawV3 — instant pool wheel with free commit–reveal randomness (no Chainlink, gas only)
/// @notice Same wheel, entry limits, pool accounting and BNB bonus as DrawV2 (0xdf44…44C8); only the randomness
/// source changes. A spin costs the TWAK entry plus gas: no VRF fee.
///
///   id  multiplier   slots    p     p × m
///   0   0×           2,100   21%    0
///   1   0.5×         3,200   32%    0.16
///   2   1×           2,200   22%    0.22
///   3   1.5×         1,400   14%    0.21
///   4   2×             800    8%    0.16
///   5   5×             200    2%    0.10
///   6   10× jackpot    100    1%    0.10
///                   10,000  100%    0.95   <- expected TWAK return 95%; the ~5% edge stays in the pool.
///
/// Randomness (two transactions)
///  1. `spin(amount, commit)` with commit = keccak256(abi.encode(secret, msg.sender)). The entry enters the pool,
///     10 × entry TWAK (+ the BNB bonus cap) is RESERVED, and `spinBlock = block.number` is stored.
///  2. `claim(spinId, secret)` once block spinBlock + 1 exists (block.number > spinBlock + 1):
///        random = keccak256(abi.encode(secret, blockhash(spinBlock + 1), spinId, player))
///     lands the wheel, releases the reservation and pays the prize in the same transaction.
///     The secret is unknown to everyone else at spin time and blockhash(spinBlock + 1) is unknown to the player at
///     commit time, so neither side alone can choose the result. Anyone holding the secret may submit the claim
///     (a relayer / agent); the prize always goes to the player.
///  Block hash source: native BLOCKHASH for the last 256 blocks, then the EIP-2935 history contract (BSC: live,
///  8,191-block ring buffer, ≈ 61 min at 0.45 s blocks). Without EIP-2935 the window is 256 blocks.
///
/// Expiry: the entry is FORFEITED to the pool (no refund)
///  The player learns the result as soon as block spinBlock + 1 is mined, BEFORE deciding to claim. Any refund on
///  expiry is therefore a free option: a loser just withholds the secret and takes the refund. With a full refund
///  the player's return is E[max(mult, 1)] = 132% (pool drained); with a refund share r < 0.5 it is 95% + 21% × r,
///  i.e. every r > 0 erodes the edge and r > 23.8% flips it. With r = 0 withholding is worth exactly the 0× result
///  (a player never gains by not claiming), so EV stays 95% whatever the player does. So: once the block hash
///  can no longer be read, `expire` (anyone) releases the reservation and the entry stays in the pool.
///  Tradeoff: an honest player who loses the secret or misses the ≈ 1 h window loses the entry — the frontend
///  keeps the secret in localStorage and auto-claims. `spin` also clears up to EXPIRE_STEPS stale spins
///  (FIFO), so abandoned 0× spins do not keep pool capacity locked.
///
/// Residual trust: the BSC validator that seals block spinBlock + 1 could, IF it also knows the secret (it is the
/// player or colludes), grind that block's hash. Bounded by MAX_PAYOUT_BPS (one 10× win ≤ 5% of free TWAK).
///
/// Owner (intended: the TimelockController, 48 h delay) can ONLY:
///  - pause / unpause NEW spins (`setEntriesPaused`); pending spins still claim / expire while paused;
///  - `sweep` FREE funds (never reserved or owed ones) to a new pool, and only after entries have been paused for
///    SWEEP_DELAY (7 days). This exists so a future migration is possible (DrawV2 has no exit at all).
contract TowackDrawV3 is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant BPS = 10_000;
    uint256 public constant WHEEL_SLOTS = 10_000;
    uint256 public constant PRIZE_COUNT = 7;
    uint256 public constant JACKPOT_ID = 6; // 10×
    uint256 public constant BIG_WIN_ID = 5; // 5×
    uint256 public constant MAX_MULT_BPS = 100_000; // 10×
    uint256 public constant EXPECTED_RETURN_BPS = 9_500; // Σ p × m
    uint256 public constant MIN_ENTRY = 100e18;
    uint256 public constant MAX_PAYOUT_BPS = 500; // a 10× win <= 5% of available TWAK
    uint256 public constant BNB_BONUS_BPS_10X = 200; // 2% of available BNB
    uint256 public constant BNB_BONUS_BPS_5X = 100; // 1% of available BNB
    uint256 public constant SWEEP_DELAY = 7 days;

    /// @notice EIP-2935 history contract (same address on every chain that ships it; BSC mainnet: live).
    address public constant BLOCK_HISTORY = 0x0000F90827F1C53a10cb7A02335B175320002935;
    /// @notice EIP-2935 ring buffer length. A hash older than this is unavailable on any chain.
    uint256 public constant HISTORY_WINDOW = 8_191;
    uint256 internal constant HISTORY_GAS = 20_000;
    /// @notice Stale spins `spin` tries to expire on the way (oldest first).
    uint256 public constant EXPIRE_STEPS = 3;

    uint8 internal constant PENDING = 1;
    uint8 internal constant SETTLED = 2;
    uint8 internal constant EXPIRED = 3;

    struct Spin {
        address player; //  slot 0
        uint96 amount; //   slot 0: TWAK entered (total supply 1e27 < 2^96)
        bytes32 commit; //  slot 1: keccak256(abi.encode(secret, player))
        uint64 spinBlock; // slot 2
        uint8 status; //     slot 2: 0 none, 1 pending, 2 settled, 3 expired
        uint8 prizeId; //    slot 2: valid when settled
        uint128 bnbCap; //   slot 2: 10× BNB bonus booked at spin (5× gets half); reserved while pending
    }

    IERC20 public immutable token;
    /// @notice Agent ID registry (`balanceOf > 0` to spin). address(0) = ungated (tests / testnets only).
    IAgentId public immutable agentId;

    mapping(uint256 => Spin) public spins; // 1-based
    mapping(address => uint256) public lastSpinOf;
    mapping(address => uint256) public owedBnb; // BNB prizes whose push failed (receiver rejected); pull via claimBnb
    uint256 public spinCount;
    uint256 public expireCursor = 1; // oldest spin not yet known to be settled / expired

    uint256 public reservedTwak; // Σ 10 × entry over pending spins
    uint256 public reservedBnb; // Σ bnbCap over pending spins
    uint256 public outstandingBnb; // Σ owedBnb

    uint256 public totalSeeded;
    uint256 public totalEntered;
    uint256 public totalPaidTwak;
    uint256 public totalPaidBnb;
    uint256 public totalForfeited; // entries of expired spins (kept by the pool)

    bool public entriesPaused;
    uint64 public pausedAt;

    error EntriesPaused();
    error EntryTooSmall(uint256 amount, uint256 min);
    error EntryTooLarge(uint256 amount, uint256 max);
    error PoolTooSmall(uint256 needed, uint256 available);
    error ZeroAmount();
    error ZeroAddress();
    error NoAgentId();
    error NotPending();
    error TooEarly();
    error BadSecret();
    error HashUnavailable();
    error NotExpired();
    error NothingToClaim();
    error BnbTransferFailed();
    error NotPausedLongEnough();

    event PoolSeeded(address indexed from, uint256 amount);
    event Spun(
        uint256 indexed spinId,
        address indexed player,
        uint256 amount,
        uint256 maxTwak,
        uint256 bnbCap,
        bytes32 commit,
        uint256 spinBlock
    );
    event SpinSettled(
        uint256 indexed spinId,
        address indexed player,
        uint256 prizeId,
        uint256 twakPrize,
        uint256 bnbPrize,
        bytes32 random
    );
    event SpinExpired(uint256 indexed spinId, address indexed player, uint256 forfeited);
    event BnbOwed(address indexed player, uint256 amount);
    event BnbClaimed(address indexed player, uint256 amount);
    event EntriesPausedSet(bool paused);
    event Swept(address indexed to, uint256 twak, uint256 bnb);

    constructor(address owner_, address token_, address agentId_) Ownable(owner_) {
        if (token_ == address(0)) revert ZeroAddress();
        token = IERC20(token_);
        agentId = IAgentId(agentId_);
    }

    /// @notice BNB pot inflows (donations, future fee shares).
    receive() external payable {}

    // ---------------------------------------------------------------- admin (timelocked owner)
    /// @notice Pauses NEW spins only. Pending spins still claim / expire.
    function setEntriesPaused(bool paused) external onlyOwner {
        entriesPaused = paused;
        pausedAt = paused ? uint64(block.timestamp) : 0;
        emit EntriesPausedSet(paused);
    }

    /// @notice Moves FREE TWAK + BNB (never reserved / owed) to `to` (e.g. a successor pool). Only after spins have
    /// been paused for SWEEP_DELAY, so players see the migration coming. Pending spins stay fully covered.
    function sweep(address to) external nonReentrant onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        if (!entriesPaused || block.timestamp < uint256(pausedAt) + SWEEP_DELAY) revert NotPausedLongEnough();
        uint256 t = availableTwak();
        uint256 b = availableBnb();
        emit Swept(to, t, b);
        if (t > 0) token.safeTransfer(to, t);
        if (b > 0) {
            (bool ok,) = to.call{value: b}("");
            if (!ok) revert BnbTransferFailed();
        }
    }

    // ---------------------------------------------------------------- payout table
    /// @notice Multiplier of prize `id` in bps of the entry (10,000 = 1×).
    function multiplierBps(uint256 id) public pure returns (uint256) {
        return [uint256(0), 5_000, 10_000, 15_000, 20_000, 50_000, 100_000][id];
    }

    /// @notice Slots of prize `id` out of WHEEL_SLOTS.
    function prizeSlots(uint256 id) public pure returns (uint256) {
        return [uint256(2_100), 3_200, 2_200, 1_400, 800, 200, 100][id];
    }

    function payoutTable() external pure returns (uint256[7] memory mults, uint256[7] memory slots) {
        for (uint256 i; i < PRIZE_COUNT; ++i) {
            mults[i] = multiplierBps(i);
            slots[i] = prizeSlots(i);
        }
    }

    /// @notice Prize id for a random word: slot = word % 10,000, walked through the cumulative table.
    function prizeForWord(uint256 word) public pure returns (uint256 id) {
        uint256 slot = word % WHEEL_SLOTS;
        uint256 cum;
        for (; id < PRIZE_COUNT - 1; ++id) {
            cum += prizeSlots(id);
            if (slot < cum) return id;
        }
    }

    // ---------------------------------------------------------------- views
    function availableTwak() public view returns (uint256) {
        uint256 bal = token.balanceOf(address(this));
        return bal > reservedTwak ? bal - reservedTwak : 0;
    }

    function availableBnb() public view returns (uint256) {
        uint256 bal = address(this).balance;
        uint256 locked = reservedBnb + outstandingBnb;
        return bal > locked ? bal - locked : 0;
    }

    /// @notice Largest entry right now (0.5% of available TWAK). Below MIN_ENTRY means entries are closed.
    function maxEntry() public view returns (uint256) {
        return availableTwak() * MAX_PAYOUT_BPS / MAX_MULT_BPS;
    }

    /// @notice BNB bonus a 10× / 5× hit would get for a MAX-SIZE entry spun now.
    function bnbBonusPreview() external view returns (uint256 jackpot, uint256 bigWin) {
        jackpot = availableBnb() * BNB_BONUS_BPS_10X / BPS;
        bigWin = jackpot * BNB_BONUS_BPS_5X / BNB_BONUS_BPS_10X;
    }

    /// @notice BNB bonus a 10× / 5× hit would get for an entry of `amount` spun now (0 if not accepted).
    function bnbBonusPreviewFor(uint256 amount) external view returns (uint256 jackpot, uint256 bigWin) {
        uint256 maxE = maxEntry();
        if (amount < MIN_ENTRY || amount > maxE) return (0, 0);
        jackpot = _bnbCap(availableBnb(), amount, maxE);
        bigWin = jackpot * BNB_BONUS_BPS_5X / BNB_BONUS_BPS_10X;
    }

    /// @notice The commit a player must submit for `secret`.
    function commitOf(bytes32 secret, address player) public pure returns (bytes32) {
        return keccak256(abi.encode(secret, player));
    }

    /// @notice Hash of block `n` if still readable (native BLOCKHASH ≤ 256 back, else EIP-2935), else 0.
    function blockHashOf(uint256 n) public view returns (bytes32 h) {
        if (n >= block.number) return 0;
        if (block.number - n <= 256) return blockhash(n);
        if (block.number - n > HISTORY_WINDOW) return 0;
        // Exact gas so a caller cannot starve the call into a false "unavailable" (63/64 rule).
        if (gasleft() < HISTORY_GAS + HISTORY_GAS / 32) revert HashUnavailable();
        // Fixed 32-byte copy: no return-data bomb. Empty account (no EIP-2935) / out of range -> 0.
        address hist = BLOCK_HISTORY;
        uint256 g = HISTORY_GAS;
        assembly ("memory-safe") {
            mstore(0x00, n)
            let ok := staticcall(g, hist, 0x00, 0x20, 0x00, 0x20)
            if and(ok, eq(returndatasize(), 0x20)) { h := mload(0x00) }
        }
    }

    /// @notice 0 none / not pending, 1 waiting for block spinBlock + 1, 2 claimable now, 3 expirable.
    function spinState(uint256 spinId) public view returns (uint8) {
        Spin storage s = spins[spinId];
        if (s.status != PENDING) return 0;
        uint256 target = uint256(s.spinBlock) + 1;
        if (block.number <= target) return 1;
        return blockHashOf(target) != 0 ? 2 : 3;
    }

    /// @notice Last block in which `claim` can still succeed with EIP-2935 present (256 blocks earlier without it).
    function claimDeadlineBlock(uint256 spinId) external view returns (uint256) {
        return uint256(spins[spinId].spinBlock) + 1 + HISTORY_WINDOW;
    }

    /// @notice What `claim` would pay for (spinId, secret, hash of block spinBlock + 1). Off-chain preview helper.
    function previewResult(uint256 spinId, bytes32 secret, bytes32 targetHash)
        public
        view
        returns (uint256 prizeId, uint256 twak, uint256 bnb)
    {
        Spin storage s = spins[spinId];
        bytes32 random = _random(secret, targetHash, spinId, s.player);
        prizeId = prizeForWord(uint256(random));
        (twak, bnb) = _prizeOf(s.amount, s.bnbCap, prizeId);
    }

    /// @notice Prize of a settled spin (0, 0 otherwise).
    function spinPrize(uint256 spinId) external view returns (uint256 twak, uint256 bnb) {
        Spin storage s = spins[spinId];
        if (s.status != SETTLED) return (0, 0);
        return _prizeOf(s.amount, s.bnbCap, s.prizeId);
    }

    function _random(bytes32 secret, bytes32 targetHash, uint256 spinId, address player)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(secret, targetHash, spinId, player));
    }

    function _prizeOf(uint256 amount, uint256 bnbCap, uint256 id) internal pure returns (uint256 twak, uint256 bnb) {
        twak = amount * multiplierBps(id) / BPS;
        if (id == JACKPOT_ID) bnb = bnbCap;
        else if (id == BIG_WIN_ID) bnb = bnbCap * BNB_BONUS_BPS_5X / BNB_BONUS_BPS_10X;
    }

    /// @dev 2% of `availBnb`, scaled by amount / maxE (amount <= maxE, maxE > 0 enforced by callers).
    function _bnbCap(uint256 availBnb, uint256 amount, uint256 maxE) internal pure returns (uint256) {
        return availBnb * BNB_BONUS_BPS_10X * amount / (BPS * maxE);
    }

    // ---------------------------------------------------------------- play
    /// @notice Seed / top up the TWAK pool (AgentDeals fee path). Anyone may add.
    function seed(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        totalSeeded += amount;
        token.safeTransferFrom(msg.sender, address(this), amount);
        emit PoolSeeded(msg.sender, amount);
    }

    /// @notice Deposit `amount` TWAK into the pool and commit to a secret. Reserves 10 × amount TWAK and
    /// 2% × amount / maxEntry of free BNB. Reveal with `claim(spinId, secret)` from block spinBlock + 2 on.
    function spin(uint256 amount, bytes32 commit) external nonReentrant returns (uint256 spinId) {
        if (entriesPaused) revert EntriesPaused();
        if (address(agentId) != address(0) && agentId.balanceOf(msg.sender) == 0) revert NoAgentId();
        if (amount < MIN_ENTRY) revert EntryTooSmall(amount, MIN_ENTRY);
        _expireStale();
        uint256 avail = availableTwak();
        uint256 twakRes = amount * MAX_MULT_BPS / BPS;
        if (twakRes > avail) revert PoolTooSmall(twakRes, avail);
        uint256 maxE = avail * MAX_PAYOUT_BPS / MAX_MULT_BPS;
        if (amount > maxE) revert EntryTooLarge(amount, maxE);
        uint256 bnbRes = _bnbCap(availableBnb(), amount, maxE);

        reservedTwak += twakRes;
        if (bnbRes > 0) reservedBnb += bnbRes;
        totalEntered += amount;
        spinId = ++spinCount;
        spins[spinId] = Spin({
            player: msg.sender,
            amount: SafeCast.toUint96(amount), // TWAK: amount <= 0.5% of the pool < total supply 1e27 < 2^96
            commit: commit,
            spinBlock: uint64(block.number),
            status: PENDING,
            prizeId: 0,
            bnbCap: SafeCast.toUint128(bnbRes) // <= 2% of this contract's BNB balance
        });
        lastSpinOf[msg.sender] = spinId;

        token.safeTransferFrom(msg.sender, address(this), amount);
        emit Spun(spinId, msg.sender, amount, twakRes, bnbRes, commit, block.number);
    }

    /// @notice Reveal the secret, land the wheel and pay the prize to the player in one transaction.
    /// Callable by anyone holding the secret; the prize always goes to the spin's player.
    function claim(uint256 spinId, bytes32 secret)
        external
        nonReentrant
        returns (uint256 prizeId, uint256 twak, uint256 bnb)
    {
        Spin storage s = spins[spinId];
        if (s.status != PENDING) revert NotPending();
        uint256 target = uint256(s.spinBlock) + 1;
        if (block.number <= target) revert TooEarly();
        address player = s.player;
        if (commitOf(secret, player) != s.commit) revert BadSecret();
        bytes32 h = blockHashOf(target);
        if (h == 0) revert HashUnavailable();

        bytes32 random = _random(secret, h, spinId, player);
        prizeId = prizeForWord(uint256(random));
        uint256 amount = s.amount;
        uint256 bnbCap = s.bnbCap;
        (twak, bnb) = _prizeOf(amount, bnbCap, prizeId); // twak <= 10 × amount, bnb <= bnbCap

        s.status = SETTLED;
        s.prizeId = uint8(prizeId);
        reservedTwak -= amount * MAX_MULT_BPS / BPS;
        if (bnbCap > 0) reservedBnb -= bnbCap;
        if (twak > 0) totalPaidTwak += twak;
        emit SpinSettled(spinId, player, prizeId, twak, bnb, random);

        if (twak > 0) token.safeTransfer(player, twak);
        if (bnb > 0) {
            (bool ok,) = player.call{value: bnb}("");
            if (ok) {
                totalPaidBnb += bnb;
            } else {
                // Rejecting receiver: book it instead of reverting the whole settlement.
                owedBnb[player] += bnb;
                outstandingBnb += bnb;
                emit BnbOwed(player, bnb);
            }
        }
    }

    /// @notice Pull BNB prizes whose push failed.
    function claimBnb() external nonReentrant {
        uint256 b = owedBnb[msg.sender];
        if (b == 0) revert NothingToClaim();
        owedBnb[msg.sender] = 0;
        outstandingBnb -= b;
        totalPaidBnb += b;
        emit BnbClaimed(msg.sender, b);
        (bool ok,) = msg.sender.call{value: b}("");
        if (!ok) revert BnbTransferFailed();
    }

    /// @notice Close a spin whose block hash can no longer be read: the reservation is released and the entry
    /// stays in the pool (forfeit; see contract NatSpec for why there is no refund). Anyone.
    function expire(uint256 spinId) external nonReentrant {
        if (spinState(spinId) != 3) revert NotExpired();
        _expire(spinId, spins[spinId]);
    }

    /// @notice Expire up to `maxSteps` stale spins, oldest first. Anyone.
    function expireStale(uint256 maxSteps) external nonReentrant {
        _expireStaleN(maxSteps);
    }

    function _expire(uint256 spinId, Spin storage s) internal {
        uint256 amount = s.amount;
        s.status = EXPIRED;
        reservedTwak -= amount * MAX_MULT_BPS / BPS;
        uint256 bnbCap = s.bnbCap;
        if (bnbCap > 0) reservedBnb -= bnbCap;
        totalForfeited += amount;
        emit SpinExpired(spinId, s.player, amount);
    }

    function _expireStale() internal {
        _expireStaleN(EXPIRE_STEPS);
    }

    /// @dev FIFO walk: spins are created in block order, so the first pending spin that is still inside the
    /// HISTORY_WINDOW bound ends the walk. Uses the chain-independent bound (no external call).
    function _expireStaleN(uint256 maxSteps) internal {
        uint256 c = expireCursor;
        uint256 n = spinCount;
        uint256 steps;
        while (steps < maxSteps && c <= n) {
            Spin storage s = spins[c];
            if (s.status == PENDING) {
                if (block.number <= uint256(s.spinBlock) + 1 + HISTORY_WINDOW) break;
                _expire(c, s);
            }
            ++c;
            ++steps;
        }
        if (c != expireCursor) expireCursor = c;
    }
}
