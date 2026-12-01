#!/usr/bin/env bash
# The contracts job's solc warning check, run from contracts/ under FOUNDRY_PROFILE=ci: any solc warning in our own
# code (src/, test/ or script/) fails the job.
#
# Why a copy: solc reports at most 256 warnings per compilation and then only adds warning 4591. solady 0.1.26 marks
# its assembly blocks with the deprecated `/// @solidity memory-safe-assembly` comment, and solc 0.8.37 warns (2424)
# once per block, enough to fill those 256 slots before our own files in every build, src/ alone included (fix round 2
# measured it). `ignored_warnings_from` filters warnings only after solc has dropped the rest, so a warning in our
# code went unreported. This script builds a throwaway copy of the project in which that one comment line is deleted
# from dependencies/ (deleting it only stops the optimizer treating those blocks as memory-safe; nothing built here is
# deployed or tested), so the cap is never reached, and fails on any warning that is left, and on 4591 itself.
# Fix round 3: the ci profile ignores 4591 ("too-many-warnings") for the other builds, so under it solc's cap note never
# printed and a refilled cap passed silently; the copy's foundry.toml drops that one code, so 4591 surfaces here.
set -euo pipefail

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# the sources, tests, scripts, config and installed dependencies; no build outputs
tar --exclude ./out --exclude ./cache --exclude ./broadcast --exclude ./deployments -cf - . | tar -xf - -C "$work"
find "$work/dependencies" -name '*.sol' -exec perl -ni -e 'print unless /\@solidity memory-safe-assembly/' {} +
# only TOML lines, never a comment that names the code
perl -pi -e 'next if /^\s*#/; s/,\s*"too-many-warnings"//g; s/"too-many-warnings",\s*//g' "$work/foundry.toml"
if grep -v '^[[:space:]]*#' "$work/foundry.toml" | grep -q '"too-many-warnings"'; then
  echo "::error file=.github/scripts/warnings.sh::could not stop the copy's foundry.toml ignoring 4591 (too-many-warnings)"
  exit 1
fi

cd "$work"
status=0
forge build --force --deny warnings >build.log 2>&1 || status=$?
if grep -q "Warning (4591)" build.log; then
  echo "::error file=.github/scripts/warnings.sh::solc still reports more than 256 warnings: some other dependency warning fills the cap"
  status=1
fi
if [ "$status" -ne 0 ]; then
  grep -E -A6 "^(Warning|Error)( \([0-9]+\))?:|^(warning|error)\[" build.log || cat build.log
  echo "::error file=.github/scripts/warnings.sh::a solc warning or a warning-level lint in our own code (above) fails the build"
  exit 1
fi
echo "warnings: no solc warning in src/, test/ or script/"
