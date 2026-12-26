#!/usr/bin/env bash
# =============================================================================
# slate — pure-resolver checks
# =============================================================================
#:HELP_START
# Exercises the pure resolver pipelines that have no other regression net:
#   · the worker-extension resolver in extension/worker-extensions.ts and the
#     doctrine rule it feeds in extension/mode.ts;
#   · the active logical-model policy, runtime, recovery planners, exact import
#     edge guard, doctrine rule, and live producer-consumer wiring against
#     fabricated configuration, registries, events, and runtime state;
#   · model-spec and persisted-record sanitizers, the base-model reducer, and
#     episode rendering against fabricated records and events.
# Prints one
#   CHECK <id> <PASS|FAIL|NOT RUN|EXCLUDED> — <detail>
# line per check (a FAIL adds an `observed:` line), then a `roster` check that
# every expected check reported, then a summary. See verification/README.md.
#
# Usage:
#   bash verification/run-resolver-checks.sh --repo .
#   bash verification/run-resolver-checks.sh            # --repo defaults to .
#   bash verification/run-resolver-checks.sh --strict    # CI: NOT RUN is fatal
#
#   --repo <dir>   slate checkout under test (default: ".")
#   --strict       any NOT RUN check fails the run (automation should pass this)
#   --exclude <id,id>  explicitly exclude doctrine-original-base and/or
#                      doctrine-original-controls (no other ids are accepted)
# Exclusions print EXCLUDED and a separate summary count, never PASS or NOT RUN.
# The roster still requires every expected check exactly once.
#   --only <id,id>  select from contract-review-history, contract-heading-regions,
#                  and contract-delivery-packages
# Selection skips unrelated work and audits the requested check results.
# Selection cannot combine with --exclude. A selected NOT RUN always fails.
#
# Exit status: 0 all non-excluded checks passed · 1 a check failed, a check went missing, or
# --strict was given and a check reported NOT RUN · 2 refused to start (a missing
# tool, a bad --repo, a missing exact-pinned TypeScript compiler, no resolvable
# pi CLI, or jiti could not be located).
#
# Inputs include fabricated state, tracked files, and original-base repository
# Git objects. A shallow clone without those objects fails the default suite.
# No network or real pi session is used. Writes land in a temp dir it creates and
# removes on exit; it never touches real pi state or the repository. The TS is
# loaded through the jiti bundled with pi (node's strip-only TypeScript mode
# cannot load the modules), so `node` must be on PATH, the checkout's exact-pinned
# TypeScript compiler must be installed, and a pi installation must be findable —
# in resolution order: $PI_BIN, then the checkout's own
# node_modules/.bin/pi (what `npm ci` installs), then a PATH-resolved `pi`.
# Unlike the ladder this script uses only POSIX shell plus node — no GNU
# coreutils — so it runs on non-GNU platforms too (symlink canonicalisation is
# done by node's realpathSync, not the GNU-only `readlink -f`).
#:HELP_END
# =============================================================================
set -uo pipefail

# Jiti byte offsets do not match native TypeScript coverage.
unset NODE_V8_COVERAGE

exec 8>&2
# One vocabulary for every abort, shared with the other CI harnesses: exit 2
# is documented as "refused to start", so the message says so too rather than
# leaving the reader to infer it from the status (WC2). Callers pass the reason.
die() { echo "verification: refused to start — $*" >&8; exit 2; }

# --help prints the block between the markers above, so editing the header can
# never silently truncate the help text (WH1: a hard-coded line range did).
usage() { sed -n '/^#:HELP_START/,/^#:HELP_END/p' "$0" | sed '1d;$d;s/^# \{0,1\}//'; }

REPO="."
STRICT=""
EXCLUDE_ARGS=()
ONLY_ARGS=()
EXCLUDE_SET=0
ONLY_SET=0
while [ $# -gt 0 ]; do
	case "$1" in
		--repo) [ "$#" -ge 2 ] || die "option '--repo' requires a value"; REPO="$2"; shift 2 ;;
		--strict) STRICT="strict"; shift ;;
		--exclude) [ "$#" -ge 2 ] || die "option '--exclude' requires a value"; [ "$EXCLUDE_SET" -eq 0 ] || die "option '--exclude' may appear only once"; EXCLUDE_SET=1; EXCLUDE_ARGS=(--exclude "$2"); shift 2 ;;
		--only) [ "$#" -ge 2 ] || die "option '--only' requires a value"; [ "$ONLY_SET" -eq 0 ] || die "option '--only' may appear only once"; ONLY_SET=1; [ -n "$2" ] && [[ "$2" != --* ]] || die "option '--only' requires a nonempty value"; ONLY_ARGS=(--only "$2"); shift 2 ;;
		-h|--help) usage; exit 0 ;;
		*) die "unknown argument '$1' (try --help)" ;;
	esac
done

[ "$ONLY_SET" -eq 0 ] || [ "$EXCLUDE_SET" -eq 0 ] || die "--only cannot combine with --exclude"

# pi is NOT in this list: it is resolved below, from the checkout first. Looking
# for it on PATH was the whole defect (BG3) — a CI runner has no global pi, so
# this step aborted before a single check ran, while a developer machine with a
# global install never saw it.
for t in node mktemp; do
	command -v "$t" >/dev/null 2>&1 || die "missing required tool: $t"
done

