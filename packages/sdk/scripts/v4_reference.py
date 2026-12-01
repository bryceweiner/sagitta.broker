"""Independent reference for the V4 market rules the SDK mirrors (packages/sdk/src/v4.ts).

scripts/gen-v4-vectors.ts runs this with `python3 -I` (isolated: no site packages, no environment, no script directory
on sys.path) and compares the TypeScript against it before writing contracts/test/vectors/v4.json.

Input on stdin: {"meta": {...constants...}, "<function>": [[arg, ...], ...], ...}; integers arrive as decimal strings.
Output on stdout: {"<function>": [result, ...], ...}, one result per case, in order. A result is a list of decimal
strings (one per output), or null where the definition has no uint256 answer (the TypeScript must revert there).

Definitions, from docs/design/core.md §4.6 and the design's §5 (not from the TypeScript code):
  forfeitSlice(x)            = ceil(x * 2 / 100), defined while x * 200 < 2^256 (Solady's mulDivUp)
  forfeitOf(principal, fee)  = forfeitSlice(principal) + fee
  lostMint(gross, fee)       = (forfeitSlice(gross) + fee, gross - forfeitSlice(gross))
  commitValue(gross, fee, f) = gross + (0 if f else fee);  redeemValue(fee, f) = 0 if f else fee
  redeemForfeit: fs = ceil(2% of shares), uncapped (V4-21); eth = floor(fs * (pot + A) / (supply + V)), at most
                 pot - DUST; a side emptied to 0 sweeps its pot above DUST
  freezeDue(status, last, start) = status != Frozen and last != 0 and last >= start + MAX_WAIT
  afterLoss(last, start, at)  = (at, at if last == 0 or at > last + GAP else start)   (C9: a run starts at its first
                               loss's block time)
  target(c)                  = (c + 1, c + 1 + FETCH_REACH, c + 1 + PROOF_WINDOW)
"""

import json
import sys
from fractions import Fraction
from math import ceil, floor

U256 = 2**256


def uint(v):
    v = int(v)
    if not 0 <= v < U256:
        raise ValueError(f"not a uint256: {v}")
    return v


def main():
    request = json.load(sys.stdin)
    meta = request.pop("meta")
    C = {k: int(v) for k, v in meta.items()}

    def forfeit_slice(x):
        x = uint(x)
        if x * C["FORFEIT_BPS"] >= U256:
            return None
        return ceil(Fraction(x * 2, 100))

    def forfeit_of(principal, fee):
        s = forfeit_slice(principal)
        if s is None:
            return None
        t = s + uint(fee)
        return None if t >= U256 else [t]

    def lost_mint(gross, fee):
        s = forfeit_slice(gross)
        return [s + uint(fee), uint(gross) - s]

    def commit_value(gross, fee, frozen):
        return [uint(gross) + (0 if frozen == "1" else uint(fee))]

    def redeem_value(fee, frozen):
        return [0 if frozen == "1" else uint(fee)]

    def redeem_forfeit(shares, supply, pot, fee):
        shares, supply, pot, fee = uint(shares), uint(supply), uint(pot), uint(fee)
        fs = ceil(Fraction(shares * 2, 100))
        eth = floor(Fraction(fs * (pot + C["A"]), supply + C["V"]))
        eth = min(eth, pot - C["DUST"])
        after = supply - fs
        swept = pot - eth - C["DUST"] if after == 0 and pot - eth > C["DUST"] else 0
        return [fs, eth, swept, eth + fee, shares - fs, after, pot - eth - swept]

    def freeze_due(status, last, start):
        status, last, start = int(status), int(last), int(start)
        return [1 if status != 2 and last != 0 and last >= start + C["MAX_WAIT"] else 0]

    def after_loss(last, start, now):
        last, start, now = int(last), int(start), int(now)
        return [now, now if last == 0 or now > last + C["GAP"] else start]

    def target(c):
        tau = int(c) + 1
        return [tau, tau + C["FETCH_REACH"], tau + C["PROOF_WINDOW"]]

    fns = {
        "forfeitSlice": lambda x: (lambda s: None if s is None else [s])(forfeit_slice(x)),
        "forfeitOf": forfeit_of,
        "lostMint": lost_mint,
        "commitValue": commit_value,
        "redeemValue": redeem_value,
        "redeemForfeit": redeem_forfeit,
        "freezeDue": freeze_due,
        "afterLoss": after_loss,
        "target": target,
    }
    response = {}
    for name, cases in request.items():
        out = []
        for args in cases:
            r = fns[name](*args)
            out.append(None if r is None else [str(x) for x in r])
        response[name] = out
    json.dump(response, sys.stdout)


if __name__ == "__main__":
    main()
