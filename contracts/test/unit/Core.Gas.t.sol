// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IMarketFactory} from "../../src/interfaces/IMarketFactory.sol";
import {IRegistry} from "../../src/interfaces/IRegistry.sol";
import {ISignerSet} from "../../src/interfaces/IRelay.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {ProbeTokenMock} from "../mocks/ListingMocks.sol";
import {CoreFixture} from "../utils/CoreFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// @notice Measures a call from a contract frame (the CALL and everything it does), with value, and keeps its return
///         data (written after the measurement).
contract CoreMeter {
    bytes public last;

    function measure(address target, uint256 value, bytes calldata data) external payable returns (uint256 used) {
        uint256 before = gasleft();
        (bool ok, bytes memory ret) = target.call{value: value}(data);
        used = before - gasleft();
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
        last = ret;
    }

    receive() external payable {}
}

/// @notice P1.5's gas snapshot of the real stack on the mocks (contracts/snapshots/Core.json): deployment and setup,
///         listings with and without the cardinality raise, the gate, governance and fees.
contract CoreGasTest is CoreFixture {
    bytes32 internal constant GAS_SALT = "gas";
    CoreMeter internal meter;

    /// forge-config: default.isolate = true
    function test_gas() public {
        uint256 g = gasleft();
        _deployStack();
        _snap("deployAndSetup_wholeStackOnMocks", g - gasleft());
        meter = new CoreMeter();
        vm.deal(address(meter), 100 ether);
        IMarketApi m = _gasListings();
        _gasMarket(m);
        _gasGovernance(m);
    }

    function _gasListings() internal returns (IMarketApi m) {
        uint256 seed = core.factory.seedWei();
        ProbeTokenMock c1 = _coin("PEPE");
        _pool(address(c1), 0, 1024);
        bytes memory list1 = abi.encodeCall(IMarketFactory.createPoolMarket, (address(c1), 10_000, _salt(), _salt()));
        _snap("createPoolMarket_noRaise", meter.measure(address(core.factory), seed, list1));
        (address market,,) = abi.decode(meter.last(), (address, address, address));
        m = IMarketApi(market);
        ProbeTokenMock c2 = _coin("DOGE");
        V3PoolMock p2 = V3PoolMock(v3.createPool(address(c2), address(weth), 10_000, 0));
        p2.increaseObservationCardinalityNext(2);
        _warp(1);
        p2.touch();
        _warp(1);
        bytes memory list2 = abi.encodeCall(IMarketFactory.createPoolMarket, (address(c2), 10_000, _salt(), _salt()));
        _snap("createPoolMarket_raise2to1024_mockPool", meter.measure(address(core.factory), seed, list2));
        (,, bytes32 id) = _allowFeed("ETH", IMarket.FeedClass.Crypto, 3000e8);
        bytes memory list3 = abi.encodeCall(IMarketFactory.createFeedMarket, (id, _salt(), _salt()));
        _snap("createFeedMarket", meter.measure(address(core.factory), seed, list3));
    }

    function _gasMarket(IMarketApi m) internal {
        bytes memory gate = abi.encodeCall(IRegistry.mintGate, (address(m)));
        _snap("registry_mintGate", meter.measure(address(core.registry), 0, gate));
        bytes memory mint = abi.encodeCall(IMarketApi.commitMint, (UP, address(meter), address(0), address(0)));
        _snap("commitMint_realGate", meter.measure(address(m), 0.1 ether, mint));
        _pair(V3PoolMock(m.config().source), 0);
        _exec(m);
        _snap("collectFees_toBurnVault", meter.measure(address(m), 0, abi.encodeCall(IMarketApi.collectFees, ())));
    }

    function _gasGovernance(IMarketApi m) internal {
        // the guardian key pauses through the SignerSet, the Registry's guardian (one more call than RH's direct pause)
        bytes memory pause =
            abi.encodeCall(ISignerSet.pause, (IRegistry.Scope.Market, bytes32(uint256(uint160(address(m))))));
        vm.prank(GUARDIAN);
        uint256 g = gasleft();
        (bool ok,) = address(core.signerSet).call(pause);
        _snap("guardian_pauseMarket", g - gasleft());
        assertTrue(ok);
        Op[] memory ops = new Op[](1);
        ops[0] = _op(address(core.registry), abi.encodeCall(IRegistry.setMinMint, (2e16)));
        (address[] memory t, uint256[] memory v, bytes[] memory d) = _split(ops);
        vm.prank(SAFE);
        g = gasleft();
        core.timelock.scheduleBatch(t, v, d, bytes32(0), GAS_SALT, 72 hours);
        _snap("timelock_scheduleBatch_oneOp", g - gasleft());
        _warp(72 hours);
        vm.prank(SAFE);
        g = gasleft();
        core.timelock.executeBatch(t, v, d, bytes32(0), GAS_SALT);
        _snap("timelock_executeBatch_setMinMint", g - gasleft());
    }

    function _snap(string memory name, uint256 used) internal {
        vm.snapshotValue("Core", name, used);
    }
}
