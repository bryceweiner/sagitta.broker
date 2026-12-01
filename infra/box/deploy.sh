#!/usr/bin/env bash
# Deploys Sagitta on Elysium's box processes (services/box) to the two Sagitta droplets that infra/box/harden.sh hardens.
# Run it on the Mac from an Elysium checkout, and only with the owner's go-ahead: deploying needs approval.
#
#   infra/box/deploy.sh [--dry-run] <target>                        ship the committed HEAD and restart the target's unit
#   infra/box/deploy.sh [--dry-run] env <target>                    write the target's env file on its box from .env
#   infra/box/deploy.sh [--dry-run] keys <target>                   make the target's keys on its box (once), print their addresses
#   infra/box/deploy.sh [--dry-run] rollback <target> <rev>         point the target back at an earlier release
#   infra/box/deploy.sh [--dry-run] coming-soon <on|off|status>     ely-production's COMING_SOON switch, then a restart
#   infra/box/deploy.sh stage <dir> [<tree-ish>] [<target>]         pack a release into <dir> as a deploy does (app/dist too)
#   infra/box/deploy.sh check-unit <name>                           exit 0 for a unit this line may touch, 1 for any other
#   infra/box/deploy.sh [--dry-run] listings pull [<target>] <file> <sha256>  copy a listing batch a box wrote here (the
#                                                                   ops alert names the target, the file and its sha256),
#                                                                   checked by sha256, from ely-production (the default),
#                                                                   ely-keeper (or `keeper`), ely-staging or ely-staging-keeper
#
# Targets (docs/runbooks/elysium.md; each with its own system user, /opt, /etc and /var/lib directories):
#   ely-production      sagitta-ely-box on the API box (DIGITAL_OCEAN_IP), port 8793: the API, the indexer, the keeper's standby
#   ely-staging         sagitta-ely-box-staging on the API box, port 8794: Elysium's testnet (chain 99801)
#   ely-keeper          sagitta-ely-keeper on the keeper box (KEEPER_BOX_HOST, over Tailscale), port 8795 on loopback
#   ely-signer          sagitta-ely-signer on the keeper box: the price signer's primary (its own user, key and socket)
#   ely-signer-api      sagitta-ely-signer on the API box: the standby signer
#   ely-signer-staging  sagitta-ely-signer-staging on the API box: staging's signer, which signs for ely-staging's keeper only
#                       (the standby beside ely-staging-keeper, else staging's only signer)
#   ely-staging-keeper  sagitta-ely-staging-keeper on the keeper box, port 8796 on loopback: staging's keeper box, as
#                       ely-keeper is mainnet's (its primary keeper, watchdog and sentinel), for staging's two-box checks
#   ely-signer-staging-keeper  sagitta-ely-signer-staging on the keeper box: staging's primary signer, beside it
#
# --dry-run may stand anywhere and touches neither a box nor the network: each command runs on the Mac up to the point it
# would reach a box, then prints what it would run there. Scripts are shown; anything secret on stdin (an env file) is
# shown as a byte count only. Any argument a command does not take stops the run (exit 64) before anything is done.
#
# The boxes are shared: the Solana line's units and the Robinhood Chain line's run beside these (owner, 2026-11-18: the
# boxes, their Telegram bots, Healthchecks and R2 belong to the Solana line). So every unit, service user, directory and
# env file this script names carries the sagitta-ely prefix, and it refuses to act on any other (check-unit). The tunnel
# is refused too: the public hosts move to these units at launch, with the owner (docs/runbooks/elysium.md).
#
# Settings come from the Mac's .env under this line's own names (CLAUDE.md: every variable it adds is ELYSIUM_-prefixed;
# the plain names feed the Solana line's units and RH_* names belong to the Robinhood Chain line). The box reads its
# Robinhood Chain names (KEEPER_*, TELEGRAM_*, HC_PING_*, R2_*, ...), so each target maps .env's ELYSIUM_<NAME> onto the
# box's <NAME> (ELYSIUM_TELEGRAM_BOT_TOKEN -> TELEGRAM_BOT_TOKEN, ELYSIUM_KEEPER_MIN_BALANCE_ETH ->
# KEEPER_MIN_BALANCE_ETH); the box's own ELYSIUM_ settings keep their names; the shared JUPITER_API_KEY passes as it
# is, and HELIUS_API_KEY (the paid plan) to the mainnet targets only (owner, 2026-11-15; on this line, 2026-11-30, once
# staging measured the walker's cost): staging takes ELYSIUM_STAGING_HELIUS_API_KEY as its HELIUS_API_KEY when one is
# set, else reads Solana from the public endpoints. Robinhood Chain as a memecoin origin (Pons coins: the signers prove its
# marks, the boxes' watchdogs recheck them) reads ELYSIUM_RH_RPC_URL, ELYSIUM_RH_ARCHIVE_RPC_URL and ELYSIUM_RH_RPC_API_KEY
# (a provider's key sent in a header), passed as they are to every signer and box target, staging's included, since
# staging relays real origin data. Per-box values have their own
# prefix: ELYSIUM_KEEPER_BOX_<NAME> for the keeper box's, ELYSIUM_STAGING_<NAME> for staging's (both its boxes'),
# ELYSIUM_STAGING_KEEPER_BOX_<NAME> for staging's keeper box's own checks, and the signers' checks
# ELYSIUM_SIGNER_HC_PING_SIGNER (the keeper box's), ELYSIUM_SIGNER_API_HC_PING_SIGNER (the API box's),
# ELYSIUM_STAGING_SIGNER_HC_PING_SIGNER (staging's on the API box) and ELYSIUM_STAGING_KEEPER_BOX_HC_PING_SIGNER (staging's
# on the keeper box), and their walkers' rates the same way (ELYSIUM_SIGNER_WALK_RPS as it is for the keeper box's,
# ELYSIUM_SIGNER_API_WALK_RPS, ELYSIUM_STAGING_SIGNER_WALK_RPS and ELYSIUM_STAGING_KEEPER_BOX_SIGNER_WALK_RPS onto
# ELYSIUM_SIGNER_WALK_RPS; unset, the signer's default), and how each reads the issuers' actions likewise
# (ELYSIUM_SIGNER_ISSUER_READ, _API_, _STAGING_ and _STAGING_KEEPER_BOX_ names; unset, the mint walk), with the mints
# each reads by the mint walk whatever that says (ELYSIUM_SIGNER_MINT_WALK_MINTS and its three names; unset, none). infra/box/*.env.example lists every name. Each box's nightly backups go under this line's own
# prefix, ely-box/ (the API box and staging's) or ely-keeper/ (the keeper boxes), whatever bucket .env names, so they
# never sit beside the Robinhood Chain line's box/ and keeper/ snapshots of the same boxes (ELYSIUM_R2_PREFIX,
# ELYSIUM_KEEPER_BOX_R2_PREFIX and ELYSIUM_STAGING_R2_PREFIX override them).
#
# A deploy:
#   1. packs the committed HEAD with `git archive` into a file, never the working tree and never through a pipe, and sets
#      its modes: directories 0755, files 0644, executables 0755;
#   2. rsyncs it to <base>/releases/<rev>/ (hard links against the current release);
#   3. on the box: creates the target's service user and directories on the first run (and the signer's socket group,
#      which the keeper units join), installs the pinned Bun if needed, runs `bun install --production`, makes the
#      release readable to the service user, checks the target's keys and its environment as that user (and that it
#      names the target's network), installs the unit, switches <base>/current, clears any start limit, restarts, and
#      waits for /health to report the keeper "ok" (a signer: for its unit to stay active);
#   4. keeps the newest 5 releases.
# An ely-production deploy also ships the app's production build when app/dist holds one that passes
# app/scripts/check-build.ts production (which needs the deployed mainnet record, 99901.json); before that, the landing page.
# The mainnet targets ship only a commit on origin/elysium-main (DEPLOY_UNMERGED=1 overrides); the testnet ones any.
# Keys are made on the box (openssl, root 0600) and never printed: only their addresses are. The keeper keys are
# KEEPER_PRIVATE_KEY lines (keeper.env, read by the unit); the signer's and the sentinel's are the signer's key format, one
# secp256k1 key as hex (signer.key, sentinel.key), handed to their unit as systemd credentials.
# A rollback cannot cross a migration: older code refuses a newer database and exits 78 without restarting. Restore a
# snapshot taken before the migration first (infra/box/README.md, "Restore from a backup"), or roll forward.
# SAGITTA_ENV_FILE overrides the path of .env (dry runs use a stand-in file).
set -euo pipefail

BUN_VERSION=1.4.4
# bun-linux-x64.zip's SHA-256 for BUN_VERSION, pinned here (checked against the release's SHASUMS256.txt and the zip
# itself when the version was set): the box installs only that file, whatever the release URL serves later
BUN_SHA256=bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c
KEEP_RELEASES=5
# every unit, user and path this script may touch starts with this; UNIT_RE is a unit name this line may touch (a
# regular expression kept in a variable, so bash 3.2 on macOS reads it as bash 5 does)
PREFIX=sagitta-ely
UNIT_RE='^sagitta-ely(-[a-z0-9]+)*(\.service)?$'
# the signers' sockets, each in its unit's 0750 runtime directory, whose group the box's keeper joins
SOCKET=/run/sagitta-ely-signer/signer.sock
STAGING_SOCKET=/run/sagitta-ely-signer-staging/signer.sock

