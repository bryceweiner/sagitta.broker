#!/usr/bin/env bash
# Publishes a static build to Cloudflare Pages by direct upload, with the wrangler pinned in infra/pages/package.json
# (and its own bun.lock: it is not a root workspace, so it installs only when a deploy runs). Run it on the Mac from a
# checkout, and only with the owner's go-ahead: deploying needs approval.
#
#   infra/pages/deploy.sh ely-staging      [--rev <commit>] [--apply]                   app, build:staging -> sagitta-ely, branch staging
#   infra/pages/deploy.sh ely-docs         [--rev <commit>] [--apply]                   docs/site, build:staging -> sagitta-ely-docs, branch staging
#   infra/pages/deploy.sh ely-docs-release [--rev <commit>] [--apply] --owner-approved  docs/site, build -> sagitta-ely-docs, branch release
#
# Dry by default (ported from the Solana line's script): without --apply a target builds and guards, then prints the
# checks and the wrangler command; --dry-run is still taken and changes nothing. --apply uploads.
# The Elysium line's projects only, which the owner makes (Direct Upload, production branch `release`, each behind
# Cloudflare Access: docs/runbooks/staging-hosts.md, "Pages"): ely-staging is the `staging` branch alias of
# `sagitta-ely`, which staging.sagitta.broker points at once the owner moves it there, and ely-docs the `staging` alias
# of `sagitta-ely-docs`: the docs line's (`elysium-docs`) Access-protected preview, on its pages.dev host until launch
# day moves docs.sagitta.broker to the project (docs/runbooks/elysium.md, section 4, step 10). Both stay behind
# Cloudflare Access. The Robinhood Chain line's targets (`staging`, `docs` and `app`: its projects `sagitta` and
# `sagitta-docs`) are refused on this line. ely-docs-release publishes the docs project's production branch, `release`
# (docs.sagitta.broker once launch day moves it there), only with --owner-approved, once the owner allows publishing.
# No target ships the app's production build: on this line the API box serves it (infra/box/deploy.sh ely-production).
#
# Each run:
#   1. packs <commit> (default HEAD) with `git archive` into a temporary directory: never the working tree, so it never
#      ships .env, node_modules, an old dist or an uncommitted edit;
#   2. runs `bun install --frozen-lockfile` there and the build, whose own guards run as part of it;
#   3. runs the target's guard again over the output, and uploads nothing unless it passes: first the guard of the
#      checkout running this script (so an older --rev cannot bring an older, weaker guard), then the shipped commit's:
#        ely-staging  app/scripts/check-build.ts staging (every staging marker: testnet, staging API, noindex; and the
#                 link preview: the shell names the staging API, the site card, _routes.json)
#        ely-docs docs/site's check-links.ts and check-cards.ts over dist-staging (the staging docs may name the testnet)
#        ely-docs-release  docs/site's check-links.ts, check-cards.ts (every page's card), check-shipping.ts and
#                 packages/config's no-testnet.ts over dist
#      The app target must also carry the Pages Function, app/functions/ (each page's link preview, edge/cards.ts).
#   4. asks Cloudflare, and uploads nothing unless both hold:
#        every target  the project's production branch is `release` (were it `staging`, the testnet build would become
#                      what sagitta.broker serves);
#        ely-staging   https://staging.sagitta.broker/ and https://staging.<the project's pages.dev host>/ answer a
#                      visitor without a login with Cloudflare Access (a redirect to *.cloudflareaccess.com, or 401/403),
#                      never a page; ely-docs the same for https://staging.<its pages.dev host>/;
#   5. runs `wrangler pages deploy` from the build's directory in the temporary directory (app/ or docs/site/), so
#      wrangler never sees the repo's .env, and compiles and uploads app/functions/ with the app: wrangler takes the
#      Functions from ./functions where it runs, and the output's _routes.json scopes them to the page routes;
#   6. the staging branches: checks every URL on the project's pages.dev host that wrangler printed (the deployment's own
#      included) the same way, and exits 1, saying to delete the deployment, if any answers without Access.
# A dry run (the default, or --dry-run) does 1 to 3 and prints the checks and the wrangler command instead of running
# them. It needs no Cloudflare value and makes no request.
#
# CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (a token with Cloudflare Pages: Edit) come from the environment, else
# from the repo's .env (SAGITTA_ENV_FILE overrides the path). Neither is printed or put on a command line: wrangler gets
# them through its environment, everything it prints is scrubbed of both, and its debug log stays in the temporary
# directory, which is deleted. The project check sends both to curl as a config on stdin (`curl -K -`), never in argv.
# REOWN_PROJECT_ID (public) is read the same way for the app builds. CURL and WRANGLER override the tools (tests).
set -euo pipefail

