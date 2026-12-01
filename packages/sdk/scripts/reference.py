"""Independent high-precision reference for Sagitta's math kernel.

scripts/gen-vectors.ts runs this with `python3 -I` (isolated: no site packages, no environment, no script
directory on sys.path) and compares packages/sdk/src/math.ts against it before writing the shared vectors.

Input on stdin: {"<function>": [[arg, ...], ...], ...}; integers arrive as decimal strings, flags as booleans.
Output on stdout: {"<function>": [result, ...], ...}, one result per case, in order.

The reference never transcribes Solady's expWad or the TypeScript code. It evaluates the spec's definitions:
  - integer functions exactly, with Python integers and Fractions, using floor/ceil from the definitions;
  - exponential functions as real numbers with 60 significant digits (decimal module, correctly rounded exp/ln),
    returned as floor(value * 10**24): the exact value in units of 1e-24 wei.
A result of null means the definition has no uint256 answer (division by zero, a result of 2**256 or more, or an
input outside the stated domain); the TypeScript port must revert exactly there.
"""

import json
import sys
from decimal import ROUND_FLOOR, Decimal, getcontext
from fractions import Fraction
from math import ceil, floor

getcontext().prec = 60

WAD = 10**18
U256 = 2**256
SCALE = Decimal(10) ** 24
LN_1_0001 = Decimal("1.0001").ln()  # exact to 60 digits; the contracts use the truncated 99_995_000_333_308e-18
LN_SPEC = 99_995_000_333_308
MAX_TICK_WAD = 887_272 * WAD


def scaled(value):
    """floor(value * 1e24) as a decimal string."""
    return str(int((value * SCALE).to_integral_value(rounding=ROUND_FLOOR)))


def fits(v):
    return v if 0 <= v < U256 else None


def exp_wad(x):
    """exp(x / 1e18) * 1e18, the real value."""
    return scaled((Decimal(x) / WAD).exp() * WAD)


def keep_true(leverage, d_tick_wad):
    """1e18 * 1.0001 ** (-L * |dtick|) with the exact ln(1.0001)."""
    y = Decimal(leverage) * Decimal(d_tick_wad) / WAD * LN_1_0001
    return scaled((-y).exp() * WAD)


def keep_spec(leverage, d_tick_wad):
    """1e18 * exp(-y) with the spec's exponent y = floor(L * dtick * LN_SPEC / 1e18) / 1e18, evaluated exactly."""
    y = leverage * d_tick_wad * LN_SPEC // WAD
    return scaled((Decimal(-y) / WAD).exp() * WAD)


def loss_payment(pot, keep, dust):
    """The loser pays floor(pot * (1 - keep)), but keeps at least dust; a keep of 1 or more pays nothing."""
    if keep >= WAD or pot <= dust:
        return 0
    return min(floor(Fraction(pot) * (1 - Fraction(keep, WAD))), pot - dust)


def shares_for_mint(net, pot, supply, v, a):
    if pot + a == 0 or supply + v >= U256 or pot + a >= U256:
        return None
    return fits(floor(Fraction(net) / Fraction(pot + a, supply + v)))  # net / NAV


def eth_for_redeem(shares, pot, supply, v, a):
    if supply + v == 0 or supply + v >= U256 or pot + a >= U256:
        return None
    return fits(floor(Fraction(shares) * Fraction(pot + a, supply + v)))  # shares * NAV


def nav_wad(pot, supply, v, a):
    if supply + v == 0 or supply + v >= U256 or pot + a >= U256:
        return None
    return fits(floor(Fraction(pot + a, supply + v) * WAD))


def fee_of(amount):
    return ceil(Fraction(amount) * Fraction(4, 100))


def fee_shares(fee, has_referrer):
    """(burn, bounty, referrer), each rounded down from its percentage of the fee."""
    if has_referrer:
        return floor(Fraction(fee * 20, 100)), floor(Fraction(fee * 10, 100)), floor(Fraction(fee * 10, 100))
    return floor(Fraction(fee * 30, 100)), floor(Fraction(fee * 10, 100)), 0


def funding_ramp(mech, own_after, other_pot):
    """V4-22's funding share, in its clamp form: floor(mech * 0.9 * clamp((2 * own - other) / (own + other), 0, 1)).
    The Solidity twin decides the ends first and computes mech * 9 and (own + other) * 10 checked strictly inside the
    ramp only (0 < n < d): there, either product at 2**256 or more has no uint256 answer."""
    d = own_after + other_pot
    n = min(max(2 * own_after - other_pot, 0), d)
    if 0 < n < d and (mech * 9 >= U256 or d * 10 >= U256):
        return None
    return 0 if d == 0 else floor(Fraction(mech * 9 * n, 10 * d))


