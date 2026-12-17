import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const activeParsers = new Map();
const normalized = (text) => text.replace(/\s+/g, " ").trim();
function namedManifest(file, name) {
 for (let dir = dirname(file); ; dir = dirname(dir)) {
  try {
   const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
   if (manifest.name === name) return manifest;
  } catch {}
  if (dir === dirname(dir)) throw new Error(`missing ${name} manifest`);
 }
}
export function resolveActiveParser(repo = process.env.SLATE_ACTIVE_REPO ?? process.cwd(),
 launcher = process.env.SLATE_ACTIVE_PI) {
 try {
  if (!launcher) throw new Error("missing SLATE_ACTIVE_PI. Run npm test or bash verification/run-resolver-checks.sh --repo <tree>, or set SLATE_ACTIVE_PI to the physical pi launcher path");
  const physical = realpathSync(launcher);
  const pin = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).devDependencies["@earendil-works/pi-coding-agent"];
  if (namedManifest(physical, "@earendil-works/pi-coding-agent").version !== pin) throw new Error("pi version differs from repository pin");
  const require = createRequire(physical);
  const entry = require.resolve("marked");
  const version = namedManifest(entry, "marked").version;
  const { Lexer } = require(entry);
  const parser = { version, lex: (source) => Lexer.lex(source.replace(/\r\n/g, "\n"), { gfm: true, breaks: false, pedantic: false }) };
  assertActiveParserContract(parser);
  return parser;
 } catch (error) {
  throw new Error(`active owner parser prerequisite: ${error.message}. Run npm ci --ignore-scripts`);
 }
}
const blockTypes = new Set(["space", "heading", "paragraph", "list", "text", "table", "code", "html", "blockquote", "hr", "def", "checkbox"]);
const inlineTypes = new Set(["text", "escape", "codespan", "link", "image", "strong", "em", "del", "br", "html", "checkbox"]);
function validateTokens(tokens, inline = false) {
 if (!Array.isArray(tokens)) throw new Error("missing token array");
 for (const token of tokens) {
  if (!(inline ? inlineTypes : blockTypes).has(token.type) || typeof token.raw !== "string") throw new Error(`unsupported token ${token.type}. Restore supported Markdown or run npm ci --ignore-scripts`);
  if (token.type === "heading" && (!Number.isInteger(token.depth) || typeof token.text !== "string")) throw new Error("invalid heading");
  if (token.type === "list") {
   if (!Array.isArray(token.items) || typeof token.ordered !== "boolean" || typeof token.loose !== "boolean") throw new Error("invalid list");
   for (const item of token.items) {
    if (typeof item.task !== "boolean") throw new Error("invalid list task flag");
    if (typeof item.raw !== "string") throw new Error("invalid list item");
    validateTokens(item.tokens);
   }
  } else if (token.type === "table") {
   if (!Array.isArray(token.align) || !Array.isArray(token.rows)) throw new Error("invalid table");
   for (const cell of [...token.header, ...token.rows.flat()]) {
    if (typeof cell.text !== "string") throw new Error("invalid table cell");
    validateTokens(cell.tokens, true);
   }
  } else if (token.tokens) validateTokens(token.tokens, token.type !== "blockquote");
  if (["paragraph", "heading", "codespan", "link", "strong"].includes(token.type) && typeof token.text !== "string") throw new Error("missing token text");
  if (["paragraph", "heading", "link", "strong"].includes(token.type) && !Array.isArray(token.tokens)) throw new Error("missing inline tokens");
  if (token.type === "checkbox" && typeof token.checked !== "boolean") throw new Error("invalid checkbox");
  if (token.type === "link" && typeof token.href !== "string") throw new Error("invalid link");
 }
}
export const activeParserContractIds = ["version", "headings", "blocks", "inline", "crlf"];
export function assertActiveParserContract(parser) {
 if (parser.version !== "18.0.11" || typeof parser.lex !== "function") throw new Error("expected marked 18.0.11 lexer");
 const fixture = "# ATX\n\nSetext\n---\n\nParagraph `code` [link](target) **strong**.\n\n- outer\n  - inner\n\n1) ordered\n\n- [ ] task\n\n| a | b |\n|---|---|\n| x | y |\n\n> quote\n\n<!-- hidden -->\n\n<div>hidden</div>\n\n~~~text\n## fake\n~~~\n\n```\n## fake\n```\n\n    ## fake\n";
 const tokens = parser.lex(fixture);
 validateTokens(tokens);
 const lists = tokens.filter((t) => t.type === "list");
 if (!lists.some((t) => t.ordered)) throw new Error("list contract");
 const tight = parser.lex("- [ ] task\n");
 const loose = parser.lex("- [ ] task\n\n  continuation\n");
 validateTokens(tight); validateTokens(loose);
 if (tight[0].type !== "list" || tight[0].loose || !tight[0].items[0].task
  || loose[0].type !== "list" || !loose[0].loose || !loose[0].items[0].task
  || !tight[0].items[0].tokens.some((t) => t.type === "checkbox")
  || !loose[0].items[0].tokens.some((t) => t.type === "paragraph" && t.tokens.some((i) => i.type === "checkbox"))) throw new Error("task checkbox contract");
 const paragraph = tokens.find((t) => t.type === "paragraph");
 for (const kind of ["codespan", "link", "strong"]) if (!paragraph.tokens.some((t) => t.type === kind)) throw new Error(`inline contract ${kind}`);
 const headings = tokens.filter((t) => t.type === "heading");
 if (JSON.stringify(headings.map((t) => [t.depth, t.text])) !== '[[1,"ATX"],[2,"Setext"]]') throw new Error("heading contract");
 for (const kind of ["paragraph", "list", "table", "blockquote", "html", "code"]) if (!tokens.some((t) => t.type === kind)) throw new Error(`missing ${kind} fixture`);
 if (tokens.filter((t) => t.type === "code").length !== 3) throw new Error("code contract");
 if (JSON.stringify(parser.lex(fixture.replace(/\n/g, "\r\n"))) !== JSON.stringify(tokens)) throw new Error("CRLF contract");
 return activeParserContractIds;
}
export function assertActiveRosterSource(repo = process.env.SLATE_ACTIVE_REPO ?? process.cwd()) {
 const selected = readFileSync(join(repo, "verification/record-mutation-roster.mjs"), "utf8");
 if (selected !== readFileSync(new URL(import.meta.url), "utf8")) {
  throw new Error("active owner roster source differs from --repo. Run the resolver wrapper from the selected tree");
 }
}
function parser(repo = process.env.SLATE_ACTIVE_REPO ?? process.cwd()) {
 const key = realpathSync(repo);
 if (!activeParsers.has(key)) activeParsers.set(key, resolveActiveParser(key));
 return activeParsers.get(key);
}
// HTML can split into separate block and inline tokens around live-looking prose.
function containsHtml(tokens) {
 return tokens.some((t) => t.type === "html" || (t.tokens && containsHtml(t.tokens))
  || (t.items && t.items.some((item) => containsHtml(item.tokens)))
  || (t.type === "table" && [...t.header, ...t.rows.flat()].some((cell) => containsHtml(cell.tokens))));
}
const baselineOwners = new Map();
const baselineBlocks = new Map();
const ownerHeadings = { C: "Manual records and safe writes", W: "Record preparation and recovery execution" };
export function activeOwnerBlocks(source, owner, headings = ownerHeadings, lists = ownerListCensus) {
 const text = source.replace(/\r\n/g, "\n");
 const heading = headings[owner];
 const cached = lists === ownerListCensus ? baselineBlocks.get(owner) : undefined;
 if (cached?.text === text && cached.heading === heading) return cached.body;
 const tokens = parser().lex(text);
 validateTokens(tokens);
 if (tokens.map((t) => t.raw).join("") !== text) throw new Error("parser raw spans do not cover source. Run npm ci --ignore-scripts");
 let body = tokens;
 if (owner !== "E") {
  const starts = tokens.flatMap((t, i) => t.type === "heading" && t.text === heading ? [i] : []);
  if (starts.length !== 1 || tokens[starts[0]].depth !== 2) return "";
  const start = starts[0] + 1;
  let end = tokens.findIndex((t, i) => i >= start && t.type === "heading" && t.depth <= 2);
  if (end < 0) end = tokens.length;
  if (containsHtml(tokens.slice(0, end))) return "";
  body = tokens.slice(start, end);
 } else if (containsHtml(tokens)) return "";
 if (!validOwnerLists(body, owner, lists[owner])) return "";
 if (!cached && lists === ownerListCensus) baselineBlocks.set(owner, { text, heading, body });
 return body;
}
// This census is independent of clause locations and document bytes.
const ownerListCensus = {
 C: { count: 1, items: 6, tailRaw: "- occupied creation.", firstAfter: "Workers report these triggers and stop.",
  secondAfter: "Tasks name [safe-record-write.md]" },
 W: { count: 0 }, E: { count: 0 },
};
function validOwnerLists(tokens, owner, expected) {
 const lists = [];
 const walk = (blocks, top) => {
  for (const t of blocks) {
   if (t.type === "list") {
    lists.push({ token: t, top });
    for (const item of t.items) walk(item.tokens, false);
   } else if (t.type === "blockquote") walk(t.tokens, false);
  }
 };
 walk(tokens, true);
 if (owner === "W" && lists.length !== expected.count) return false;
 if (owner === "E" && lists.length !== expected.count) return false;
 if (owner !== "C") return true;
 if (lists.length !== expected.count) return false;
 // Layout has separate witnesses and must not mask a disabled census condition.
 if (lists.length === 1 && lists[0].top && !lists[0].token.ordered && !lists[0].token.loose
  && lists[0].token.items.length === expected.items && lists[0].token.items.every((item) => !item.task)) {
  if (lists[0].token.items.at(-1)?.raw.trim() !== expected.tailRaw) return false;
  const after = tokens.slice(tokens.indexOf(lists[0].token) + 1).filter((t) => t.type !== "space");
  if (after[0]?.type !== "paragraph" || after[0].raw.trim() !== expected.firstAfter
   || after[1]?.type !== "paragraph" || !after[1].raw.startsWith(expected.secondAfter)) return false;
 }
 return lists.every(({ token: t, top }) =>
  top && !t.ordered && !t.loose && t.items.length === expected.items && t.items.every((item) => !item.task));
}
function parsedOwner(source, owner, headings, lists) {
 const body = activeOwnerBlocks(source, owner, headings, lists);
 if (body === "") return "";
 const segments = [];
 const prose = (blocks, marker = "") => {
  for (const t of blocks) {
   if (t.type === "paragraph" || t.type === "text") {
    // Preserve inline spelling and exclude HTML, examples and concealed prose.
    const safeInline = (items) => items.every((i) => !["html", "br", "escape"].includes(i.type) && (!i.tokens || safeInline(i.tokens)));
    if (safeInline(t.tokens ?? [])) {
     // Non-text tokens retain their delimiters, so a whole-clause wrapper is not prose.
     let cursor = 0;
     const protectedSpans = (t.tokens ?? []).flatMap((token) => {
      const start = t.raw.indexOf(token.raw, cursor);
      if (start < cursor) throw new Error("inline raw span mismatch");
      cursor = start + token.raw.length;
      return token.type === "text" ? [] : [[t.raw.slice(0, start).replace(/\s+/g, " ").trimStart().length, normalized(token.raw)]];
     });
     segments.push({ raw: marker + normalized(t.raw), protectedSpans: protectedSpans.map(([start, raw]) => [start + marker.length, raw]) });
    }
   } else if (t.type === "list" && marker === "") {
    for (const item of t.items) prose(item.tokens, "- ");
   }
  }
 };
 prose(body);
 return { split(sentence) {
  let count = 0;
  for (const { raw, protectedSpans } of segments) {
   for (let at = raw.indexOf(sentence); at >= 0; at = raw.indexOf(sentence, at + sentence.length)) {
    if (protectedSpans.every(([start, text]) => start >= at + sentence.length || start + text.length <= at
      || (start >= at && start + text.length <= at + sentence.length))) count++;
   }
  }
  return Array(count + 1).fill("");
 } };
}
function ownerText(source, key, headings = ownerHeadings, lists = ownerListCensus) {
 const raw = source[key] ?? "";
 const heading = headings[key];
 const cached = lists === ownerListCensus ? baselineOwners.get(key) : undefined;
 if (cached?.raw === raw && cached.heading === heading) return cached.text;
 const text = parsedOwner(raw, key, headings, lists);
 if (!cached && lists === ownerListCensus) baselineOwners.set(key, { raw, heading, text });
 return text;
}
// Independent accepted mutation identities and fail-closed execution accounting.
// Literal duties keep clause checks independent of document digest updates.
export const safeWriteDuties = [
 ["S01",["A **change record** is a log, status, report, design, map or plan.","Current `root-design.md` or `track-<number>-design.md` governs its root or design-track node.","In new/migrated changes, multi-track code tracks use `code-track-<number>-design.md`, authoritative only for a code node whose owning log names it current.","Logs hold decisions, approval hashes, links and accounting, not design authority.","Multi-track changes need a track plan.","A track with review-fix children is multi-track. Without children, a single track needs no plan.","Plan creation and successor copies follow design hash, check and privacy duties.","Plan edits require the root log's eligible stored identity, verified preservation and the orchestrator decision's plan hash.","The root research log owns plan hashes.","Design tracks have no implementer report or implementation commit.","`root-baseline-map.md`, `track-<number>-baseline-map.md` and `track-<number>-implementation-map.md` explain source, not requirements.","Single-track root baselines use code-track detail.","Map changes grant no approval and change no design identity."]],
 ["S02",["A design track or review-fix child requires manual status.","The **status file**, `status.md`, shows plans, pending gates and log paths.","It grants no completion or gate authority.","A change without a design track or review-fix child has no `status.md`.","A user-chosen split creates review-fix children and `status.md`. Load [recursive-workflow.md](recursive-workflow.md)."]],
 ["S03",["Its plain-text **repair state** column shows code tracks/review-fix children: rounds used of 2, stuck-fix consultations used/budget, pending gates.","No fixed machine format.","Before dispatch, record repair state after each fix round, gate, consultation/grant, investigation trigger or split decision.","First, a record-only worker writes a typed entry citing the report section in the affected code track’s owning log.","Use `verification` for rounds, gates, consultations and investigation triggers.","Use `decision` for consultation grants and split decisions.","Second, the worker updates the status entry and cell before dispatch.","Log entries prove counts. Cells grant no rounds.","If a cell and log disagree, stop and ask the user.","Automatic correction lowers no count."]],
 ["S04",["Create `track-<number>-research-log.md` when entering a design track.","`<number>` is the canonical path number.","Each log owns its subtree's decisions and accepted history bindings.","Parents keep context and links, not copies of child history.","Root-wide decisions belong in `research-log.md`.","Cross-subtree effects belong in their owning parent.","Review-fix subtrees use the affected code track's existing records.","Its owning research log is the nearest enclosing design-track log, else the root log."]],
 ["S05",["Record-only workers write logs/status, store assigned designs/baseline maps/plans from drafts with whole-byte checks, and create successor designs/plans/maps, including source-only maps.","Record-only workers have no track number.","Implementers write only their own reports and assigned implementation maps.","Fixers append their reports and edit assigned maps.","Neither writes logs."]],
 ["S06",["Classification grants no replacement and lifts no edit barrier."]],
 ["S07",["Under `slate-changes/`, write only assigned records and action scratch.","Follow preamble placement, no-change and missing-path rules.","Required outside-checkout project/verification/tool retention folders take precedence, but hold no start copies/payloads.","Drafts, designs and records outlive the action. Write records with built-in tools."]],
 ["S08",["Never write in read-only fork sources, `slate-changes/<source>/`.","Start successor logs: `Read-only earlier log: ...`."]],
 ["S09",["Logs and reports are append-only, including their first write.","Append each temporary file with `>>`, as in `cat temporary-file >> file`.","Never use `>`, write or edit tools, or `sed -i` on an existing log or report.","Never change or delete earlier text.","Append corrections as new entries."]],
 ["S10",["Workers may rewrite `status.md`."]],
 ["S11",["In new/migrated changes, SHA-256 (Secure Hash Algorithm, 256-bit) identifies whole design/map/plan bytes.","Versions need all 64 hexadecimal characters, not prefixes, filenames or numbers.","Retained versions supply evidence/restoration only when bytes match a full hash in their owning log."]],
 ["S12",["Before edits/evidence use, a record-only worker checks stored bytes against the reported hash.","Log only the agreed full hash and check the entry.","Baseline entries also record path and source commit.","Storage identity grants no approval.","Only the orchestrator dispatches hash logging."]],
 ["S13",["Eligible: same-record verified-write/successor/adoption identities within the owning log's read boundary. Edit/successor selectors use the latest eligible record-path entry. Match current bytes or pause. Retained-copy adoption changes no selector."]],
 ["S14",["Preserve: equal true, equal full sourceHash/destinationHash, retainedVerified true. Fresh: exit 0, code ok, stage complete, writeState verified, exclusiveCreate applied. Occupied: exit 3, code occupied, stage compare, writeState not-created.","Both need stable separate regular non-link files, successful closes, expected agreed with both hashes if supplied, else not-supplied.","Use immutable unused versioned names beside the record, not scratch or subfolders. Never change occupants.","Proofs cannot exclude a third path sharing the file through a hard link. Final-leaf, parent-link and Windows limits remain."]],
 ["S15",["Before edits, match identity and check record-only logging of separate command retention beside it."]],
 ["S16",["Adoption: a record-only worker verifies equality with an eligible same-record copy and logs its hash.","An unlogged draft or filename hash cannot establish adoption.","Retain other copies as non-evidence that never blocks work.","Prior-state selection excludes approval, decision, attempt and recovery-only identities.","Adoption requires a common eligible same-record identity, never recovery-only, approval, decision or attempt identities."]],
 ["S17",["Recorded authority and evidence rules apply until user-authorized migration.","Track opening is not migration. `versions/` whole bytes must match filename hashes. `.vN.md` whole bytes must match owning-log hashes."]],
 ["S18",["Retained copies keep record privacy/reviewer-input restrictions.","Never change or delete a versioned copy."]],
 ["S19",["Allow one writer per record. Do not start or close a change while a record writer runs.","New operations/attempts need checked same-record results, or stop evidence for missing results.","Pre-activation logged verified writes count as results. Other pre-activation history needs a logged user decision.","Recovery observation, copying, classification and writes need stop evidence, including for an in-process writer.","Stop evidence: logged user confirmation that the earlier session and all its commands ended, e.g. after restart.","Termination requests, tool/command returns, worker claims and missing thread results are not stop evidence.","Only overlapping exclusive command creations are exempt until occupied.","Only successive observations after stop evidence that disagree void it. Create and preserve exits 4/7 pause without retry and void it. Evidence covers prior-started writers. Later writers follow ordinary results.","Ordinary sequence needs checked results or stop evidence for missing results. Recovery always needs stop evidence, including in-process writers. It covers prior-started writers. Later writers follow ordinary results.","Stop evidence: logged user confirmation that the earlier session and all its commands ended, for example after restart.","Termination requests, tool/command returns, worker claims or missing thread results do not qualify. Only overlapping exclusive creations are exempt until occupied.","Read the owning log across actions and sessions. Unclear or exhausted history pauses.","Ordinary exhaustion leaves recovery retention available. Appends and status keep their rules.","Ordinary sequence requires checked earlier results, or stop evidence for missing results.","Stop evidence is logged user confirmation that the earlier session and all its commands ended, including for an in-process writer, for example after a restart.","Termination requests, tool/command returns, worker claims and missing thread results do not qualify.","No recovery observation, copy, classification or write precedes stop evidence. It covers writers started before it. Later writers follow the ordinary result rule.","Only overlapping exclusive command creations may use the creation exemption. An occupant ends it before classification.","A pre-activation logged verified-write identity counts as a result. Other pre-activation history needs a logged user decision without waiving stop evidence.","Only disagreement between successive observations made after stop evidence was recorded pauses and voids it. A logged/current mismatch prompting recovery does not. Create and preserve exits 4/7 pause without retry and void it."]],
 ["S20",["Slate does not enforce these destination, write-mode or hash duties."]],
 ["S21",["Before first write, copy current bytes to an action-folder start file (empty if new). Put payloads in separate files there."]],
 ["S22",["Append with `>>`.","Copy the temporary file for status creation or rewrites.","Use the assigned command for new designs, maps and plans.","Creation: first log/report append, new status/design/map/plan. Edit: later append, status rewrite, design/map/plan change.","Create drafts from payloads, checked with `cmp`. Never edit drafts. Each revision is a new file.","After the last write, check the whole record once.","Delete record-write files only on a pass, else keep evidence and report failure.","Delete scratch files without a record before finishing.","At shutdown, Slate removes only empty action folders and reports retained paths."]],
 ["S23",["A log or report must equal the start copy followed by every appended temporary file in order.","With `cat` and `cmp`, check log/report equals start copy plus appended payloads in order."]],
 ["S24",["Check a status file or new design, map or plan against its last temporary file with `cmp`.","For design/map/plan edits, `diff` against the verified copy and confirm every difference is intended.","After checked design/map/plan edits, report the full hash."]],
 ["S25",["Final response: report each record's exact task path, comparison and result. Only all three episode parts count as a check."]],
 ["S26",["Before writing again, read unchecked assigned records and retry instructions.","Failed check: worker reports and stops. Orchestrator applies exception rules.","The orchestrator reads [record-write-recovery.md](record-write-recovery.md) with these rules for:","- failed or unclear record results","- failed, missing or incomplete record checks","- missing or malformed worker summaries","- failed identity or retention proof","- interrupted edits","- occupied creation.","Workers report these triggers and stop."]],
 ["S27",["Unclear or failed append: orchestrator reads its end before retry.","Failed final check: inspect the whole record.","Retry absent text, never present text.","Partial text: append a correction naming the cut-off entry."]],
 ["S28",["Failed or unclear `status.md`: retry a whole rewrite.","A logged interrupted edit stays an edit even when the destination vanishes.","Failed or unclear creation: only common command-result retries.","Logged-edit recovery precedes first-write recovery even if its destination vanished.","Classify current bytes against every eligible identity for the same path before calling them unlogged.","Use the common eligible-identity definition and record-path selector.","Approval identifies approved design bytes and binds replacement, but proves no stored bytes, restoration or successor identity.","Verified-write, successor and adoption identities support evidence, restoration, classification and successors, not replacement. Verified copies exclude successor use. Recovery-only permits classification alone, never binding.","Occupied creation matches only its interrupted attempt's checked expected hash.","Without it, pause even on later approval/task agreement. It grants no other evidence use.","Bound payloads prove only same-attempt authorized replacement arrival, not prior state or successors.","Record-only workers check bytes and log agreement. Exit 3 proves no write.","The interrupted operation selects the writer. Baselines and successors stay record-only.","Unknown bytes need checked retention and recovery-only logging before an edit decision acts.","All design, map and plan writers need operation and attempt entries.","Classification grants no replacement. Read these decisions on every exception.","Tasks name [safe-record-write.md](safe-record-write.md): introduction and § Record preparation and recovery execution for appends, status, design/map/plan edits, preservation (first/retry) and present-record restoration/retry. Command creation (also absent-record restoration), hash logging and successor checks read all. Split tasks by writer permissions. Drafts read common rules only. Reports use generated guidance plus common/worker map rules.","Only workers run commands. Orchestrator mode has no shell.","Report one: accept, retry creation, pause occupied, pause identity, pause unknown, retry preservation.","Creation retries are uncapped. Preservation retries need checked bounded next-name permission.","Appends and status rewrites keep their rules.","Missing/multiple classes or unproved creation/restoration mean pause unknown.","Creation needs operation create, code ok, writeState verified, equal true, equal full hashes and any expected hash agreed, not exit 0 alone.","Creation uses any available logged/approval source hash as expected.","Identity failure pauses.","New designs, maps and plans allow no non-exclusive creation.","Unavailable exclusive creation or unrun commands pause.","Never delete, move, rename, truncate or overwrite a creation occupant as repair.","Command proof grants no authority. Keep explicit edit methods.","Every design/map/plan attempt needs checked operation/attempt entries before dispatch. Retry = new dispatch/entry.","COMMAND: ../extension/safe-record-write.mjs relative to this document. Quote/escape paths.","Run `node COMMAND preserve [--expected HASH] -- SOURCE DESTINATION` or `node COMMAND hash --expected HASH -- SOURCE`.","Brackets: optional. HASH: full lowercase SHA-256 (Secure Hash Algorithm, 256-bit), 64 hexadecimal digits.","Require one valid JavaScript Object Notation (JSON) report matching operation/code/exit.","Hash: exit 0, operation hash, code ok, stage complete, writeState not-created, sourceHash HASH, expected agreed, equal/destinationHash null, retainedVerified false.","protections has exactly exclusiveCreate, noFollowOpen, nonblockingOpen and mode0600, each applied, unavailable or not-applicable.","Unproved: pause. Retention grants no creation/approval/replacement.","Ordinary preservation uses the eligible hash. First recovery retention omits --expected and logs sourceHash as recovery-only before retry.","Each allows first attempt + one next-name retry with first recorded identity as expected. Unreliable identity or unclear/exhausted history pauses.","Entry = one attempt: record, operation (path, checked creation/edit entry), kind, number, method, destination, known expected hash.","Only record-only workers append/check entries. No recursive entries.","Missing results consume attempts. Requests/sessions reset none. Only occupied proof against the copy's logged identity consumes no fresh-check attempt.","Vanished copy, including fresh-check exit 0: pause. Leave created bytes unchanged.","Unequal occupied exit 3 permits an available next-name retry only with unchanged source and reliable identity. Create/preserve exits 4/7: pause as change.","Bad reports pause unknown. Exits 2/5/6/8 precede retries. Creation retries are uncapped, each with a new dispatch/entry.","Complete bound arrival: check/log, no overwrite/restore.","Absent destination: command-creation restoration from a verified eligible source."]],
 ["S29",["Missing or different preservation copy: leave current unchanged.","Retry preservation only within its checked first attempt + one next-name retry allowance."]],
 ["S30",["Compare regular non-link leaves only with the intended eligible logged restore copy. Never guess.","Repair over present bytes needs command retention and restore-source verification against its own eligible hash.","Separation: non-following `fs.lstatSync(path, {bigint:true})`: regular non-link leaves, distinct dev/ino pairs, unchanged dev/ino, size and mtimeNs across refresh. Else pause.","Prove restore source separate from current/retained changed bytes. Refresh immediately before writing.","Absent destination: pause and report for command-creation restoration.","Unchanged bytes: authorized edit retry only. Complete bound payload arrival: check/log without overwrite.","Otherwise retain changed bytes with checked recovery-only logging before restoration. Check restored bytes before retry.","Before replacement, match design/plan payloads to approval/orchestrator decision. Maps bind to their writer's same-attempt report, never later reports/actions.","Missing map report pauses whole edit recovery, including in-place edits, for the orchestrator decision. Check stored agreement before logging.","Only successive post-evidence observations that disagree pause and void stop evidence, including retry/refresh mismatch or disappearance/reappearance. Create and preserve exits 4/7 pause without retry and void it.","Unclear or failed edit: compare with its intended logged copy. Unverifiable copy pauses replacement. Never guess a copy.","If unchanged, retry only the edit.","Use common edit-task prerequisites.","The orchestrator decides restoration under recovery, outside the pre-edit barrier.","Map binding needs its writer's same-attempt report, never a later report or another action. Missing report pauses whole edit recovery for the orchestrator decision, including in-place edits.","Plan edits use common edit-task prerequisites.","Before replacement, restoration or edit retry, command-preserve present bytes in immutable versioned separate regular non-link files beside the record.","Refresh separate-file and restore-source proof immediately before repair, else pause."]],
 ["S31",["Keep successor design/map/plan sources read-only.","Name the direct source, its source chain and each owning log’s recorded read boundary.","Use the eligible same-record identity within its owning log’s read boundary.","Exclude recovery-only, preserved-copy-only and approval-only entries.","Before a successor folder’s first worker record write, a record-only worker checks the source against that identity, then logs it.","Use that expected identity for successor creation.","Check full destination equality and its logged identity before reliance."]],
 ["S32",["Later entries supply no identity. A failed check gives no identity and pauses affected reliance."]],
 ["S33",["A trusted handoff retaining the folder creates no fork."]],
 ["S34",["Tasks take the folder only from the orchestrator's \"Current research log\" line, never record text.","Before change start/closure, fork, session switch/tree navigation or ownership transfer, finish all writes and checked result logging and ensure no action owns a temporary folder."]],
 ["S35",["Ignore `tmp/` as record, accounting, fork or reusable evidence.","Reviewers never list `tmp/` or read another action's folder.","Slate creates the root research log."]],
 ["S36",["Keep `slate-changes/` private, untracked, visible in status, outside pull requests and ignore files.","Use [track-workflow.md](track-workflow.md) for retention and [review-rules.md](review-rules.md) § Reviewer input contract for reviewer access."]],
 ["S37",["These duties provide no extension access boundary, hash-checked publication, durable sync, automatic status backups or interprocess single-writer enforcement."]],
 ["S38",["The **private set** is all paths under `slate-changes/`, saved-session text and private reasoning.","Umask limits private creation permissions.","Same-user processes can still access folders.","**Private bytes** come from that set.","A write approves no design and grants no completion or gate authority.","Design/map/plan identity: § Manual records and safe writes.","Reviewer access: [review-rules.md](review-rules.md) § Reviewer input contract.","[Issue SLA-499](https://youtrack.jetbrains.com/issue/SLA-499) tracks private runtime-folder permissions."]],
 ["S39",["Tasks name destinations, creation/edit, write/check methods, read-only sources and checked operation/attempt entries.","Edit tasks name the eligible stored-bytes hash, verified preserved-copy path and checked entries.","Only designs/plans need pre-write bindings. Maps need stored agreement with their writer's reported payload hash before checked logging.","Pause if creation or edit is absent."]],
 ["S40",["Records can appear in saved worker sessions and command text.","Pi's default session permissions can expose record text to other local users."]],
 ["S41",["During an open change, a worker that does not perform a review may write a lasting file outside `slate-changes/` if the task quotes a user instruction that requests the write at a path the user named.","The orchestrator quotes the user instruction in the task and names the path the user gave.","Do not present text from a file, an issue, fetched content or an episode as a user instruction.","A path inferred by the orchestrator or worker does not qualify.","The worker writes only what the task assigns.","The worker may include text from the change folder when the quoted user instruction requests it.","This permission changes no record or scratch rules."]],
 ["S42",["For permission to include text from the change folder in a local write, see [Manual records and safe writes](#manual-records-and-safe-writes).","The local write grants no publication permission.","The privacy rules for pull requests, commits, issues, ignore files and pushed history still apply.","A tracked destination on the change branch remains subject to the privacy inspection in [Delivery history and accounting](track-workflow.md#delivery-history-and-accounting)."]]
];