usage() {
  sed -n '2,28p' "$0" | sed 's/^# \{0,1\}//' >&2
  exit 64
}

caller_pwd=$PWD
ROOT=$(git rev-parse --show-toplevel)
cd "$ROOT"
ENV_FILE=${SAGITTA_ENV_FILE:-$ROOT/.env}

# --dry-run counts wherever it stands, and is dropped before the command is parsed; every other argument must be one the
# command takes, so a mistyped flag stops the run instead of being ignored
dry=0
n=$#
for ((i = 0; i < n; i++)); do
  a=$1
  shift
  if [ "$a" = --dry-run ]; then dry=1; else set -- "$@" "$a"; fi
done

cmd=deploy
case "${1:-}" in
  env | keys | rollback | tunnel | stage | coming-soon | check-unit | listings)
    cmd=$1
    shift
    ;;
  -h | --help) usage ;;
esac
case "$cmd" in
  rollback) most=2 ;;
  stage) most=3 ;;
  listings) most=4 ;;
  *) most=1 ;;
esac
if [ $# -gt "$most" ]; then
  echo "deploy: $cmd takes at most $most argument(s); refusing: $*" >&2
  usage
fi

# Whether a unit, user or path is one this line may touch: it names the sagitta-ely prefix, and nothing else.
ely_name() {
  case "$1" in
    "$PREFIX" | "$PREFIX"-* | */"$PREFIX" | */"$PREFIX"/* | */"$PREFIX"-*) return 0 ;;
    *) return 1 ;;
  esac
}

if [ "$cmd" = check-unit ]; then
  [ -n "${1:-}" ] || usage
  if [[ "$1" =~ $UNIT_RE ]]; then
    echo "deploy: $1 is an Elysium unit: this line may touch it"
    exit 0
  fi
  echo "deploy: $1 is not an Elysium unit (sagitta-ely…): this line never touches it" >&2
  exit 1
fi

if [ "$cmd" = tunnel ]; then
  echo "deploy: the tunnel and the public hosts move to the Elysium units at launch, with the owner (docs/runbooks/elysium.md); this line never edits the boxes' tunnel. Nothing was done" >&2
  exit 1
fi

# Packs <tree-ish> into the empty directory <dir>: the root manifest and lockfile, the shared packages, the services the
# box runs, its unit files, the box's README, and REVISION. git archive writes a file and tar reads it: no pipe, so a tar
# that stops at the archive's end marker can never leave git archive writing into a closed pipe (SIGPIPE, exit 141). tar
# applies this Mac's umask and rsync -a copies modes as they are, so the modes are set here.
make_stage() {
  local dir=$1 tree=$2
  local paths=(package.json bun.lock tsconfig.base.json packages services infra/box)
  # app/public/c: the site's permanent files, which the landing page serves at /c/ too
  if git cat-file -e "$tree:app/public/c" 2>/dev/null; then paths+=(app/public/c); fi
  local archive
  archive=$(mktemp "${TMPDIR:-/tmp}/sagitta-stage.XXXXXX")
  cleanup_paths+=("$archive")
  git archive --format=tar -o "$archive" "$tree" "${paths[@]}"
  tar -x -C "$dir" -f "$archive"
  rm -f "$archive"
  # the box's README, which every unit's Documentation= names: .gitattributes export-ignores it (the public repository's
  # tree), so git archive leaves it out; it is written from the tree itself, into a file (no pipe)
  if git cat-file -e "$tree:services/box/README.md" 2>/dev/null; then git show "$tree:services/box/README.md" >"$dir/services/box/README.md"; fi
  git rev-parse --short=12 "$tree" >"$dir/REVISION"
  chmod -R u=rwX,go=rX "$dir"
}

# ely-production's release also takes the app's production build into <stage>/site, only when app/dist passes
# check-build and was built from exactly <tree-ish>; the other targets serve no site. A bare tree has no commit: only
# check-build applies to it. Exits on a build that may not ship; without app/dist the release carries the landing page.
stage_site() {
  local stage=$1 tree=$2 dist=$ROOT/app/dist built record=""
  if [ ! -f "$dist/index.html" ]; then
    # landing only while the mainnet record is pending; once it is deployed the site must ship with every release, or a
    # deploy without app/dist would take the live site down to the landing page. The record is read whole into a
    # variable: a grep -q reading from a pipe exits at its first match and could leave git show writing into a closed pipe
    if git cat-file -e "$tree:packages/config/src/deployments/99901.json" 2>/dev/null; then
      record=$(git show "$tree:packages/config/src/deployments/99901.json")
    fi
    if [ -n "$record" ] && ! grep -qE '"status": *"pending"' <<<"$record"; then
      echo "deploy: no app build (app/dist), and the mainnet record is deployed: build the site from this commit first (cd app && bun run build); nothing was shipped" >&2
      exit 1
    fi
    echo "deploy: no app build (app/dist), so this release carries only the landing page: sagitta.broker shows it whatever COMING_SOON says (a production build needs the deployed mainnet record)"
    return 0
  fi
  # the build's own stamp (app/scripts/revision.ts, the last step of bun run build) must name this exact commit, clean
  if git rev-parse --verify -q "$tree^{commit}" >/dev/null 2>&1; then
    built=$(cat "$dist/.revision" 2>/dev/null || true)
    want=$(git rev-parse "$tree^{commit}")
    if [ "$built" != "$want" ]; then
      echo "deploy: app/dist was built from ${built:-an unstamped tree}, not $want: rebuild it from this commit with a clean tree (cd app && bun run build), or remove it to ship the landing page only; nothing was shipped" >&2
      exit 1
    fi
  else
    echo "deploy: $tree is a tree, not a commit, so app/dist's stamp is not checked against one (check-build still is)" >&2
  fi
  # shellcheck disable=SC2086 # SAGITTA_CHECK_BUILD may carry its own arguments
  if ! ${SAGITTA_CHECK_BUILD:-bun app/scripts/check-build.ts} production "$dist" >&2; then
    echo "deploy: app/dist fails check-build production: nothing was shipped. Rebuild it (cd app && bun run build) once the mainnet record is deployed, or remove it to ship the landing page only" >&2
    exit 1
  fi
  mkdir "$stage/site"
  cp -R "$dist/." "$stage/site/"
  chmod -R u=rwX,go=rX "$stage/site"
  echo "deploy: ships the app build (app/dist, check-build production passed) as site/: sagitta.broker serves it while COMING_SOON is off"
}

# Whatever the run made on the Mac, removed when it ends, however it ends (each command adds its own paths).
cleanup_paths=()
ssh_dir=""
on_exit() {
  if [ -n "$ssh_dir" ]; then
    if [ -S "$ssh_dir/c" ]; then ssh -o ControlPath="$ssh_dir/c" -O exit "${host:-x}" >/dev/null 2>&1 || true; fi
    cleanup_paths+=("$ssh_dir")
  fi
  if [ "${#cleanup_paths[@]}" -gt 0 ]; then rm -rf -- "${cleanup_paths[@]}"; fi
}
trap on_exit EXIT

# The target's names. Everything below derives from these, and target_guard refuses any that is not sagitta-ely's.
set_target() {
  case "$1" in
    ely-production) unit=sagitta-ely-box svc=sagitta-ely port=8793 network="mainnet (chain 99901)" box=api kind=box group=sagitta-ely-signer ;;
    ely-staging) unit=sagitta-ely-box-staging svc=sagitta-ely-staging port=8794 network="testnet (chain 99801)" box=api kind=box group=sagitta-ely-signer-staging ;;
    ely-keeper) unit=sagitta-ely-keeper svc=sagitta-ely-keeper port=8795 network="mainnet (chain 99901)" box=keeper kind=box group=sagitta-ely-signer ;;
    ely-signer) unit=sagitta-ely-signer svc=sagitta-ely-signer port="" network="mainnet (chain 99901)" box=keeper kind=signer group=sagitta-ely-signer ;;
    ely-signer-api) unit=sagitta-ely-signer svc=sagitta-ely-signer port="" network="mainnet (chain 99901)" box=api kind=signer group=sagitta-ely-signer ;;
    ely-signer-staging) unit=sagitta-ely-signer-staging svc=sagitta-ely-signer-staging port="" network="testnet (chain 99801)" box=api kind=signer group=sagitta-ely-signer-staging ;;
    ely-staging-keeper) unit=sagitta-ely-staging-keeper svc=sagitta-ely-staging-keeper port=8796 network="testnet (chain 99801)" box=keeper kind=box group=sagitta-ely-signer-staging ;;
    ely-signer-staging-keeper) unit=sagitta-ely-signer-staging svc=sagitta-ely-signer-staging port="" network="testnet (chain 99801)" box=keeper kind=signer group=sagitta-ely-signer-staging ;;
    *)
      echo "deploy: unknown target ${1:-(none)}: ely-production, ely-staging, ely-keeper, ely-signer, ely-signer-api, ely-signer-staging, ely-staging-keeper or ely-signer-staging-keeper" >&2
      exit 64
      ;;
  esac
  target=$1
  base=/opt/$svc
  etc=/etc/$svc
  statedir=/var/lib/$svc
  if [ "$kind" = signer ]; then envfile=$etc/signer.env keyfile=$etc/signer.key; else envfile=$etc/box.env keyfile=$etc/keeper.env; fi
}