def split_result(fee, net, mech, own_after, other_pot, other_live, burn, bounty, referrer, smooth=False):
    """smooth (V4-22, V4 markets): the funding share is the ramp's instead of the smaller-pot switch."""
    if smooth:
        to_other = funding_ramp(mech, own_after, other_pot) if other_live else 0
        if to_other is None:
            return None
    else:
        to_other = floor(Fraction(mech * 90, 100)) if (other_live and other_pot < own_after) else 0
    return {
        "fee": str(fee),
        "net": str(net),
        "toOwn": str(mech - to_other),
        "toOther": str(to_other),
        "burn": str(burn),
        "bounty": str(bounty),
        "referrer": str(referrer),
    }


def mint_split(fill, own_pot, other_pot, has_referrer, other_live, smooth=False):
    fee = fee_of(fill)
    net = fill - fee
    burn, bounty, referrer = fee_shares(fee, has_referrer)
    mech = fee - burn - bounty - referrer
    own_after = own_pot + net + mech  # the minted side after the mint, before any funding moves
    if own_after >= U256:
        return None
    return split_result(fee, net, mech, own_after, other_pot, other_live, burn, bounty, referrer, smooth)


def redeem_split(payout, own_pot, other_pot, other_live, smooth=False):
    fee = fee_of(payout)
    net = payout - fee
    burn, bounty, _ = fee_shares(fee, False)
    mech = fee - burn - bounty
    if own_pot + mech >= U256:
        return None
    own_after = own_pot + mech - payout  # the pot pays the payout and keeps the mech share
    if own_after < 0:
        return None
    return split_result(fee, net, mech, own_after, other_pot, other_live, burn, bounty, 0, smooth)


def net_of(gross):
    return gross - fee_of(gross)


def cap_fill(gross, headroom):
    """All of gross when its net fits; else the smallest fill whose net reaches the headroom (binary search)."""
    if net_of(gross) <= headroom:
        return {"fill": str(gross), "refund": "0"}
    lo, hi = 0, gross  # net_of(hi) > headroom; net_of is non-decreasing in steps of 0 or 1
    while lo < hi:
        mid = (lo + hi) // 2
        if net_of(mid) >= headroom:
            hi = mid
        else:
            lo = mid + 1
    return {"fill": str(lo), "refund": str(gross - lo)}


def executor_bounty(fixed, share):
    return min(fixed, share)


def twap_wad(start_cum, end_cum, start_ts, end_ts):
    d_tick = (end_cum - start_cum + 2**55) % 2**56 - 2**55  # int56 wrap, as Uniswap V3 subtracts
    dt = (end_ts - start_ts) % 2**32  # uint32 wrap
    if dt == 0:
        return None
    return d_tick * WAD // dt  # Python's // floors toward -infinity


