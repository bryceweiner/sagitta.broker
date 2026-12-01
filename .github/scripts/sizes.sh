#!/usr/bin/env bash
# The contracts job's size check, run from contracts/: every contract that src/ deploys must fit Elysium's caps,
# the standard ones, measured with eth_call creation probes (docs/elysium-feasibility.md): 24,576 bytes of runtime
# (EIP-170) and 49,152 bytes of initcode (EIP-3860). The Market fits them as a router and four facets
# (docs/decisions.md, "The Market split"), and each facet must keep FACET_SPARE bytes of runtime under the cap, the
# margin the plan set for later fixes (E2 review). This script builds first, so a compile error still fails the job,
# then reads the size report as JSON and enforces the caps and the margin. It sizes only src/ and the libraries src/
# imports: --skip drops test/ and script/, so no harness or mock is held to a cap (foundry.toml's code_size_limit
# stays above the caps for them).
set -euo pipefail

RUNTIME_CAP=24576
INITCODE_CAP=49152
FACET_SPARE=1024
FACETS=(MarketExec MarketCommit MarketSettle MarketMisc)
SKIP=(--skip './test/**' './script/**')

# 1. The build itself must succeed: `--sizes` exits 1 on EIP-170 too, so its exit code cannot tell the two apart.
forge build "${SKIP[@]}"

# 2. The size report. Its exit code is EIP-170's verdict, which the check below repeats with the initcode cap; the
#    report must be a non-empty JSON object of {runtime_size, init_size} entries.
report=$(forge build --sizes --json "${SKIP[@]}" 2>/dev/null || true)
if ! jq -e 'type == "object" and length > 0 and all(.[]; (.runtime_size | type) == "number" and (.init_size | type) == "number")' \
  >/dev/null 2>&1 <<<"$report"; then
  echo "::error file=.github/scripts/sizes.sh::forge build --sizes --json gave no size report"
  exit 1
fi

# 3. Elysium's caps.
jq -r --argjson rt "$RUNTIME_CAP" --argjson ic "$INITCODE_CAP" '
  to_entries | sort_by(-.value.runtime_size)[] | select(.value.runtime_size > 100)
  | "\(.key): runtime \(.value.runtime_size) B (\($rt - .value.runtime_size) to spare), initcode \(.value.init_size) B (\($ic - .value.init_size) to spare)"
' <<<"$report"
over=$(jq -r --argjson rt "$RUNTIME_CAP" --argjson ic "$INITCODE_CAP" '
  to_entries[] | select(.value.runtime_size > $rt or .value.init_size > $ic)
  | "\(.key) (runtime \(.value.runtime_size) B, initcode \(.value.init_size) B)"
' <<<"$report")
if [ -n "$over" ]; then
  while IFS= read -r line; do
    echo "::error file=contracts/foundry.toml::$line exceeds Elysium's caps ($RUNTIME_CAP B runtime, $INITCODE_CAP B initcode)"
  done <<<"$over"
  exit 1
fi

# 4. The Market's facets keep FACET_SPARE bytes of runtime to spare, and each must be in the report, so a renamed or
#    missing facet cannot drop out of the check.
short=$(jq -r --argjson rt "$RUNTIME_CAP" --argjson spare "$FACET_SPARE" '
  $ARGS.positional[] as $f
  | if has($f) | not then "\($f) is missing from the size report"
    elif $rt - .[$f].runtime_size < $spare
    then "\($f) has \($rt - .[$f].runtime_size) B of runtime to spare (runtime \(.[$f].runtime_size) B)"
    else empty end
' --args "${FACETS[@]}" <<<"$report")
if [ -n "$short" ]; then
  while IFS= read -r line; do
    echo "::error file=contracts/src/core/MarketCore.sol::$line, under the $FACET_SPARE B each Market facet keeps"
  done <<<"$short"
  exit 1
fi
echo "sizes: every src/ contract fits Elysium's caps ($RUNTIME_CAP B runtime, $INITCODE_CAP B initcode), and each Market facet keeps $FACET_SPARE B of runtime to spare"