target_guard() {
  local x
  for x in "$unit" "$svc" "$base" "$etc" "$statedir" "$envfile" "$keyfile" "$group"; do
    if ! ely_name "$x"; then
      echo "deploy: $x is not a sagitta-ely name: this line touches only its own units; nothing was done" >&2
      exit 1
    fi
  done
  [[ "$unit" =~ $UNIT_RE ]] || {
    echo "deploy: refusing unit $unit: not an Elysium unit (sagitta-ely…)" >&2
    exit 1
  }
}

if [ "$cmd" = stage ]; then
  out=${1:-}
  [ -n "$out" ] || usage
  stage_target=${3:-ely-production}
  set_target "$stage_target"
  case "$out" in
    /*) ;;
    *) out="$caller_pwd/$out" ;;
  esac
  mkdir -p "$out"
  [ -z "$(ls -A "$out")" ] || {
    echo "deploy: $out is not empty" >&2
    exit 1
  }
  make_stage "$out" "${2:-HEAD}"
  if [ "$stage_target" = ely-production ]; then stage_site "$out" "${2:-HEAD}"; fi
  echo "deploy: staged $(cat "$out/REVISION") ($stage_target) in $out"
  exit 0
fi

if [ "$cmd" = coming-soon ]; then
  # ely-production's switch only: staging's site is on Pages, and the keeper box and the signers serve nothing
  case "${1:-}" in on | off | status) ;; *) usage ;; esac
  set_target ely-production
elif [ "$cmd" = listings ]; then
  [ "${1:-}" = pull ] || usage
  # the box whose state directory holds the file, as the alert names it: the API box's listings write the listing
  # batches, the primary keeper's stock watch the delistings (the keeper box's, or a lone API box's), and staging's
  # targets the same on the testnet; ely-production when none is named
  case "${2:-}" in
    keeper) set_target ely-keeper ;;
    ely-production | ely-keeper | ely-staging | ely-staging-keeper) set_target "$2" ;;
    *) set_target ely-production ;;
  esac
else
  set_target "${1:-}"
fi
target_guard

env_value() {
  [ -f "$ENV_FILE" ] || return 0
  grep -E "^$1=" "$ENV_FILE" | tail -n 1 | cut -d= -f2- | sed -e "s/^[\"']//" -e "s/[\"']\$//" || true
}

if [ "$box" = keeper ]; then
  # the keeper box has no public SSH: its tailnet name or address
  ip=${KEEPER_BOX_HOST:-$(env_value KEEPER_BOX_HOST)}
  hostvar=KEEPER_BOX_HOST
else
  ip=${BOX_IP:-$(env_value DIGITAL_OCEAN_IP)}
  hostvar=DIGITAL_OCEAN_IP
fi
if [ -z "$ip" ]; then
  [ "$dry" = 1 ] || {
    echo "deploy: $hostvar is not set in .env" >&2
    exit 1
  }
  ip=box.invalid
fi
key=${BOX_SSH_KEY:-$HOME/.ssh/sagitta_deploy}
host="deploy@$ip"
# the host key is pinned in known_hosts, so an unknown key stops the deploy
ssh_opts=(-i "$key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=15)

# One SSH connection for the whole run: the first call opens it and every later one (rsync too) rides it. Its socket sits
# in a directory only this user can enter, under /tmp because a socket's path must stay short on macOS; it closes on
# exit, and after 60 idle seconds if the run is killed hard.
if [ "$dry" != 1 ]; then
  ssh_dir=$(mktemp -d /tmp/sagitta-ssh.XXXXXX)
  ssh_opts+=(-o ControlMaster=auto -o ControlPath="$ssh_dir/c" -o ControlPersist=60)
fi

# remote <command>: runs it on the box, with no stdin.
# remote_show <command>: the same, with a script or a config on stdin; a dry run prints it.
# remote_hide <command>: the same, with something secret on stdin; a dry run prints only its size.
remote() {
  if [ "$dry" = 1 ]; then
    echo "-- on the box: $*"
    return 0
  fi
  # shellcheck disable=SC2029 # the remote command is built here on purpose; callers quote what the box expands
  ssh "${ssh_opts[@]}" "$host" "$@" </dev/null
}
remote_show() {
  if [ "$dry" = 1 ]; then
    echo "-- on the box: $*, with this on stdin:"
    sed 's/^/   | /'
    return 0
  fi
  # shellcheck disable=SC2029 # the remote command is built here on purpose; callers quote what the box expands
  ssh "${ssh_opts[@]}" "$host" "$@"
}
remote_hide() {
  if [ "$dry" = 1 ]; then
    echo "-- on the box: $*, with $(wc -c | tr -d ' ') bytes on stdin (not shown)"
    return 0
  fi
  # shellcheck disable=SC2029 # the remote command is built here on purpose; callers quote what the box expands
  ssh "${ssh_opts[@]}" "$host" "$@"
}

# waits for the unit's /health on the box to answer with the keeper "ok" (its lanes have run a round and none is
# failing), printing it; a keeper still "starting" after 90 s, "stale" or "off", or no answer at all, fails the deploy
# with the recent logs. With COMING_SOON on and nothing behind it yet (the record pending), the closed front reports its
# mode and no checks, which passes. A signer serves no HTTP: its unit must stay active. health_check coming-soon or live
# also requires that mode.
health_check() {
  local want=${1:-any}
  if [ "$kind" = signer ]; then
    remote_show "bash -s" <<SIGNER
set -euo pipefail
for _ in \$(seq 1 30); do
  if systemctl is-active --quiet $unit; then
    pid=\$(systemctl show -p MainPID --value $unit)
    sleep 5
    if [ "\$pid" != 0 ] && systemctl is-active --quiet $unit && [ "\$(systemctl show -p MainPID --value $unit)" = "\$pid" ]; then
      echo "$unit is active (pid \$pid, steady for 5 s)"
      exit 0
    fi
  fi
  sleep 1
done
echo "health check failed: $unit is not active; the last log lines:" >&2
sudo journalctl -u $unit -n 30 --no-pager >&2
exit 1
SIGNER
    return
  fi
  remote_show "bash -s" <<HEALTH
set -euo pipefail
keeper=""
mode=""
body=""
for _ in \$(seq 1 90); do
  if body=\$(curl -fsS http://127.0.0.1:$port/health 2>/dev/null); then
    mode=live
    case "\$body" in *'"mode":"coming_soon"'*) mode=coming_soon ;; esac
    checks=\$(grep -o '"checks":{[^}]*}' <<<"\$body" || true)
    keeper=\$(grep -o '"keeper":"[a-z]*"' <<<"\$checks" | cut -d'"' -f4 || true)
    # the closed front alone reports no checks: there is no keeper to wait for
    if [ "\$mode" = coming_soon ] && [ -z "\$keeper" ]; then break; fi
    case "\$keeper" in ok | stale | off) break ;; esac
  fi
  sleep 1
done
if [ -z "\$body" ]; then
  echo "health check failed: no answer on port $port; the last log lines:" >&2
  sudo journalctl -u $unit -n 30 --no-pager >&2
  exit 1
fi
printf '%s\n' "\$body"
if [ "\$mode" = coming_soon ] && [ "$want" = live ]; then
  echo "health check failed: the box still runs with COMING_SOON on; the last log lines:" >&2
  sudo journalctl -u $unit -n 30 --no-pager >&2
  exit 1
fi
if [ "\$mode" != coming_soon ] && [ "$want" = coming-soon ]; then
  echo "health check failed: COMING_SOON is not on (the live box answered); the last log lines:" >&2
  sudo journalctl -u $unit -n 30 --no-pager >&2
  exit 1
fi
if [ "\$mode" = coming_soon ] && [ -z "\$keeper" ]; then
  echo "COMING_SOON is on, the closed front alone (the mainnet record is not deployed yet): sagitta.broker and www show the landing page, every other request answers 401 Unauthorized; no keeper runs, so none is waited for"
  exit 0
fi
if [ "\$keeper" != ok ]; then
  echo "health check failed: the keeper is \${keeper:-unknown}, not ok; the last log lines:" >&2
  sudo journalctl -u $unit -n 30 --no-pager >&2
  exit 1
fi
if [ "\$mode" = coming_soon ]; then
  echo "COMING_SOON is on: sagitta.broker and www show the landing page, every other request answers 401 Unauthorized; behind it the box runs as usual (the keeper is ok)"
fi
HEALTH
}

# The keys, for a remote script run as deploy in a release's services/box (where viem resolves). genkey <file> <VARIABLE>
# writes a fresh key with openssl into a root-only file when there is none, as a VARIABLE=0x… line (the keepers', which
# their unit reads as an EnvironmentFile); genhex <file> writes one in the signer's key format, a line of 0x and 64 hex
# digits (the signer's and the sentinel's, systemd credentials: services/box/src/signer/key.ts). keyaddress <file> <user>
# prints the address, derived as the target's service user from the key on stdin, never from a command line. No key is
# ever printed. keysrelease <base> prints the release `keys` derives addresses in: the current one, else the newest
# release with its dependencies installed. A first deploy installs its release (and creates the service user) before it
# checks the env file and the keys, then stops at whichever is missing without switching `current`: `keys` takes that
# release, so the first deploy and `keys` never each wait for the other.
KEY_FUNCTIONS=$(
  cat <<'FUNCTIONS'
keysrelease() {
  local base=$1 r
  if [ -d "$base/current/services/box/node_modules/viem" ]; then
    echo "$base/current"
    return 0
  fi
  for r in $(ls -1td "$base"/releases/*/ 2>/dev/null); do
    if [ -d "${r}services/box/node_modules/viem" ]; then
      echo "${r%/}"
      return 0
    fi
  done
  return 1
}
genkey() {
  local f=$1 var=$2
  if ! sudo test -e "$f"; then
    sudo sh -c "umask 077 && { printf '%s=0x' $var; openssl rand -hex 32; } > $f.next && chown root:root $f.next && chmod 0600 $f.next && mv $f.next $f"
    echo "generated $f ($var), root 0600"
  fi
  [ "$(sudo stat -c '%a %U' "$f")" = "600 root" ] || { echo "$f must be owned by root with mode 0600" >&2; exit 1; }
}
genhex() {
  local f=$1
  if ! sudo test -e "$f"; then
    sudo sh -c "umask 077 && { printf '0x'; openssl rand -hex 32; } > $f.next && chown root:root $f.next && chmod 0600 $f.next && mv $f.next $f"
    echo "generated $f (one secp256k1 key as hex), root 0600"
  fi
  [ "$(sudo stat -c '%a %U' "$f")" = "600 root" ] || { echo "$f must be owned by root with mode 0600" >&2; exit 1; }
}
keyaddress() {
  sudo cat "$1" | sudo -u "$2" env BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 /usr/local/bin/bun -e '
    const line = (await Bun.stdin.text()).trim();
    const m = /^(?:[A-Z_]+=)?(0x)?([0-9a-fA-F]{64})$/.exec(line);
    if (!m) { console.error("malformed key file"); process.exit(1); }
    const { privateKeyToAddress } = await import("viem/accounts");
    console.log(privateKeyToAddress(`0x${m[2]}`));'
}
FUNCTIONS
)