REPO="$(CDPATH= cd -- "$REPO" 2>/dev/null && pwd -P)" || die "bad --repo: not a directory"
[ -f "$REPO/extension/worker-extensions.ts" ] || die "not a slate checkout: $REPO/extension/worker-extensions.ts is missing"

# The logical-model import-edge guard parses actual import syntax. Resolve the
# checkout's exact devDependency before any check or pi lookup so an unavailable
# or drifted compiler follows the wrapper's exit-2 refusal contract.
node - "$REPO" <<'NODE' >/dev/null 2>&1 || die "exact-pinned TypeScript compiler unavailable in $REPO — run 'npm ci --ignore-scripts'"
const { createRequire } = require("node:module");
const { join } = require("node:path");
const repo = process.argv[2];
const manifestPath = join(repo, "package.json");
const manifest = require(manifestPath);
const expected = manifest.devDependencies?.typescript;
if (typeof expected !== "string" || !/^\d+\.\d+\.\d+$/.test(expected)) process.exit(1);
const request = createRequire(manifestPath);
const actual = request("typescript/package.json").version;
if (actual !== expected) process.exit(1);
NODE

# --------------------------------------------------------------- the pi CLI --
# Same resolution order as verification/run-load-check.sh, so there is one
# convention to learn: $PI_BIN, then the checkout's own node_modules/.bin/pi,
# then a PATH-resolved pi. The repo-local install is what `npm ci` produces and
# the only one CI has. PI_BIN is honoured as an escape hatch and reported loudly,
# because a silently substituted CLI would silently substitute the jiti below; it
# is NOT a security boundary and is not treated as one (anyone who can set it can
# edit this script).
#
# A PATH pi is an acceptable last resort. The selected launcher supplies jiti
# and the active-owner Markdown parser. The parser contract checks the pi pin,
# marked version and consumed token shapes. This harness starts no pi session.
PI=""
if [ -n "${PI_BIN:-}" ]; then
	PI="$PI_BIN"
	echo "NOTE   PI_BIN override in use: $PI"
	echo "NOTE   the checkout's own node_modules/.bin/pi was NOT used. This is an escape"
	echo "NOTE   hatch, not a security boundary — the jiti below comes from that CLI."
elif [ -x "$REPO/node_modules/.bin/pi" ]; then
	PI="$REPO/node_modules/.bin/pi"
elif PI="$(command -v pi)" && [ -n "$PI" ]; then
	echo "NOTE   no pi in $REPO/node_modules/.bin — using the PATH one: $PI"
	echo "NOTE   run 'npm ci --ignore-scripts' in $REPO to exercise the pinned install instead."
else
	die "no pi CLI found: PI_BIN is unset, there is none at
       $REPO/node_modules/.bin/pi, and none on PATH. This script loads the
       repository's TypeScript through the jiti that ships inside pi.
       Remedy: run 'npm ci --ignore-scripts' in $REPO (or set PI_BIN=<path to pi>)."
fi
[ -x "$PI" ] || die "the pi CLI '$PI' is not executable"

# Refuse an unsupported parser or a different roster before any check runs.
SLATE_ACTIVE_REPO="$REPO" SLATE_ACTIVE_PI="$PI" node --input-type=module - "$(dirname "$0")/record-mutation-roster.mjs" <<'NODE' || die "active owner prerequisites failed — run 'npm ci --ignore-scripts' in $REPO and use that tree's resolver wrapper"
import { pathToFileURL } from "node:url";
const roster = await import(pathToFileURL(process.argv[2]).href);
try {
 roster.assertActiveRosterSource();
 roster.resolveActiveParser();
} catch (error) {
 console.error(error.message);
 process.exitCode = 1;
}
NODE

# Locate the jiti bundled with that pi, the way pi's own module graph resolves
# it, so this works regardless of where pi is installed or how deps are hoisted.
# The pi launcher is usually a symlink; node's realpathSync canonicalises it
# (portable — `readlink -f` is GNU-only) so createRequire walks up into the pi
# package's own node_modules where jiti lives. node prints the underlying error,
# so a failure here names its real cause rather than blaming the pi binary.
JITI="$(node -e 'const {realpathSync}=require("node:fs");const {createRequire}=require("node:module");try{console.log(createRequire(realpathSync(process.argv[1])).resolve("jiti"))}catch(e){console.error(e&&e.message?e.message:String(e));process.exit(9)}' "$PI")" \
	|| die "could not locate jiti (it ships with pi) via $PI — see the node error above"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/slate-resolver.XXXXXX")" || die "could not create a scratch directory"
# INT/TERM exit explicitly after cleanup, the way run-ladder.sh does (WH2):
# without it an interrupted run leaves the shell's own signal disposition to
# decide the exit status.
trap 'rm -rf "$WORK"' EXIT
trap 'rm -rf "$WORK"; exit 130' INT
trap 'rm -rf "$WORK"; exit 143' TERM

physical_work="$(CDPATH= cd -- "$WORK" && pwd -P)" || die "cannot resolve the scratch directory"
WORK="$physical_work"
SLATE_ACTIVE_REPO="$REPO" SLATE_ACTIVE_PI="$PI" node --no-warnings "$(dirname "$0")/resolver-checks.mjs" "$REPO" "$JITI" "$WORK" "$STRICT" ${EXCLUDE_ARGS+"${EXCLUDE_ARGS[@]}"} ${ONLY_ARGS+"${ONLY_ARGS[@]}"}
status=$?
[ "$status" -ne 2 ] || die "resolver driver rejected options or prerequisites (see diagnostic above)"
exit "$status"