usage() {
  sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//' >&2
  exit 64
}

ROOT=$(git rev-parse --show-toplevel)
cd "$ROOT"
HERE="$ROOT/infra/pages"

target=${1:-}
[ -n "$target" ] || usage
shift
rev=HEAD dry=1 apply=0 asked_dry=0 approved=0
while [ $# -gt 0 ]; do
  case "$1" in
    --rev)
      [ $# -ge 2 ] || usage
      rev=$2
      shift 2
      ;;
    --dry-run) asked_dry=1 && shift ;;
    --apply) apply=1 && shift ;;
    --owner-approved) approved=1 && shift ;;
    *) usage ;;
  esac
done
# dry unless --apply (and never with --dry-run beside it)
if [ "$apply" = 1 ] && [ "$asked_dry" != 1 ]; then dry=0; fi

case "$target" in
  ely-staging) project=sagitta-ely branch=staging dir=app script=build:staging out=app/dist-staging ;;
  ely-docs) project=sagitta-ely-docs branch=staging dir=docs/site script=build:staging out=docs/site/dist-staging ;;
  ely-docs-release) project=sagitta-ely-docs branch=release dir=docs/site script=build out=docs/site/dist ;;
  staging | docs | app)
    echo "pages: $target is the Robinhood Chain line's (its projects sagitta and sagitta-docs) and is never deployed from the Elysium line: use ely-staging or ely-docs. Nothing was built" >&2
    exit 1
    ;;
  -h | --help) usage ;;
  *) usage ;;
esac
# the Elysium targets upload only to the Elysium line's own projects
case "$target" in
  ely-*) case "$project" in sagitta-ely | sagitta-ely-*) ;; *)
    echo "pages: $project is not an Elysium project (sagitta-ely…): nothing was built" >&2
    exit 1
    ;;
  esac ;;
esac
if [ "$branch" = release ] && [ "$approved" != 1 ] && [ "$dry" != 1 ]; then
  echo "pages: $target publishes $project's production branch; pass --owner-approved once the owner has said so" >&2
  exit 1
fi

env_value() {
  local file=${SAGITTA_ENV_FILE:-$ROOT/.env}
  [ -f "$file" ] || return 0
  grep -E "^$1=" "$file" | tail -n 1 | cut -d= -f2- | sed -e "s/^[\"']//" -e "s/[\"']\$//" || true
}

# what is shipped: a commit, or (dry runs only) any tree, such as one written from a scratch index
tree=$(git rev-parse --verify --quiet "$rev^{tree}") || {
  echo "pages: $rev is not a commit or tree" >&2
  exit 1
}
if commit=$(git rev-parse --verify --quiet "$rev^{commit}"); then
  short=$(git rev-parse --short=12 "$commit")
  message=$(git log -1 --format=%s "$commit")
else
  [ "$dry" = 1 ] || {
    echo "pages: $rev is a tree, not a commit; only a dry run builds one" >&2
    exit 1
  }
  commit="" short=$(git rev-parse --short=12 "$tree") message="tree $short (dry run)"
fi
if [ "$rev" = HEAD ] && { ! git diff --quiet HEAD -- || [ -n "$(git ls-files --others --exclude-standard)" ]; }; then
  echo "pages: uncommitted changes are not deployed; building $short as committed" >&2
fi

stage=$(mktemp -d "${TMPDIR:-/tmp}/sagitta-pages.XXXXXX")
trap 'rm -rf "$stage"' EXIT
git archive --format=tar "$tree" | tar -x -C "$stage"
echo "pages: $target, $short -> $project ($branch)"

# 2. install and build, with nothing from the caller's shell steering the build
reown=${REOWN_PROJECT_ID-$(env_value REOWN_PROJECT_ID)}
(
  cd "$stage"
  unset SAGITTA_DATA SAGITTA_API
  export REOWN_PROJECT_ID="$reown"
  # every deployable app build reads its API: only `--mode mock` bundles the mock board, and no target builds it
  bun install --frozen-lockfile
  cd "$dir"
  bun run "$script"
)

# 3. the guard, again, over what would be uploaded
[ -f "$stage/$out/index.html" ] || {
  echo "pages: the build wrote no $out/index.html" >&2
  exit 1
}
# the app's Pages Function deploys with it: wrangler compiles ./functions in the directory it runs in, $dir
if [ "$dir" = app ] && { [ ! -f "$stage/$dir/functions/_middleware.ts" ] || [ ! -f "$stage/$out/_routes.json" ]; }; then
  echo "pages: $dir/functions/_middleware.ts or $out/_routes.json is missing: the pages would ship without their link previews" >&2
  exit 1
