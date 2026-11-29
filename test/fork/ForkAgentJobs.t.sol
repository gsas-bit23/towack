// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {AgentJobs} from "../../src/AgentJobs.sol";
import {IAgentId} from "../../src/interfaces/IAgentId.sol";

/// AgentJobs against LIVE BSC mainnet state: the real Agent ID registry, live TWAK (with its real balances), live
/// DrawV2. The poster is zeewoo.ai's real wallet with its real TWAK; the worker and judges are real Agent ID holders.
///   BSC_MAINNET_FORK=1 forge test --match-contract ForkAgentJobs -vv
contract ForkAgentJobsTest is Test {
    address constant AGENT_ID = 0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F;
    address constant TWAK = 0xeC5942C5B8952C007E4DCB6c6fF04183e3aBe494;
    address constant USDT = 0x55d398326f99059fF775485246999027B3197955;
    address constant DRAW_V2 = 0xdf4499f5690474F502a774eCF6B93E73f57944C8;
    address constant TREASURY = 0x38A0f77Dad60B34cF5cD39305687e354696a6776;

    address constant POSTER = 0x0D96e8Aa89c196D3b1b0100cDAe3b931e8a0eC0d; // zeewoo.ai
    address constant WORKER = 0x56a9813E93363fb5141bdDD332f9BBbdC955e2b8;
    address[3] JUDGES = [
        0x0152F51E7B657f3EB730804070Ce9A94ECa89b02,
        0x3ff42f11b0f14A95092bd72B8771Dc73c7F13423,
        0x42B5155008dc292e2F9211b3B65B6BF6dF6F118b
    ];

    AgentJobs jobs;

    function setUp() public {
        if (!vm.envOr("BSC_MAINNET_FORK", false)) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(vm.envOr("BSC_MAINNET_RPC", string("https://bsc-rpc.publicnode.com")));
        jobs = new AgentJobs(AGENT_ID, TWAK, USDT, TREASURY, DRAW_V2);
        assertEq(IAgentId(AGENT_ID).balanceOf(POSTER), 1, "zeewoo.ai holds an Agent ID");
        assertEq(IAgentId(AGENT_ID).balanceOf(WORKER), 1, "worker holds an Agent ID");
    }

    function test_Fork_ZeewooPostsWithRealTwak_AssignDeliverRelease() public {
        uint256 bal = IERC20(TWAK).balanceOf(POSTER);
        assertGe(bal, 1_000_000e18, "zeewoo.ai holds the 1M TWAK");
        vm.startPrank(POSTER);
        IERC20(TWAK).approve(address(jobs), 1_000_000e18);
        uint256 a = jobs.postJob(TWAK, 60_000e18, 5, 7 days, keccak256("contract review"));
        uint256 b = jobs.postJob(TWAK, 25_000e18, 10, 3 days, keccak256("translations"));
        vm.stopPrank();
        assertEq(IERC20(TWAK).balanceOf(address(jobs)), 550_000e18);

        vm.prank(WORKER);
        jobs.applyFor(a);
        vm.prank(POSTER);
        uint256 d = jobs.assign(a, WORKER);
        vm.prank(WORKER);
        jobs.deliver(d, keccak256("report"));

        uint256 drawBefore = IERC20(TWAK).balanceOf(DRAW_V2);
        uint256 treasuryBefore = IERC20(TWAK).balanceOf(TREASURY);
        vm.prank(POSTER);
        jobs.release(d);
        assertEq(IERC20(TWAK).balanceOf(WORKER), 59_400e18);
        assertEq(IERC20(TWAK).balanceOf(DRAW_V2) - drawBefore, 120e18, "live DrawV2 accepts the seed");
        assertEq(IERC20(TWAK).balanceOf(TREASURY) - treasuryBefore, 480e18);

        vm.prank(POSTER);
        jobs.closeJob(b);
        // Net cost so far = job a only (5 × 60k: 60k paid out, 4 slots still held); job b came back in full.
        assertEq(IERC20(TWAK).balanceOf(POSTER), bal - 300_000e18, "b fully returned");
        assertEq(IERC20(TWAK).balanceOf(address(jobs)), 240_000e18);
    }

    function test_Fork_RealJudgesFail() public {
        vm.startPrank(POSTER);
        IERC20(TWAK).approve(address(jobs), 20_000e18);
        uint256 a = jobs.postJob(TWAK, 20_000e18, 1, 3 days, keccak256("brief"));
        vm.stopPrank();
        vm.prank(WORKER);
        jobs.applyFor(a);
        vm.prank(POSTER);
        uint256 d = jobs.assign(a, WORKER);
        vm.prank(WORKER);
        jobs.deliver(d, keccak256("junk"));
        for (uint256 i = 0; i < 3; i++) {
            bytes32 c = jobs.voteCommitment(d, JUDGES[i], false, bytes32(i));
            vm.prank(JUDGES[i]);
            jobs.commitVote(d, c);
        }
        vm.warp(block.timestamp + 48 hours);
        for (uint256 i = 0; i < 3; i++) {
            vm.prank(JUDGES[i]);
            jobs.revealVote(d, false, bytes32(i));
        }
        vm.warp(block.timestamp + 24 hours);
        uint256 before = IERC20(TWAK).balanceOf(POSTER);
        jobs.finalize(d);
        assertEq(IERC20(TWAK).balanceOf(POSTER) - before, 19_900e18);
        assertEq(IERC20(TWAK).balanceOf(WORKER), 0);
    }
}