def harmonic_liquidity(dt, d_spl):
    if d_spl == 0:
        return 0
    return min(dt * 2**128 // d_spl, 2**128 - 1)


def virtual_quote_reserve(liquidity, tick_wad, quote_is_token1):
    """L * sqrt(P) for a token1 quote, L / sqrt(P) for a token0 quote; sqrt(P) = 1.0001 ** (tick / 2)."""
    if abs(tick_wad) > MAX_TICK_WAD:
        return None
    half_log = Decimal(tick_wad) / WAD * LN_1_0001 / 2
    return scaled(Decimal(liquidity) * (half_log if quote_is_token1 else -half_log).exp())


def ln_wad(x):
    """ln(x / 1e18) * 1e18, the real value; undefined for x <= 0."""
    if x <= 0:
        return None
    return scaled((Decimal(x) / WAD).ln() * WAD)


def feed_tick_wad(answer, decimals):
    """A Chainlink answer as a 1e18-scaled tick. `spec` uses the contracts' truncated ln(1.0001) with an exact ln(P);
    `true` uses the exact ln(1.0001). Both are reals, in units of 1e-24. Invalid inputs return ok = False."""
    if answer <= 0 or answer >= 2**191 or decimals > 18:
        return {"ok": False}
    ln_p = (Decimal(answer) / Decimal(10) ** decimals).ln()
    spec = ln_p * WAD * WAD / LN_SPEC
    true = ln_p / LN_1_0001 * WAD
    return {"ok": abs(spec) <= MAX_TICK_WAD, "spec": scaled(spec), "true": scaled(true)}


def is_step(du):
    return abs(du) >= 2_000 * WAD


def maturity_time(feed_class, obs, last_obs):
    """obs - 60, or last_obs - 60 on an Equity24x5 feed (class 1) whose round ends a silence of more than 23 h;
    floored at 0."""
    base = last_obs if feed_class == 1 and obs - last_obs > 82_800 else obs
    return str(max(base - 60, 0))


MAX_SUPPLY = 2**127
UINT256 = 2**256


def nav_e36(pot, supply, v, a):
    """NavMath.navE36 (fix round 4): floor((pot + A) * 1e36 / (supply + V))."""
    if supply + v == 0 or pot + a >= UINT256 or supply + v >= UINT256:
        return None
    r = (pot + a) * 10**36 // (supply + v)
    return fits(r)


def roll_supply(pot, supply, v, a):
    """SettleMath.rollSupply (fix round 4): floor(supply * (pot + A) * V / ((supply + V) * A)); pot is the price base."""
    num = (pot + a) * v
    den = (supply + v) * a
    if pot + a >= UINT256 or supply + v >= UINT256 or num >= UINT256 or den >= UINT256 or den == 0:
        return None
    r = supply * num // den
    return fits(r)


def carry(amount, rest, claim):
    """SettleMath.carry (fix round 4): floor(amount * claim / rest)."""
    if rest == 0:
        return None
    r = amount * claim // rest
    return fits(r)


def participate(x, s, v, min_live):
    """SettleMath.participate (V4-21): x at participation rho(s) = 0 if s == 0, else min(1, (s + V) / (M + V)), floored."""
    if s >= min_live:
        return x
    if s == 0:
        return 0
    return x * (s + v) // (min_live + v)


def settle_mint(gross, own_pot, other_pot, own_supply, other_supply, v, a, dust, min_live, referred, continuous=False):
    """core.md §5.7: the split, the revival price (before the own-pot credit), and the outcome checks in order.
    continuous (V4-21): every fee part at the receiving side's participation, the price base the pot plus the own cut
    at the side's participation before the fill, the cut kept at its participation after it (the rest burns), and no
    BelowLive; the funding share is V4-22's ramp."""
    live_s = own_supply >= min_live
    other_live = other_supply != 0 if continuous else other_supply >= min_live
    split = mint_split(gross, own_pot, other_pot, referred, other_live, smooth=continuous)
    if split is None:
        return None
    if continuous:
        to_other = participate(int(split["toOther"]), other_supply, v, min_live)
        split["toOwn"] = str(int(split["toOwn"]) + int(split["toOther"]) - to_other)
        split["toOther"] = str(to_other)
        base = own_pot + participate(int(split["toOwn"]), own_supply, v, min_live)
    else:
        base = own_pot + int(split["toOwn"]) if live_s else own_pot
    supply = own_supply
    shares = shares_for_mint(int(split["net"]), base, supply, v, a)
    if shares is None:
        return None
    rolls = False
    rolled = 0
    if shares > MAX_SUPPLY - supply:
        rolls = True
        # the roll is sized on the price base, after the own-pot credit (P1 follow-up)
        supply = roll_supply(base, supply, v, a)
        if supply is None:
            return None
        supply = max(supply, min_live)
        rolled = supply
        shares = shares_for_mint(int(split["net"]), base, supply, v, a)
        if shares is None:
            return None
    nav = nav_e36(base, supply, v, a)
    if nav is None:
        return None
    if shares == 0:
        outcome = 1
    elif not continuous and not live_s and supply + shares < min_live:
        outcome = 3
    elif supply > MAX_SUPPLY or shares > MAX_SUPPLY - supply:
        outcome = 2
    else:
        outcome = 0
    revives = not live_s
    mech_to_burn = 0
    if continuous:
        kept = participate(int(split["toOwn"]), supply + shares, v, min_live)
        mech_to_burn = int(split["toOwn"]) - kept
        split["toOwn"] = str(kept)
        revives = (not live_s) and supply + shares >= min_live
    out = {"outcome": str(outcome)}
    out.update(split)
    out.update(
        {"shares": str(shares), "navE36": str(nav), "revives": revives, "rolls": rolls, "rolledSupply": str(rolled)}
    )
    if continuous:
        out["mechToBurn"] = str(mech_to_burn)
    return out


def settle_redeem(shares, own_pot, other_pot, own_supply, other_supply, v, a, dust, min_live, frozen, continuous=False):
    """core.md §5.8 with V2F-20 and V2F-03: a side that ends dead, or a Frozen market, keeps no pots' cut.
    continuous (V4-21): the side keeps its cut at its participation after the fill (none when Frozen), the funding
    share of that (V4-22's ramp) also at the other side's participation, the rest to burn."""
    if shares > own_supply or own_pot < dust:
        return None
    left = own_supply - shares
    live_before = own_supply >= min_live
    live_after = left >= min_live
    nav = nav_e36(own_pot, own_supply, v, a)
    gross = eth_for_redeem(shares, own_pot, own_supply, v, a)
    if nav is None or gross is None:
        return None
    gross = min(gross, own_pot - dust)
    mech_to_burn = 0
    if continuous:
        split = redeem_split(gross, own_pot, other_pot, (not frozen) and left != 0 and other_supply != 0, smooth=True)
        if split is None:
            return None
        mech = int(split["toOwn"]) + int(split["toOther"])
        kept = 0 if frozen else participate(mech, left, v, min_live)
        to_other = participate(participate(int(split["toOther"]), left, v, min_live), other_supply, v, min_live)
        split["toOwn"] = str(kept - to_other)
        split["toOther"] = str(to_other)
        mech_to_burn = mech - kept
    else:
        keeps = live_after and not frozen
        split = redeem_split(gross, own_pot, other_pot, keeps and other_supply >= min_live)
        if split is None:
            return None
        if not keeps:
            mech_to_burn = int(split["toOwn"])
            split["toOwn"] = "0"
    pot_after = own_pot - gross + int(split["toOwn"])
    swept = pot_after - dust if shares == own_supply and pot_after > dust else 0
    out = {"gross": str(gross)}
    out.update(split)
    out.update(
        {
            "mechToBurn": str(mech_to_burn),
            "swept": str(swept),
            "navE36": str(nav),
            "liveBefore": live_before,
            "liveAfter": live_after,
        }
    )
    return out


def market_args(factory, source, up, down, coin, kind, up_on_rise, feed_class, min_redeem, cap, stipend, version, lev, proof_fee, quote):
    """MarketArgs.encode: 163 bytes, big-endian, in core.md §3.1's order, then leverage, the V4 proof fee and quote."""
    widths = [
        (int(kind), 1),
        (int(up_on_rise), 1),
        (int(feed_class), 1),
        (int(min_redeem), 12),
        (int(cap), 12),
        (int(stipend), 4),
        (int(version), 2),
        (int(lev), 2),
        (int(proof_fee), 8),
    ]
    raw = b"".join(bytes.fromhex(x[2:]) for x in (factory, source, up, down, coin))
    raw += b"".join(n.to_bytes(w, "big") for n, w in widths)
    raw += bytes.fromhex(quote[2:])
    return "0x" + raw.hex()


def opt(v):
    return None if v is None else str(v)


FUNCTIONS = {
    "expWad": lambda x: exp_wad(x),
    "keepWadTrue": lambda l, d: keep_true(l, d),
    "keepWadSpec": lambda l, d: keep_spec(l, d),
    "lossPayment": lambda p, k, d: str(loss_payment(p, k, d)),
    "sharesForMint": lambda *a: opt(shares_for_mint(*a)),
    "ethForRedeem": lambda *a: opt(eth_for_redeem(*a)),
    "navWad": lambda *a: opt(nav_wad(*a)),
    "feeOf": lambda a: str(fee_of(a)),
    "mintSplit": lambda *a: mint_split(*a),
    "redeemSplit": lambda *a: redeem_split(*a),
    "capFill": lambda g, h: cap_fill(g, h),
    "executorBounty": lambda f, s: str(executor_bounty(f, s)),
    "twapWad": lambda *a: opt(twap_wad(*a)),
    "harmonicLiquidity": lambda dt, d: str(harmonic_liquidity(dt, d)),
    "virtualQuoteReserve": lambda *a: virtual_quote_reserve(*a),
    "lnWad": lambda x: ln_wad(x),
    "feedTickWad": lambda a, d: feed_tick_wad(a, d),
    "isStep": lambda du: is_step(du),
    "maturityTime": lambda c, o, l: maturity_time(c, o, l),
    "settleMint": lambda *a: settle_mint(*a),
    "settleRedeem": lambda *a: settle_redeem(*a),
    "settleMintV4": lambda *a: settle_mint(*a, continuous=True),
    "settleRedeemV4": lambda *a: settle_redeem(*a, continuous=True),
    "participate": lambda *a: str(participate(*a)),
    "fundingRamp": lambda *a: opt(funding_ramp(*a)),
    "marketArgs": lambda *a: market_args(*a),
    "rollSupply": lambda *a: opt(roll_supply(*a)),
    "carry": lambda *a: opt(carry(*a)),
    "navE36": lambda *a: opt(nav_e36(*a)),
}


def parse(arg):
    if isinstance(arg, bool):
        return arg
    return arg if isinstance(arg, str) and arg.startswith("0x") else int(arg)


def main():
    request = json.load(sys.stdin)
    out = {}
    for name, cases in request.items():
        fn = FUNCTIONS[name]
        out[name] = [fn(*[parse(a) for a in case]) for case in cases]
    json.dump(out, sys.stdout)


if __name__ == "__main__":
    main()
