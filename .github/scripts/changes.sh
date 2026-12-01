#!/usr/bin/env bash
# Decides which CI jobs run, from the files a pull request or a push to main changes.
#
# Prints one `<area>=true|false` line per area and appends them to $GITHUB_OUTPUT when it is set.
#   contracts   contracts/**, and packages/sdk/src/abi/** with its generator packages/sdk/scripts/gen-abis.ts
#               (the contracts job checks them against the forge build)
#                                                                -> the contracts and slither jobs
#   typescript  packages/**, services/**, app/**, docs/site/**, docs/brand/**,
#               backtest/**, scripts/**, contracts/test/{vectors,fixtures}/** (TS tests read them),
#               and the root package.json, bun.lock, bunfig.toml and tsconfig.base.json
#   app         app/**, packages/**, services/og/** and scripts/cards/** (its Pages Function and its build's
#               link-preview guard read them) and those root Bun files      -> the build job builds app/
#   docs        docs/site/**, docs/brand/** (the site publishes brand files), packages/**, services/og/** and
#               scripts/cards/** (its build draws and checks each page's card) and those root Bun files
#                                                                -> the build job builds docs/site/
#   ci          .github/**, scripts/hooks/** and infra/**        -> the ci-lint job (shellcheck covers the deploy scripts)
#   infra/** is also typescript: services/box and scripts/infra test the deploy scripts
# A change under .github/ turns every area on, so a CI change runs everything it could break.
# So does a path git prints quoted, as "...": one holding a double quote, a backslash or a control character
# (or, without core.quotePath=false, any non-ASCII character). Its area can't be read from it.
# An area whose code does not exist yet (app/, docs/site/) stays off.
#
# Usage, in CI: EVENT=<github.event_name> BASE=<sha> HEAD=<sha> bash .github/scripts/changes.sh
#   pull_request: BASE is the base sha and HEAD the head sha; the diff is BASE...HEAD (what the PR adds).
#   push:         BASE is github.event.before and HEAD is github.sha; the diff is BASE..HEAD.
#   Any other event, a zero or unknown BASE, or a diff git cannot compute turns every area on.
# Locally, from the repository root:
#   EVENT=push BASE=origin/main HEAD=HEAD bash .github/scripts/changes.sh
#   git -c core.quotePath=false diff --name-only origin/main | bash .github/scripts/changes.sh --files
# Needs bash 3.2 or later (macOS ships 3.2).
set -euo pipefail

AREAS="contracts typescript app docs ci"
ZERO=0000000000000000000000000000000000000000
ROOT_BUN="package.json bun.lock bunfig.toml tsconfig.base.json"

# Space-delimited area words, e.g. " contracts typescript ". "all" marks a CI change.
hits=" "
add() { case $hits in *" $1 "*) ;; *) hits+="$1 " ;; esac; }

is_root_bun() { case " $ROOT_BUN " in *" $1 "*) return 0 ;; esac; return 1; }

classify() {
  local f=$1
  case $f in .github/*) add all ;; esac
  case $f in contracts/* | packages/sdk/src/abi/* | packages/sdk/scripts/gen-abis.ts) add contracts ;; esac
  case $f in
    packages/* | services/* | app/* | docs/site/* | docs/brand/* | backtest/* | scripts/* | infra/* | \
      contracts/test/vectors/* | contracts/test/fixtures/*) add typescript ;;
  esac
  case $f in app/* | packages/* | services/og/* | scripts/cards/*) add app ;; esac
  case $f in docs/site/* | docs/brand/* | packages/* | services/og/* | scripts/cards/*) add docs ;; esac
  case $f in scripts/hooks/* | infra/*) add ci ;; esac
  if is_root_bun "$f"; then add typescript && add app && add docs; fi
  return 0
}

# Whether an area's code exists in this checkout.
present() {
  case $1 in
    app) [ -f app/package.json ] ;;
    docs) [ -f docs/site/package.json ] ;;
    *) return 0 ;;
  esac
}

# The changed paths, one per line, or the single word ALL when they cannot be known.
changed_files() {
  if [ "${1:-}" = "--files" ]; then
    cat
    return 0
  fi
  local base=${BASE:-} head=${HEAD:-}
  case ${EVENT:-} in
    pull_request | push) ;;
    *)
      echo "changes: event '${EVENT:-}' has no diff to filter on." >&2
      echo ALL
      return 0
      ;;
  esac
  if [ -z "$base" ] || [ "$base" = "$ZERO" ] || [ -z "$head" ] ||
    ! git cat-file -e "$base^{commit}" 2>/dev/null || ! git cat-file -e "$head^{commit}" 2>/dev/null; then
    echo "changes: cannot diff '$base'..'$head' (a new branch, a force push or a shallow clone)." >&2
    echo ALL
    return 0
  fi
  local range=("$base" "$head")
  if [ "$EVENT" = pull_request ]; then range=("$base...$head"); fi
  # --no-renames lists both sides of a rename and never reads blobs, so a blobless clone is enough.
  # core.quotePath=false prints non-ASCII paths raw; git still quotes the few paths the loop below runs everything for.
  if ! git -c core.quotePath=false diff --name-only --no-renames "${range[@]}"; then
    echo "changes: git diff failed." >&2
    echo ALL
  fi
}

files=$(changed_files "$@")
count=0
quoted=0
case $'\n'"$files"$'\n' in
  *$'\n'ALL$'\n'*)
    add all
    note="No usable diff, so every area runs."
    ;;
  *)
    while IFS= read -r f; do
      case $f in
        '') continue ;;
        \"*) quoted=$((quoted + 1)) && add all ;; # a path git quoted: see the header
        *) classify "$f" ;;
      esac
      count=$((count + 1))
    done <<<"$files"
    note="$count changed file(s)."
    if [ "$quoted" -gt 0 ]; then note+=" git quoted $quoted of them, so every area runs."; fi
    ;;
esac

summary="| area | runs |"$'\n'"|---|---|"
for area in $AREAS; do
  on=false
  case $hits in *" all "* | *" $area "*) if present "$area"; then on=true; fi ;; esac
  echo "$area=$on"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "$area=$on" >>"$GITHUB_OUTPUT"; fi
  summary+=$'\n'"| $area | $on |"
done
touched=${hits# }
touched=${touched% }
echo "changes: $note Touched: ${touched:-nothing}." >&2
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  printf '### Changed areas\n\n%s\n\n%s\n' "$note" "$summary" >>"$GITHUB_STEP_SUMMARY"
fi
