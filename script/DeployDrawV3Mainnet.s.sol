// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TowackDrawV3} from "../src/TowackDrawV3.sol";

/// @notice BSC MAINNET (56) deploy of TowackDrawV3 (free commit–reveal pool wheel). See docs/DRAW_V3_MIGRATION.md.
///
/// LIVE on BSC mainnet (2026-11-29 02:55 PKT): TowackDrawV3 = 0x9939784783B3b3D6448b581dCeBC48a4310BfB4c, seeded with 10M TWAK.
/// Do not run run() again; it would deploy a second copy. dryRun() is still safe (refuses --broadcast).
///
/// Sequence (deployer EOA):
///   1. new TowackDrawV3(owner = TIMELOCK, token = TWAK, agentId = AGENT_ID)        (~1.9M gas, see doc)
///   2. optional: TWAK.approve(draw, SEED_TWAK) + draw.seed(SEED_TWAK)             (only if SEED_TWAK > 0)
/// DrawV2's 70M TWAK CANNOT be moved here: DrawV2 has no withdraw/sweep function (owner = Timelock can only pause
/// entries). The V3 pool must be seeded from another TWAK source (SEED_TWAK from the deployer) or via seed() inflows.
///
/// ENTRY POINTS:
///  1. dryRun()  — simulation only, refuses --broadcast/--resume, no key needed.
///       forge script script/DeployDrawV3Mainnet.s.sol --sig "dryRun()" --rpc-url bsc_mainnet \
///         --with-gas-price 0.1gwei --legacy
///  2. run()     — REAL MAINNET. OWNER-ONLY, DO NOT BROADCAST UNTIL THE OWNER SAYS GO.
///     With --broadcast it requires TOWACK_MAINNET_GO=I_HAVE_MATEENS_GO, MAINNET_DEPLOYER_PRIVATE_KEY (or
///     PRIVATE_KEY) whose address is DEPLOYER, and DEPLOYER.balance >= GAS_RESERVE.
///     Then put the logged address into web/src/config/addresses.json (chain 56 "drawV3").
contract DeployDrawV3Mainnet is Script {
    address public constant TWAK = 0xeC5942C5B8952C007E4DCB6c6fF04183e3aBe494;
    address public constant AGENT_ID = 0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F;
    /// TimelockController (48 h min delay, deployer = proposer/executor) — same owner model as DrawV2.
    address public constant TIMELOCK = 0x6E908eE594B447efe7C70A50b17E9d583e674D60;
    address public constant DEPLOYER = 0x38A0f77Dad60B34cF5cD39305687e354696a6776;
    address public constant DRAW_V2 = 0xdf4499f5690474F502a774eCF6B93E73f57944C8;
    address public constant BLOCK_HISTORY = 0x0000F90827F1C53a10cb7A02335B175320002935;

    /// Deploy + seed dry-run on 2026-11-29: 2,612,849 gas => 0.00013064245 BNB at 0.05 gwei.
    /// Deployer holds ~0.00037 BNB; 0.0004 would block the approved broadcast, so reserve is 0.0003 (~2.3x estimate).
    uint256 public constant GAS_RESERVE = 0.0003 ether;
    string internal constant GO_PHRASE = "I_HAVE_MATEENS_GO";

    function dryRun() external returns (address draw) {
        require(
            !vm.isContext(VmSafe.ForgeContext.ScriptBroadcast) && !vm.isContext(VmSafe.ForgeContext.ScriptResume),
            "DRY RUN ONLY: refusing --broadcast/--resume"
        );
        require(block.chainid == 56, "BSC mainnet (or a mainnet fork) only");
        _preflight();
        vm.startBroadcast(DEPLOYER);
        draw = _deploy();
        vm.stopBroadcast();
        _verify(draw);
        console2.log("DRY RUN ONLY: simulated TowackDrawV3", draw);
    }

    /// OWNER-ONLY when broadcasting. DO NOT BROADCAST UNTIL THE OWNER SAYS GO.
    function run() external returns (address draw) {
        require(block.chainid == 56, "BSC mainnet only");
        bool live = vm.isContext(VmSafe.ForgeContext.ScriptBroadcast) || vm.isContext(VmSafe.ForgeContext.ScriptResume);
        uint256 pk = vm.envOr("MAINNET_DEPLOYER_PRIVATE_KEY", vm.envOr("PRIVATE_KEY", uint256(0)));
        if (live) {
            require(
                keccak256(bytes(vm.envOr("TOWACK_MAINNET_GO", string("")))) == keccak256(bytes(GO_PHRASE)),
                "mainnet broadcast blocked: set TOWACK_MAINNET_GO only after the owner says go"
            );
            require(pk != 0, "set MAINNET_DEPLOYER_PRIVATE_KEY (or PRIVATE_KEY)");
            require(DEPLOYER.balance >= GAS_RESERVE, "deployer BNB < GAS_RESERVE");
        }
        if (pk != 0) require(vm.addr(pk) == DEPLOYER, "key does not match DEPLOYER");
        if (DEPLOYER.balance < GAS_RESERVE) {
            console2.log("WARNING: deployer BNB below GAS_RESERVE (wei)", DEPLOYER.balance);
        }
        _preflight();
        if (pk != 0) vm.startBroadcast(pk);
        else vm.startBroadcast(DEPLOYER);
        draw = _deploy();
        vm.stopBroadcast();
        _verify(draw);
        if (!live) console2.log("SIMULATION ONLY (no --broadcast): nothing was sent");
    }

    function _preflight() internal view {
        require(TWAK.code.length > 0 && AGENT_ID.code.length > 0 && TIMELOCK.code.length > 0, "missing code");
        if (BLOCK_HISTORY.code.length == 0) {
            console2.log("WARNING: no EIP-2935 history contract: claim window = 256 blocks");
        }
        console2.log("deployer BNB (wei)", DEPLOYER.balance);
        console2.log("deployer TWAK", IERC20(TWAK).balanceOf(DEPLOYER));
        console2.log("DrawV2 TWAK (locked there, not migratable)", IERC20(TWAK).balanceOf(DRAW_V2));
    }

    function _deploy() internal returns (address draw) {
        draw = address(new TowackDrawV3(TIMELOCK, TWAK, AGENT_ID));
        uint256 seedAmt = vm.envOr("SEED_TWAK", uint256(0));
        if (seedAmt > 0) {
            require(IERC20(TWAK).balanceOf(DEPLOYER) >= seedAmt, "deployer TWAK < SEED_TWAK");
            IERC20(TWAK).approve(draw, seedAmt);
            TowackDrawV3(payable(draw)).seed(seedAmt);
        }
    }

    function _verify(address draw) internal view {
        TowackDrawV3 d = TowackDrawV3(payable(draw));
        require(d.owner() == TIMELOCK, "owner");
        require(address(d.token()) == TWAK && address(d.agentId()) == AGENT_ID, "deps");
        require(!d.entriesPaused() && d.spinCount() == 0, "fresh");
        require(d.MIN_ENTRY() == 100e18 && d.EXPECTED_RETURN_BPS() == 9_500, "params");
        console2.log("TowackDrawV3", draw);
        console2.log("  pool TWAK", IERC20(TWAK).balanceOf(draw));
        console2.log("  maxEntry", d.maxEntry());
    }
}