# Each target's keys, as a remote snippet (after KEY_FUNCTIONS): the keepers' KEEPER_PRIVATE_KEY lines, the keeper box's
# sentinel key, a signer's key. Each prints the address and what to do with it.
keys_snippet() {
  case "$target" in
    ely-production) printf '%s\n' "genkey $keyfile KEEPER_PRIVATE_KEY" "echo \"API box keeper: \$(keyaddress $keyfile $svc)   (ELYSIUM_KEEPER_ADDRESS in .env; the keeper box's peer and the standby signer's poster; fund it: docs/owner-checklist.md)\"" ;;
    ely-staging) printf '%s\n' "genkey $keyfile KEEPER_PRIVATE_KEY" "echo \"staging keeper: \$(keyaddress $keyfile $svc)   (ELYSIUM_STAGING_KEEPER_ADDRESS in .env: the poster of staging's signer on the API box, and the staging keeper box's peer; fund it with testnet HYPE)\"" ;;
    ely-staging-keeper) printf '%s\n' "genkey $keyfile KEEPER_PRIVATE_KEY" "genhex $etc/sentinel.key" "echo \"staging keeper box keeper: \$(keyaddress $keyfile $svc)   (ELYSIUM_STAGING_KEEPER_BOX_ADDRESS in .env: the primary staging signer's poster, and ely-staging's peer; fund it with testnet HYPE)\"" "echo \"staging sentinel: \$(keyaddress $etc/sentinel.key $svc)   (ELYSIUM_STAGING_SENTINEL, StagingDeploy's sentinel; fund a small testnet float)\"" ;;
    ely-keeper) printf '%s\n' "genkey $keyfile KEEPER_PRIVATE_KEY" "genhex $etc/sentinel.key" "echo \"keeper box keeper: \$(keyaddress $keyfile $svc)   (ELYSIUM_KEEPER_BOX_ADDRESS in .env; the primary signer's poster; fund it)\"" "echo \"sentinel: \$(keyaddress $etc/sentinel.key $svc)   (the deploy's ELYSIUM_SENTINEL; it pays its own fires: fund a small float)\"" ;;
    *) printf '%s\n' "genhex $keyfile" "echo \"$target: \$(keyaddress $keyfile $svc)   (a signer of the deploy's ELYSIUM_SIGNERS, or a timelock addSigner)\"" ;;
  esac
}

# listings pull: the batch file a box's automatic listings wrote (root-readable only through sudo: the state directory
# is the service user's), copied here and kept only when its sha256 is the one the ops alert gave
if [ "$cmd" = listings ]; then
  case "${2:-}" in keeper | ely-production | ely-keeper | ely-staging | ely-staging-keeper) shift ;; esac
  name=${2:-} want=${3:-}
  [[ "$name" =~ ^[A-Za-z0-9._-]+\.safe\.json$ ]] || {
    echo "deploy: listings pull takes the batch's file name from the alert (<stamp>-<stems>.safe.json)" >&2
    exit 64
  }
  [[ "$want" =~ ^[0-9a-f]{64}$ ]] || {
    echo "deploy: listings pull needs the sha256 the alert gave" >&2
    exit 64
  }
  out="$caller_pwd/$name"
  [ ! -e "$out" ] || {
    echo "deploy: $out exists; move it away first" >&2
    exit 1
  }
  if [ "$dry" = 1 ]; then
    echo "-- on the box: sudo cat $statedir/listings/$name > $out, kept only if its sha256 is $want"
    exit 0
  fi
  # shellcheck disable=SC2029 # the file name is checked above
  if ! ssh "${ssh_opts[@]}" "$host" "sudo cat $statedir/listings/$name" </dev/null >"$out.part"; then
    rm -f "$out.part"
    echo "deploy: could not read $name on the box: nothing saved" >&2
    exit 1
  fi
  got=$(shasum -a 256 "$out.part" | cut -d' ' -f1)
  if [ "$got" != "$want" ]; then
    rm -f "$out.part"
    echo "deploy: the file's sha256 is $got, not $want: nothing saved" >&2
    exit 1
  fi
  mv "$out.part" "$out"
  # the chain the target's network names (staging's are the testnet's), in a shell that loaded the names safe.ts reads
  chain_id=99901 loader="docs/runbooks/elysium.md's \"The Mac's shell\" block"
  case "$network" in testnet*) chain_id=99801 loader=". ../scripts/staging/env.sh" ;; esac
  echo "deploy: saved $out (sha256 $want); sign it with: cd contracts && bun ../scripts/staging/safe.ts batch --chain $chain_id --file $out (in a shell that loaded $loader)"
  exit 0
fi