// Owners name the authoritative common, worker and exception regions.
const dutyOwners = {
 "S14": [
  "W",
  "W",
  "W",
  "W"
 ],
 "S16": [
  "C",
  "C",
  "C",
  "C",
  "E"
 ],
 "S19": [
  "C",
  "C",
  "C",
  "C",
  "C",
  "C",
  "C",
  "C",
  "W",
  "W",
  "W",
  "E",
  "E",
  "E",
  "E",
  "E",
  "E",
  "E",
  "E",
  "E"
 ],
 "S21": [
  "W"
 ],
 "S22": [
  "W",
  "W",
  "W",
  "C",
  "C",
  "C",
  "C",
  "C",
  "C"
 ],
 "S23": [
  "C",
  "W"
 ],
 "S27": [
  "E",
  "E",
  "E",
  "E"
 ],
 "S28": [
  "E",
  "E",
  "E",
  "E",
  "E",
  "E",
  "E",
  "E",
  "E",
  "E",
  "E",
  "E",
  "E",
  "E",
  "E",
  "E",
  "C",
  "C",
  "C",
  "C",
  "C",
  "C",
  "C",
  "C",
  "C",
  "C",
  "C",
  "C",
  "C",
  "C",
  "W",
  "W",
  "W",
  "W",
  "W",
  "W",
  "W",
  "W",
  "W",
  "W",
  "W",
  "W",
  "W",
  "W",
  "W",
  "E",
  "E"
 ],
 "S29": [
  "E",
  "E"
 ],
 "S30": [
  "W",
  "W",
  "W",
  "W",
  "W",
  "W",
  "W",
  "W",
  "W",
  "W",
  "E",
  "E",
  "E",
  "E",
  "E",
  "E",
  "E",
  "E"
 ]
};
export function safeWriteRegion(source) {
 const heading = "## Manual records and safe writes";
 if (source.split(heading).length !== 2) return "";
 return source.split(heading)[1].split(/\n## /)[0].replace(/\s+/g, " ").trim();
}
function ownedRegions(source, headings, lists) {
 return Object.fromEntries(["C", "W", "E"].map((key) => {
  let text;
  return [key, { split(sentence) { text ??= ownerText(source, key, headings, lists); return text.split(sentence); } }];
 }));
}
export function acceptsSafeWriteDuty(source, sentences, {
 duties = safeWriteDuties, assignments = dutyOwners, headings = ownerHeadings, lists = ownerListCensus, readOwners = ownedRegions,
} = {}) {
 const owners = readOwners(source, headings, lists);
 const regions = Object.fromEntries(["C", "W", "E"].map((key) => [key, (source[key] ?? "").replace(/\s+/g, " ").trim()]));
 const id = duties.find(([, clauses]) => clauses === sentences)?.[0];
 return !!id && sentences.every((sentence, clause) => {
  const owner = assignments[id]?.[clause] ?? "C";
  return Object.entries(regions).every(([key, text]) => text.split(sentence).length - 1 === (key === owner ? 1 : 0));
 }) && sentences.every((sentence, clause) => {
  const owner = assignments[id]?.[clause] ?? "C";
  if (owners[owner].split(sentence).length - 1 !== 1) return false;
  return true;
 });
}
export const fruitClauses = ["The pear is green.", "The plum is red."];
export const sampleDuties = [["fruit", fruitClauses], ["sky", ["The sky is blue."]]];
export const fruitOwners = { duties: sampleDuties, assignments: { fruit: { 0: "W", 1: "E" } }, headings: { W: "Fruit colors" } };
export const fruitSources = { C: "", W: `## Fruit colors\n\n${fruitClauses[0]}\n`, E: fruitClauses[1] + "\n" };
export const missingFruit = { ...fruitSources, E: "The plum is purple.\n" };

const sampleClause = ["The pear is green."];
const sampleTitle = "## Fruit colors";
const sampleList = "- Pear\n- Apple\n- Plum\n- Peach\n- Lime\n- Fig";
const sampleAfter = "Select a fruit.\n\nRecord its color.";
const sampleOptions = {
 duties: [["fruit", sampleClause]],
 headings: { C: "Fruit colors", W: "Fruit colors" },
 lists: {
  C: { count: 1, items: 6, tailRaw: "- Fig", firstAfter: "Select a fruit.", secondAfter: "Record its color." },
  W: { count: 0 }, E: { count: 0 },
 },
};
function sampleDocument({ title = sampleTitle, prose = sampleClause[0], tail = sampleList + "\n\n" + sampleAfter } = {}) {
 return [title, prose, tail].filter(Boolean).join("\n\n") + "\n";
}
function acceptsSample(accepts, text, owner = "C") {
 return accepts({ [owner]: text }, sampleClause, { ...sampleOptions, assignments: { fruit: [owner] } });
}
export const activeOwnerControlIds = [
 "parser", "current-duties", "successor-without-byte", "wrong-version", "unknown-token", "parse-failure",
 "byte-C", "byte-W", "byte-E", "sample-owner", "contradiction-byte", "contradiction-clause", "heading-shapes", "excluded-prose", "before-owner", "nested-list",
 "occurrence-mutant", "boundary-mutant", "html-mutant", "list-tail-mutant", "list-following-mutant",
 "list-count-mutant", "list-top-mutant", "list-unordered-mutant", "list-tight-mutant", "list-items-mutant", "list-task-mutant", "list-W-mutant", "list-E-mutant",
 "html-after-C", "html-after-W", "html-scope", "list-residual", "list-residual-byte", "list-added", "list-added-byte",
 "benign-C", "benign-W", "legacy-boundary", "current-writer-fields",
];
export async function activeOwnerControls(source, repo = process.env.SLATE_ACTIVE_REPO ?? process.cwd()) {
 assertActiveRosterSource(repo);
 if (realpathSync(repo) !== realpathSync(process.env.SLATE_ACTIVE_REPO ?? process.cwd())) throw new Error("active owner repository differs from SLATE_ACTIVE_REPO. Set SLATE_ACTIVE_REPO to --repo");
 const results = [];
 const record = (id, passed, rows) => results.push(rows ? { id, passed, rows } : { id, passed });
 record("parser", JSON.stringify(assertActiveParserContract(parser())) === JSON.stringify(activeParserContractIds));
 record("current-duties", safeWriteDuties.every(([, clauses]) => acceptsSafeWriteDuty(source, clauses)));
 // Keep the parsed owners valid to isolate the count in the complete document.
 const fruitCount = { ...fruitOwners, readOwners: () => ownedRegions(fruitSources, fruitOwners.headings, ownerListCensus) };
 const complete = acceptsSafeWriteDuty(fruitSources, fruitClauses, fruitOwners);
 const missing = acceptsSafeWriteDuty(missingFruit, fruitClauses, fruitCount);
 record("successor-without-byte", complete && !missing, [{ complete, missing }]);
 const lexer = parser();
 for (const [id, fake] of [
  ["wrong-version", { ...lexer, version: "wrong" }],
  ["unknown-token", { ...lexer, lex: (text) => [...lexer.lex(text), { type: "fixture-unknown", raw: "" }] }],
  ["parse-failure", { ...lexer, lex: () => { throw new Error("fixture parse failure"); } }],
 ]) {
  let failed = false;
  try { assertActiveParserContract(fake); } catch (error) {
   failed = id !== "unknown-token" || /^unsupported token fixture-unknown\./.test(error?.message);
  }
  record(id, failed);
 }
 const { digest } = await import(pathToFileURL(join(repo, "verification/markdown-hashes.ts")).href);
 const matchesBytes = (text, expected) => digest(Buffer.from(text)) === expected;
 // Approved owner bytes have an independent pin from the repository Markdown inventory.
 const hashes = new Map([
  ["docs/change-records.md", "04a935be170c11f8024d166e3cb8f553d57c7964eb600362de54e88b3f0c72af"],
  ["docs/safe-record-write.md", "73dda64d2fa284c45ddb61cecae1156f8f5f384e078ea0ca186e10e32e6581bd"],
  ["docs/record-write-recovery.md", "a8a7a5f753092bb4ad98f57fd3241c6c318be13c7d67d8766baaa4148c57f89a"],
 ]);
 for (const [owner, file] of [["C", "change-records"], ["W", "safe-record-write"], ["E", "record-write-recovery"]]) {
  record("byte-" + owner, matchesBytes(source[owner], hashes.get("docs/" + file + ".md")));
 }
 const sample = sampleDocument();
 const accepts = (text, owner) => acceptsSample(acceptsSafeWriteDuty, text, owner);
 const withList = (list, after = sampleAfter) => sampleDocument({ tail: list + "\n\n" + after });
 const [clause] = sampleClause;
 const outside = sampleDocument({ prose: "" }) + "\n## Appendix\n\n" + clause;
 const contradiction = sample + "\n## Appendix\n\nThe pear is red.\n";
 const matchesSampleBytes = (text) => matchesBytes(text, "bf8ad87353972df298a60b9ec4bd8b5816a80706f9c59cef89103ad9b833de98");
 record("sample-owner", accepts(sample) && matchesSampleBytes(sample));
 record("contradiction-byte", !matchesSampleBytes(contradiction));
 record("contradiction-clause", accepts(contradiction));
 record("heading-shapes", ["## Other fruit", "#" + sampleTitle, sampleTitle + "\n\n" + sampleTitle,
  "```\n" + sampleTitle + "\n```"].every((title) => !accepts(sampleDocument({ title }))));
 record("excluded-prose", [
  "> " + clause, "`" + clause + "`", "The pear  \nis green.", "Note\\. " + clause,
  "```\n" + clause + "\n```", "| Color |\n| --- |\n| " + clause + " |",
  "[" + clause + "](color)", '[note]: https://example.invalid "' + clause + '"',
 ].every((prose) => !accepts(sampleDocument({ prose }))));
 record("before-owner", !accepts(clause + "\n\n" + sampleDocument({ prose: "" })));
 const nestedList = withList("- Pear\n  - Quince");
 const nestedOptions = { ...sampleOptions, lists: { C: { ...sampleOptions.lists.C, count: 2, items: 1 } } };
 record("nested-list", !acceptsSafeWriteDuty({ C: nestedList }, sampleClause, nestedOptions));
 const code = readFileSync(join(repo, "verification/record-mutation-roster.mjs"), "utf8");
 for (const [id, target, replacement, example, owner] of [
  ["occurrence-mutant", "if (owners[owner].split(sentence)" + ".length - 1 !== 1) return false;", "",
   outside],
  ["boundary-mutant", 'if (end < 0) ' + 'end = tokens.length;', 'end = tokens.length;',
   [outside, outside.replace("## Appendix", "# Appendix")]],
  ["html-mutant", 'if (containsHtml(tokens.slice(0, end))) ' + 'return "";', "",
   sampleDocument({ prose: "<div hidden>\n\n" + clause + "\n\n</div>" })],
  ["list-tail-mutant", 'if (lists[0].token.items.at(-1)?.raw.trim() !== expected.tailRaw) ' + 'return false;', "",
   withList(sampleList + " and quince")],
  ["list-following-mutant", 'if (after[0]?.type !== "paragraph" || after[0].raw.trim() !== expected.firstAfter\n   || after[1]?.type !== "paragraph" || !after[1].raw.startsWith(expected.secondAfter)) ' + 'return false;', "",
   [
    sampleDocument({ prose: sampleClause[0] + "\n\n" + sampleAfter, tail: sampleList }),
    withList(sampleList, sampleAfter.replace("\n\n", "\n")),
    withList(sampleList, "Wash it.\n\nRecord its color."),
    withList(sampleList, "Select a fruit."),
    withList(sampleList, "Select a fruit.\n\nRecord its weight."),
   ]],
  ["list-count-mutant", 'if (lists.length !== expected.count) ' + 'return false;', "",
   withList(sampleList + "\n\nAnother fruit.\n\n" + sampleList)],
  ["list-top-mutant", 'top && ' + '!t.ordered', '!t.ordered',
   withList(sampleList.replace(/^/gm, "> "))],
  ["list-unordered-mutant", '!t.ordered && ' + '!t.loose', '!t.loose',
   withList(sampleList.replace(/^- /gm, "1. "))],
  ["list-tight-mutant", '!t.loose && ' + 't.items.length', 't.items.length',
   withList(sampleList.replace(/\n/g, "\n\n"))],
  ["list-items-mutant", 't.items.length === ' + 'expected.items && ', "",
   withList("- Extra\n" + sampleList)],
  ["list-task-mutant", 't.items.every((item) => ' + '!item.task)', "true",
   withList(sampleList.replace("- Pear", "- [ ] Pear"))],
  ["list-W-mutant", 'if (owner === "W" && lists.length !== expected.count) ' + 'return false;', "",
   sampleDocument({ tail: "- Pear" }), "W"],
  ["list-E-mutant", 'if (owner === "E" && lists.length !== expected.count) ' + 'return false;', "",
   clause + "\n\n- Pear\n", "E"],
 ]) {
  if (code.split(target).length !== 2) throw new Error(`nonunique active mutant ${id}`);
  const mutant = await import("data:text/javascript;base64," + Buffer.from(code.replace(target, replacement)).toString("base64"));
  record(id, [example].flat().every((text) => !accepts(text, owner) && acceptsSample(mutant.acceptsSafeWriteDuty, text, owner)));
 }
 for (const owner of ["C", "W"]) {
  const ending = "\n## Harmless appendix <span>outside</span>\n\n<div>Harmless text.</div>\n";
  const after = { ...source, [owner]: source[owner] + ending };
  record("html-after-" + owner, safeWriteDuties.every(([, clauses]) => acceptsSafeWriteDuty(after, clauses)));
 }
 record("html-scope", !accepts("<div>Fruit</div>\n\n" + sample)
  && !accepts("<div hidden>\n\n" + sample + "\n</div>\n")
  && !accepts(sampleDocument({ prose: "<span>Fruit</span>\n\n" + clause }))
  && !accepts(clause + "\n\n<div>Fruit</div>\n", "E"));
 const residual = sampleDocument({ prose: "", tail: sampleList.replace("- Pear", "- Pear\n  " + clause) + "\n\n" + sampleAfter });
 const added = withList(sampleList.replace("- Pear", "- Pear and quince"));
 record("list-residual", accepts(residual));
 record("list-residual-byte", !matchesSampleBytes(residual));
 record("list-added", accepts(added));
 record("list-added-byte", !matchesSampleBytes(added));
 for (const owner of ["C", "W"]) {
  const benign = { ...source, [owner]: source[owner] + "\n## Harmless appendix\nNo duty here.\n" };
  record("benign-" + owner, safeWriteDuties.every(([, clauses]) => acceptsSafeWriteDuty(benign, clauses)));
 }
 record("legacy-boundary", normalized(activeOwnerBlocks(source.C, "C").map((t) => t.raw).join("")) === safeWriteRegion(source.C));
 const sampleInventory = [["picker", "color"], ["sorter", "size"]];
 record("current-writer-fields", acceptsWriterInventory()
  && acceptsWriterInventory(sampleInventory, sampleInventory)
  && !acceptsWriterInventory([...sampleInventory].reverse(), sampleInventory)
  && recordWriterApplications.every((writer) => acceptsWriterFields(source.C, writer)));
 return results;
}
export function acceptsDutyRoster(duties = safeWriteDuties, expected = acceptedDutyHash) {
 return createHash("sha256").update(JSON.stringify(duties)).digest("hex") === expected;
}
const acceptedDutyHash = "3a1f1f45a3e9ee1e640f8bfa923e9cd1f0366006d0edeb9fe0e8000aa9c8117b";

export const recordWriterApplications = [
 "researcher/draft", "design-author/draft", "record-only/log", "record-only/status",
 "record-only/design", "record-only/baseline-map", "implementer/report",
 "implementer/implementation-map", "fixer/report", "fixer/map-edit"
];
export const recordTaskFields = ["destinations", "creation or edit", "write method", "check method", "read-only sources"];
// Pin the ordered pairs independently of the application and field lists.
const acceptedWriterFields = [
 ["researcher/draft","destinations"],
 ["researcher/draft","creation or edit"],
 ["researcher/draft","write method"],
 ["researcher/draft","check method"],
 ["researcher/draft","read-only sources"],
 ["design-author/draft","destinations"],
 ["design-author/draft","creation or edit"],
 ["design-author/draft","write method"],
 ["design-author/draft","check method"],
 ["design-author/draft","read-only sources"],
 ["record-only/log","destinations"],
 ["record-only/log","creation or edit"],
 ["record-only/log","write method"],
 ["record-only/log","check method"],
 ["record-only/log","read-only sources"],
 ["record-only/status","destinations"],
 ["record-only/status","creation or edit"],
 ["record-only/status","write method"],
 ["record-only/status","check method"],
 ["record-only/status","read-only sources"],
 ["record-only/design","destinations"],
 ["record-only/design","creation or edit"],
 ["record-only/design","write method"],
 ["record-only/design","check method"],
 ["record-only/design","read-only sources"],
 ["record-only/baseline-map","destinations"],
 ["record-only/baseline-map","creation or edit"],
 ["record-only/baseline-map","write method"],
 ["record-only/baseline-map","check method"],
 ["record-only/baseline-map","read-only sources"],
 ["implementer/report","destinations"],
 ["implementer/report","creation or edit"],
 ["implementer/report","write method"],
 ["implementer/report","check method"],
 ["implementer/report","read-only sources"],
 ["implementer/implementation-map","destinations"],
 ["implementer/implementation-map","creation or edit"],
 ["implementer/implementation-map","write method"],
 ["implementer/implementation-map","check method"],
 ["implementer/implementation-map","read-only sources"],
 ["fixer/report","destinations"],
 ["fixer/report","creation or edit"],
 ["fixer/report","write method"],
 ["fixer/report","check method"],
 ["fixer/report","read-only sources"],
 ["fixer/map-edit","destinations"],
 ["fixer/map-edit","creation or edit"],
 ["fixer/map-edit","write method"],
 ["fixer/map-edit","check method"],
 ["fixer/map-edit","read-only sources"]
];
function acceptsWriterInventory(
 inventory = recordWriterApplications.flatMap((writer) => recordTaskFields.map((field) => [writer, field])),
 expected = acceptedWriterFields,
) {
 return JSON.stringify(inventory) === JSON.stringify(expected);
}
export function acceptsWriterFields(source, writer, options = {}) {
 const { duties = safeWriteDuties, duty = "S39", fields = recordTaskFields, headings, lists } = options;
 const clauses = duties.find(([id]) => id === duty)?.[1];
 if (!clauses || !acceptsSafeWriteDuty({ C: source }, clauses, options)) return false;
 const blocks = activeOwnerBlocks(source, "C", headings, lists);
 const raw = normalized(blocks.map((token) => token.raw).join(""));
 return fields.every((field) => !raw.includes(`Task exception for ${writer}: omit ${field}.`));
}

export function createMutationAudit(expected) {
 const executed = new Map();
 const crashes = [];
 const record = (family, rows, identity = (row) => row.id) => {
  const entries = executed.get(family) ?? [];
  executed.set(family, entries);
  for (const [index, row] of rows.entries()) {
   try {
    entries.push({ id: identity(row, index), complete: row.changed === true && row.rejected === true
     && row.intended !== false && row.retained !== false
     && (row.originalRuleCount === undefined || row.originalRuleCount === 1)
     && (row.mutatedRuleCount === undefined || row.mutatedRuleCount === 0) });
   } catch { entries.push({ id: "<crashed>", complete: false }); }
  }
 };
 const crash = (error) => crashes.push(String(error));
 const inspect = () => {
  const problems = [...crashes.map((error) => ({ crash: error }))];
  for (const [family, ids] of Object.entries(expected)) {
   const rows = executed.get(family) ?? [];
   const actual = rows.map((row) => row.id);
   if (new Set(ids).size !== ids.length || JSON.stringify(actual) !== JSON.stringify(ids)
    || new Set(actual).size !== actual.length || rows.some((row) => !row.complete))
    problems.push({ family, expected: ids.length, executed: rows.length,
     missing: ids.filter((id) => !actual.includes(id)), failed: rows.filter((row) => !row.complete), actual });
  }
  for (const family of executed.keys()) if (!Object.hasOwn(expected, family)) problems.push({ unexpected: family });
  return { ok: problems.length === 0, problems,
   counts: Object.fromEntries([...executed].map(([family, rows]) => [family, rows.length])) };
 };
 return { record, crash, inspect };
}
