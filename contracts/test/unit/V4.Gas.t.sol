// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IV4PoolOracle, IV4StateRoots, PoolKey} from "../../src/interfaces/IV4.sol";
import {V4StateRoots} from "../../src/v4/V4StateRoots.sol";
import {BlockHashHistoryHarness} from "../utils/BlockHashHistoryMock.sol";
import {L2Chain} from "../utils/L2Chain.sol";
import {V4MarketFixture} from "../utils/V4MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// @notice What a call costs the frame that makes it, with value.
contract V4Meter {
    function measure(address target, uint256 value, bytes calldata data) external payable returns (uint256 used) {
        uint256 before = gasleft();
        (bool ok, bytes memory ret) = target.call{value: value}(data);
        used = before - gasleft();
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
    }

    receive() external payable {}
}

/// C3 §12's gas table, measured (cold, one call per transaction). The proof calls are measured on the recorded mainnet
/// fixtures (a 9-node account proof, a 7-node slot0 proof); `*_tx` adds the 21,000 intrinsic gas and EIP-2028 calldata
/// gas, the L2 execution a transaction pays (Robinhood Chain adds its L1 data fee on top). snapshots/V4.json.
contract V4GasTest is V4MarketFixture {
    string internal constant FIX = "test/fixtures/proofs/108527579.json";
    string internal constant FIX2 = "test/fixtures/proofs/108527667.json";
    address internal constant PM_REAL = 0x8366a39CC670B4001A1121B8F6A443A643e40951;

    /// forge-config: default.isolate = true
    function test_gasProofs() public {
        _deployV4();
        V4Meter meter = new V4Meter();
        vm.deal(address(meter), 100 ether);

        // ── proofs on the recorded fixtures ──
        V4StateRoots r = new V4StateRoots(PM_REAL);
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile(FIX);
        IV4StateRoots.RootProof memory rp = _fixtureRoot(json);
        PoolKey memory tt = PoolKey(
            address(0), 0x7Ab225FCC0231deb5381a1bAb854A4F951E3F83A, 0, 200, 0xE5e702641Ea86F4ae6cC3cDaeD2B886f976Be044
        );
        address o = r.deployPoolOracle(tt);
        bytes memory call1 = abi.encodeCall(IV4StateRoots.postRoot, (rp));
        _snapTx("postRoot", meter.measure(address(r), 0, call1), call1);
        bytes[] memory sp = vm.parseJsonBytesArray(json, ".poolManager.storageProofs[2].proof");
        bytes memory call2 = abi.encodeCall(IV4PoolOracle.post, (rp.tau, sp, address(meter)));
        _snapTx("post_slot0", meter.measure(o, 0, call2), call2);
        // a solitary post: root and slot0 in one call, on the other fixture
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json2 = vm.readFile(FIX2);
        IV4StateRoots.RootProof memory rp2 = _fixtureRoot(json2);
        bytes[] memory sp2 = vm.parseJsonBytesArray(json2, ".poolManager.storageProofs[2].proof");
        bytes memory call3 = abi.encodeCall(IV4PoolOracle.postWithRoot, (rp2, sp2, address(meter)));
        _snapTx("postWithRoot_solitary", meter.measure(o, 0, call3), call3);
        bytes memory call4 = abi.encodeCall(IV4PoolOracle.readingAt, (rp.tau));
        _snap("readingAt", meter.measure(o, 0, call4));
    }

    /// The Market's V4 paths, on readings injected into a real oracle clone.
    /// forge-config: default.isolate = true
    function test_gasMarket() public {
        _deployV4();
        V4Meter meter = new V4Meter();
        vm.deal(address(meter), 100 ether);
        address oracle = _newOracle();
        IMarketApi m = _listV4(oracle, FEE, 1000);
        _openBothV4(m, 1 ether, 1000);
        vm.warp(block.timestamp + 5);
        _post(oracle, uint32(block.timestamp - 1), 1010);
        uint256 v = 0.01 ether + FEE;
        _snap("commitMint_v4_idlePaysNewest", meter.measure(address(m), v, _mintCall(address(meter))));
        _snap("commitMint_v4_intoWaitingQueue", meter.measure(address(m), v, _mintCall(address(meter))));
        uint256 c = block.timestamp;
        _postTarget(oracle, c, 1020);
        bytes memory exec = abi.encodeCall(IMarketApi.execute, (64, address(meter)));
        _snap("execute_v4_oneReading_twoMints", meter.measure(address(m), 0, exec));
        for (uint256 i; i < 16; ++i) {
            meter.measure(address(m), v, _mintCall(address(meter)));
        }
        _postTarget(oracle, block.timestamp, 1030);
        _snap("execute_v4_oneReading_sixteenMints", meter.measure(address(m), 0, exec));
        // Lost with the forfeit: a mint, then a redeem
        vm.warp(block.timestamp + 3);
        meter.measure(address(m), v, _mintCall(address(meter)));
        vm.warp(block.timestamp + 130);
        _post(oracle, uint32(block.timestamp - 1), 1030);
        _snap(
            "execute_v4_lostMintWithForfeit",
            meter.measure(address(m), 0, abi.encodeCall(IMarketApi.execute, (1, address(meter))))
        );
        uint256 sh = _shares(m, UP, address(meter)) / 10;
        vm.warp(block.timestamp + 300); // the run has not ended: no idle reading applies, so the queue starts empty
        meter.measure(address(m), FEE, abi.encodeCall(IMarketApi.commitRedeem, (UP, sh, address(meter), address(0))));
        vm.warp(block.timestamp + 130);
        _post(oracle, uint32(block.timestamp - 1), 1030);
        _snap(
            "execute_v4_lostRedeemWithForfeit",
            meter.measure(address(m), 0, abi.encodeCall(IMarketApi.execute, (1, address(meter))))
        );
    }

    function _mintCall(address who) internal pure returns (bytes memory) {
        return abi.encodeCall(IMarketApi.commitMint, (UP, who, address(0), address(0)));
    }

    function _fixtureRoot(string memory json) internal returns (IV4StateRoots.RootProof memory rp) {
        rp.tau = uint32(vm.parseJsonUint(json, ".block.tau"));
        uint256 next = vm.parseJsonUint(json, ".block.next.number");
        L2Chain.install(next + 3);
        BlockHashHistoryHarness.install();
        L2Chain.setBlockHash(next, vm.parseJsonBytes32(json, ".block.next.hash"));
        vm.warp(uint256(rp.tau) + 20);
        rp.headerB = vm.parseJsonBytes(json, ".block.headerRlp");
        rp.headerNext = vm.parseJsonBytes(json, ".block.next.headerRlp");
        rp.accountProof = vm.parseJsonBytesArray(json, ".poolManager.accountProof");
    }

    function _snap(string memory name, uint256 used) internal {
        vm.snapshotValue("V4", name, used);
    }

    /// The execution gas, and the transaction's: + 21,000 + EIP-2028 calldata (16 per nonzero byte, 4 per zero).
    function _snapTx(string memory name, uint256 used, bytes memory data) internal {
        uint256 cd;
        for (uint256 i; i < data.length; ++i) {
            cd += data[i] == 0 ? 4 : 16;
        }
        vm.snapshotValue("V4", name, used);
        vm.snapshotValue("V4", string.concat(name, "_tx"), used + 21_000 + cd);
    }
}