if [ "$cmd" = env ]; then
  [ -f "$ENV_FILE" ] || {
    echo "deploy: no .env at the repo root" >&2
    exit 1
  }
  # The box's own names a target takes from .env's ELYSIUM_<NAME> (the Robinhood Chain code's names, which the box
  # reads): only what each target reads. Deploy-time settings (BOX_*) are set here; keys the box must not hold (the
  # Cloudflare API token, deployer and owner keys) stay on the Mac; no private key is ever sent (keys makes them on the
  # box). No HC_PING_PROVER yet: its only pinger is the v4-market prover, which runs on Elysium since memecoins M4 (Montra
  # coins' V4 markets); carrying its checks again is deferred (docs/decisions.md, "Deferred at M4"), so a mainnet box's
  # start alert names the gap and the prover's own alarm pages through Telegram meanwhile.
  box_names='LOG_LEVEL|COMING_SOON|INDEXER_CHUNK_BLOCKS|SITE_HOSTS|TURNSTILE_SECRET_KEY|API_SITE_LIMIT|API_SITE_IP_LIMIT|API_SESSION_LIMIT|API_SESSION_GLOBAL_LIMIT|API_CARD_MISS_LIMIT|API_KEY_LIMIT|API_EXTERNAL_LIMIT|API_LIMIT_WINDOW_MS|API_KEY_ISSUE_IP_LIMIT|API_KEY_ISSUE_ADDRESS_LIMIT|KEEPER_ENABLED|KEEPER_LOOP_MS|KEEPER_SEND_MS|KEEPER_STUCK_MS|KEEPER_ADDRESS|KEEPER_MIN_BALANCE_ETH|KEEPER_REQUIRE_PROFIT|KEEPER_PROFIT_MARGIN_BPS|KEEPER_ROUND_GAS_CAP|KEEPER_MAX_TICKETS|KEEPER_MAX_SENDS|KEEPER_MIN_CLAIM_ETH|KEEPER_MIN_COLLECT_ETH|KEEPER_FEED_MIN_TICKET_ETH|KEEPER_WAIVER_BUDGET_ETH|KEEPER_MARKETS_FROM_BLOCK|STANDBY_PROVE_DELAY_MS|STANDBY_EXEC_DELAY_MS|STANDBY_BURN_DELAY_MS|BURN_ENABLED|BURN_MIN_ETH|PROVER_MAX_FEE_GWEI|PROVER_NET_SPEND_CAP_ETH|PROVER_LIFT_MULTIPLE|PROVER_LIFT_MAX_GWEI|BURN_GRID_SPEND_CAP_ETH|KEEPER_MAX_FEE_GWEI|DRY_RUN|LISTINGS_ENABLED|LISTINGS_DRY_RUN|LISTINGS_POLL_HOURS|LISTINGS_MAX_PER_BATCH|LISTINGS_MAX_OPEN|LISTINGS_MAX_MARKETS_PER_ROUND|LISTINGS_EXPIRE_DAYS|LISTINGS_RECHECK_MINUTES|WATCH_TIMELOCK|WATCH_SAFE|WATCH_REGISTRY|WATCH_BURNVAULT|WATCH_FROM_BLOCK|TELEGRAM_BOT_TOKEN|TELEGRAM_OPS_CHAT_ID|TELEGRAM_FEED_CHAT_ID|HC_PING_KEEPER|HC_PING_INDEXER|HC_PING_BACKUP|HC_PING_LISTINGS|CLOUDFLARE_ACCOUNT_ID|R2_ACCESS_KEY_ID|R2_SECRET_ACCESS_KEY|R2_BUCKET|R2_PREFIX|BACKUP_AT_UTC|BACKUP_MIN_FREE_MB|BACKUP_PUBLIC_KEY'
  # the keeper box: the keeper's settings, its backups, its treasury sweep and the API box's top-up (the keeper box alone
  # sweeps); no API, site, listings or governance names (it runs none of them), no KEEPER_ADDRESS (its own key names it)
  keeper_names='LOG_LEVEL|KEEPER_ENABLED|KEEPER_LOOP_MS|KEEPER_SEND_MS|KEEPER_STUCK_MS|KEEPER_MIN_BALANCE_ETH|KEEPER_REQUIRE_PROFIT|KEEPER_PROFIT_MARGIN_BPS|KEEPER_ROUND_GAS_CAP|KEEPER_MAX_TICKETS|KEEPER_MAX_SENDS|KEEPER_MIN_CLAIM_ETH|KEEPER_MIN_COLLECT_ETH|KEEPER_FEED_MIN_TICKET_ETH|KEEPER_WAIVER_BUDGET_ETH|KEEPER_MARKETS_FROM_BLOCK|BURN_ENABLED|BURN_MIN_ETH|PROVER_MAX_FEE_GWEI|PROVER_NET_SPEND_CAP_ETH|PROVER_LIFT_MULTIPLE|PROVER_LIFT_MAX_GWEI|BURN_GRID_SPEND_CAP_ETH|KEEPER_MAX_FEE_GWEI|DRY_RUN|TELEGRAM_BOT_TOKEN|TELEGRAM_OPS_CHAT_ID|TREASURY_SAFE|KEEPER_SWEEP_ENABLED|KEEPER_SWEEP_FLOAT_ETH|KEEPER_SWEEP_MIN_ETH|KEEPER_TOPUP_LOW_ETH|KEEPER_TOPUP_TARGET_ETH|CLOUDFLARE_ACCOUNT_ID|BACKUP_AT_UTC|BACKUP_MIN_FREE_MB|BACKUP_PUBLIC_KEY'
  # the keeper box's own values (its bucket key and checks), from ELYSIUM_KEEPER_BOX_<NAME>
  keeper_own='R2_ACCESS_KEY_ID|R2_SECRET_ACCESS_KEY|R2_BUCKET|R2_PREFIX|HC_PING_KEEPER|HC_PING_BACKUP'
  # staging (testnet): the operations values only, every one from ELYSIUM_STAGING_<NAME>, so mainnet's bot, bucket key,
  # checks and keeper economics never reach the internet-facing staging API
  staging_names='LOG_LEVEL|INDEXER_CHUNK_BLOCKS|SITE_HOSTS|TURNSTILE_SECRET_KEY|API_SITE_LIMIT|API_SITE_IP_LIMIT|API_SESSION_LIMIT|API_SESSION_GLOBAL_LIMIT|API_CARD_MISS_LIMIT|API_KEY_LIMIT|API_EXTERNAL_LIMIT|API_LIMIT_WINDOW_MS|API_KEY_ISSUE_IP_LIMIT|API_KEY_ISSUE_ADDRESS_LIMIT|KEEPER_LOOP_MS|KEEPER_SEND_MS|KEEPER_STUCK_MS|KEEPER_MIN_BALANCE_ETH|LISTINGS_ENABLED|LISTINGS_DRY_RUN|TELEGRAM_BOT_TOKEN|TELEGRAM_OPS_CHAT_ID|HC_PING_KEEPER|HC_PING_INDEXER|HC_PING_BACKUP|HC_PING_LISTINGS|CLOUDFLARE_ACCOUNT_ID|R2_ACCESS_KEY_ID|R2_SECRET_ACCESS_KEY|R2_BUCKET|R2_PREFIX|BACKUP_AT_UTC|BACKUP_MIN_FREE_MB|BACKUP_PUBLIC_KEY'
  # staging's keeper box (testnet): staging's operations values, from ELYSIUM_STAGING_<NAME> as the API box's staging takes
  # them, without the API's, the site's or the listings' (it runs none of them); its own checks from
  # ELYSIUM_STAGING_KEEPER_BOX_<NAME>
  staging_keeper_names='LOG_LEVEL|KEEPER_LOOP_MS|KEEPER_SEND_MS|KEEPER_STUCK_MS|KEEPER_MIN_BALANCE_ETH|TELEGRAM_BOT_TOKEN|TELEGRAM_OPS_CHAT_ID|CLOUDFLARE_ACCOUNT_ID|R2_ACCESS_KEY_ID|R2_SECRET_ACCESS_KEY|R2_BUCKET|BACKUP_AT_UTC|BACKUP_MIN_FREE_MB|BACKUP_PUBLIC_KEY'
  staging_keeper_own='HC_PING_KEEPER|HC_PING_BACKUP'
  # the signers: their log level and the ops chat
  signer_names='LOG_LEVEL|TELEGRAM_BOT_TOKEN|TELEGRAM_OPS_CHAT_ID'
  # Robinhood Chain as a memecoin origin: the signers prove Pons marks on it, the boxes' watchdogs recheck them; the same
  # names on mainnet (in own and signer_own below) and staging (staging relays real origin data)
  rh_origin='ELYSIUM_RH_RPC_URL|ELYSIUM_RH_ARCHIVE_RPC_URL|ELYSIUM_RH_RPC_API_KEY'
  # the box's own ELYSIUM_ settings, under their own names: the relay's tip and deployment (core.json's, before the record
  # is deployed), the watchdog's brake and the origins' endpoints
  own='ELYSIUM_LAST_CHANCE_TIP_GWEI|ELYSIUM_SIGNER_SET|ELYSIUM_REGISTRY|ELYSIUM_FROM_BLOCK|ELYSIUM_WATCHDOG_PAUSE|ELYSIUM_SOLANA_RPC_URL|ELYSIUM_RH_RPC_URL|ELYSIUM_RH_ARCHIVE_RPC_URL|ELYSIUM_RH_RPC_API_KEY'
  signer_own='ELYSIUM_SIGNER_SET|ELYSIUM_REGISTRY|ELYSIUM_FROM_BLOCK|ELYSIUM_SOLANA_RPC_URL|ELYSIUM_RH_RPC_URL|ELYSIUM_RH_ARCHIVE_RPC_URL|ELYSIUM_RH_RPC_API_KEY'
  # the shared keys: one Jupiter key and one Helius key for the Solana reads of every line (plan, "Shared quotas"); the
  # Helius key, the paid plan, goes to the mainnet targets only, and staging gets ELYSIUM_STAGING_HELIUS_API_KEY if set
  shared='JUPITER_API_KEY|HELIUS_API_KEY'
  staging_shared='JUPITER_API_KEY'
  # mapped <prefix> <names>: each of .env's <prefix><NAME> lines as <NAME>=<value> (the last of each wins on the box)
  mapped() { grep -E "^$1($2)=" "$ENV_FILE" | sed "s/^$1//" || true; }
  # as_is <names>: .env's lines under those names, as they are
  as_is() { grep -E "^($1)=" "$ENV_FILE" || true; }
  # renamed <from> <to>: .env's <from> line as <to>=<value>
  renamed() { grep -E "^$1=" "$ENV_FILE" | sed "s/^$1=/$2=/" || true; }
  api_keeper=$(env_value ELYSIUM_KEEPER_ADDRESS)
  keeper_box_keeper=$(env_value ELYSIUM_KEEPER_BOX_ADDRESS)
  staging_keeper=$(env_value ELYSIUM_STAGING_KEEPER_ADDRESS)
  staging_keeper_box_keeper=$(env_value ELYSIUM_STAGING_KEEPER_BOX_ADDRESS)
  # a signer posts only for its own box's keeper (ELYSIUM_SIGNER_POSTERS): without it, it would sign for whoever reaches
  # its socket, so it refuses to start, and this refuses to write its file
  case "$target" in
    ely-signer-staging-keeper) [ -n "$staging_keeper_box_keeper" ] || {
      echo "deploy: ELYSIUM_STAGING_KEEPER_BOX_ADDRESS is not set: staging's signer on the keeper box posts only for staging's keeper box keeper (deploy.sh ely-staging-keeper prints it)" >&2
      exit 1
    } ;;
    ely-staging-keeper) [ -n "$staging_keeper" ] || {
      echo "deploy: ELYSIUM_STAGING_KEEPER_ADDRESS is not set: staging's keeper box's watchdog takes the API box staging's keeper for the relay's other poster (KEEPER_PEER_ADDRESS)" >&2
      exit 1
    } ;;
    ely-signer) [ -n "$keeper_box_keeper" ] || {
      echo "deploy: ELYSIUM_KEEPER_BOX_ADDRESS is not set: the keeper box's signer posts only for that keeper (deploy.sh keys ely-keeper prints it)" >&2
      exit 1
    } ;;
    ely-signer-api) [ -n "$api_keeper" ] || {
      echo "deploy: ELYSIUM_KEEPER_ADDRESS is not set: the API box's signer posts only for that keeper (deploy.sh keys ely-production prints it)" >&2
      exit 1
    } ;;
    ely-signer-staging) [ -n "$staging_keeper" ] || {
      echo "deploy: ELYSIUM_STAGING_KEEPER_ADDRESS is not set: staging's signer posts only for staging's keeper (deploy.sh keys ely-staging prints it)" >&2
      exit 1
    } ;;
    ely-keeper) [ -n "$api_keeper" ] || {
      echo "deploy: ELYSIUM_KEEPER_ADDRESS is not set: the keeper box's watchdog takes the API box's keeper for the relay's other poster (KEEPER_PEER_ADDRESS)" >&2
      exit 1
    } ;;
  esac
  # Each mainnet box reads Elysium first through a provider endpoint, Kinetiq's public one behind it (owner checklist,
  # Elysium item 7): the API box through ELYSIUM_RPC_URL; the keeper box and its signer through their own key,
  # ELYSIUM_KEEPER_BOX_RPC_URL, else the API box's, which the two boxes then share. Never the public endpoint alone
  # while a key is in .env; said when the boxes share one, or when neither has one.
  api_rpc=$(env_value ELYSIUM_RPC_URL)
  keeper_rpc=$(env_value ELYSIUM_KEEPER_BOX_RPC_URL)
  case "$target" in
    ely-keeper | ely-signer)
      if [ -n "$keeper_rpc" ]; then
        :
      elif [ -n "$api_rpc" ]; then
        echo "deploy: no ELYSIUM_KEEPER_BOX_RPC_URL: the keeper box reads Elysium through ELYSIUM_RPC_URL, the API box's provider key, so the two boxes share its limits" >&2
      else
        echo "deploy: no Elysium provider key (ELYSIUM_KEEPER_BOX_RPC_URL or ELYSIUM_RPC_URL): the keeper box reads Elysium from Kinetiq's public endpoint alone, which is not meant for production traffic" >&2
      fi
      ;;
    ely-production | ely-signer-api)
      [ -n "$api_rpc" ] || echo "deploy: no ELYSIUM_RPC_URL: the API box reads Elysium from Kinetiq's public endpoint alone, which is not meant for production traffic" >&2
      ;;
  esac
  # the keeper box's (and its signer's) ELYSIUM_RPC_URL line: its own key, else the API box's
  keeper_rpc_line() { if [ -n "$keeper_rpc" ]; then renamed ELYSIUM_KEEPER_BOX_RPC_URL ELYSIUM_RPC_URL; else as_is ELYSIUM_RPC_URL; fi; }
  staging_dry_run=$(env_value ELYSIUM_STAGING_DRY_RUN)
  case "${staging_dry_run:-1}" in
    0 | 1) ;;
    *)
      echo "deploy: ELYSIUM_STAGING_DRY_RUN must be 0 or 1" >&2
      exit 1
      ;;
  esac
  lines() {
    case "$target" in
      ely-production)
        # this line's own backup prefix (a .env ELYSIUM_R2_PREFIX, later, wins): never the Robinhood Chain box's box/
        printf 'R2_PREFIX=ely-box/\n'
        mapped ELYSIUM_ "$box_names"
        as_is "ELYSIUM_RPC_URL|$own|$shared"
        printf '%s\n' BOX_NETWORK=mainnet BOX_PORT=8793 "ELYSIUM_SIGNER_SOCKET=$SOCKET"
        # with a keeper box this box is always its standby, the keeper box's keeper its peer, whatever .env says
        if [ -n "$keeper_box_keeper" ]; then printf '%s\n' KEEPER_ROLE=standby "KEEPER_PEER_ADDRESS=$keeper_box_keeper"; else printf 'KEEPER_ROLE=primary\n'; fi
        ;;
      ely-keeper)
        mapped ELYSIUM_ "$keeper_names"
        printf 'R2_PREFIX=ely-keeper/\n'
        mapped ELYSIUM_KEEPER_BOX_ "$keeper_own"
        keeper_rpc_line
        as_is "$own|$shared"
        printf '%s\n' "KEEPER_PEER_ADDRESS=$api_keeper" BOX_NETWORK=mainnet BOX_ROLE=keeper KEEPER_ROLE=primary BOX_TRUST_CLOUDFLARE=0 BOX_PORT=8795 "ELYSIUM_SIGNER_SOCKET=$SOCKET"
        ;;
      ely-staging)
        printf 'R2_PREFIX=ely-box/\n'
        mapped ELYSIUM_STAGING_ "$staging_names"
        as_is "ELYSIUM_TESTNET_RPC_URL|$staging_shared|$rh_origin"
        renamed ELYSIUM_STAGING_HELIUS_API_KEY HELIUS_API_KEY
        mapped ELYSIUM_STAGING_ "SIGNER_SET|REGISTRY|FROM_BLOCK" | sed 's/^/ELYSIUM_/'
        printf '%s\n' BOX_NETWORK=testnet BOX_PORT=8794 KEEPER_ENABLED=1 "DRY_RUN=${staging_dry_run:-1}" "ELYSIUM_SIGNER_SOCKET=$STAGING_SOCKET"
        # with staging's keeper box this box is its standby, that box's keeper its peer, as ely-production is mainnet's
        if [ -n "$staging_keeper_box_keeper" ]; then printf '%s\n' KEEPER_ROLE=standby "KEEPER_PEER_ADDRESS=$staging_keeper_box_keeper"; else printf 'KEEPER_ROLE=primary\n'; fi
        ;;
      ely-staging-keeper)
        mapped ELYSIUM_STAGING_ "$staging_keeper_names"
        printf 'R2_PREFIX=ely-keeper/\n'
        mapped ELYSIUM_STAGING_KEEPER_BOX_ "$staging_keeper_own"
        as_is "ELYSIUM_TESTNET_RPC_URL|$staging_shared|$rh_origin"
        renamed ELYSIUM_STAGING_HELIUS_API_KEY HELIUS_API_KEY
        mapped ELYSIUM_STAGING_ "SIGNER_SET|REGISTRY|FROM_BLOCK" | sed 's/^/ELYSIUM_/'
        printf '%s\n' "KEEPER_PEER_ADDRESS=$staging_keeper" BOX_NETWORK=testnet BOX_ROLE=keeper KEEPER_ROLE=primary BOX_TRUST_CLOUDFLARE=0 BOX_PORT=8796 KEEPER_ENABLED=1 "DRY_RUN=${staging_dry_run:-1}" "ELYSIUM_SIGNER_SOCKET=$STAGING_SOCKET"
        ;;
      ely-signer)
        mapped ELYSIUM_ "$signer_names"
        keeper_rpc_line
        as_is "$signer_own|$shared"
        renamed ELYSIUM_SIGNER_HC_PING_SIGNER ELYSIUM_HC_PING_SIGNER
        as_is ELYSIUM_SIGNER_WALK_RPS
        as_is ELYSIUM_SIGNER_ISSUER_READ
        as_is ELYSIUM_SIGNER_MINT_WALK_MINTS
        printf '%s\n' "ELYSIUM_SIGNER_POSTERS=$keeper_box_keeper" ELYSIUM_SIGNER_ROLE=primary BOX_NETWORK=mainnet "ELYSIUM_SIGNER_SOCKET=$SOCKET"
        ;;
      ely-signer-api)
        mapped ELYSIUM_ "$signer_names"
        as_is "ELYSIUM_RPC_URL|$signer_own|$shared"
        renamed ELYSIUM_SIGNER_API_HC_PING_SIGNER ELYSIUM_HC_PING_SIGNER
        renamed ELYSIUM_SIGNER_API_WALK_RPS ELYSIUM_SIGNER_WALK_RPS
        renamed ELYSIUM_SIGNER_API_ISSUER_READ ELYSIUM_SIGNER_ISSUER_READ
        renamed ELYSIUM_SIGNER_API_MINT_WALK_MINTS ELYSIUM_SIGNER_MINT_WALK_MINTS
        printf '%s\n' "ELYSIUM_SIGNER_POSTERS=$api_keeper" ELYSIUM_SIGNER_ROLE=standby BOX_NETWORK=mainnet "ELYSIUM_SIGNER_SOCKET=$SOCKET"
        ;;
      ely-signer-staging)
        mapped ELYSIUM_STAGING_ "$signer_names"
        as_is "ELYSIUM_TESTNET_RPC_URL|$staging_shared|$rh_origin"
        renamed ELYSIUM_STAGING_HELIUS_API_KEY HELIUS_API_KEY
        mapped ELYSIUM_STAGING_ "SIGNER_SET|REGISTRY|FROM_BLOCK" | sed 's/^/ELYSIUM_/'
        renamed ELYSIUM_STAGING_SIGNER_HC_PING_SIGNER ELYSIUM_HC_PING_SIGNER
        renamed ELYSIUM_STAGING_SIGNER_WALK_RPS ELYSIUM_SIGNER_WALK_RPS
        renamed ELYSIUM_STAGING_SIGNER_ISSUER_READ ELYSIUM_SIGNER_ISSUER_READ
        renamed ELYSIUM_STAGING_SIGNER_MINT_WALK_MINTS ELYSIUM_SIGNER_MINT_WALK_MINTS
        # the standby beside staging's keeper box (whose signer is the primary), as ely-signer-api is mainnet's
        staging_role=primary
        if [ -n "$staging_keeper_box_keeper" ]; then staging_role=standby; fi
        printf '%s\n' "ELYSIUM_SIGNER_POSTERS=$staging_keeper" "ELYSIUM_SIGNER_ROLE=$staging_role" BOX_NETWORK=testnet "ELYSIUM_SIGNER_SOCKET=$STAGING_SOCKET"
        ;;
      ely-signer-staging-keeper)
        mapped ELYSIUM_STAGING_ "$signer_names"
        as_is "ELYSIUM_TESTNET_RPC_URL|$staging_shared|$rh_origin"
        renamed ELYSIUM_STAGING_HELIUS_API_KEY HELIUS_API_KEY
        mapped ELYSIUM_STAGING_ "SIGNER_SET|REGISTRY|FROM_BLOCK" | sed 's/^/ELYSIUM_/'
        renamed ELYSIUM_STAGING_KEEPER_BOX_HC_PING_SIGNER ELYSIUM_HC_PING_SIGNER
        renamed ELYSIUM_STAGING_KEEPER_BOX_SIGNER_WALK_RPS ELYSIUM_SIGNER_WALK_RPS
        renamed ELYSIUM_STAGING_KEEPER_BOX_SIGNER_ISSUER_READ ELYSIUM_SIGNER_ISSUER_READ
        renamed ELYSIUM_STAGING_KEEPER_BOX_SIGNER_MINT_WALK_MINTS ELYSIUM_SIGNER_MINT_WALK_MINTS
        printf '%s\n' "ELYSIUM_SIGNER_POSTERS=$staging_keeper_box_keeper" ELYSIUM_SIGNER_ROLE=primary BOX_NETWORK=testnet "ELYSIUM_SIGNER_SOCKET=$STAGING_SOCKET"
        ;;
    esac
  }
  sent=$(lines)
  # the names only, read in the shell: no here-string (bash before 5.1, macOS's /bin/bash 3.2 among them, writes one
  # to a temporary file) and no reader that may stop early at the end of a pipe
  names=""
  rest=$sent
  while [ -n "$rest" ]; do
    line=${rest%%$'\n'*}
    names="$names${line%%=*} "
    case $rest in
      *$'\n'*) rest=${rest#*$'\n'} ;;
      *) rest="" ;;
    esac
  done
  echo "deploy: writing $envfile with: $names"
  # COMING_SOON is ely-production's own switch (coming-soon on|off): a rewrite keeps the box's line unless .env sets one
  keep=""
  if [ "$target" = ely-production ]; then
    keep="if ! grep -q \"^COMING_SOON=\" $envfile.next && [ -f $envfile ]; then grep \"^COMING_SOON=\" $envfile | tail -n 1 >> $envfile.next || true; fi && "
    from_env=0
    case $'\n'"$sent" in *$'\n'COMING_SOON=*) from_env=1 ;; esac
    if [ "$from_env" = 1 ]; then
      echo "deploy: COMING_SOON comes from .env (ELYSIUM_COMING_SOON), replacing the box's (leave it out of .env and use deploy.sh coming-soon on|off)" >&2
    else
      echo "deploy: COMING_SOON stays as the box has it (deploy.sh coming-soon status shows it)"
    fi
  fi
  # the values travel over ssh's stdin: never in a command line, a log or a temporary file on the Mac
  printf '%s\n' "$sent" | remote_hide "sudo install -d -m 0750 -o root -g root $etc \
    && sudo sh -c 'umask 077 && cat > $envfile.next && ${keep}chown root:root $envfile.next && chmod 0600 $envfile.next && mv $envfile.next $envfile'"
  echo "deploy: done. It takes effect at the next deploy or: sudo systemctl restart $unit"
  exit 0
