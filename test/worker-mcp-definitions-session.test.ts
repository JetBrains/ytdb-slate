import assert from "node:assert/strict";
import { test } from "node:test";
import {
	emptyObservations, fixture, provider, providerToken, rejected, secret, sessionTimeout, type Input,
} from "./fixtures/worker-mcp-session.ts";

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Run = Awaited<ReturnType<Fixture["run"]>>;
type Row = {
	user?: Input; project?: Input; local?: string[]; remote?: string; authenticated?: boolean;
	trusted?: boolean; codemode?: boolean; direct?: string[]; plain?: boolean;
};
const doc = (mcpServers = {}, autoEnableCodemode?: unknown) => ({ mcpServers, autoEnableCodemode });
const malformed = '{"' + secret;
const timeout = { timeout: sessionTimeout };
const onlyEffects = ({ starts, effects, http, lookups }: Run) => ({ starts, effects, http, lookups });

function expectEffects(f: Fixture, run: Run, row: Row) {
	const labels = [...row.local ?? []].sort();
	assert.deepEqual(run.starts, [...labels.map(label => ({
		executable: process.execPath, args: [f.local(label).args[0], label, "two words"], cwd: f.cwd,
		token: `token-${label}`, env: "fixture-environment",
	})), ...(row.plain ? [{ executable: process.execPath, args: [f.local("plain").args[0]], cwd: f.cwd }] : [])]
		.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
	assert.deepEqual(run.effects, [...labels, ...(row.remote ? [row.remote] : [])].sort().map(label => [label, `token-${label}`]));
	if (row.remote) {
		assert.ok(run.http.some(item => item.method === "initialize"));
		assert.ok(run.http.some(item => item.method === "tools/list"));
		const checkHeaders = (item: Run["http"][number]) => {
			assert.equal(item.path, `/${row.remote}`);
			assert.equal(item.headers["x-fixture-command"], `token-${row.remote}`);
			assert.equal(item.headers["x-fixture-environment"], "fixture-environment");
			assert.equal(item.headers.authorization, row.authenticated ? `Bearer ${providerToken}` : undefined);
		};
		for (const item of run.http) checkHeaders(item);
		f.checkGetHeaders(`/${row.remote}`, checkHeaders);
	}
	else assert.deepEqual(run.http, []);
	assert.deepEqual([...new Set(run.lookups)], row.authenticated ? [provider] : []);
	if (row.codemode !== undefined) assert.equal(run.tools.includes("codemode"), row.codemode);
	if (row.direct) assert.deepEqual(run.tools.filter(name => name.startsWith("mcp__")).sort(), row.direct);
}

async function compare(f: Fixture, row: Row) {
	f.files(row.user, row.project);
	const names = [row.user, row.project].flatMap(input => typeof input === "object" ? Object.keys(input.mcpServers ?? {}) : []);
	const before = f.observations();
	const check = await f.prepare([...new Set([...names, "missing"])]);
	assert.deepEqual(f.observations(), before, "Entry check preparation has no side effects");
	const own = await f.run(undefined, row);
	const slate = await f.run(check, row);
	assert.deepEqual(onlyEffects(slate), onlyEffects(own));
	assert.equal(slate.outcome?.status, "ready");
	assert.equal(JSON.stringify(slate.outcome.outcomes).includes(secret), false);
	for (const run of [own, slate]) expectEffects(f, run, row);
}

const rows: Record<string, (f: Fixture) => Row> = {
	"User definition starts": ({ local }) => ({ user: doc({ one: local("user") }), local: ["user"] }),
	"Trusted project adds and replaces definitions": ({ local }) => ({
		user: doc({ one: local("user"), two: local("control") }),
		project: doc({ one: local("project"), three: local("added") }), local: ["added", "control", "project"],
	}),
	"Untrusted project definition stays inactive": ({ local }) => ({
		user: doc({ one: local("user") }), project: doc({ one: local("project") }), trusted: false, local: ["user"],
	}),
	"Malformed user file leaves the project definition": ({ local }) => ({
		user: malformed, project: doc({ one: local("project") }), local: ["project"],
	}),
	"Malformed project file leaves the user definition": ({ local }) => ({
		user: doc({ one: local("user") }), project: malformed, local: ["user"],
	}),
	"Complete replacement drops omitted environment": ({ local }) => ({
		user: doc({ one: local("user") }),
		project: doc({ one: { command: process.execPath, args: [local("plain").args[0]] } }), plain: true,
	}),
	"Allowed override keeps the connection and replaces tool visibility": ({ local }) => ({
		user: doc({ one: local("user", { exposure: "hidden", toolExposure: { other: "hidden" } }) }),
		project: doc({ one: { exposure: "direct", toolExposure: { probe: "hidden" } } }),
		local: ["user"], direct: ["mcp__one__other"],
	}),
	"Project disables a user definition": ({ local }) => ({
		user: doc({ one: local("user"), two: local("control") }), project: doc({ one: { enabled: false } }), local: ["control"],
	}),
	"Project enables a disabled user definition": ({ local }) => ({
		user: doc({ one: local("user", { enabled: false }) }), project: doc({ one: { enabled: true } }), local: ["user"],
	}),
	"Invalid later definition leaves the user definition": ({ local }) => ({
		user: doc({ one: local("user") }), project: doc({ one: local("invalid", { args: [secret, 1] }) }), local: ["user"],
	}),
	"Invalid later override leaves the user definition": ({ local }) => ({
		user: doc({ one: local("user") }), project: doc({ one: { enabled: secret } }), local: ["user"],
	}),
	"Override with a forbidden field leaves the user definition": ({ local }) => ({
		user: doc({ one: local("user") }), project: doc({ one: { timeout: 1, enabled: false } }), local: ["user"],
	}),
	"Hyphenated name reserves its namespace first": ({ local }) => ({
		user: doc({ "same-name": local("hyphen"), same_name: local("underscore") }), local: ["hyphen"],
	}),
	"Underscore name reserves its namespace first": ({ local }) => ({
		user: doc({ same_name: local("underscore"), "same-name": local("hyphen") }), local: ["underscore"],
	}),
	"Disabled definition reserves its namespace": ({ local }) => ({
		user: doc({ "same-name": local("hyphen", { enabled: false }), control: local("control") }),
		project: doc({ same_name: local("underscore") }), local: ["control"],
	}),
	"Project URL with provider authentication stays inactive": ({ local, remote }) => ({
		user: doc({ one: local("fallback") }), project: doc({ one: remote("denied", { auth: { provider } }) }), local: ["fallback"],
	}),
	"Local project definition does not look up provider authentication": ({ local }) => ({
		project: doc({ one: local("project", { auth: { provider } }) }), local: ["project"],
	}),
	"Allowed override keeps user provider authentication": ({ remote }) => ({
		user: doc({ one: remote("authenticated", { auth: { provider }, exposure: "hidden" }) }),
		project: doc({ one: { exposure: "direct" } }), remote: "authenticated", authenticated: true,
		direct: ["mcp__one__other", "mcp__one__probe"],
	}),
	"Pi resolves HTTP header credentials at connection": ({ remote }) => ({ user: doc({ one: remote("headers") }), remote: "headers" }),
	"Project setting activates the script tool": ({ local }) => ({
		user: doc({ one: local("user") }, false), project: doc({}, true), codemode: true, local: ["user"],
	}),
	"Project false replaces user true for the script tool": ({ local }) => ({
		user: doc({ one: local("user") }, true), project: doc({}, false), codemode: false, local: ["user"],
	}),
	"Wrong project file shape leaves the script tool inactive": ({ local }) => ({
		user: doc({ one: local("user") }, false), project: '{"mcpServers":[],"autoEnableCodemode":true}',
		codemode: false, local: ["user"],
	}),
	"Malformed project file leaves the script tool inactive": ({ local }) => ({
		user: doc({ one: local("user") }, false), project: '{"autoEnableCodemode":true,',
		codemode: false, local: ["user"],
	}),
	"Untrusted project setting leaves the script tool inactive": ({ local }) => ({
		user: doc({ one: local("user") }, false), project: doc({}, true),
		trusted: false, codemode: false, local: ["user"],
	}),
	"Omitted project setting leaves the script tool inactive": ({ local }) => ({
		user: doc({ one: local("user") }, false), project: doc(), codemode: false, local: ["user"],
	}),
	"Invalid project setting leaves the script tool active": ({ local }) => ({
		user: doc({ one: local("user") }, true), project: doc({}, secret), codemode: true, local: ["user"],
	}),
	"Entry check rejects invalid values and accepts unusual entries": ({ local }) => ({
		user: doc({ invalid: local("invalid", { enabled: secret }), broken: rejected,
			constructor: local("constructor", { exposure: "codemode-deferred", unknown: true }),
			unusual: local("unusual", { toolExposure: { probe: "codemode-deferred" } }) }),
		codemode: true, local: ["constructor", "unusual"],
	}),
};

for (const [name, row] of Object.entries(rows)) test(name, timeout, async t => {
	const f = await fixture(t);
	await compare(f, row(f));
});

test("Missing files start no server", timeout, async t => {
	const f = await fixture(t);
	await compare(f, { user: doc({ one: f.local("control") }), local: ["control"] });
	await compare(f, {});
});

test("Only requested and permitted servers start", timeout, async t => {
	const f = await fixture(t);
	f.files(doc({ selected: f.local("selected"), unrequested: f.local("unrequested"),
		unpermitted: f.local("unpermitted"), remote: f.remote("unrequested-http") }));
	const all = await f.run();
	expectEffects(f, all, { local: ["selected", "unrequested", "unpermitted"], remote: "unrequested-http" });
	const slate = await f.run(await f.prepare(["selected", "unpermitted"], ["selected", "unrequested", "remote"]));
	expectEffects(f, slate, { local: ["selected"] });
});

for (const side of ["request", "permission"] as const) {
	test(`Selection requires exact name case in the ${side}`, timeout, async t => {
		const f = await fixture(t);
		f.files(doc({ original: f.local("original"), selected: f.local("selected") }));
		expectEffects(f, await f.run(), { local: ["original", "selected"] });
		const exact = ["original", "selected"];
		const different = ["ORIGINAL", "selected"];
		const check = await f.prepare(side === "request" ? different : exact, side === "permission" ? different : exact);
		expectEffects(f, await f.run(check), { local: ["selected"] });
	});
}

test("Unselected entry reserves its namespace before selection", timeout, async t => {
	const f = await fixture(t);
	f.files(doc({ selected: f.local("selected"), "same-name": f.local("hyphen") }), doc({ same_name: f.local("underscore") }));
	const slate = await f.run(await f.prepare(["selected", "same_name"]));
	expectEffects(f, slate, { local: ["selected"] });
	assert.deepEqual(slate.outcome?.outcomes, [{ category: "configuration problem", server: "same_name" }]);
	f.files(doc({ selected: f.local("selected"), "same-name": f.local("hyphen") }));
	expectEffects(f, await f.run(await f.prepare(["selected", "same_name"])), { local: ["selected"] });
	f.files(doc({ selected: f.local("selected") }), doc({ same_name: f.local("underscore") }));
	expectEffects(f, await f.run(await f.prepare(["selected", "same_name"])), { local: ["selected", "underscore"] });
});

test("Unexpected composition failure starts no server and hides the failure text", timeout, async t => {
	const f = await fixture(t);
	f.files(doc({ one: f.local("control"), rejected: f.local("rejected", { enabled: secret }) }));
	const succeeding = await f.run(await f.prepare(["rejected", "one"]));
	expectEffects(f, succeeding, { local: ["control"] });
	assert.deepEqual(succeeding.outcome?.outcomes, [{ category: "configuration problem", server: "rejected" }]);
	const failed = await f.run(await f.prepare(["rejected", "one"]), { injectFailure: true });
	assert.deepEqual(onlyEffects(failed), emptyObservations);
	assert.deepEqual(failed.outcome, { status: "failed", outcomes: [{ category: "failed" }] });
});

test("Two compositions keep separate name reservations", timeout, async t => {
	const f = await fixture(t);
	const names = ["same-name", "same_name"];
	for (const order of [names, [...names].reverse()]) {
		const first = await f.prepare(names);
		const second = await f.prepare(names);
		for (const [i, check] of [first, second].entries()) {
			const name = order[i]!;
			f.files(doc({ [name]: f.local(name) }));
			expectEffects(f, await f.run(check), { local: [name] });
		}
	}
});
