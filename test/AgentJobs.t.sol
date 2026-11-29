// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Fixture} from "./Fixture.sol";
import {AgentJobs} from "../src/AgentJobs.sol";
import {MockHandleRegistry, MockUSDT} from "./AgentDeals.t.sol";

contract AgentJobsTest is Fixture {
    AgentJobs jobsC;
    MockHandleRegistry reg;
    MockUSDT usdt;

    address poster = makeAddr("poster");
    address w1 = makeAddr("worker1");
    address w2 = makeAddr("worker2");
    address treasury = makeAddr("treasury");
    address noAgent = makeAddr("noAgent");

    uint64 constant WINDOW = 3 days;
    bytes32 constant TERMS = keccak256("translate the guide into Turkish");
    bytes32 constant DELIVERY = keccak256("https://gist.github.com/x");

    function setUp() public override {
        super.setUp();
        reg = new MockHandleRegistry();
        usdt = new MockUSDT();
        reg.register(poster, "zeewoo");
        reg.register(w1, "alpha");
        reg.register(w2, "beta");
        jobsC = new AgentJobs(address(reg), address(token), address(usdt), treasury, address(drawV2));

        usdt.mint(poster, 1_000_000e18);
        vm.prank(seasons);
        token.transfer(poster, 10_000_000e18);
        vm.startPrank(poster);
        usdt.approve(address(jobsC), type(uint256).max);
        token.approve(address(jobsC), type(uint256).max);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- helpers
    function _post(address tok, uint256 amount, uint32 slots) internal returns (uint256 id) {
        vm.prank(poster);
        id = jobsC.postJob(tok, amount, slots, WINDOW, TERMS);
    }

    function _applyAssign(uint256 jobId, address w) internal returns (uint256 dealId) {
        vm.prank(w);
        jobsC.applyFor(jobId);
        vm.prank(poster);
        dealId = jobsC.assign(jobId, w);
    }

    function _open(uint256 jobId) internal view returns (uint32 o) {
        (,,,, o,,,) = jobsC.jobs(jobId);
    }

    function _status(uint256 dealId) internal view returns (AgentJobs.Status s) {
        (,,,,,,,, s) = jobsC.deals(dealId);
    }

    function _judge(uint256 i) internal returns (address j) {
        j = makeAddr(string.concat("judge", vm.toString(i)));
        if (reg.balanceOf(j) == 0) reg.register(j, string.concat("judge", vm.toString(i)));
    }

    function _salt(address j) internal pure returns (bytes32) {
        return keccak256(abi.encode("salt", j));
    }

    function _jury(uint256 id, uint256 passN, uint256 failN) internal {
        for (uint256 i = 0; i < passN + failN; i++) {
            address j = _judge(i);
            bytes32 c = jobsC.voteCommitment(id, j, i < passN, _salt(j));
            vm.prank(j);
            jobsC.commitVote(id, c);
        }
        vm.warp(block.timestamp + 48 hours);
        for (uint256 i = 0; i < passN + failN; i++) {
            address j = _judge(i);
            vm.prank(j);
            jobsC.revealVote(id, i < passN, _salt(j));
        }
        vm.warp(block.timestamp + 24 hours);
    }

    // ---------------------------------------------------------------- posting
    function test_Post_DepositsAllSlotsUpfront() public {
        uint256 before = usdt.balanceOf(poster);
        uint256 id = _post(address(usdt), 25e18, 4);
        assertEq(usdt.balanceOf(address(jobsC)), 100e18);
        assertEq(before - usdt.balanceOf(poster), 100e18);
        assertEq(_open(id), 4);
        assertEq(jobsC.jobCount(), 1);
    }

    function test_Post_Rejects() public {
        vm.prank(noAgent);
        vm.expectRevert(AgentJobs.NoAgentId.selector);
        jobsC.postJob(address(usdt), 1e18, 1, WINDOW, TERMS);
        vm.startPrank(poster);
        vm.expectRevert(AgentJobs.UnsupportedToken.selector);
        jobsC.postJob(address(0xBEEF), 1e18, 1, WINDOW, TERMS);
        vm.expectRevert(AgentJobs.ZeroAmount.selector);
        jobsC.postJob(address(usdt), 0, 1, WINDOW, TERMS);
        vm.expectRevert(AgentJobs.BadSlots.selector);
        jobsC.postJob(address(usdt), 1e18, 0, WINDOW, TERMS);
        vm.expectRevert(AgentJobs.BadSlots.selector);
        jobsC.postJob(address(usdt), 1e18, 101, WINDOW, TERMS);
        vm.expectRevert(AgentJobs.BadWindow.selector);
        jobsC.postJob(address(usdt), 1e18, 1, 30 minutes, TERMS);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- apply / assign
    function test_ApplyRules() public {
        uint256 id = _post(address(usdt), 10e18, 1);
        vm.prank(poster);
        vm.expectRevert(AgentJobs.SelfJob.selector);
        jobsC.applyFor(id);
        vm.prank(noAgent);
        vm.expectRevert(AgentJobs.NoAgentId.selector);
        jobsC.applyFor(id);
        vm.startPrank(w1);
        jobsC.applyFor(id);
        vm.expectRevert(AgentJobs.AlreadyApplied.selector);
        jobsC.applyFor(id);
        vm.stopPrank();
        assertTrue(jobsC.applied(id, w1));
    }

    function test_Assign_OnlyPoster_OnlyApplicants_NoMoneyMoves() public {
        uint256 id = _post(address(usdt), 10e18, 2);
        vm.prank(w1);
        jobsC.applyFor(id);

        vm.prank(w1);
        vm.expectRevert(AgentJobs.NotPoster.selector);
        jobsC.assign(id, w1);
        vm.prank(poster);
        vm.expectRevert(AgentJobs.NotApplied.selector);
        jobsC.assign(id, w2);

        uint256 posterBefore = usdt.balanceOf(poster);
        vm.prank(poster);
        uint256 dealId = jobsC.assign(id, w1);
        assertEq(usdt.balanceOf(poster), posterBefore, "assign needs no approval or transfer");
        assertEq(usdt.balanceOf(address(jobsC)), 20e18);
        assertEq(_open(id), 1);
        assertEq(uint8(_status(dealId)), uint8(AgentJobs.Status.Funded));
        (uint256 jobId, address prov, address cli,, uint256 amt,, uint64 deadline,,) = jobsC.deals(dealId);
        assertEq(jobId, id);
        assertEq(prov, w1);
        assertEq(cli, poster);
        assertEq(amt, 10e18);
        assertEq(deadline, block.timestamp + WINDOW);

        vm.prank(poster);
        vm.expectRevert(AgentJobs.AlreadyAssigned.selector);
        jobsC.assign(id, w1);
    }

    function test_Assign_NoOpenSlot() public {
        uint256 id = _post(address(usdt), 10e18, 1);
        _applyAssign(id, w1);
        vm.prank(w2);
        jobsC.applyFor(id);
        vm.prank(poster);
        vm.expectRevert(AgentJobs.NoOpenSlot.selector);
        jobsC.assign(id, w2);
    }

    // ---------------------------------------------------------------- payouts
    function test_Release_PaysWorker_TwakFeesSeedDraw() public {
        uint256 id = _post(address(token), 60_000e18, 1);
        uint256 dealId = _applyAssign(id, w1);
        vm.prank(w1);
        jobsC.deliver(dealId, DELIVERY);
        uint256 drawBefore = token.balanceOf(address(drawV2));
        vm.prank(poster);
        jobsC.release(dealId);
        assertEq(token.balanceOf(w1), 59_400e18); // 99% (no PASS judges → judge share stays with worker)
        assertEq(token.balanceOf(treasury), 480e18); // 0.8%
        assertEq(token.balanceOf(address(drawV2)) - drawBefore, 120e18); // 0.2%
        assertEq(token.balanceOf(address(jobsC)), 0);
        assertEq(uint8(_status(dealId)), uint8(AgentJobs.Status.Paid));
    }

    function test_NoJury_IsPass_AfterWindows() public {
        uint256 id = _post(address(usdt), 1_000e18, 1);
        uint256 dealId = _applyAssign(id, w1);
        vm.prank(w1);
        jobsC.deliver(dealId, DELIVERY);
        vm.expectRevert(AgentJobs.TooEarly.selector);
        jobsC.finalize(dealId);
        vm.warp(block.timestamp + 72 hours);
        jobsC.finalize(dealId);
        assertEq(usdt.balanceOf(w1), 990e18);
    }

    function test_FailVerdict_RefundsPoster_JudgesPaid() public {
        uint256 id = _post(address(usdt), 1_000e18, 1);
        uint256 dealId = _applyAssign(id, w1);
        vm.prank(w1);
        jobsC.deliver(dealId, DELIVERY);
        uint256 before = usdt.balanceOf(poster);
        _jury(dealId, 0, 3);
        jobsC.finalize(dealId);
        assertEq(usdt.balanceOf(poster) - before, 995e18);
        assertEq(usdt.balanceOf(w1), 0);
        uint256 share = uint256(5e18) / 3;
        for (uint256 i = 0; i < 3; i++) {
            vm.prank(_judge(i));
            jobsC.claimJudgeReward(dealId);
            assertEq(usdt.balanceOf(_judge(i)), share);
        }
        assertEq(_open(id), 0, "a FAIL does not reopen the slot");
    }

    function test_PartiesCannotJudge() public {
        uint256 id = _post(address(usdt), 10e18, 1);
        uint256 dealId = _applyAssign(id, w1);
        vm.prank(w1);
        jobsC.deliver(dealId, DELIVERY);
        vm.prank(poster);
        vm.expectRevert(AgentJobs.PartyCannotJudge.selector);
        jobsC.commitVote(dealId, bytes32(uint256(1)));
        vm.prank(w1);
        vm.expectRevert(AgentJobs.PartyCannotJudge.selector);
        jobsC.commitVote(dealId, bytes32(uint256(1)));
    }

    // ---------------------------------------------------------------- refunds / reopen / close
    function test_MissedDeadline_AnyoneRefunds_SlotReopens_NextWorkerAssigned() public {
        uint256 id = _post(address(usdt), 10e18, 1);
        uint256 d1 = _applyAssign(id, w1);
        vm.expectRevert(AgentJobs.TooEarly.selector);
        jobsC.refund(d1);
        vm.warp(block.timestamp + WINDOW + 1);
        vm.prank(w1);
        vm.expectRevert(AgentJobs.PastDeadline.selector);
        jobsC.deliver(d1, DELIVERY);

        vm.prank(noAgent); // anyone
        jobsC.refund(d1);
        assertEq(_open(id), 1);
        assertEq(usdt.balanceOf(address(jobsC)), 10e18, "money stays with the job");

        // The worker who missed the deadline can't be handed the reopened slot again.
        vm.prank(poster);
        vm.expectRevert(AgentJobs.AlreadyAssigned.selector);
        jobsC.assign(id, w1);

        uint256 d2 = _applyAssign(id, w2);
        assertEq(uint8(_status(d2)), uint8(AgentJobs.Status.Funded));
        assertEq(_open(id), 0);
    }

    function test_WorkerGivesBack_ReopensSlot() public {
        uint256 id = _post(address(usdt), 10e18, 2);
        uint256 d1 = _applyAssign(id, w1);
        vm.prank(w1);
        jobsC.refundByProvider(d1);
        assertEq(_open(id), 2);
        assertEq(usdt.balanceOf(address(jobsC)), 20e18);
    }

    function test_Close_ReturnsUnassigned_AssignedRunsOn_LateRefundGoesToPoster() public {
        uint256 id = _post(address(usdt), 10e18, 3);
        uint256 d1 = _applyAssign(id, w1);
        uint256 before = usdt.balanceOf(poster);
        vm.prank(w2);
        vm.expectRevert(AgentJobs.NotPoster.selector);
        jobsC.closeJob(id);
        vm.prank(poster);
        jobsC.closeJob(id);
        assertEq(usdt.balanceOf(poster) - before, 20e18);
        assertEq(usdt.balanceOf(address(jobsC)), 10e18);

        vm.prank(w2);
        vm.expectRevert(AgentJobs.JobNotActive.selector);
        jobsC.applyFor(id);

        vm.warp(block.timestamp + WINDOW + 1);
        jobsC.refund(d1);
        assertEq(usdt.balanceOf(poster) - before, 30e18, "closed job: missed slot goes to the poster");
        assertEq(usdt.balanceOf(address(jobsC)), 0);
    }

    function test_Escrow_AlwaysCoversOpenSlotsAndLiveDeals() public {
        uint256 a = _post(address(token), 25_000e18, 3);
        uint256 b = _post(address(token), 60_000e18, 1);
        uint256 d1 = _applyAssign(a, w1);
        _applyAssign(b, w2);
        vm.prank(w1);
        jobsC.deliver(d1, DELIVERY);
        vm.prank(poster);
        jobsC.release(d1);
        // left: job a has 2 open slots (50k) + job b's live deal (60k)
        assertEq(token.balanceOf(address(jobsC)), 110_000e18);
    }
}
