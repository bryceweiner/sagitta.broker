#!/bin/sh
# Installs the versioned git hooks in scripts/hooks by pointing core.hooksPath at them.
#   bun run hooks:install                   (or: sh scripts/hooks/install.sh)
#   sh scripts/hooks/install.sh --uninstall
# core.hooksPath sits in the clone's shared config, so it covers every worktree of the clone. Each worktree
# runs the hooks of the branch it has checked out; a branch without scripts/hooks runs none.
set -eu

cd "$(git rev-parse --show-toplevel)" || exit 1
current=$(git config --get core.hooksPath || true)

if [ "${1:-}" = "--uninstall" ]; then
  if [ "$current" = scripts/hooks ]; then
    git config --unset core.hooksPath
    echo "hooks: uninstalled; git runs the hooks in .git/hooks again."
  else
    echo "hooks: core.hooksPath is '${current:-unset}', not scripts/hooks, so there is nothing to undo."
  fi
  exit 0
fi

if [ -n "$current" ] && [ "$current" != scripts/hooks ]; then
  echo "hooks: core.hooksPath is already '$current'. Unset it (git config --unset core.hooksPath) or merge the hooks by hand." >&2
  exit 1
fi

# With core.hooksPath set, git stops running the hooks in .git/hooks. Name any that would go quiet.
for hook in "$(git rev-parse --git-common-dir)"/hooks/*; do
  case $hook in *.sample) continue ;; esac
  if [ -f "$hook" ] && [ -x "$hook" ]; then echo "hooks: note: $hook stops running once core.hooksPath is set."; fi
done

chmod +x scripts/hooks/pre-push
git config core.hooksPath scripts/hooks
echo "hooks: installed pre-push (typecheck, unit tests, forge test without fuzzing). Skip it once with git push --no-verify."