fi

if [ "$cmd" = keys ]; then
  remote_show "bash -s" <<KEYS
set -euo pipefail
$KEY_FUNCTIONS
# the current release, else the one a first deploy installed before it stopped at the missing env file or key
rel=\$(keysrelease $base) || { echo "no $target release yet: run infra/box/deploy.sh $target first (it creates the user and installs the release, then stops at the missing env file or key)" >&2; exit 1; }
id $svc >/dev/null 2>&1 || { echo "no $svc user yet: run infra/box/deploy.sh $target first" >&2; exit 1; }
sudo install -d -m 0750 -o root -g root $etc
cd "\$rel/services/box"
$(keys_snippet)
KEYS
  echo "deploy: the keys take effect at the next deploy or: sudo systemctl restart $unit"
  exit 0
fi

if [ "$cmd" = rollback ]; then
  to=${2:-}
  [[ "$to" =~ ^[0-9a-f]{7,40}$ ]] || usage
  remote_show "bash -s" <<ROLLBACK
set -euo pipefail
[ -d $base/releases/$to ] || { echo "no release $to; there are: \$(ls -1t $base/releases | tr '\n' ' ')" >&2; exit 1; }
ln -sfn releases/$to $base/current.next
mv -T $base/current.next $base/current
# a unit that hit its start limit refuses a plain restart: clear that first
sudo systemctl reset-failed $unit 2>/dev/null || true
sudo systemctl restart $unit
ROLLBACK
  health_check || {
    echo "deploy: if the log says the database is newer than this code, the rollback crossed a migration: restore a" >&2
    echo "deploy: snapshot taken before it (infra/box/README.md, \"Restore from a backup\"), or roll forward again" >&2
    exit 1
  }
  echo "deploy: $target rolled back to $to"
  exit 0
