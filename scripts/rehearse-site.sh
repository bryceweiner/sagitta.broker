#!/usr/bin/env bash
# Robinhood Chain's launch-day site, rehearsed locally end to end, with nothing deployed and nothing sent to any live
# network (docs/runbooks/mainnet.md, "Rehearse the site", an optional step before section 7).
#
# Parked on the Elysium line, not ported (docs/port-map.md): its step 1, contracts/script/rehearse-mainnet.sh, rehearsed
# chain 4663's deploy and was dropped with it in E3, and its browser suite (app/e2e/site/) visits chain 4663's hosts and
# markets, so the script stops before doing anything. services/box/scripts/rehearse-elysium.ts rehearses Elysium's
# deploy, relay, box and burn; Elysium's site is held by the mock board's and the fixture's Playwright suites, the
# local-stack run on a local Elysium testnet, check-build on every build, and launch day's checks of the closed front
# and the live site (docs/runbooks/elysium.md, section 4, steps 7 and 10). What it did on chain 4663:
#
#   1. the fork: contracts/script/rehearse-mainnet.sh up to its step 6 on an anvil fork of chain 4663 (the core through
#      CreateX with the launch setup bootstrapped and sealed in the deploy, a listing batch through the Safe and its
#      72 h, the mainnet record checked on the fork, seven
#      markets listed), with the fork left running (REHEARSAL_UNTIL=6, REHEARSAL_KEEP_FORK=1);
#   2. a temporary mainnet record, written from the fork's addresses into packages/config/src/deployments/4663.json
#      (never committed): the production app built from it (`bun run build`, which ends with check-build production), and
#      a release staged by `infra/box/deploy.sh stage <dir> <tree> production`, the steps `deploy.sh production` takes
#      (check-build again, the build as site/). The pending record is put back as soon as the release is staged, and on
#      every exit; the fork's build is removed from app/dist (a build that was there before is put back);
#   3. the box, run from that release as production runs it (`bun --smol src/main.ts`, mainnet, check-config first):
#      its three upstreams all point at the fork, the keeper is in dry run with a throwaway anvil key, the indexer reads
#      the fork; behind a local stand-in for Cloudflare's edge and the tunnel (app/e2e/site/edge.ts: TLS with a
#      self-signed certificate, the tunnel's three hosts, the edge's headers);
#   4. the checks: curl's headers for the main answers, then app/e2e/site/site.e2e.ts in Chromium on
#      https://sagitta.broker, www and api.sagitta.broker, all three resolved to the stand-in and every other name to
#      nowhere: @live with COMING_SOON off, @closed after a restart with it on, @live again after a restart with it off.
#
# usage: scripts/rehearse-site.sh        (from any directory of a checkout; about 15 to 30 minutes)
#
# What differs from the box at launch, on purpose: the upstreams are the fork; DRY_RUN; no Telegram, Healthchecks or
# R2 (check-config's WARNING lines say so); no TURNSTILE_SECRET_KEY, since the browser reaches no Cloudflare host (it
# gets the e2e suite's stand-in for Turnstile's script), so no site token, and API_EXTERNAL_LIMIT is raised to let the
# page run on the budget for callers without a key. The page's chain reads go to mainnet's public endpoints by URL, as
# the policy allows, and are answered from the fork.
#
# It never touches mainnet or the boxes: the fork is anvil on 127.0.0.1 (checked before the box starts), the box and the
# edge listen on 127.0.0.1, curl connects to 127.0.0.1 only (--connect-to), and Chromium resolves nothing but the three
# names, to 127.0.0.1. The fork reads OrbitFlare through rehearse-mainnet.sh, which takes ORBITFLARE_RH_URL and its key
# from the env file (SAGITTA_ENV_FILE, else .env at the repository root, else the main checkout's) and never prints
# them; this script reads only REOWN_PROJECT_ID from that file (the app's public project id; never printed). Run one
# fork session at a time on a machine whose rehearsals share that key.
#
# SITE_REHEARSAL_FORK_PORT (default 8557), SITE_REHEARSAL_BOX_PORT (18787), SITE_REHEARSAL_EDGE_PORT (8443),
# SITE_REHEARSAL_DIR (logs and the release; default a new directory under $TMPDIR, kept for its logs), and
# REHEARSAL_FORK_BLOCK (passed to rehearse-mainnet.sh). Refuses to run unless the mainnet record is pending and
# unmodified: it must never stand in for a real one. Ends with "site rehearsal OK".
set -euo pipefail

