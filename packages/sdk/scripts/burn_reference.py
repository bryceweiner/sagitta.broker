"""Independent reference for the BurnVault's spend and floor (contracts/src/core/lib/BurnMath.sol).

scripts/gen-burn-vectors.ts runs this with `python3 -I` (isolated: no site packages, no environment, no script
directory on sys.path) and compares packages/sdk/src/burn.ts against it before writing the shared vectors.

Input on stdin: {"<function>": [[arg, ...], ...], ...}; integers arrive as decimal strings.
Output on stdout: {"<function>": [result, ...], ...}, one result per case, in order, as decimal strings.

The reference evaluates core.md §7.2's definitions with exact rationals, not the TypeScript code:
  spendOf(balance, maxSpend)       = min(floor(balance * 5 / 100), maxSpend)
  floorOutOf(tokens, discountBps)  = floor(tokens * (1 - discountBps / 10000)), defined only for discountBps <= 10000
  minOutOf(floorOut, burnerMinOut) = max(floorOut, burnerMinOut)
A result of null means the definition has no uint256 answer (here: a discount above 100%, whose factor
10000 - discountBps is negative); the TypeScript port must revert exactly there.

The v4 burn (core.md §7.2a; V4BurnPrice, V4Burner, BurnVault's window), each result a comma-joined list:
  tokensAt(e, sp)                 = floor(floor(e * sp / 2^96) * sp / 2^96), each step defined below 2^256
  burnTokensFor(e, s0, s1, s2, s3) = (max(fresh, anchor), fresh, anchor, min(s0, s1)) with fresh = min(t(s0), t(s1))
                                    and anchor = floor(t(median(s1, s2, s3)) * 9000 / 10000), the product below 2^256
  burnLimit(proven, live)         = floor(max(proven, live) * 9985 / 10000), or MIN_SQRT_PRICE + 1 when not above it
  nextBurnWindow(now, last)       = the first second t >= max(now, last + 60) with t % 600 < 10
"""

import json
import sys
from fractions import Fraction
from math import floor

U256 = 2**256


def uint(v):
    v = int(v)
    if not 0 <= v < U256:
        raise ValueError(f"not a uint256: {v}")
    return v


def spend_of(balance, max_spend):
    return min(floor(Fraction(uint(balance) * 5, 100)), uint(max_spend))


def floor_out_of(tokens, discount_bps):
    tokens, discount_bps = uint(tokens), uint(discount_bps)
    factor = Fraction(10_000 - discount_bps, 10_000)
    if factor < 0:
        return None
    return floor(tokens * factor)


def min_out_of(floor_out, burner_min_out):
    return max(uint(floor_out), uint(burner_min_out))


Q96 = 2**96
MIN_SQRT_PRICE = 4_295_128_739


def tokens_at(e, sp):
    e, sp = uint(e), uint(sp)
    a = (e * sp) // Q96
    if a >= U256:
        return None
    t = (a * sp) // Q96
    return None if t >= U256 else t


def median(a, b, c):
    return sorted([a, b, c])[1]


def burn_tokens_for(e, s0, s1, s2, s3):
    s0, s1, s2, s3 = uint(s0), uint(s1), uint(s2), uint(s3)
    t0 = tokens_at(e, s0)
    if t0 is None:
        return None
    t1 = tokens_at(e, s1)
    if t1 is None:
        return None
    tm = tokens_at(e, median(s1, s2, s3))
    if tm is None or tm * 9000 >= U256:
        return None
    fresh = min(t0, t1)
    anchor = floor(Fraction(tm * 9000, 10_000))
    return ",".join(str(x) for x in (max(fresh, anchor), fresh, anchor, min(s0, s1)))


def burn_limit(proven, live):
    l = floor(Fraction(max(uint(proven), uint(live)) * 9985, 10_000))
    return l if l > MIN_SQRT_PRICE else MIN_SQRT_PRICE + 1


def next_burn_window(now, last):
    t = max(uint(now), uint(last) + 60)
    while t % 600 >= 10:
        t = t - t % 600 + 600
    return t


FUNCTIONS = {
    "spendOf": spend_of,
    "floorOutOf": floor_out_of,
    "minOutOf": min_out_of,
    "tokensAt": tokens_at,
    "burnTokensFor": burn_tokens_for,
    "burnLimit": burn_limit,
    "nextBurnWindow": next_burn_window,
}


def main():
    request = json.load(sys.stdin)
    response = {}
    for name, cases in request.items():
        fn = FUNCTIONS[name]
        out = []
        for args in cases:
            r = fn(*args)
            out.append(None if r is None else str(r))
        response[name] = out
    json.dump(response, sys.stdout)


if __name__ == "__main__":
    main()