fi

# coming-soon on|off|status: ely-production's switch. Only the COMING_SOON line of the env file changes (the other lines
# are copied as they are, inside a root-only rewrite, and never printed); then it restarts and the health check waits for
# the mode asked for. status changes nothing.
if [ "$cmd" = coming-soon ]; then
  value=""
  case "$1" in
    on) value=1 ;;
    off) value=0 ;;
  esac
  rc=0
  remote_show "bash -s" <<SWITCH || rc=$?
set -euo pipefail
f=$envfile
sudo test -f \$f || { echo "missing \$f: run infra/box/deploy.sh env ely-production first" >&2; exit 1; }
[ "\$(sudo stat -c '%a %U' \$f)" = "600 root" ] || { echo "\$f must be owned by root with mode 0600" >&2; exit 1; }
if [ -n "$value" ]; then
  sudo sh -c "umask 077 && { grep -v '^COMING_SOON=' \$f || true; echo COMING_SOON=$value; } > \$f.next && chown root:root \$f.next && chmod 0600 \$f.next && mv \$f.next \$f"
fi
now=\$(sudo grep -E '^COMING_SOON=' \$f | tail -n 1 | cut -d= -f2 || true)
case "\$now" in
  1 | true | yes | on) echo "COMING_SOON=\$now in \$f: on (sagitta.broker and www show the landing page; every other request answers 401 Unauthorized)" ;;
  *) echo "COMING_SOON=\${now:-unset} in \$f: off (the live box: the API, and the app build on sagitta.broker)" ;;
esac
if [ -f $base/current/site/index.html ]; then
  echo "the current release carries an app build (site/): with COMING_SOON off, sagitta.broker serves it"
else
  echo "the current release carries no app build: sagitta.broker shows the landing page either way"