fi
# The target's guards from the tree <from> over the build in $stage: $ROOT, the reviewed checkout running this script,
# whose guards are the current ones whatever --rev ships; then $stage, the shipped commit's own. They run in $stage,
# which has no .env for bun to load. The checkout's guards resolve their imports from its own node_modules.
guard() {
  local from=$1
  (
    cd "$stage"
    case "$target" in
      ely-staging) bun "$from/app/scripts/check-build.ts" staging app/dist-staging ;;
      ely-docs)
        cd docs/site
        bun "$from/docs/site/scripts/check-links.ts" dist-staging && bun "$from/docs/site/scripts/check-cards.ts" dist-staging
        ;;
      ely-docs-release)
        cd docs/site
        bun "$from/docs/site/scripts/check-links.ts" dist && bun "$from/docs/site/scripts/check-cards.ts" dist &&
          bun "$from/docs/site/scripts/check-shipping.ts" dist && bun "$from/packages/config/scripts/no-testnet.ts" dist
        ;;
    esac
  )
}
if ! { guard "$ROOT" && guard "$stage"; }; then
  echo "pages: $out failed its guard; nothing was uploaded (the checkout's guards need its node_modules: bun install)" >&2
  exit 1
fi

# the names a staging build answers on, one per line, which Cloudflare Access must cover before anything is uploaded.
# The pages.dev host is the project's own subdomain from the Cloudflare API: it is not always <project>.pages.dev, since
# Cloudflare adds a suffix when that name is taken (the app's project `sagitta` is sagitta-39c.pages.dev).
access_names() {
  case "$target" in
    ely-staging) printf '%s\n' "https://staging.sagitta.broker/" "https://$branch.${pages_host:?}/" ;;
    ely-docs) printf '%s\n' "https://$branch.${pages_host:?}/" ;;
  esac
}

# wrangler runs in $dir, so the output is named relative to it (and app/functions/ is ./functions there)
args=(pages deploy "${out#"$dir"/}" --project-name "$project" --branch "$branch" --commit-message "$message" --commit-dirty=false)
if [ -n "$commit" ]; then args+=(--commit-hash "$commit"); fi
if [ "$dry" = 1 ]; then
  echo "pages: dry run; would check that $project's production branch is release"
  pages_host="<$project's pages.dev host, from the API>"
  while IFS= read -r u; do echo "pages: dry run; would check that $u answers Cloudflare Access without a login"; done < <(access_names)
  echo "pages: dry run; would run from the build directory, $dir: wrangler ${args[*]}"
  if [ "$branch" = staging ]; then echo "pages: dry run; would then check every URL on $project's pages.dev host that wrangler prints the same way"; fi
  echo "pages: dry run; nothing was uploaded: run again with --apply to upload"
  exit 0
fi

version=$(sed -n 's/.*"wrangler": "\([0-9.]*\)".*/\1/p' "$HERE/package.json")
wrangler=${WRANGLER:-$HERE/node_modules/.bin/wrangler}
if [ -z "${WRANGLER:-}" ]; then
  bun install --frozen-lockfile --cwd "$HERE" >/dev/null
  # wrangler 4 needs Node 22 or later; Bun's runtime stands in for the Mac's Node 20
  got=$(cd "$stage" && WRANGLER_SEND_METRICS=false bun --bun "$wrangler" --version 2>/dev/null | tail -n 1)
  [ "$got" = "$version" ] || {
    echo "pages: wrangler reports ${got:-nothing}, infra/pages pins $version" >&2
    exit 1
  }
fi

account=${CLOUDFLARE_ACCOUNT_ID:-$(env_value CLOUDFLARE_ACCOUNT_ID)}
token=${CLOUDFLARE_API_TOKEN:-$(env_value CLOUDFLARE_API_TOKEN)}
[[ "$account" =~ ^[0-9a-fA-F]{32}$ ]] || {
  echo "pages: CLOUDFLARE_ACCOUNT_ID is not set to a 32-hex account id (environment or .env)" >&2
  exit 1
}
[[ "$token" =~ ^[A-Za-z0-9_-]{20,}$ ]] || {
  echo "pages: CLOUDFLARE_API_TOKEN is not set to an API token (environment or .env)" >&2
  exit 1
}