echo "SITE REHEARSAL PARKED: it rehearses chain 4663's site, not Elysium's (docs/port-map.md); services/box/scripts/rehearse-elysium.ts rehearses Elysium's deploy, relay, box and burn, and docs/runbooks/elysium.md checks the site on launch day"
exit 1

ROOT=$(cd "$(dirname "$0")/.." && git rev-parse --show-toplevel)
cd "$ROOT"
COMMON=$(cd "$(git rev-parse --git-common-dir)/.." && pwd)
RECORD=packages/config/src/deployments/4663.json
DRY=contracts/deployments/dry-run/mainnet
FORK_PORT=${SITE_REHEARSAL_FORK_PORT:-8557}
BOX_PORT=${SITE_REHEARSAL_BOX_PORT:-18787}
EDGE_PORT=${SITE_REHEARSAL_EDGE_PORT:-8443}
FORK=http://127.0.0.1:$FORK_PORT
BOX=http://127.0.0.1:$BOX_PORT
WORK=${SITE_REHEARSAL_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/sagitta-site-rehearsal.XXXXXX")}
mkdir -p "$WORK"
WORK=$(cd "$WORK" && pwd)
[ -z "$(ls -A "$WORK")" ] || { echo "SITE REHEARSAL FAILED: $WORK is not empty"; exit 1; }
RELEASE=$WORK/release
exec > >(tee "$WORK/rehearsal.log") 2>&1

started=$(date +%s)
step() { echo; echo "== $* ($(( $(date +%s) - started )) s)"; }
fail() { echo "SITE REHEARSAL FAILED: $*"; exit 1; }

ANVIL_PID="" BOX_PID="" EDGE_PID="" SWAPPED=0 DIST_MOVED=0 DIST_OURS=0

restore_record() {
  [ "$SWAPPED" = 1 ] || return 0
  cp "$WORK/4663.pending.json" "$RECORD"
  SWAPPED=0
  if git diff --quiet HEAD -- "$RECORD"; then echo "record: $RECORD is pending again"; else echo "WARNING: $RECORD differs from HEAD: restore it (git checkout HEAD -- $RECORD)"; fi
}
restore_dist() {
  if [ "$DIST_OURS" = 1 ]; then rm -rf app/dist; DIST_OURS=0; fi
  if [ "$DIST_MOVED" = 1 ]; then mv "$WORK/dist.before" app/dist; DIST_MOVED=0; echo "app/dist: the build that was there before is back"; fi
}
stop_pid() {
  local pid=$1
  [ -n "$pid" ] || return 0
  kill "$pid" 2>/dev/null || return 0
  for _ in $(seq 1 30); do kill -0 "$pid" 2>/dev/null || return 0; sleep 1; done
  kill -9 "$pid" 2>/dev/null || true
}
cleanup() {
  local code=$?
  set +e
  stop_pid "$BOX_PID"
  stop_pid "$EDGE_PID"
  # the fork: only the anvil rehearse-mainnet.sh left on our port
  if [ -n "$ANVIL_PID" ] && [ "$(lsof -t -i "tcp:$FORK_PORT" -s tcp:LISTEN 2>/dev/null | head -1)" = "$ANVIL_PID" ]; then stop_pid "$ANVIL_PID"; echo "the fork is stopped"; fi
  restore_record
  restore_dist
  rm -rf "$RELEASE" "$WORK/data" "$WORK/index"
  echo "logs: $WORK"
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

for tool in anvil cast forge bun jq openssl curl lsof git; do command -v "$tool" >/dev/null || fail "$tool is not installed"; done
for port in "$FORK_PORT" "$BOX_PORT" "$EDGE_PORT"; do
  if lsof -i "tcp:$port" -s tcp:LISTEN >/dev/null 2>&1; then fail "port $port is in use"; fi
done
[ "$(jq -r .status "$RECORD")" = pending ] || fail "$RECORD is not pending: this rehearsal swaps in a fork's record, and must never stand in for a real one"
git diff --quiet HEAD -- "$RECORD" || fail "$RECORD has uncommitted changes"
cp "$RECORD" "$WORK/4663.pending.json"
[ -x app/node_modules/.bin/playwright ] || fail "app/node_modules has no Playwright: run bun install first"

ENV_FILE=${SAGITTA_ENV_FILE:-}
if [ -z "$ENV_FILE" ]; then
  if [ -f "$ROOT/.env" ]; then ENV_FILE=$ROOT/.env; else ENV_FILE=$COMMON/.env; fi
fi
val() { [ -f "$ENV_FILE" ] || return 0; grep -E "^$1=" "$ENV_FILE" | tail -n 1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//" || true; }

step "1. the fork: contracts/script/rehearse-mainnet.sh to step 6 on port $FORK_PORT, left running"
(cd contracts && REHEARSAL_PORT=$FORK_PORT REHEARSAL_UNTIL=6 REHEARSAL_KEEP_FORK=1 bash script/rehearse-mainnet.sh) || fail "the mainnet rehearsal did not pass step 6"
[ -s "$DRY/anvil.pid" ] || fail "rehearse-mainnet.sh left no anvil.pid"
ANVIL_PID=$(cat "$DRY/anvil.pid")
[ "$(lsof -t -i "tcp:$FORK_PORT" -s tcp:LISTEN 2>/dev/null | head -1)" = "$ANVIL_PID" ] || fail "no anvil of ours listens on port $FORK_PORT"
# the box reads only this: a local anvil fork of chain 4663, never a live endpoint
[ "$(cast chain-id --rpc-url "$FORK")" = 4663 ] || fail "the fork is not chain 4663"
case "$(cast rpc --rpc-url "$FORK" web3_clientVersion)" in *anvil*) ;; *) fail "port $FORK_PORT is not anvil" ;; esac
# a block a second, so the indexer's confirmations (20 blocks) pass and the board moves
cast rpc --rpc-url "$FORK" evm_setIntervalMining 1 >/dev/null
MARKETS=$(jq 'length' "$DRY/4663/markets.json")
echo "fork: anvil on $FORK (chain 4663), $MARKETS markets listed, a block a second"

step "2. the temporary mainnet record (from the fork; never committed), the production build and the staged release"
jq -e '.status == "deployed"' "$DRY/4663/record.json" >/dev/null || fail "the fork's record is not deployed"
cp "$DRY/4663/record.json" "$RECORD"
SWAPPED=1
echo "record: start block $(jq .startBlock "$RECORD"), registry $(jq -r .core.registry "$RECORD") (the fork's)"
if [ -e app/dist ]; then mv app/dist "$WORK/dist.before"; DIST_MOVED=1; fi
DIST_OURS=1
# the launch build: the production API and mainnet's endpoints (no override may be set), the app's project id
(cd app && env -u SAGITTA_API -u SAGITTA_CHAIN_RPC -u SAGITTA_ALLOW_PENDING_MAINNET REOWN_PROJECT_ID="$(val REOWN_PROJECT_ID)" bun run build) >"$WORK/app-build.log" 2>&1 \
  || { tail -30 "$WORK/app-build.log"; fail "the production app build (bun run build)"; }
grep -h "check-build:" "$WORK/app-build.log"
grep -q "^check-build: dist is a clean production build" "$WORK/app-build.log" || fail "check-build production did not pass"
if grep -q 'name="sagitta:build" content="preview"' app/dist/index.html; then fail "the build is a pending-record preview"; fi
# the release as `deploy.sh production` packs it, from this working tree (the temporary record in it): a tree of the
# paths a release takes, written through a private index, then `stage`, which takes app/dist as site/ after check-build
GIT_INDEX_FILE="$WORK/index" git read-tree HEAD
GIT_INDEX_FILE="$WORK/index" git add -A -- package.json bun.lock tsconfig.base.json packages services infra/box app/public/c
TREE=$(GIT_INDEX_FILE="$WORK/index" git write-tree)
bash infra/box/deploy.sh stage "$RELEASE" "$TREE" production
[ -f "$RELEASE/site/index.html" ] && [ -f "$RELEASE/site/_headers" ] || fail "the release has no site/"
cmp -s "$RELEASE/$RECORD" "$DRY/4663/record.json" || fail "the release does not carry the fork's record"
restore_record
restore_dist
(cd "$RELEASE" && bun install --production --frozen-lockfile --omit=peer --filter @sagitta/box) >"$WORK/install.log" 2>&1 \
  || { tail -20 "$WORK/install.log"; fail "bun install in the release"; }
echo "release: $RELEASE ($(cat "$RELEASE/REVISION")), site/ $(find "$RELEASE/site" -type f | wc -l | tr -d ' ') files"

step "3. the edge stand-in on 127.0.0.1:$EDGE_PORT (self-signed TLS) and the box's environment"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 -subj "/CN=sagitta.broker" \
  -addext "subjectAltName=DNS:sagitta.broker,DNS:www.sagitta.broker,DNS:api.sagitta.broker" \
  -keyout "$WORK/edge.key" -out "$WORK/edge.crt" >/dev/null 2>&1 || fail "openssl could not make the certificate"
EDGE_PORT=$EDGE_PORT EDGE_BOX=$BOX EDGE_CERT=$WORK/edge.crt EDGE_KEY=$WORK/edge.key bun app/e2e/site/edge.ts >"$WORK/edge.log" 2>&1 &
EDGE_PID=$!
MNEMONIC="test test test test test test test test test test test junk"
# the box's environment: production's shape, every upstream the fork (OrbitFlare's slot takes a made-up key), dry run
BOX_ENV=(
  "PATH=$PATH" "HOME=$HOME" "BUN_RUNTIME_TRANSPILER_CACHE_PATH=0"
  BOX_NETWORK=mainnet BOX_HOST=127.0.0.1 "BOX_PORT=$BOX_PORT" "BOX_DATA_DIR=$WORK/data" BOX_TRUST_CLOUDFLARE=1
  "ORBITFLARE_RH_URL=$FORK/" "ORBITFLARE_RH_LICENSE_KEY=fork$(openssl rand -hex 12)" "RH_PUBLIC_RPC_URL=$FORK" "RH_PUBLICNODE_URL=$FORK"
  DRY_RUN=1 LISTINGS_DRY_RUN=1 "KEEPER_PRIVATE_KEY=$(cast wallet private-key --mnemonic "$MNEMONIC" --mnemonic-index 9)"
  API_EXTERNAL_LIMIT=100000 LOG_LEVEL=info
)
mkdir -p "$WORK/data"
(cd "$RELEASE/services/box" && env -i "${BOX_ENV[@]}" COMING_SOON=0 bun src/cli.ts check-config) | tee "$WORK/check-config.txt" || fail "check-config"
grep -q "mainnet (chain 4663)" "$WORK/check-config.txt" || fail "check-config does not name mainnet"
grep -q "upstreams    orbitflare, official, publicnode" "$WORK/check-config.txt" || fail "the box's upstreams are not the three (all the fork)"

curl_edge() { curl -sk --connect-to "::127.0.0.1:$EDGE_PORT" --max-time 30 "$@"; }
start_box() {
  local soon=$1
  (cd "$RELEASE/services/box" && exec env -i "${BOX_ENV[@]}" "COMING_SOON=$soon" bun --smol src/main.ts) >>"$WORK/box.log" 2>&1 &
  BOX_PID=$!
  for _ in $(seq 1 90); do
    kill -0 "$BOX_PID" 2>/dev/null || { tail -20 "$WORK/box.log"; fail "the box stopped"; }
    curl -sf --max-time 5 "$BOX/health" >/dev/null 2>&1 && break
    sleep 1
  done
  curl -sf --max-time 5 "$BOX/health" >/dev/null || fail "the box's /health did not answer"
  echo "box: up with COMING_SOON=$soon ($(curl -s "$BOX/health" | jq -c '{mode: (.mode // "live"), ok}'))"
}
restart_box() { stop_pid "$BOX_PID"; BOX_PID=""; echo "box: stopped"; start_box "$1"; }
wait_markets() {
  local n=0
  for _ in $(seq 1 120); do
    n=$(curl_edge https://api.sagitta.broker/api/markets 2>/dev/null | jq '(.markets // []) | length' 2>/dev/null || true)
    [[ "$n" =~ ^[0-9]+$ ]] || n=0
    if [ "$n" -ge "$MARKETS" ]; then echo "indexer: api.sagitta.broker/api/markets serves $n markets"; return 0; fi
    sleep 5
  done
  tail -30 "$WORK/box.log"
  fail "the API served $n of $MARKETS markets after 10 minutes"
}
playwright() {
  (cd app && SITE_REHEARSAL=1 SITE_EDGE_PORT=$EDGE_PORT SITE_BOX_PORT=$BOX_PORT SITE_FORK_RPC=$FORK SITE_DIR=$RELEASE/site \
    SITE_WALLET="$(cast wallet address --mnemonic "$MNEMONIC" --mnemonic-index 2)" \
    ./node_modules/.bin/playwright test -c playwright.site.config.ts --grep "$1")
}

step "4. the box from the release, COMING_SOON off (the launch), behind the edge"
start_box 0
for _ in $(seq 1 20); do curl_edge -o /dev/null https://api.sagitta.broker/health 2>/dev/null && break; sleep 0.5; done
wait_markets
MARKET=$(jq -r '.ETH' "$DRY/4663/markets.json")
echo
echo "-- curl, through the edge (headers; CSP shortened):"
for spec in "sagitta.broker/" "www.sagitta.broker/m/$MARKET" "sagitta.broker/api/markets" "sagitta.broker/.well-known/security.txt" "sagitta.broker/c/sagitta.png" "api.sagitta.broker/health" "api.sagitta.broker/no/such/path"; do
  echo "GET https://$spec"
  curl_edge -o /dev/null -D - "https://$spec" | tr -d '\r' | grep -iE '^(HTTP/|(location|content-type|content-security-policy|x-frame-options|cache-control|x-sagitta-card):)' \
    | sed -E 's/^(content-security-policy: .{70}).*/\1…/I; s/^/  /'
done
echo "GET https://sagitta.broker/m/$MARKET as Twitterbot:"
curl_edge -A "Mozilla/5.0 (compatible; Twitterbot/1.0)" "https://sagitta.broker/m/$MARKET" | grep -oE '<meta property="og:(title|url|image)" content="[^"]*"' | sed 's/^/  /'

step "5. Playwright @live (COMING_SOON off)"
playwright @live || fail "@live (COMING_SOON off)"

step "6. COMING_SOON on (a restart): Playwright @closed"
restart_box 1
playwright @closed || fail "@closed (COMING_SOON on)"

step "7. COMING_SOON off again (a restart): Playwright @live"
restart_box 0
wait_markets
playwright @live || fail "@live after COMING_SOON off again"

step "summary"
{
  echo "site rehearsal on a fork of chain 4663 ($(grep -o 'at block [0-9]*' "$DRY/rehearsal.log" | head -1)), $(date -u +%Y-%m-%dT%H:%MZ)"
  echo "release $(cat "$RELEASE/REVISION"): the production build (check-build production passed twice) as site/, the fork's record"
  echo "box: mainnet, dry run, upstreams the fork; $MARKETS markets served through https://api.sagitta.broker"
  echo "box log: $(grep -cE '^[0-9TZ:.-]+ error ' "$WORK/box.log" || true) error lines, $(grep -cE '^[0-9TZ:.-]+ warn ' "$WORK/box.log" || true) warnings ($WORK/box.log)"
  echo "@live, @closed, @live: passed"
  echo "took $(( $(date +%s) - started )) s"
} | tee "$WORK/summary.txt"
echo "site rehearsal OK"