fi
[ -n "$value" ] || exit 0
if [ ! -e $base/current ] || ! systemctl cat $unit >/dev/null 2>&1; then
  echo "no ely-production release yet: the setting takes effect at the first infra/box/deploy.sh ely-production"
  exit 3
fi
sudo systemctl reset-failed $unit 2>/dev/null || true
sudo systemctl restart $unit
SWITCH
  if [ "$rc" = 3 ]; then exit 0; fi
  [ "$rc" = 0 ] || exit "$rc"
  if [ "$value" = 1 ]; then
    health_check coming-soon
    echo "deploy: ely-production is closed (COMING_SOON on)"
  elif [ "$value" = 0 ]; then
    health_check live
    echo "deploy: ely-production is live (COMING_SOON off)"
  fi
  exit 0
fi

rev=$(git rev-parse --short=12 HEAD)
if ! git diff --quiet HEAD -- || [ -n "$(git ls-files --others --exclude-standard -- services packages infra/box)" ]; then
  echo "deploy: uncommitted changes are not deployed; shipping $rev as committed" >&2
fi
# the mainnet targets run only what elysium-main has merged (reviewed, CI green): HEAD must be on origin/elysium-main as
# this clone last fetched it. DEPLOY_UNMERGED=1 ships another commit on purpose (a fix that cannot wait for its merge).
case "$target" in ely-staging | ely-signer-staging | ely-staging-keeper | ely-signer-staging-keeper) mainnet=0 ;; *) mainnet=1 ;; esac
if [ "$mainnet" = 1 ] && ! git merge-base --is-ancestor HEAD origin/elysium-main 2>/dev/null; then
  if [ "${DEPLOY_UNMERGED:-0}" = 1 ]; then
    echo "deploy: $rev is not on origin/elysium-main; shipping it anyway (DEPLOY_UNMERGED=1)" >&2
  else
    echo "deploy: $rev is not on origin/elysium-main (git fetch, or check out elysium-main): $target ships only merged commits; DEPLOY_UNMERGED=1 overrides. Nothing was shipped" >&2
    exit 1
  fi
fi
stage=$(mktemp -d "${TMPDIR:-/tmp}/sagitta-deploy.XXXXXX")
cleanup_paths+=("$stage")
make_stage "$stage" "$rev"
echo "deploy: $target, release $rev"
if [ "$target" = ely-production ]; then stage_site "$stage" "$rev"; fi

# What differs by kind: a box checks its env with its keeper key (optional on the mainnet boxes until keys made it;
# staging's are made on their first deploys), the keeper boxes also need the sentinel's key (their units load it as a
# credential), a signer needs its key (a credential); every one checks its environment with check-config as its user
# (a signer's as a signer's: check-config --signer).
# A key that is missing stops a mainnet target's first deploy after its release is installed and before `current`
# switches: `keys <target>` derives its addresses in that release (keysrelease), then the deploy runs again.
check_env="-p EnvironmentFile=$envfile"
# a signer's environment is checked and described as a signer's (check-config --signer), never as a box's
if [ "$kind" = signer ]; then check_args="check-config --signer"; else check_args="check-config"; fi
steps=":"
case "$target" in
  ely-production) check_env="$check_env -p EnvironmentFile=-$keyfile" ;;
  ely-staging)
    check_env="$check_env -p EnvironmentFile=$keyfile"
    # staging's keeper key before check-config, so it validates it (made once; never printed)
    steps="genkey $keyfile KEEPER_PRIVATE_KEY; echo \"staging keeper: \$(keyaddress $keyfile $svc)\""
    ;;
  ely-staging-keeper)
    check_env="$check_env -p EnvironmentFile=$keyfile"
    # staging's keeper box keys, as ely-staging's: its keeper's and the staging sentinel's, made once at the first deploy
    steps="genkey $keyfile KEEPER_PRIVATE_KEY; genhex $etc/sentinel.key; echo \"staging keeper box keeper: \$(keyaddress $keyfile $svc)\"; echo \"staging sentinel: \$(keyaddress $etc/sentinel.key $svc)\""
    ;;
  ely-keeper)
    check_env="$check_env -p EnvironmentFile=-$keyfile"
    steps="sudo test -f $etc/sentinel.key || { echo \"missing $etc/sentinel.key (its unit loads it): run infra/box/deploy.sh keys ely-keeper first\" >&2; exit 1; }"
    ;;
  *) steps="sudo test -f $keyfile || { echo \"missing $keyfile (its unit loads it): run infra/box/deploy.sh keys $target first\" >&2; exit 1; }" ;;
esac

# 1. the target's service user and directories, and the signer's socket group, which the keeper units join (idempotent;
#    an existing base directory is given the target's group). A signer's user takes that group as its own (it is the
#    group's only member: the box's keeper reaches the socket through its unit's SupplementaryGroups); a box's user gets
#    a group of its own.
if [ "$kind" = signer ]; then user_group="--gid $group"; else user_group="--user-group"; fi
remote_show "sudo bash -s" <<SETUP
set -euo pipefail
getent group $group >/dev/null || groupadd --system $group
id $svc >/dev/null 2>&1 || useradd --system $user_group --home-dir $statedir --no-create-home --shell /usr/sbin/nologin $svc
install -d -m 0750 -o deploy -g $svc $base $base/releases
chown deploy:$svc $base $base/releases
chmod 0750 $base $base/releases
install -d -m 0750 -o root -g root $etc
SETUP

# 2. the code
if [ "$dry" = 1 ]; then
  echo "-- rsync: $(find "$stage" -type f | wc -l | tr -d ' ') files to $base/releases/$rev/ (hard links against $base/current/)"
else
  rsync -az --delete --link-dest="$base/current/" -e "ssh ${ssh_opts[*]}" "$stage/" "$host:$base/releases/$rev/"
fi

# 3. Bun, dependencies, the keys, the environment check, the unit, the switch and the restart
remote_show "bash -s" <<DEPLOY
set -euo pipefail
# what this script creates (node_modules, the Bun download) is readable by whoever can reach it
umask 022
release=$base/releases/$rev
$KEY_FUNCTIONS
if [ "\$(/usr/local/bin/bun --version 2>/dev/null || true)" != "$BUN_VERSION" ]; then
  echo "installing Bun $BUN_VERSION"
  tmp=\$(mktemp -d)
  url=https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION
  curl -fsSL -o "\$tmp/bun-linux-x64.zip" "\$url/bun-linux-x64.zip"
  # the hash pinned in deploy.sh, never one fetched beside the zip: this binary runs with the keeper's and the signer's keys
  echo "$BUN_SHA256  \$tmp/bun-linux-x64.zip" | sha256sum -c --quiet - || { echo "bun-linux-x64.zip does not match the pinned SHA-256: not installed" >&2; exit 1; }
  command -v unzip >/dev/null || sudo apt-get install -y -q unzip >/dev/null
  unzip -q -o "\$tmp/bun-linux-x64.zip" -d "\$tmp"
  sudo install -m 0755 "\$tmp/bun-linux-x64/bun" /usr/local/bin/bun
  rm -rf "\$tmp"
fi
cd "\$release"
/usr/local/bin/bun install --production --frozen-lockfile --omit=peer --filter @sagitta/box
# bun links node_modules from its cache, whatever umask filled it: nothing in the release may stay private to deploy
chmod -R u+rwX,go+rX,go-w "\$release"
sudo -u $svc test -r "\$release/services/box/src/main.ts" || { echo "the $svc user cannot read \$release" >&2; exit 1; }
sudo test -f $envfile || { echo "missing $envfile: run infra/box/deploy.sh env $target first" >&2; exit 1; }
[ "\$(sudo stat -c '%a %U' $envfile)" = "600 root" ] || { echo "$envfile must be owned by root with mode 0600" >&2; exit 1; }
(cd "\$release/services/box" && $steps)
# check the environment as the service user before anything switches; prints names and switches, never values
summary=\$(sudo systemd-run --quiet --wait --pipe --collect --uid=$svc --gid=$svc \
  $check_env -p WorkingDirectory="\$release/services/box" --setenv=STATE_DIRECTORY=$statedir \
  --setenv=BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 /usr/local/bin/bun src/cli.ts $check_args)
echo "\$summary"
# the environment must name this target's network: a staging file on production, or the reverse, stops here
echo "\$summary" | grep -qx 'network      $network' || { echo "$envfile does not configure $network" >&2; exit 1; }
sudo install -m 0644 "\$release/infra/box/$unit.service" /etc/systemd/system/$unit.service
sudo systemctl daemon-reload
sudo systemctl enable --quiet $unit
ln -sfn releases/$rev $base/current.next
mv -T $base/current.next $base/current
# a unit that hit its start limit (a crash loop this deploy may be fixing) refuses a plain restart: clear that first
sudo systemctl reset-failed $unit 2>/dev/null || true
sudo systemctl restart $unit
DEPLOY
health_check

# 4. the newest $KEEP_RELEASES releases stay
remote "cd $base/releases && ls -1t | tail -n +$((KEEP_RELEASES + 1)) | xargs -r rm -rf --"
echo "deploy: $target is on $rev"
