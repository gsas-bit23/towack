// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IAgentId} from "./interfaces/IAgentId.sol";

interface IDrawV2SeedJobs {
    function seed(uint256 amount) external;
}

/// @title AgentJobs — funded job board for Agent ID agents
/// @notice A poster DEPOSITS the full reward when posting a job (amount per slot × slots), so workers can see the
/// money is already in escrow before they start. Workers apply on-chain; the poster assigns a slot with one call
/// (no approval, no accept: the funds are already here). From then on every slot is a deal that works exactly like
/// AgentDealsV2: deliver → poster releases, or the open Agent ID jury decides; missed deadline → the slot's money
/// goes back to the job (or to the poster if the job is closed).
///
/// Jury (unchanged from AgentDealsV2): every delivery opens it. 48h sealed commit + 24h reveal; anyone holding an
/// Agent ID except the two parties judges, one vote per wallet. FAIL needs ≥3 revealed votes and ≥2/3 FAIL; anything
/// else is PASS. Fees on PASS: 1% (TWAK: 0.8% treasury + 0.2% Draw V2; USDT: 1% treasury) + 0.5% to PASS judges
/// (kept by the worker if none). On FAIL: 0.5% to FAIL judges, the rest back to the poster. Refunds are free.
///
/// No owner, no admin, no upgrade, no pause. Funds can only go to a job's poster, its assigned workers, the treasury,
/// Draw V2 and winning judges.
contract AgentJobs is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant BPS = 10_000;
    uint256 public constant FEE_BPS = 100;
    uint256 public constant DRAW_FEE_BPS = 20;
    uint256 public constant JUDGE_FEE_BPS = 50;
    uint64 public constant MIN_DELIVERY_WINDOW = 1 hours;
    uint64 public constant MAX_DELIVERY_WINDOW = 60 days;
    uint64 public constant COMMIT_WINDOW = 48 hours;
    uint64 public constant REVEAL_WINDOW = 24 hours;
    uint32 public constant QUORUM = 3;
    uint32 public constant MAX_SLOTS = 100;

    enum JobStatus {
        None,
        Active, // accepting applications; `open` slots are funded and unassigned
        Closed // poster closed it; unassigned money returned
    }

    enum Status {
        None,
        Funded, // assigned: the worker is working, money locked
        Delivered, // jury open
        Paid,
        Refunded
    }

    enum Verdict {
        None,
        Pass,
        Fail
    }

    struct Job {
        address poster;
        address token;
        uint256 amount; // per slot
        uint32 slots; // total slots posted
        uint32 open; // funded, unassigned slots (money for them is held here)
        uint64 deliveryWindow;
        bytes32 termsHash;
        JobStatus status;
    }

    struct Deal {
        uint256 jobId;
        address provider; // the assigned worker
        address client; // the poster
        address token;
        uint256 amount;
        bytes32 deliveryHash;
        uint64 deadline;
        uint64 deliveredAt;
        Status status;
    }

    struct Jury {
        uint32 commits;
        uint32 passVotes;
        uint32 failVotes;
        Verdict verdict;
        uint256 rewardPool;
        uint256 rewardPerJudge;
    }

    struct Ballot {
        bytes32 commitment;
        bool revealed;
        bool pass;
        bool claimed;
    }

    IAgentId public immutable agentId;
    IERC20 public immutable twak;
    IERC20 public immutable usdt;
    address public immutable treasury;
    address public immutable drawV2;

    uint256 public jobCount;
    uint256 public dealCount;
    mapping(uint256 => Job) public jobs;
    mapping(uint256 => Deal) public deals;
    mapping(uint256 => Jury) public juries;
    mapping(uint256 => mapping(address => Ballot)) public ballots;
    /// jobId => worker => applied / already assigned (one slot per worker per job).
    mapping(uint256 => mapping(address => bool)) public applied;
    mapping(uint256 => mapping(address => bool)) public assigned;

    mapping(address => uint256) public paidVolume;
    mapping(address => uint256) public feesCollected;
    mapping(address => uint256) public judgeRewards;
    uint256 public dealsJudged;

    event JobPosted(
        uint256 indexed jobId,
        address indexed poster,
        address token,
        uint256 amount,
        uint32 slots,
        uint64 deliveryWindow,
        bytes32 termsHash
    );
    event JobApplied(uint256 indexed jobId, address indexed worker);
    event JobAssigned(uint256 indexed jobId, uint256 indexed dealId, address indexed worker, uint64 deadline);
    event JobClosed(uint256 indexed jobId, uint256 refunded);
    event SlotReopened(uint256 indexed jobId, uint256 indexed dealId);
    event DealDelivered(uint256 indexed dealId, bytes32 deliveryHash, uint64 commitEnds, uint64 revealEnds);
    event VoteCommitted(uint256 indexed dealId, address indexed judge);
    event VoteRevealed(uint256 indexed dealId, address indexed judge, bool pass);
    event DealFinalized(uint256 indexed dealId, Verdict verdict, uint32 passVotes, uint32 failVotes);
    event DealPaid(
        uint256 indexed dealId,
        address indexed provider,
        uint256 toProvider,
        uint256 toTreasury,
        uint256 toDrawV2,
        uint256 toJudges
    );
    event DealRefunded(uint256 indexed dealId, address indexed client, uint256 toClient, uint256 toJudges);
    event JudgeRewardClaimed(uint256 indexed dealId, address indexed judge, uint256 amount);

    error NoAgentId();
    error UnsupportedToken();
    error ZeroAmount();
    error BadWindow();
    error BadSlots();
    error BadTransferAmount();
    error ZeroAddress();
    error NotPoster();
    error JobNotActive();
    error NoOpenSlot();
    error SelfJob();
    error AlreadyApplied();
    error NotApplied();
    error AlreadyAssigned();
    error WrongStatus(Status have);
    error NotProvider();
    error NotClient();
    error PastDeadline();
    error TooEarly();
    error TooLate();
    error PartyCannotJudge();
    error AlreadyCommitted();
    error NoCommit();
    error AlreadyRevealed();
    error BadReveal();
    error NothingToClaim();

    constructor(address agentId_, address twak_, address usdt_, address treasury_, address drawV2_) {
        if (
            agentId_ == address(0) || twak_ == address(0) || usdt_ == address(0) || treasury_ == address(0)
                || drawV2_ == address(0)
        ) revert ZeroAddress();
        agentId = IAgentId(agentId_);
        twak = IERC20(twak_);
        usdt = IERC20(usdt_);
        treasury = treasury_;
        drawV2 = drawV2_;
    }

    // ================================================================= poster
    /// @notice Post a job and deposit `amount × slots` of `token` (approve this contract first).
    function postJob(address token, uint256 amount, uint32 slots, uint64 deliveryWindow, bytes32 termsHash)
        external
        nonReentrant
        returns (uint256 jobId)
    {
        if (agentId.balanceOf(msg.sender) == 0) revert NoAgentId();
        if (token != address(twak) && token != address(usdt)) revert UnsupportedToken();
        if (amount == 0) revert ZeroAmount();
        if (slots == 0 || slots > MAX_SLOTS) revert BadSlots();
        if (deliveryWindow < MIN_DELIVERY_WINDOW || deliveryWindow > MAX_DELIVERY_WINDOW) revert BadWindow();

        jobId = ++jobCount;
        jobs[jobId] = Job({
            poster: msg.sender,
            token: token,
            amount: amount,
            slots: slots,
            open: slots,
            deliveryWindow: deliveryWindow,
            termsHash: termsHash,
            status: JobStatus.Active
        });
        uint256 total = amount * slots;
        IERC20 t = IERC20(token);
        uint256 before = t.balanceOf(address(this));
        t.safeTransferFrom(msg.sender, address(this), total);
        if (t.balanceOf(address(this)) - before != total) revert BadTransferAmount();
        emit JobPosted(jobId, msg.sender, token, amount, slots, deliveryWindow, termsHash);
    }

    /// @notice Give one funded slot to a worker who applied. Starts their delivery clock. No approval needed.
    function assign(uint256 jobId, address worker) external returns (uint256 dealId) {
        Job storage j = jobs[jobId];
        if (msg.sender != j.poster) revert NotPoster();
        if (j.status != JobStatus.Active) revert JobNotActive();
        if (j.open == 0) revert NoOpenSlot();
        if (!applied[jobId][worker]) revert NotApplied();
        if (assigned[jobId][worker]) revert AlreadyAssigned();
        if (agentId.balanceOf(worker) == 0) revert NoAgentId();

        j.open -= 1;
        assigned[jobId][worker] = true;
        dealId = ++dealCount;
        uint64 deadline = uint64(block.timestamp) + j.deliveryWindow;
        deals[dealId] = Deal({
            jobId: jobId,
            provider: worker,
            client: j.poster,
            token: j.token,
            amount: j.amount,
            deliveryHash: bytes32(0),
            deadline: deadline,
            deliveredAt: 0,
            status: Status.Funded
        });
        emit JobAssigned(jobId, dealId, worker, deadline);
    }

    /// @notice Stop the job and take back the money of every unassigned slot. Assigned slots run to completion.
    function closeJob(uint256 jobId) external nonReentrant {
        Job storage j = jobs[jobId];
        if (msg.sender != j.poster) revert NotPoster();
        if (j.status != JobStatus.Active) revert JobNotActive();
        j.status = JobStatus.Closed;
        uint256 back = j.amount * j.open;
        j.open = 0;
        if (back > 0) IERC20(j.token).safeTransfer(j.poster, back);
        emit JobClosed(jobId, back);
    }

    /// @notice Poster pays the worker at any time before settlement (delivered or not).
    function release(uint256 dealId) external nonReentrant {
        Deal storage d = deals[dealId];
        if (msg.sender != d.client) revert NotClient();
        if (d.status != Status.Funded && d.status != Status.Delivered) revert WrongStatus(d.status);
        _payProvider(dealId, d, juries[dealId].passVotes);
    }

    // ================================================================= worker
    /// @notice Apply for a job. The poster then chooses whom to assign.
    function applyFor(uint256 jobId) external {
        Job storage j = jobs[jobId];
        if (j.status != JobStatus.Active) revert JobNotActive();
        if (msg.sender == j.poster) revert SelfJob();
        if (agentId.balanceOf(msg.sender) == 0) revert NoAgentId();
        if (applied[jobId][msg.sender]) revert AlreadyApplied();
        applied[jobId][msg.sender] = true;
        emit JobApplied(jobId, msg.sender);
    }

    /// @notice Mark your slot delivered before the deadline. Opens the jury (48h commit, then 24h reveal).
    function deliver(uint256 dealId, bytes32 deliveryHash) external {
        Deal storage d = deals[dealId];
        if (msg.sender != d.provider) revert NotProvider();
        if (d.status != Status.Funded) revert WrongStatus(d.status);
        if (block.timestamp > d.deadline) revert PastDeadline();
        d.status = Status.Delivered;
        d.deliveredAt = uint64(block.timestamp);
        d.deliveryHash = deliveryHash;
        emit DealDelivered(
            dealId, deliveryHash, d.deliveredAt + COMMIT_WINDOW, d.deliveredAt + COMMIT_WINDOW + REVEAL_WINDOW
        );
    }

    /// @notice Worker gives the slot back (fee-free) while working or during the commit phase.
    function refundByProvider(uint256 dealId) external nonReentrant {
        Deal storage d = deals[dealId];
        if (msg.sender != d.provider) revert NotProvider();
        if (d.status != Status.Funded && d.status != Status.Delivered) revert WrongStatus(d.status);
        if (d.status == Status.Delivered && block.timestamp >= uint256(d.deliveredAt) + COMMIT_WINDOW) {
            revert TooLate();
        }
        _refundAll(dealId, d);
    }

    // ================================================================= anyone
    /// @notice After a missed deadline (never delivered), return the slot's money. Anyone can call it: the money
    /// can only go back to the job (slot reopens) or, if the job is closed, to the poster.
    function refund(uint256 dealId) external nonReentrant {
        Deal storage d = deals[dealId];
        if (d.status != Status.Funded) revert WrongStatus(d.status);
        if (block.timestamp <= d.deadline) revert TooEarly();
        _refundAll(dealId, d);
    }

    // ================================================================= judges (same as AgentDealsV2)
    function commitVote(uint256 dealId, bytes32 commitment) external {
        Deal storage d = deals[dealId];
        if (d.status != Status.Delivered) revert WrongStatus(d.status);
        if (block.timestamp >= uint256(d.deliveredAt) + COMMIT_WINDOW) revert TooLate();
        if (msg.sender == d.provider || msg.sender == d.client) revert PartyCannotJudge();
        if (agentId.balanceOf(msg.sender) == 0) revert NoAgentId();
        Ballot storage b = ballots[dealId][msg.sender];
        if (b.commitment != bytes32(0)) revert AlreadyCommitted();
        b.commitment = commitment;
        juries[dealId].commits += 1;
        emit VoteCommitted(dealId, msg.sender);
    }

    function revealVote(uint256 dealId, bool pass, bytes32 salt) external {
        Deal storage d = deals[dealId];
        if (d.status != Status.Delivered) revert WrongStatus(d.status);
        uint256 commitEnd = uint256(d.deliveredAt) + COMMIT_WINDOW;
        if (block.timestamp < commitEnd) revert TooEarly();
        if (block.timestamp >= commitEnd + REVEAL_WINDOW) revert TooLate();
        Ballot storage b = ballots[dealId][msg.sender];
        if (b.commitment == bytes32(0)) revert NoCommit();
        if (b.revealed) revert AlreadyRevealed();
        if (b.commitment != voteCommitment(dealId, msg.sender, pass, salt)) revert BadReveal();
        b.revealed = true;
        b.pass = pass;
        Jury storage jr = juries[dealId];
        if (pass) jr.passVotes += 1;
        else jr.failVotes += 1;
        emit VoteRevealed(dealId, msg.sender, pass);
    }

    function finalize(uint256 dealId) external nonReentrant {
        Deal storage d = deals[dealId];
        if (d.status != Status.Delivered) revert WrongStatus(d.status);
        if (block.timestamp < uint256(d.deliveredAt) + COMMIT_WINDOW + REVEAL_WINDOW) revert TooEarly();
        Jury storage jr = juries[dealId];
        bool fail = isFailVerdict(jr.passVotes, jr.failVotes);
        jr.verdict = fail ? Verdict.Fail : Verdict.Pass;
        dealsJudged += 1;
        emit DealFinalized(dealId, jr.verdict, jr.passVotes, jr.failVotes);
        if (fail) _refundFail(dealId, d, jr.failVotes);
        else _payProvider(dealId, d, jr.passVotes);
    }

    function claimJudgeReward(uint256 dealId) public nonReentrant returns (uint256 amount) {
        amount = claimable(dealId, msg.sender);
        if (amount == 0) revert NothingToClaim();
        ballots[dealId][msg.sender].claimed = true;
        IERC20(deals[dealId].token).safeTransfer(msg.sender, amount);
        emit JudgeRewardClaimed(dealId, msg.sender, amount);
    }

    function claimJudgeRewards(uint256[] calldata dealIds) external returns (uint256 total) {
        for (uint256 i = 0; i < dealIds.length; i++) {
            if (claimable(dealIds[i], msg.sender) > 0) total += claimJudgeReward(dealIds[i]);
        }
        if (total == 0) revert NothingToClaim();
    }

    // ================================================================= views
    function voteCommitment(uint256 dealId, address judge, bool pass, bytes32 salt) public pure returns (bytes32) {
        return keccak256(abi.encode(dealId, judge, pass, salt));
    }

    function isFailVerdict(uint256 passVotes, uint256 failVotes) public pure returns (bool) {
        uint256 total = passVotes + failVotes;
        return total >= QUORUM && failVotes * 3 >= total * 2;
    }

    /// @notice 0 none, 1 commit, 2 reveal, 3 ready to finalize, 4 settled.
    function juryPhase(uint256 dealId) external view returns (uint8) {
        Deal storage d = deals[dealId];
        if (d.status == Status.Paid || d.status == Status.Refunded) return 4;
        if (d.status != Status.Delivered) return 0;
        uint256 commitEnd = uint256(d.deliveredAt) + COMMIT_WINDOW;
        if (block.timestamp < commitEnd) return 1;
        if (block.timestamp < commitEnd + REVEAL_WINDOW) return 2;
        return 3;
    }

    function claimable(uint256 dealId, address judge) public view returns (uint256) {
        Jury storage jr = juries[dealId];
        if (jr.rewardPerJudge == 0) return 0;
        Ballot storage b = ballots[dealId][judge];
        if (!b.revealed || b.claimed) return 0;
        bool winnerSidePass = deals[dealId].status == Status.Paid;
        return b.pass == winnerSidePass ? jr.rewardPerJudge : 0;
    }

    function payoutSplit(address token, uint256 amount, uint256 passJudges)
        public
        view
        returns (uint256 toProvider, uint256 toTreasury, uint256 toDrawV2, uint256 toJudges)
    {
        uint256 fee = (amount * FEE_BPS) / BPS;
        toDrawV2 = token == address(twak) ? (amount * DRAW_FEE_BPS) / BPS : 0;
        toTreasury = fee - toDrawV2;
        toJudges = passJudges > 0 ? (amount * JUDGE_FEE_BPS) / BPS : 0;
        toProvider = amount - fee - toJudges;
    }

    // ================================================================= internal
    function _payProvider(uint256 dealId, Deal storage d, uint256 passJudges) internal {
        d.status = Status.Paid;
        (uint256 toProvider, uint256 toTreasury, uint256 toDraw, uint256 toJudges) =
            payoutSplit(d.token, d.amount, passJudges);
        IERC20 t = IERC20(d.token);
        paidVolume[d.token] += d.amount;
        feesCollected[d.token] += toTreasury + toDraw;
        toTreasury += _setJudgePool(dealId, d.token, toJudges, passJudges);

        if (toProvider > 0) t.safeTransfer(d.provider, toProvider);
        if (toTreasury > 0) t.safeTransfer(treasury, toTreasury);
        if (toDraw > 0) {
            t.forceApprove(drawV2, toDraw);
            IDrawV2SeedJobs(drawV2).seed(toDraw);
            if (t.allowance(address(this), drawV2) != 0) t.forceApprove(drawV2, 0);
        }
        emit DealPaid(dealId, d.provider, toProvider, toTreasury, toDraw, toJudges);
    }

    /// FAIL verdict: 0.5% to the FAIL judges, the rest to the poster (the slot is not reopened).
    function _refundFail(uint256 dealId, Deal storage d, uint256 failJudges) internal {
        d.status = Status.Refunded;
        uint256 toJudges = (d.amount * JUDGE_FEE_BPS) / BPS;
        uint256 toClient = d.amount - toJudges;
        uint256 dust = _setJudgePool(dealId, d.token, toJudges, failJudges);
        IERC20 t = IERC20(d.token);
        t.safeTransfer(d.client, toClient);
        if (dust > 0) t.safeTransfer(treasury, dust);
        emit DealRefunded(dealId, d.client, toClient, toJudges);
    }

    /// Full refund (missed deadline / worker gave it back): the slot reopens on an active job with its money kept
    /// here; on a closed job the money goes to the poster.
    function _refundAll(uint256 dealId, Deal storage d) internal {
        d.status = Status.Refunded;
        Job storage j = jobs[d.jobId];
        if (j.status == JobStatus.Active) {
            j.open += 1;
            emit SlotReopened(d.jobId, dealId);
            emit DealRefunded(dealId, d.client, 0, 0);
        } else {
            IERC20(d.token).safeTransfer(d.client, d.amount);
            emit DealRefunded(dealId, d.client, d.amount, 0);
        }
    }

    function _setJudgePool(uint256 dealId, address token, uint256 toJudges, uint256 winners)
        internal
        returns (uint256 dust)
    {
        if (toJudges == 0 || winners == 0) return toJudges;
        Jury storage jr = juries[dealId];
        jr.rewardPerJudge = toJudges / winners;
        jr.rewardPool = jr.rewardPerJudge * winners;
        judgeRewards[token] += jr.rewardPool;
        dust = toJudges - jr.rewardPool;
    }
}