# 4. Cloudflare, before the upload
curl_bin=${CURL:-curl}
# An unauthenticated GET of <url>: "<status> <redirect target>", or "000 " when it never answered.
probe() {
  "$curl_bin" -s -o /dev/null --max-time 20 -w '%{http_code} %{redirect_url}' "$1" 2>/dev/null || true
}
# True when <url> sends a visitor without a login to Cloudflare Access (a redirect to <team>.cloudflareaccess.com)
# or refuses them (401, 403). Anything else, a 200 above all, means what it serves is public.
behind_access() {
  local got code to
  got=$(probe "$1")
  code=${got%% *}
  to=${got#"$code"}
  to=${to# }
  case "$code" in
    401 | 403) return 0 ;;
    301 | 302 | 303 | 307 | 308) if [[ "$to" =~ ^https://[A-Za-z0-9-]+\.cloudflareaccess\.com/ ]]; then return 0; fi ;;
  esac
  echo "pages: $1 answers ${code:-nothing}${to:+ (to $to)} without a login: it is not behind Cloudflare Access" >&2
  return 1
}
# The project's production branch and its pages.dev subdomain, from the Cloudflare API, printed as "<branch> <host>".
# The URL (with the account) and the token reach curl as a config on stdin, never in its argv; only those two values
# are printed, or the API's error codes.
project_settings() {
  # shellcheck disable=SC2016 # bun -e takes JavaScript: its $ belongs to JS, not the shell
  printf 'url = "https://api.cloudflare.com/client/v4/accounts/%s/pages/projects/%s"\nheader = "Authorization: Bearer %s"\n' "$account" "$project" "$token" |
    "$curl_bin" -sS --max-time 30 -K - |
    (cd "$stage" && PROJECT="$project" bun -e '
      let j = {};
      try { j = JSON.parse(await Bun.stdin.text()); } catch {}
      const r = j.result ?? {};
      const host = typeof r.subdomain === "string" ? r.subdomain.toLowerCase() : "";
      if (j.success !== true || r.name !== process.env.PROJECT || typeof r.production_branch !== "string" || !/^[a-z0-9-]+\.pages\.dev$/.test(host)) {
        const codes = (j.errors ?? []).map((e) => e.code).join(", ");
        console.error(`pages: Cloudflare did not return the project ${process.env.PROJECT} (error codes: ${codes || "none"})`);
        process.exit(1);
      }
      console.log(r.production_branch + " " + host);')
}
settings=$(project_settings) || {
  echo "pages: could not read $project's settings from Cloudflare (the token needs Cloudflare Pages: Edit); nothing was uploaded" >&2
  exit 1
}
prod=${settings%% *}
pages_host=${settings#* }
[ "$prod" = release ] || {
  echo "pages: $project's production branch is '$prod', not release: an upload to $branch could become what its production domain serves. Change it to release in the project's settings first; nothing was uploaded" >&2
  exit 1
}
public=0
while IFS= read -r u; do behind_access "$u" || public=1; done < <(access_names)
if [ "$public" = 1 ]; then
  echo "pages: nothing was uploaded. Put the names above behind the Access application first (docs/runbooks/staging-hosts.md, \"Pages\")" >&2
  exit 1
fi

# 5. the upload
# Every line wrangler prints, with both values replaced (they reach awk through its environment, never argv).
# shellcheck disable=SC2016 # the $0 is awk's record, not the shell's
scrub() {
  awk 'function cut(l, s,   i, o) { if (s == "") return l; o = ""; while ((i = index(l, s)) > 0) { o = o substr(l, 1, i - 1) "[redacted]"; l = substr(l, i + length(s)) } return o l }
    { l = cut($0, ENVIRON["CLOUDFLARE_API_TOKEN"]); l = cut(l, ENVIRON["CLOUDFLARE_ACCOUNT_ID"]); l = cut(l, tolower(ENVIRON["CLOUDFLARE_ACCOUNT_ID"])); print l; fflush() }'
}
printed="$stage/.wrangler-out"
(
  export CLOUDFLARE_ACCOUNT_ID="$account" CLOUDFLARE_API_TOKEN="$token"
  export WRANGLER_SEND_METRICS=false WRANGLER_LOG_PATH="$stage/.wrangler-logs"
  { cd "$stage/$dir" && bun --bun "$wrangler" "${args[@]}"; } 2>&1 | scrub
) | tee "$printed"

# 6. the staging branches: every URL the new deployment answers on, its own <hash>.<pages host> included, behind Access too
if [ "$branch" = staging ]; then
  urls=$(grep -Eo "https://[a-z0-9.-]+\.${pages_host//./\\.}" "$printed" | sort -u || true)
  [ -n "$urls" ] || {
    echo "pages: wrangler printed no URL on $pages_host to check: open the new deployment's URL without a login and check that Access stops you" >&2
    exit 1
  }
  while IFS= read -r u; do behind_access "$u/" || public=1; done <<<"$urls"
  if [ "$public" = 1 ]; then
    echo "pages: the new deployment answers without Access at the URL above. Delete it now (dashboard: $project, Deployments, the deployment's menu, Delete), then fix the Access application before deploying again" >&2
    exit 1
  fi
fi
echo "pages: $project ($branch) is on $short"
