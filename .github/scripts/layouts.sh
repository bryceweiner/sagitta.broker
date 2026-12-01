#!/usr/bin/env bash
# The contracts job's storage-layout check, run from contracts/ (docs/decisions.md, "The Market split"). The Market's
# four facets run on one storage, each clone's, so MarketCore and every facet must lay it out alike, and so must
# test/utils/MarketMonolith.sol, the unsplit Market the differential test (test/unit/MarketSplit.t.sol) runs beside
# the split; the router, Market, must declare no storage at all. Each layout comes from
# `forge inspect <contract> storageLayout --json` and is compared as its variables in order (label, slot, offset,
# type) and every type they name (encoding, size, members, key, value, base), with what differs between contracts
# that agree taken out: the AST ids, the declaring contract, and the contract qualifier in type labels.
set -euo pipefail

SAME=(MarketCore MarketExec MarketCommit MarketSettle MarketMisc MarketMonolith)
EMPTY=(Market)

# One layout, canonical: AST ids dropped from type ids (t_struct(SideData)123_storage -> t_struct(SideData)_storage;
# an array's length, as in t_array(t_uint256)2_storage, stays) and "Contract." qualifiers from type labels.
CANON='
  def id: gsub("(?<k>t_(struct|enum|contract|userDefinedValueType)\\([^)]*\\))[0-9]+"; "\(.k)");
  def lbl: gsub("[A-Za-z_][A-Za-z0-9_]*\\.(?<n>[A-Za-z_][A-Za-z0-9_]*)"; "\(.n)");
  def var: {label, slot, offset, type: (.type | id)};
  {
    storage: [.storage[] | var],
    types: ((.types // {}) | with_entries(.key |= id | .value |= (
      {encoding, label: (.label | lbl), numberOfBytes}
      + (if .base then {base: (.base | id)} else {} end)
      + (if .key then {key: (.key | id)} else {} end)
      + (if .value then {value: (.value | id)} else {} end)
      + (if .members then {members: [.members[] | var]} else {} end)
    )))
  }'

# Sets JSON to contract $1's layout, or reports that forge gave none and returns 1.
layout() {
  if ! JSON=$(forge inspect "$1" storageLayout --json 2>/dev/null) \
    || ! jq -e 'type == "object" and (.storage | type) == "array"' >/dev/null 2>&1 <<<"$JSON"; then
    echo "::error file=.github/scripts/layouts.sh::forge inspect $1 storageLayout gave no layout (an artifact built before foundry.toml's extra_output: run forge build --force)"
    return 1
  fi
}

fail=0
ref=""
refName=""
for c in "${SAME[@]}"; do
  layout "$c" || exit 1
  canon=$(jq -cS "$CANON" <<<"$JSON")
  if [ "$(jq '.storage | length' <<<"$canon")" -eq 0 ]; then
    echo "::error file=contracts/src/core/MarketCore.sol::$c declares no storage, but the Market's state is its"
    fail=1
    continue
  fi
  if [ -z "$ref" ]; then
    ref=$canon
    refName=$c
  elif [ "$canon" != "$ref" ]; then
    echo "::error file=contracts/src/core/MarketCore.sol::$c lays out storage unlike $refName, so its facets would read each other's slots wrong"
    diff <(jq -S . <<<"$ref") <(jq -S . <<<"$canon") || true
    fail=1
  fi
done
for c in "${EMPTY[@]}"; do
  layout "$c" || exit 1
  if [ "$(jq '.storage | length' <<<"$JSON")" -ne 0 ]; then
    echo "::error file=contracts/src/core/Market.sol::$c declares storage, which would sit under every clone's"
    jq -c '.storage[] | {label, slot, offset, type}' <<<"$JSON"
    fail=1
  fi
done
[ "$fail" -eq 0 ] || exit 1
echo "layouts: ${SAME[*]} lay out storage alike ($(jq '.storage | length' <<<"$ref") variables), and ${EMPTY[*]} declares none"
