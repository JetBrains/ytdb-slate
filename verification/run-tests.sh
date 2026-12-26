#!/usr/bin/env bash
# Run slate's node:test suite with LCOV and enforce patch coverage.
# Node 24 still marks --experimental-test-coverage as experimental; native LCOV
# has no stable replacement, so this unavoidable flag is confined to this file.
set -euo pipefail

fail() { printf 'run-tests: %s\n' "$*" >&2; exit 2; }
repo="$(CDPATH= cd "$(dirname "$0")/.." && pwd -P)"
base=""
gate=1
line_threshold=85
branch_threshold=85
while [ $# -gt 0 ]; do
  case "$1" in
    --base) [ $# -ge 2 ] || fail "--base requires a ref"; base="$2"; shift 2 ;;
    --no-gate) gate=0; shift ;;
    --threshold-lines) [ $# -ge 2 ] || fail "--threshold-lines requires a number"; line_threshold="$2"; shift 2 ;;
    --threshold-branches) [ $# -ge 2 ] || fail "--threshold-branches requires a number"; branch_threshold="$2"; shift 2 ;;
    -h|--help)
      echo "usage: bash verification/run-tests.sh [--base <ref>] [--no-gate] [--threshold-lines N] [--threshold-branches N]"
      exit 0 ;;
    *) fail "unknown argument '$1'" ;;
  esac
done

# These settings can redirect repository discovery, writes, configuration, or
# executable helpers before this runner can establish its real checkout.
unsafe_git_names=()
for name in \
  GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY \
  GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_NAMESPACE GIT_CEILING_DIRECTORIES \
  GIT_DISCOVERY_ACROSS_FILESYSTEM GIT_EXEC_PATH GIT_TEMPLATE_DIR \
  GIT_CONFIG GIT_CONFIG_PARAMETERS
 do
  [[ ${!name+x} ]] && unsafe_git_names+=("$name")
done
[[ ${GIT_CONFIG_GLOBAL-/dev/null} != /dev/null ]] && unsafe_git_names+=(GIT_CONFIG_GLOBAL)
[[ ${GIT_CONFIG_SYSTEM-/dev/null} != /dev/null ]] && unsafe_git_names+=(GIT_CONFIG_SYSTEM)
[[ ${GIT_CONFIG_NOSYSTEM-1} != 1 ]] && unsafe_git_names+=(GIT_CONFIG_NOSYSTEM)
[[ ${GIT_CONFIG_COUNT-0} != 0 ]] && unsafe_git_names+=(GIT_CONFIG_COUNT)
while IFS= read -r name; do
  [ -n "$name" ] && unsafe_git_names+=("$name")
done < <(compgen -A variable GIT_CONFIG_KEY_ || true)
while IFS= read -r name; do
  [ -n "$name" ] && unsafe_git_names+=("$name")
done < <(compgen -A variable GIT_CONFIG_VALUE_ || true)
# Trace1 and Trace2 target variables can append to an arbitrary pathname. Scan
# the families so a newly added Git trace target cannot bypass this preflight.
while IFS= read -r name; do
  [ -n "$name" ] && unsafe_git_names+=("$name")
done < <(compgen -A variable GIT_TRACE || true)
if [ "${#unsafe_git_names[@]}" -gt 0 ]; then
  joined="$(IFS=', '; echo "${unsafe_git_names[*]}")"
  fail "unsafe inherited Git settings detected before repository inspection: $joined. Unset these settings before running the suite, for example with 'env -u GIT_DIR npm test -- --base <ref>'."
fi

# Test launches override PI_CODEMODE_MAX_WORKERS, PI_CODING_AGENT_DIR, TMPDIR,
# and JITI_FS_CACHE. Other process settings pass through except for the Git
# configuration sources replaced below.
# Replace every Git system, global, and command-line configuration source
# before Git or a descendant can inspect the checkout.
export GIT_CONFIG_NOSYSTEM=1
export GIT_CONFIG_SYSTEM=/dev/null
export GIT_CONFIG_GLOBAL=/dev/null
export GIT_CONFIG_COUNT=0

