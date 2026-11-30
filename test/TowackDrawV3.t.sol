// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {TowackDrawV3} from "../src/TowackDrawV3.sol";
import {AgentDeals} from "../src/AgentDeals.sol";
import {MockHandleRegistry, MockUSDT} from "./AgentDeals.t.sol";

contract MockTwak is ERC20 {
    constructor() ERC20("Towack", "TWAK") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// EIP-2935 stand-in, etched at BLOCK_HISTORY: returns a stored hash for blocks within 8191 back, reverts otherwise.
contract MockBlockHistory {
    mapping(uint256 => bytes32) public hashes;

    function set(uint256 n, bytes32 h) external {
        hashes[n] = h;
    }

    fallback(bytes calldata data) external returns (bytes memory) {
        uint256 n = abi.decode(data, (uint256));
        require(n < block.number && block.number - n <= 8191, "range");
        bytes32 h = hashes[n];
        require(h != 0, "unset");
        return abi.encode(h);
    }
}

/// Token whose transfers call back into the draw (reentrancy probe).
contract ReentrantToken is ERC20 {
    address public target;
    bytes public payload;

    constructor() ERC20("Evil", "EVL") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function arm(address target_, bytes calldata payload_) external {
        target = target_;
        payload = payload_;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        address t = target;
        if (t != address(0)) {
            target = address(0); // one shot
            (bool ok, bytes memory ret) = t.call(payload);
            if (!ok) {
                assembly {
                    revert(add(ret, 0x20), mload(ret))
                }
            }
        }
    }
}

/// Player contract whose receive() re-enters claim (BNB prize push must not be exploitable).
contract ReentrantPlayer {
    TowackDrawV3 public draw;
    uint256 public reenterId;
    bytes32 public reenterSecret;
    bool public reentered;
    bool public acceptBnb;

    constructor(TowackDrawV3 d, IERC20 t) {
        draw = d;
        t.approve(address(d), type(uint256).max);
    }

    function doSpin(uint256 amount, bytes32 secret) external returns (uint256) {
        return draw.spin(amount, keccak256(abi.encode(secret, address(this))));
    }

    function doClaim(uint256 id, bytes32 secret) external {
        draw.claim(id, secret);
    }

    function setReenter(uint256 id, bytes32 secret) external {
        reenterId = id;
        reenterSecret = secret;
    }

    function setAccept(bool a) external {
        acceptBnb = a;
    }

    function doClaimBnb() external {
        draw.claimBnb();
    }

    receive() external payable {
        if (acceptBnb) return;
        reentered = true;
        draw.claim(reenterId, reenterSecret); // reverts (nonReentrant) -> whole receive reverts
    }
}

/// Mimics AgentDealsV2's fee path: forceApprove + seed + reset allowance.
contract SeedCaller {
    using SafeERC20 for IERC20;

    function pay(IERC20 t, address draw, uint256 amount) external {
        t.forceApprove(draw, amount);
        TowackDrawV3(payable(draw)).seed(amount);
        if (t.allowance(address(this), draw) != 0) t.forceApprove(draw, 0);
    }
}

contract TowackDrawV3Test is Test {
    TowackDrawV3 draw;
    MockTwak twak;
    MockHandleRegistry reg;
    MockBlockHistory hist;

    address timelock = makeAddr("timelock");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address noId = makeAddr("noId");
    address keeper = makeAddr("keeper");

    uint256 constant POOL = 70_000_000e18;
    uint256[7] MULT = [uint256(0), 5_000, 10_000, 15_000, 20_000, 50_000, 100_000];
    uint256[7] SLOTS = [uint256(2_100), 3_200, 2_200, 1_400, 800, 200, 100];

    function setUp() public {
        vm.roll(1_000_000);
        twak = new MockTwak();
        reg = new MockHandleRegistry();
        reg.register(alice, "alice");
        reg.register(bob, "bob");
        draw = new TowackDrawV3(timelock, address(twak), address(reg));
        twak.mint(address(this), POOL);
        twak.approve(address(draw), POOL);
        draw.seed(POOL);
        for (uint256 i; i < 3; ++i) {
            address u = [alice, bob, noId][i];
            twak.mint(u, 10_000_000e18);
            vm.prank(u);
            twak.approve(address(draw), type(uint256).max);
        }
    }

    // ---------------------------------------------------------------- helpers
    function _hashFor(uint256 n) internal pure returns (bytes32) {
        return keccak256(abi.encode("blk", n));
    }

    function _secret(address who, uint256 i) internal pure returns (bytes32) {
        return keccak256(abi.encode("secret", who, i));
    }

    function _spin(address who, uint256 amt, bytes32 secret) internal returns (uint256 id) {
        bytes32 c = draw.commitOf(secret, who);
        vm.prank(who);
        id = draw.spin(amt, c);
    }

    function _spinBlock(uint256 id) internal view returns (uint256 b) {
        (,,, uint64 sb,,,) = draw.spins(id);
        b = sb;
    }

    function _status(uint256 id) internal view returns (uint8 st) {
        (,,,, st,,) = draw.spins(id);
    }

    /// Advance to spinBlock + 2 and set blockhash(spinBlock + 1) = h.
    function _mature(uint256 id, bytes32 h) internal {
        uint256 target = _spinBlock(id) + 1;
        vm.roll(target + 1);
        vm.setBlockhash(target, h);
    }

    /// Find a target-block hash that makes spin `id` land on `prizeId`, set it, advance.
    function _rig(uint256 id, bytes32 secret, uint256 prizeId) internal returns (bytes32 h) {
        for (uint256 j;; ++j) {
            h = keccak256(abi.encode("rig", j));
            (uint256 p,,) = draw.previewResult(id, secret, h);
            if (p == prizeId) break;
        }
        _mature(id, h);
    }

    function _solvent() internal view {
        assertGe(twak.balanceOf(address(draw)), draw.reservedTwak(), "TWAK solvency");
        assertGe(address(draw).balance, draw.reservedBnb() + draw.outstandingBnb(), "BNB solvency");
    }

    function _etchHistory() internal {
        MockBlockHistory impl = new MockBlockHistory();
        vm.etch(draw.BLOCK_HISTORY(), address(impl).code);
        hist = MockBlockHistory(draw.BLOCK_HISTORY());
    }

    // ---------------------------------------------------------------- table (identical to DrawV2)
    function test_PayoutTableMatchesDrawV2AndEV() public view {
        (uint256[7] memory m, uint256[7] memory s) = draw.payoutTable();
        uint256 slots;
        uint256 ev;
        for (uint256 i; i < 7; ++i) {
            assertEq(m[i], MULT[i]);
            assertEq(s[i], SLOTS[i]);
            slots += s[i];
            ev += s[i] * m[i];
        }
        assertEq(slots, 10_000);
        assertEq(ev / 10_000, draw.EXPECTED_RETURN_BPS());
        assertEq(draw.MIN_ENTRY(), 100e18);
        assertEq(draw.maxEntry(), POOL / 200, "0.5% of pool");
    }

    function testFuzz_PrizeForWordMatchesCumTable(uint256 word) public view {
        uint256 slot = word % 10_000;
        uint256 cum;
        uint256 want = 6;
        for (uint256 i; i < 7; ++i) {
            cum += SLOTS[i];
            if (slot < cum) {
                want = i;
                break;
            }
        }
        assertEq(draw.prizeForWord(word), want);
    }

    /// 20,000 keccak-derived results: each tier's hit rate within 1 percentage point of its odds.
    function test_PrizeDistributionStatistical() public view {
        uint256[7] memory hits;
        uint256 n = 20_000;
        for (uint256 i; i < n; ++i) {
            bytes32 r = keccak256(abi.encode(bytes32(i), _hashFor(i), i, alice));
            ++hits[draw.prizeForWord(uint256(r))];
        }
        for (uint256 i; i < 7; ++i) {
            uint256 got = hits[i] * 10_000 / n;
            assertApproxEqAbs(got, SLOTS[i], 100, "tier frequency");
        }
    }

    // ---------------------------------------------------------------- happy path
    function test_SpinThenClaimPaysAndReleases() public {
        bytes32 sec = _secret(alice, 1);
        uint256 amt = 1_000e18;
        uint256 balBefore = twak.balanceOf(alice);
        uint256 id = _spin(alice, amt, sec);
        assertEq(id, 1);
        assertEq(draw.reservedTwak(), 10 * amt);
        assertEq(draw.lastSpinOf(alice), 1);
        assertEq(twak.balanceOf(address(draw)), POOL + amt);
        assertEq(draw.spinState(id), 1);

        _rig(id, sec, 3); // 1.5×
        assertEq(draw.spinState(id), 2);
        vm.prank(alice);
        (uint256 p, uint256 t, uint256 b) = draw.claim(id, sec);
        assertEq(p, 3);
        assertEq(t, 1_500e18);
        assertEq(b, 0);
        assertEq(twak.balanceOf(alice), balBefore - amt + 1_500e18);
        assertEq(draw.reservedTwak(), 0);
        assertEq(_status(id), 2);
        (uint256 pt,) = draw.spinPrize(id);
        assertEq(pt, 1_500e18);
        assertEq(draw.totalPaidTwak(), 1_500e18);
        vm.prank(alice);
        vm.expectRevert(TowackDrawV3.NotPending.selector);
        draw.claim(id, sec);
        _solvent();
    }

    function test_EveryTierPaysItsMultiplier() public {
        for (uint256 tier; tier < 7; ++tier) {
            bytes32 sec = _secret(alice, 100 + tier);
            uint256 amt = 10_000e18;
            uint256 id = _spin(alice, amt, sec);
            _rig(id, sec, tier);
            uint256 before = twak.balanceOf(alice);
            vm.prank(alice);
            (uint256 p, uint256 t,) = draw.claim(id, sec);
            assertEq(p, tier);
            assertEq(t, amt * MULT[tier] / 10_000);
            assertEq(twak.balanceOf(alice) - before, t);
        }
        assertEq(draw.reservedTwak(), 0);
        _solvent();
    }

    function test_EventsSpunAndSettled() public {
        bytes32 sec = _secret(alice, 7);
        bytes32 c = draw.commitOf(sec, alice);
        vm.expectEmit(true, true, false, true, address(draw));
        emit TowackDrawV3.Spun(1, alice, 500e18, 5_000e18, 0, c, block.number);
        vm.prank(alice);
        draw.spin(500e18, c);
        bytes32 h = _rig(1, sec, 2);
        bytes32 r = keccak256(abi.encode(sec, h, uint256(1), alice));
        vm.expectEmit(true, true, false, true, address(draw));
        emit TowackDrawV3.SpinSettled(1, alice, 2, 500e18, 0, r);
        vm.prank(alice);
        draw.claim(1, sec);
    }

    function test_AnyoneWithSecretCanClaimPrizeGoesToPlayer() public {
        bytes32 sec = _secret(alice, 2);
        uint256 id = _spin(alice, 1_000e18, sec);
        _rig(id, sec, 4); // 2×
        uint256 a0 = twak.balanceOf(alice);
        vm.prank(keeper);
        draw.claim(id, sec);
        assertEq(twak.balanceOf(alice) - a0, 2_000e18);
        assertEq(twak.balanceOf(keeper), 0);
    }

    // ---------------------------------------------------------------- commit
    function test_CommitMismatchReverts() public {
        bytes32 sec = _secret(alice, 3);
        uint256 id = _spin(alice, 1_000e18, sec);
        _mature(id, _hashFor(1));
        vm.prank(alice);
        vm.expectRevert(TowackDrawV3.BadSecret.selector);
        draw.claim(id, bytes32(uint256(sec) ^ 1));
    }

    function test_CommitBoundToPlayer() public {
        // Bob copies Alice's commit: his spin needs keccak(secret, bob), so Alice's secret cannot open it.
        bytes32 sec = _secret(alice, 4);
        bytes32 aliceCommit = draw.commitOf(sec, alice);
        vm.prank(bob);
        uint256 id = draw.spin(1_000e18, aliceCommit);
        _mature(id, _hashFor(2));
        vm.expectRevert(TowackDrawV3.BadSecret.selector);
        draw.claim(id, sec);
    }

    function test_ClaimTooEarly() public {
        bytes32 sec = _secret(alice, 5);
        uint256 id = _spin(alice, 1_000e18, sec);
        vm.expectRevert(TowackDrawV3.TooEarly.selector);
        draw.claim(id, sec); // same block
        vm.roll(block.number + 1); // block spinBlock + 1: its hash is not known yet
        vm.expectRevert(TowackDrawV3.TooEarly.selector);
        draw.claim(id, sec);
        assertEq(draw.spinState(id), 1);
    }

    function test_UnknownSpinNotPending() public {
        vm.expectRevert(TowackDrawV3.NotPending.selector);
        draw.claim(99, bytes32(0));
    }

    // ---------------------------------------------------------------- expiry (forfeit)
    function test_ExpiryWithoutHistoryAfter256Blocks() public {
        bytes32 sec = _secret(alice, 6);
        uint256 amt = 1_000e18;
        uint256 id = _spin(alice, amt, sec);
        uint256 target = _spinBlock(id) + 1;
        vm.roll(target + 256); // last block with native blockhash
        vm.setBlockhash(target, _hashFor(target));
        assertEq(draw.spinState(id), 2);
        vm.expectRevert(TowackDrawV3.NotExpired.selector);
        draw.expire(id);

        vm.roll(target + 257); // no EIP-2935 code here -> gone
        assertEq(draw.spinState(id), 3);
        vm.prank(alice);
        vm.expectRevert(TowackDrawV3.HashUnavailable.selector);
        draw.claim(id, sec);

        uint256 a0 = twak.balanceOf(alice);
        vm.expectEmit(true, true, false, true, address(draw));
        emit TowackDrawV3.SpinExpired(id, alice, amt);
        vm.prank(keeper);
        draw.expire(id);
        assertEq(twak.balanceOf(alice), a0, "no refund");
        assertEq(draw.reservedTwak(), 0, "reservation released");
        assertEq(draw.totalForfeited(), amt);
        assertEq(draw.availableTwak(), POOL + amt, "entry stays in pool");
        assertEq(_status(id), 3);
        vm.expectRevert(TowackDrawV3.NotExpired.selector);
        draw.expire(id);
        vm.prank(alice);
        vm.expectRevert(TowackDrawV3.NotPending.selector);
        draw.claim(id, sec);
    }

    function test_HistoryContractExtendsWindowTo8191() public {
        _etchHistory();
        bytes32 sec = _secret(alice, 8);
        uint256 id = _spin(alice, 1_000e18, sec);
        uint256 target = _spinBlock(id) + 1;
        bytes32 h;
        for (uint256 j;; ++j) {
            h = keccak256(abi.encode("hist", j));
            (uint256 p,,) = draw.previewResult(id, sec, h);
            if (p == 4) break;
        }
        hist.set(target, h);
        vm.roll(target + 5_000); // way past 256: served by EIP-2935
        assertEq(draw.blockHashOf(target), h);
        assertEq(draw.spinState(id), 2);
        vm.expectRevert(TowackDrawV3.NotExpired.selector);
        draw.expire(id);
        vm.prank(alice);
        (uint256 p2, uint256 t,) = draw.claim(id, sec);
        assertEq(p2, 4);
        assertEq(t, 2_000e18);
    }

    function test_HistoryWindowEndExpires() public {
        _etchHistory();
        bytes32 sec = _secret(alice, 9);
        uint256 id = _spin(alice, 1_000e18, sec);
        uint256 target = _spinBlock(id) + 1;
        hist.set(target, _hashFor(target));
        vm.roll(target + 8191);
        assertEq(draw.spinState(id), 2);
        assertEq(draw.claimDeadlineBlock(id), target + 8191);
        vm.roll(target + 8192);
        assertEq(draw.spinState(id), 3);
        draw.expire(id);
        assertEq(draw.reservedTwak(), 0);
    }

    /// A griefer must not be able to make the history lookup fail (OOG) and expire a live, claimable spin.
    function test_ExpireCannotBeGasStarved() public {
        _etchHistory();
        bytes32 sec = _secret(alice, 10);
        uint256 id = _spin(alice, 1_000e18, sec);
        uint256 target = _spinBlock(id) + 1;
        hist.set(target, _hashFor(target));
        vm.roll(target + 1_000);
        for (uint256 g = 5_000; g < 120_000; g += 500) {
            (bool ok,) = address(draw).call{gas: g}(abi.encodeCall(TowackDrawV3.expire, (id)));
            assertFalse(ok, "expired a claimable spin");
        }
        assertEq(_status(id), 1);
        vm.prank(alice);
        draw.claim(id, sec);
    }

    function test_SpinAutoExpiresStaleSpinsFIFO() public {
        uint256 amt = 100_000e18;
        uint256 a = _spin(alice, amt, _secret(alice, 11));
        uint256 b = _spin(bob, amt, _secret(bob, 11));
        vm.roll(block.number + 10);
        uint256 c = _spin(alice, amt, _secret(alice, 12));
        assertEq(draw.reservedTwak(), 30 * amt);

        vm.roll(_spinBlock(a) + 2 + 8191); // a, b stale by the chain-independent bound; c not yet
        _spin(bob, 100e18, _secret(bob, 12));
        assertEq(_status(a), 3);
        assertEq(_status(b), 3);
        assertEq(_status(c), 1, "c still inside window");
        assertEq(draw.expireCursor(), c);
        assertEq(draw.reservedTwak(), 10 * amt + 1_000e18);

        vm.roll(_spinBlock(c) + 2 + 8191);
        vm.prank(keeper);
        draw.expireStale(10);
        assertEq(_status(c), 3);
        assertEq(draw.reservedTwak(), 1_000e18);
        assertEq(draw.totalForfeited(), 3 * amt);
        _solvent();
    }

    function test_CursorSkipsSettledSpins() public {
        bytes32 s1 = _secret(alice, 13);
        uint256 id = _spin(alice, 1_000e18, s1);
        _rig(id, s1, 2);
        vm.prank(alice);
        draw.claim(id, s1);
        _spin(bob, 1_000e18, _secret(bob, 13));
        assertEq(draw.expireCursor(), 2, "settled spin 1 passed");
    }

    // ---------------------------------------------------------------- pool reservation
    function test_MinAndMaxEntry() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(TowackDrawV3.EntryTooSmall.selector, 99e18, 100e18));
        draw.spin(99e18, bytes32(0));
        uint256 maxE = draw.maxEntry();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(TowackDrawV3.EntryTooLarge.selector, maxE + 1, maxE));
        draw.spin(maxE + 1, bytes32(0));
        _spin(alice, maxE, _secret(alice, 14));
    }

    function test_PoolTooSmall() public {
        TowackDrawV3 d = new TowackDrawV3(timelock, address(twak), address(0));
        twak.mint(address(this), 500e18);
        twak.approve(address(d), 500e18);
        d.seed(500e18);
        vm.prank(alice);
        twak.approve(address(d), type(uint256).max);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(TowackDrawV3.PoolTooSmall.selector, 1_000e18, 500e18));
        d.spin(100e18, bytes32(0));
    }

    /// Fill the pool with concurrent max entries until it refuses; then every spin hits 10× + full BNB and
    /// the contract still pays all of them.
    function test_ConcurrentMaxEntriesAllJackpotsNeverOverdraw() public {
        vm.deal(address(draw), 10 ether);
        uint256[] memory ids = new uint256[](400);
        bytes32[] memory secs = new bytes32[](400);
        uint256 n;
        while (true) {
            uint256 maxE = draw.maxEntry();
            if (maxE < 100e18 || draw.availableTwak() < maxE * 10) break;
            address who = n % 2 == 0 ? alice : bob;
            twak.mint(who, maxE);
            secs[n] = _secret(who, 1_000 + n);
            ids[n] = _spin(who, maxE, secs[n]);
            ++n;
            if (n == 400) break;
        }
        assertGt(n, 10);
        assertLe(draw.reservedTwak(), twak.balanceOf(address(draw)));
        // Everyone hits the jackpot: pay each via the worst-case path.
        vm.roll(block.number + 2);
        for (uint256 i; i < n; ++i) {
            (address player,,,,,,) = draw.spins(ids[i]);
            bytes32 h;
            for (uint256 j;; ++j) {
                h = keccak256(abi.encode("jp", i, j));
                (uint256 p,,) = draw.previewResult(ids[i], secs[i], h);
                if (p == 6) break;
            }
            vm.setBlockhash(_spinBlock(ids[i]) + 1, h);
        }
        for (uint256 i; i < n; ++i) {
            draw.claim(ids[i], secs[i]);
            _solvent();
        }
        assertEq(draw.reservedTwak(), 0);
        assertEq(draw.reservedBnb(), 0);
    }

    // ---------------------------------------------------------------- BNB bonus
    function test_JackpotPaysBnbCapAndFiveXHalf() public {
        vm.deal(address(draw), 1 ether);
        uint256 maxE = draw.maxEntry();
        bytes32 s1 = _secret(alice, 20);
        uint256 id = _spin(alice, maxE, s1);
        assertEq(draw.reservedBnb(), 0.02 ether);
        _rig(id, s1, 6);
        uint256 b0 = alice.balance;
        draw.claim(id, s1);
        assertEq(alice.balance - b0, 0.02 ether);

        uint256 maxE2 = draw.maxEntry();
        uint256 avail = draw.availableBnb();
        bytes32 s2 = _secret(bob, 20);
        uint256 id2 = _spin(bob, maxE2 / 2, s2);
        uint256 cap = avail * 200 * (maxE2 / 2) / (10_000 * maxE2);
        _rig(id2, s2, 5);
        uint256 bb = bob.balance;
        (,, uint256 bnb) = draw.claim(id2, s2);
        assertEq(bnb, cap / 2);
        assertEq(bob.balance - bb, cap / 2);
        assertEq(draw.reservedBnb(), 0);
        _solvent();
    }

    // ---------------------------------------------------------------- prize fuzz: random flow, solvency + conservation
    function testFuzz_RandomFlowSolventAndConserved(uint256 salt, uint96 bnbIn) public {
        vm.deal(address(draw), uint256(bnbIn) % 50 ether);
        uint256 bal0 = twak.balanceOf(address(draw));
        uint256 entered;
        uint256 paid;
        uint256 forfeited;
        uint256[] memory ids = new uint256[](12);
        bytes32[] memory secs = new bytes32[](12);
        for (uint256 i; i < 12; ++i) {
            uint256 r = uint256(keccak256(abi.encode(salt, i)));
            address who = r % 2 == 0 ? alice : bob;
            uint256 maxE = draw.maxEntry();
            uint256 amt = 100e18 + (r >> 8) % (maxE - 100e18);
            twak.mint(who, amt);
            secs[i] = keccak256(abi.encode(salt, "s", i));
            ids[i] = _spin(who, amt, secs[i]);
            entered += amt;
            vm.roll(block.number + 1);
            vm.setBlockhash(block.number, keccak256(abi.encode(salt, "h", i)));
            vm.roll(block.number + (r >> 128) % 3);
            _solvent();
        }
        vm.roll(block.number + 2);
        for (uint256 k; k < 12; ++k) {
            uint256 i = (k * 5 + salt % 12) % 12; // out of order (5 is coprime to 12)
            if ((uint256(keccak256(abi.encode(salt, "skip", i))) % 5) == 0) continue; // some never claim
            (, uint96 amount,,,,,) = draw.spins(ids[i]);
            (uint256 p, uint256 t, uint256 b) = draw.claim(ids[i], secs[i]);
            assertEq(t, uint256(amount) * MULT[p] / 10_000);
            assertLe(t, 10 * uint256(amount));
            if (p < 5) assertEq(b, 0);
            paid += t;
            _solvent();
        }
        vm.roll(block.number + 8_200);
        draw.expireStale(50);
        for (uint256 i; i < 12; ++i) {
            if (_status(ids[i]) == 3) {
                (, uint96 amount,,,,,) = draw.spins(ids[i]);
                forfeited += amount;
            }
        }
        assertEq(draw.reservedTwak(), 0);
        assertEq(draw.reservedBnb(), 0);
        assertEq(draw.totalForfeited(), forfeited);
        assertEq(twak.balanceOf(address(draw)), bal0 + entered - paid, "TWAK conservation");
        assertEq(draw.totalPaidTwak(), paid);
    }

    // ---------------------------------------------------------------- seed()
    function test_SeedAddsToPoolAndZeroReverts() public {
        vm.expectRevert(TowackDrawV3.ZeroAmount.selector);
        draw.seed(0);
        twak.mint(address(this), 1_000e18);
        twak.approve(address(draw), 1_000e18);
        vm.expectEmit(true, false, false, true, address(draw));
        emit TowackDrawV3.PoolSeeded(address(this), 1_000e18);
        draw.seed(1_000e18);
        assertEq(draw.totalSeeded(), POOL + 1_000e18);
        assertEq(draw.availableTwak(), POOL + 1_000e18);
    }

    function test_SeedPathOfAgentDealsV2Shape() public {
        SeedCaller sc = new SeedCaller();
        twak.mint(address(sc), 200e18);
        sc.pay(IERC20(address(twak)), address(draw), 200e18);
        assertEq(draw.totalSeeded(), POOL + 200e18);
        assertEq(twak.allowance(address(sc), address(draw)), 0);
    }

    /// A real AgentDeals pointed at V3 (what a redeploy would do): a TWAK deal's 0.2% lands in the V3 pool.
    function test_RealAgentDealsSeedsV3() public {
        MockUSDT usdt = new MockUSDT();
        address provider = makeAddr("provider");
        address client = makeAddr("client");
        reg.register(provider, "provider");
        uint256 clientId = reg.register(client, "client");
        AgentDeals deals =
            new AgentDeals(address(reg), address(twak), address(usdt), makeAddr("treasury"), address(draw));
        twak.mint(client, 100_000e18);
        vm.prank(client);
        twak.approve(address(deals), type(uint256).max);
        vm.prank(provider);
        uint256 dealId = deals.createOffer(address(twak), 100_000e18, clientId, 2 days, keccak256("t"));
        vm.prank(client);
        deals.accept(dealId);
        vm.prank(client);
        deals.release(dealId);
        assertEq(twak.balanceOf(address(draw)), POOL + 200e18);
        assertEq(draw.totalSeeded(), POOL + 200e18);
    }

    // ---------------------------------------------------------------- owner: pause / sweep
    function test_PauseOnlyBlocksNewSpins() public {
        bytes32 sec = _secret(alice, 30);
        uint256 id = _spin(alice, 1_000e18, sec);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        draw.setEntriesPaused(true);
        vm.prank(timelock);
        draw.setEntriesPaused(true);
        assertEq(draw.pausedAt(), block.timestamp);
        vm.prank(bob);
        vm.expectRevert(TowackDrawV3.EntriesPaused.selector);
        draw.spin(1_000e18, bytes32(0));
        _rig(id, sec, 2);
        draw.claim(id, sec); // claims still work
        vm.prank(timelock);
        draw.setEntriesPaused(false);
        assertEq(draw.pausedAt(), 0);
        _spin(bob, 1_000e18, _secret(bob, 30));
    }

    function test_SweepOnlyFreeFundsAfterPauseDelay() public {
        vm.deal(address(draw), 1 ether);
        bytes32 sec = _secret(alice, 31);
        uint256 maxE = draw.maxEntry();
        uint256 id = _spin(alice, maxE, sec);
        address to = makeAddr("newPool");

        vm.prank(timelock);
        vm.expectRevert(TowackDrawV3.NotPausedLongEnough.selector);
        draw.sweep(to);
        vm.prank(timelock);
        draw.setEntriesPaused(true);
        vm.warp(block.timestamp + 7 days - 1);
        vm.prank(timelock);
        vm.expectRevert(TowackDrawV3.NotPausedLongEnough.selector);
        draw.sweep(to);
        vm.warp(block.timestamp + 1);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        draw.sweep(to);
        vm.prank(timelock);
        vm.expectRevert(TowackDrawV3.ZeroAddress.selector);
        draw.sweep(address(0));

        uint256 freeT = draw.availableTwak();
        uint256 freeB = draw.availableBnb();
        vm.prank(timelock);
        draw.sweep(to);
        assertEq(twak.balanceOf(to), freeT);
        assertEq(to.balance, freeB);
        assertEq(twak.balanceOf(address(draw)), 10 * maxE, "only the reservation stays");
        assertEq(address(draw).balance, 0.02 ether);

        // The pending spin still gets its full worst case.
        _rig(id, sec, 6);
        draw.claim(id, sec);
        assertEq(twak.balanceOf(address(draw)), 0);
        assertEq(address(draw).balance, 0);
    }

    function test_NoOtherWithdrawPaths() public {
        vm.deal(address(draw), 3 ether);
        bytes4[5] memory sels = [
            bytes4(keccak256("withdraw()")),
            bytes4(keccak256("withdraw(uint256)")),
            bytes4(keccak256("withdrawTokens(address,uint256)")),
            bytes4(keccak256("rescue(address,uint256)")),
            bytes4(keccak256("refund(uint256)"))
        ];
        for (uint256 i; i < sels.length; ++i) {
            vm.prank(timelock);
            (bool ok,) = address(draw).call(abi.encodeWithSelector(sels[i], timelock, 1));
            assertFalse(ok);
        }
        assertEq(address(draw).balance, 3 ether);
    }

    // ---------------------------------------------------------------- Agent ID gating
    function test_AgentIdRequiredToSpin() public {
        vm.prank(noId);
        vm.expectRevert(TowackDrawV3.NoAgentId.selector);
        draw.spin(1_000e18, bytes32(0));
        reg.register(noId, "late");
        _spin(noId, 1_000e18, _secret(noId, 1));
    }

    function test_UngatedWhenRegistryZero() public {
        TowackDrawV3 d = new TowackDrawV3(timelock, address(twak), address(0));
        twak.mint(address(this), 1_000_000e18);
        twak.approve(address(d), 1_000_000e18);
        d.seed(1_000_000e18);
        vm.startPrank(noId);
        twak.approve(address(d), type(uint256).max);
        d.spin(100e18, bytes32(0));
        vm.stopPrank();
        assertEq(d.spinCount(), 1);
    }

    function test_ConstructorRejectsZeroToken() public {
        vm.expectRevert(TowackDrawV3.ZeroAddress.selector);
        new TowackDrawV3(timelock, address(0), address(reg));
    }

    // ---------------------------------------------------------------- reentrancy
    function test_ReentrantTokenCannotReenterClaim() public {
        ReentrantToken evil = new ReentrantToken();
        TowackDrawV3 d = new TowackDrawV3(timelock, address(evil), address(0));
        evil.mint(address(this), 10_000_000e18);
        evil.approve(address(d), type(uint256).max);
        d.seed(10_000_000e18);
        evil.mint(alice, 1_000_000e18);
        vm.prank(alice);
        evil.approve(address(d), type(uint256).max);
        bytes32 sec = _secret(alice, 40);
        bytes32 c = d.commitOf(sec, alice);
        vm.prank(alice);
        uint256 id = d.spin(1_000e18, c);

        bytes32 h;
        for (uint256 j;; ++j) {
            h = keccak256(abi.encode("e", j));
            (uint256 p,,) = d.previewResult(id, sec, h);
            if (p == 6) break;
        }
        vm.roll(block.number + 2);
        vm.setBlockhash(block.number - 1, h);
        evil.arm(address(d), abi.encodeCall(TowackDrawV3.claim, (id, sec)));
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        d.claim(id, sec);
        // Unarmed claim works once.
        evil.arm(address(0), "");
        d.claim(id, sec);
        assertEq(d.reservedTwak(), 0);
    }

    function test_ReentrantTokenCannotReenterSpinOrSeed() public {
        ReentrantToken evil = new ReentrantToken();
        TowackDrawV3 d = new TowackDrawV3(timelock, address(evil), address(0));
        evil.mint(address(this), 10_000_000e18);
        evil.approve(address(d), type(uint256).max);
        d.seed(1_000_000e18);
        evil.arm(address(d), abi.encodeCall(TowackDrawV3.seed, (1e18)));
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        d.spin(1_000e18, bytes32(0));
        evil.arm(address(d), abi.encodeCall(TowackDrawV3.expireStale, (1)));
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        d.seed(1e18);
    }

    function test_ReentrantBnbReceiverGetsOwedNotDoublePaid() public {
        vm.deal(address(draw), 1 ether);
        ReentrantPlayer pl = new ReentrantPlayer(draw, IERC20(address(twak)));
        reg.register(address(pl), "evilbot");
        twak.mint(address(pl), 10_000_000e18);
        uint256 maxE = draw.maxEntry();
        bytes32 s1 = keccak256("p1");
        bytes32 s2 = keccak256("p2");
        uint256 id1 = pl.doSpin(maxE, s1);
        uint256 id2 = pl.doSpin(100e18, s2);
        pl.setReenter(id2, s2);

        bytes32 h;
        for (uint256 j;; ++j) {
            h = keccak256(abi.encode("rb", j));
            (uint256 p,,) = draw.previewResult(id1, s1, h);
            (uint256 p2,,) = draw.previewResult(id2, s2, h);
            if (p == 6 && p2 != 6) break;
        }
        // both spins sit in the same block, so they share the target hash
        assertEq(_spinBlock(id1), _spinBlock(id2));
        _mature(id1, h);
        uint256 tb = twak.balanceOf(address(pl));
        pl.doClaim(id1, s1); // BNB push -> receive() re-enters -> fails -> booked as owed
        assertTrue(true);
        assertEq(twak.balanceOf(address(pl)) - tb, 10 * maxE, "TWAK paid");
        assertEq(draw.owedBnb(address(pl)), 0.02 ether);
        assertEq(draw.outstandingBnb(), 0.02 ether);
        assertEq(_status(id2), 1, "re-entrant claim did not settle spin 2");
        _solvent();

        vm.expectRevert(TowackDrawV3.BnbTransferFailed.selector);
        pl.doClaimBnb(); // still re-enters -> reverts, nothing lost
        pl.setAccept(true);
        uint256 b0 = address(pl).balance;
        pl.doClaimBnb();
        assertEq(address(pl).balance - b0, 0.02 ether);
        assertEq(draw.outstandingBnb(), 0);
        vm.expectRevert(TowackDrawV3.NothingToClaim.selector);
        pl.doClaimBnb();
    }

    // ---------------------------------------------------------------- gas
    function test_GasSpinAndClaim() public {
        bytes32 sec = _secret(alice, 50);
        bytes32 c = draw.commitOf(sec, alice);
        // warm a first spin so lastSpinOf / counters are non-zero (steady state)
        uint256 id0 = _spin(alice, 1_000e18, _secret(alice, 51));
        _rig(id0, _secret(alice, 51), 1);
        draw.claim(id0, _secret(alice, 51));

        vm.prank(alice);
        uint256 g0 = gasleft();
        uint256 id = draw.spin(1_000e18, c);
        uint256 gSpin = g0 - gasleft();
        _rig(id, sec, 3);
        vm.prank(alice);
        g0 = gasleft();
        draw.claim(id, sec);
        uint256 gClaim = g0 - gasleft();
        emit log_named_uint("spin gas (steady state, excl. 21k base)", gSpin);
        emit log_named_uint("claim gas (1.5x win, excl. 21k base)", gClaim);
        assertLt(gSpin, 200_000);
        assertLt(gClaim, 100_000);
    }
}
