# shellcheck shell=sh
# Elysium staging's environment (chain 99801, docs/runbooks/testnet-staging.md): loads into the current shell only the
# names the staging tools read from the repo's .env, and nothing else, so no RPC key, bot token or other secret reaches
# forge, bun or cast. Staging's values sit in .env under this line's own names (CLAUDE.md: every variable it adds is
# ELYSIUM_-prefixed), and the four the deploy script reads under its own names are mapped onto staging's, so mainnet's
# values never reach a staging run:
#   ELYSIUM_STAGING_GUARDIAN         -> GUARDIAN
#   ELYSIUM_STAGING_SENTINEL         -> ELYSIUM_SENTINEL
#   ELYSIUM_STAGING_SIGNERS          -> ELYSIUM_SIGNERS
#   ELYSIUM_STAGING_SIGNER_THRESHOLD -> ELYSIUM_SIGNER_THRESHOLD
# and these under their own names: ELYSIUM_TESTNET_RPC_URL (Kinetiq's public endpoint when .env leaves it empty, so
# forge's elysium_testnet alias always resolves), ELYSIUM_STAGING_DEPLOYER_ACCOUNT (the deployer's Foundry
# keystore account), ELYSIUM_STAGING_PROPOSER (the timelock's proposer: the testnet has no Safe 1.4.1),
# ELYSIUM_STAGING_PROPOSER_ACCOUNT (its keystore account, for safe.ts), ELYSIUM_STAGING_TIMELOCK_DELAY and
# ELYSIUM_STAGING_KEEPER_ADDRESS. No private key is among them: the deployer and the proposer sign through Foundry's
# keystore. It also loads the mainnet identities the tools refuse to sign staging work as (scripts/staging/lib/keys.ts
# MAINNET_IDENTITIES: ELYSIUM_DEPLOYER_ADDRESS, ELYSIUM_KEEPER_ADDRESS, ELYSIUM_KEEPER_BOX_ADDRESS, and the Robinhood
# Chain line's DEPLOYER_ADDRESS and KEEPER_ADDRESS), public addresses only, under their own names: no deploy input reads
# them, so a staging run sees them only to refuse them.
#
# usage (from contracts/):  . ../scripts/staging/env.sh        SAGITTA_ENV_FILE=<file> overrides the .env path
#
# Each line is NAME=value (optionally quoted); comments, blank lines and every other name are ignored, and nothing
# is evaluated.

_sg_file=${SAGITTA_ENV_FILE:-$(git rev-parse --show-toplevel 2>/dev/null)/.env}
_sg_names='ELYSIUM_TESTNET_RPC_URL|ELYSIUM_STAGING_DEPLOYER_ACCOUNT|ELYSIUM_STAGING_PROPOSER|ELYSIUM_STAGING_PROPOSER_ACCOUNT|ELYSIUM_STAGING_TIMELOCK_DELAY|ELYSIUM_STAGING_KEEPER_ADDRESS|ELYSIUM_STAGING_GUARDIAN|ELYSIUM_STAGING_SENTINEL|ELYSIUM_STAGING_SIGNERS|ELYSIUM_STAGING_SIGNER_THRESHOLD|ELYSIUM_DEPLOYER_ADDRESS|ELYSIUM_KEEPER_ADDRESS|ELYSIUM_KEEPER_BOX_ADDRESS|DEPLOYER_ADDRESS|KEEPER_ADDRESS'
if [ -r "$_sg_file" ]; then
  _sg_n=0
  while IFS= read -r _sg_line || [ -n "$_sg_line" ]; do
    case "$_sg_line" in '' | \#*) continue ;; esac
    _sg_name=${_sg_line%%=*}
    [ "$_sg_name" = "$_sg_line" ] && continue
    if printf '%s\n' "$_sg_name" | grep -Eqx "$_sg_names"; then
      _sg_value=${_sg_line#*=}
      case "$_sg_value" in
        \"*\") _sg_value=${_sg_value#\"}; _sg_value=${_sg_value%\"} ;;
        \'*\') _sg_value=${_sg_value#\'}; _sg_value=${_sg_value%\'} ;;
      esac
      case "$_sg_name" in
        ELYSIUM_STAGING_GUARDIAN) _sg_name=GUARDIAN ;;
        ELYSIUM_STAGING_SENTINEL) _sg_name=ELYSIUM_SENTINEL ;;
        ELYSIUM_STAGING_SIGNERS) _sg_name=ELYSIUM_SIGNERS ;;
        ELYSIUM_STAGING_SIGNER_THRESHOLD) _sg_name=ELYSIUM_SIGNER_THRESHOLD ;;
      esac
      if [ -n "$_sg_value" ]; then
        export "$_sg_name=$_sg_value"
        _sg_n=$((_sg_n + 1))
      fi
    fi
  done <"$_sg_file"
  echo "staging env: $_sg_n names from $_sg_file"
else
  echo "staging env: no readable $_sg_file" >&2
fi
# forge's `elysium_testnet` alias (contracts/foundry.toml) reads ELYSIUM_TESTNET_RPC_URL and has no fallback of its own:
# with no provider endpoint in .env, Kinetiq's public one (packages/config's ELYSIUM_TESTNET.publicRpc, which env.test.ts
# holds this copy to), as the TypeScript tools fall back to it
if [ -z "${ELYSIUM_TESTNET_RPC_URL:-}" ]; then
  export ELYSIUM_TESTNET_RPC_URL=https://testnet-rpc.elysium.kinetiq.xyz
  echo "staging env: ELYSIUM_TESTNET_RPC_URL unset, so Kinetiq's public testnet endpoint"
fi
unset _sg_file _sg_names _sg_n _sg_line _sg_name _sg_value