command -v node >/dev/null 2>&1 || fail "node is required"
command -v git >/dev/null 2>&1 || fail "git is required"

# Resolve the caller-selected temporary root before mktemp can create anything.
# A spelling outside the checkout can still be a symbolic-link alias into it.
tmp_root="${TMPDIR:-/tmp}"
physical_tmp_root="$(CDPATH= cd -- "$tmp_root" 2>/dev/null && pwd -P)" || fail "temporary root is not an accessible directory: $tmp_root"
case "$physical_tmp_root" in
  "$repo"|"$repo"/*) fail "temporary root must be outside physical checkout: $physical_tmp_root" ;;
esac

if [ -z "$base" ]; then
  if git -C "$repo" show-ref --verify --quiet refs/heads/main; then main_ref=main
  elif git -C "$repo" show-ref --verify --quiet refs/remotes/origin/main; then main_ref=origin/main
  else fail "cannot find main or origin/main; pass --base <ref>"
  fi
  base="$(git -C "$repo" merge-base "$main_ref" HEAD)" || fail "cannot find merge-base with $main_ref"
fi

peer_status=0
peer_output="$(bash "$repo/verification/link-peers.sh")" || peer_status=$?
printf '%s\n' "$peer_output"
[ "$peer_status" -eq 0 ] || fail "peer linker failed"
export SLATE_ACTIVE_PI="${peer_output##*SLATE_ACTIVE_PI=}"
[ -f "$SLATE_ACTIVE_PI" ] || fail "peer linker supplied no physical parser origin"
export SLATE_ACTIVE_REPO="$repo"
work="$(mktemp -d "$physical_tmp_root/slate-node-test.XXXXXX")" || fail "cannot create temporary directory"
cleanup() {
  status=$?
  if [ "$status" -eq 0 ]; then
    rm -rf "$work"
  else
    printf 'run-tests: retained failure artifacts at %s\n' "$work" >&2
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
native_tmp="$work/native-tmp"
host_tmp="$work/host-tmp"
mkdir -p "$native_tmp/jiti" "$host_tmp/jiti" "$work/native-agent" "$work/host-agent" || fail "cannot create test-private temporary directories"
lcov="$work/lcov.info"
host_lcov="$work/host-lcov.info"

# Visit linked directories and reject cycles before starting either suite.
shopt -u dotglob failglob
shopt -s nullglob
discover_tests() {
  local directory="$1" physical ancestor entry
  shift
  [ -r "$directory" ] && [ -x "$directory" ] || return 1
  physical="$(CDPATH= cd -P -- "$directory" && printf '%s/' "$PWD")" || return 1
  for ancestor in "$@"; do
    [ "$physical" != "$ancestor" ] || return 1
  done
  for entry in "$directory"/*; do
    case "$entry" in
      *.test.ts) printf '%s\0' "$entry" || return 1 ;;
    esac
    if [ -d "$entry" ]; then
      discover_tests "$entry" "$physical" "$@" || return 1
    fi
  done
}
roster="$work/roster"
discover_tests "$repo/test" > "$roster" || fail "cannot discover test files"
test_files=()
while IFS= read -r -d '' file; do
  test_files+=("$file")
done < "$roster"
[ "${#test_files[@]}" -gt 0 ] || fail "no test/**/*.test.ts files found"
host_path="$repo/test/recovery-ownership-host.test.ts"
native_files=()
host_files=()
for file in "${test_files[@]}"; do
  if [ "$file" = "$host_path" ]; then host_files+=("$file")
  else native_files+=("$file")
  fi
done
[ "${#host_files[@]}" -eq 1 ] || fail "the real-Pi host test is missing from the discovered roster"
roster_seen=()
for file in ${native_files+"${native_files[@]}"} "${host_files[@]}"; do
  for seen in ${roster_seen+"${roster_seen[@]}"}; do
    [ "$seen" != "$file" ] || fail "native and host test rosters overlap or duplicate $file"
  done
  roster_seen+=("$file")
done
[ "$(( ${#native_files[@]} + ${#host_files[@]} ))" -eq "${#test_files[@]}" ] || fail "native and host test rosters are not exhaustive"

printf 'run-tests: native node --test test/ (%s file(s); LCOV: %s)\n' "${#native_files[@]}" "$lcov"
set +e
(
  cd "$repo" && PI_CODEMODE_MAX_WORKERS=2 PI_CODING_AGENT_DIR="$work/native-agent" TMPDIR="$native_tmp" JITI_FS_CACHE=true \
    node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
    --test --experimental-test-coverage \
    --test-coverage-include='extension/**/*.ts' \
    --test-reporter=spec --test-reporter-destination=stdout \
    --test-reporter=lcov --test-reporter-destination="$lcov" \
    ${native_files+"${native_files[@]}"}
)
native_status=$?
set -e
if [ "$native_status" -ne 0 ]; then
  printf 'TEST VERDICT: FAIL — native node:test exited %s; host tests and coverage gate not run\n' "$native_status"
  exit "$native_status"
fi
printf 'run-tests: real-Pi host node --test (%s file; separate LCOV: %s; no patch-coverage credit)\n' "${#host_files[@]}" "$host_lcov"
set +e
(
  cd "$repo" && PI_CODEMODE_MAX_WORKERS=2 PI_CODING_AGENT_DIR="$work/host-agent" TMPDIR="$host_tmp" JITI_FS_CACHE=true \
    node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
    --test --experimental-test-coverage \
    --test-coverage-include='extension/**/*.ts' \
    --test-reporter=spec --test-reporter-destination=stdout \
    --test-reporter=lcov --test-reporter-destination="$host_lcov" \
    "${host_files[@]}"
)
host_status=$?
set -e
if [ "$host_status" -ne 0 ]; then
  printf 'TEST VERDICT: FAIL — real-Pi host node:test exited %s; coverage gate not run\n' "$host_status"
  exit "$host_status"
fi
[ -s "$lcov" ] || fail "native node:test passed but did not produce LCOV at $lcov"
[ -s "$host_lcov" ] || fail "real-Pi host node:test passed but did not produce separate LCOV at $host_lcov"
printf 'TEST VERDICT: PASS — native and real-Pi host node:test exited 0; native LCOV %s bytes; separate no-credit host LCOV %s bytes\n' \
  "$(wc -c < "$lcov" | tr -d ' ')" "$(wc -c < "$host_lcov" | tr -d ' ')"
if [ "$gate" -eq 0 ]; then
  echo "COVERAGE VERDICT: SKIPPED — --no-gate"
  exit 0
fi

printf 'run-tests: coverage gate base=%s head=HEAD lines=%s branches=%s\n' "$base" "$line_threshold" "$branch_threshold"
gate_output="$work/gate.out"
set +e
node "$repo/verification/coverage-gate.mjs" --repo "$repo" --base "$base" --head HEAD \
  --lcov "$lcov" --threshold-lines "$line_threshold" --threshold-branches "$branch_threshold" \
  | tee "$gate_output"
gate_status=${PIPESTATUS[0]}
set -e
if [ "$gate_status" -eq 1 ]; then
  echo "RUN VERDICT: FAIL — tests passed but coverage gate rejected the patch"
  exit 1
fi
if [ "$gate_status" -ne 0 ]; then
  echo "RUN VERDICT: ERROR — coverage infrastructure failed (exit $gate_status)"
  exit "$gate_status"
fi
if grep -q '^VERDICT: WARN —' "$gate_output"; then
  # Zero changed branches, zero line records, or uncommitted in-scope files
  # produce WARN with exit 0. Keep this outcome distinct from PASS because
  # it requires manual review.
  echo "RUN VERDICT: WARN — tests passed; coverage requires manual review"
  exit 0
fi
if grep -q '^VERDICT: PASS —' "$gate_output"; then
  echo "RUN VERDICT: PASS — tests passed and coverage gate accepted the patch"
  exit 0
fi
echo "RUN VERDICT: FAIL — coverage gate exited 0 without a PASS or WARN verdict"
exit 2
