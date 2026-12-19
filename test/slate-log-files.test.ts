import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChangeFolder } from "../extension/artifact-names.ts";
import { createChangeDirectory } from "../extension/slate-files.ts";
import { SlateStore } from "../extension/state.ts";
import { createSlateLog } from "../extension/slate-log.ts";
import { requiredCase } from "./required-case.ts";

function fixture(t: import("node:test").TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "slate-log-files-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const folder = createChangeFolder();
	return { cwd, folder, path: createChangeDirectory(cwd, folder) };
}

const initial = Buffer.from("# Research log\n");
requiredCase("track log creation publishes complete bytes across interruptions", { timeout: 10000 }, async (t, complete) => {
	const f = fixture(t);
	const storeModule = new URL("../extension/state.ts", import.meta.url).href;
	const logModule = new URL("../extension/slate-log.ts", import.meta.url).href;
	const invoke = async (track: number, point?: string) => {
		const script = `import { SlateStore } from ${JSON.stringify(storeModule)};
		import { createSlateLog } from ${JSON.stringify(logModule)};
		const store = new SlateStore({});
		Object.assign(store, { currentChange: ${JSON.stringify(f.folder)}, changeOwnerSessionId: 'owner', orchestratorMode: true });
		await createSlateLog(store, { checkpoint(point) { if (point === ${JSON.stringify(point)}) process.exit(77); } })
			('id', { action: 'create', track: ${track} }, undefined, undefined,
			{ cwd: ${JSON.stringify(f.cwd)}, sessionManager: { getSessionId: () => 'owner' } });`;
		const env = { ...process.env, NODE_V8_COVERAGE: undefined };
		const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 5000, env });
		assert.equal(result.error, undefined);
		assert.equal(result.status, point === undefined ? 0 : 77, result.stderr);
	};
	const first = join(f.path, "track-1-research-log.md");
	await invoke(1, "create-ready");
	assert.equal(existsSync(first), false);
	await invoke(1);
	assert.deepEqual(readFileSync(first), initial);
	assert.equal(lstatSync(first).nlink, 1);
	const second = join(f.path, "track-2-research-log.md");
	await invoke(2, "create-visible");
	assert.deepEqual(readFileSync(second), initial);
	assert.equal(lstatSync(second).nlink, 2);
	const store = new SlateStore({} as never);
	Object.assign(store, { currentChange: f.folder, changeOwnerSessionId: "owner", orchestratorMode: true });
	const ctx = { cwd: f.cwd, sessionManager: { getSessionId: () => "owner" } };
	const date = new Date(0);
	const log = createSlateLog(store, { now: () => date });
	await log("id", { action: "append", track: 2, type: "evidence", title: "Check", body: "Text" }, undefined, undefined, ctx);
	assert.deepEqual(readFileSync(second), Buffer.concat([initial, Buffer.from(`## [evidence] ${date.toISOString()} — Check\nBody bytes: 4\nText\nEnd of entry.`)]));
	assert.equal(lstatSync(second).nlink, 1);
	await invoke(3, "create-visible");
	const third = join(f.path, "track-3-research-log.md");
	const identity = lstatSync(third, { bigint: true });
	assert.deepEqual(readFileSync(third), initial);
	assert.equal(identity.nlink, 2n);
	await assert.rejects(log("id", { action: "create", track: 3 }, undefined, undefined, ctx),
		{ message: "slate record: record already exists. Write state: no-write." });
	assert.deepEqual(readFileSync(third), initial);
	assert.equal(lstatSync(third, { bigint: true }).ino, identity.ino);
	assert.equal(lstatSync(third).nlink, 1);
	await invoke(4, "create-visible");
	const fourth = join(f.path, "track-4-research-log.md");
	assert.deepEqual(readFileSync(fourth), initial);
	assert.equal(lstatSync(fourth).nlink, 2);
	writeFileSync(join(f.path, "source.md"), "Map");
	const digest = createHash("sha256").update("Map").digest("hex");
	await log("id", { action: "hash", track: 4, file: "source.md", expected: digest, context: "Evidence" }, undefined, undefined, ctx);
	assert.deepEqual(readFileSync(fourth), Buffer.concat([initial, Buffer.from(
		`## [verification] ${date.toISOString()} — Checked record identity\n\nFile: source.md\nChecked SHA-256: ${digest}\n\nContext:\nNote bytes: 8\nEvidence\nEnd of entry.`,
	)]));
	assert.equal(lstatSync(fourth).nlink, 1);

	const stages = (track: number) => readdirSync(f.path).filter(name => name.startsWith(`.slate-log-track-${track}-research-log.md-`));
	assert.equal(stages(1).length, 1);
	for (const track of [2, 3, 4]) assert.deepEqual(stages(track), []);
	for (const track of [5, 6, 7, 8]) {
		const leaf = `track-${track}-research-log.md`;
		const destination = join(f.path, leaf);
		const temporary = `.slate-log-${leaf}-12345678-1234-4234-8234-123456789abc.tmp`;
		const candidate = join(f.path, temporary);
		writeFileSync(destination, initial);
		const arbitrary = join(f.path, `arbitrary-${track}`);
		const alias = track === 5 ? join(f.cwd, temporary) : track === 8 ? candidate :
			track === 6 ? `${candidate}.wrong` : arbitrary;
		linkSync(destination, alias);
		const names = [destination, alias];
		if (track === 7) {
			writeFileSync(candidate, initial);
			const unrelatedAlias = join(f.path, "unrelated-alias");
			linkSync(candidate, unrelatedAlias);
			names.push(candidate, unrelatedAlias);
		}
		if (track === 8) {
			linkSync(destination, arbitrary);
			names.push(arbitrary);
		}
		const before = names.map(name => lstatSync(name, { bigint: true }));
		assert.deepEqual(before.map(stat => stat.nlink), track === 8 ? [3n, 3n, 3n] : names.map(() => 2n));
		assert.equal(before[0]!.ino, before[1]!.ino);
		if (track === 7) {
			assert.notEqual(before[0]!.ino, before[2]!.ino);
			assert.equal(before[2]!.ino, before[3]!.ino);
		}
		for (const name of names) assert.deepEqual(readFileSync(name), initial);
		const directory = readdirSync(f.path);
		await assert.rejects(log("id", { action: "append", track, type: "evidence", title: "Check", body: "Text" },
			undefined, undefined, ctx), { message: "slate record: record has multiple names, possibly due to interrupted creation. Write state: no-write." }, `track ${track}`);
		assert.deepEqual(readdirSync(f.path), directory);
		for (const [index, name] of names.entries()) {
			assert.deepEqual(readFileSync(name), initial);
			const after = lstatSync(name, { bigint: true });
			assert.equal(after.dev, before[index]!.dev);
			assert.equal(after.ino, before[index]!.ino);
			assert.equal(after.nlink, before[index]!.nlink);
		}
	}
	complete();
});

requiredCase("hash refuses alternate names for the destination log", { timeout: 10000 }, async (t, complete) => {
	const f = fixture(t);
	const leaf = "research-log.md";
	const path = join(f.path, leaf);
	writeFileSync(path, initial);
	const identity = lstatSync(path, { bigint: true });
	const store = new SlateStore({} as never);
	Object.assign(store, { currentChange: f.folder, changeOwnerSessionId: "owner", orchestratorMode: true });
	const ctx = { cwd: f.cwd, sessionManager: { getSessionId: () => "owner" } };
	const log = createSlateLog(store);
	const expected = createHash("sha256").update(initial).digest("hex");
	const names = [leaf];
	const alternative = "RESEARCH-LOG.MD";
	if (process.platform === "darwin" || process.platform === "win32" || existsSync(join(f.path, alternative))) {
		names.push(alternative);
	} else {
		t.diagnostic("The Linux test folder does not resolve the alternate letter case. Check the exact name.");
	}
	if (process.platform === "win32") {
		names.push("Research-Log.md");
		for (const file of [leaf + ".", leaf + " "]) {
			if (existsSync(join(f.path, file))) names.push(file);
		}
	}
	for (const file of names) {
		const alias = lstatSync(join(f.path, file), { bigint: true });
		assert.equal(alias.dev, identity.dev);
		assert.equal(alias.ino, identity.ino);
		await assert.rejects(log("id", { action: "hash", file, expected, context: "Evidence" }, undefined, undefined, ctx),
			{ message: "slate record: hash source is the destination log. Write state: no-write." });
		assert.deepEqual(readFileSync(path), initial);
		assert.deepEqual(readFileSync(join(f.path, file)), initial);
	}
	complete();
});

requiredCase("track log creation preserves occupants and checks the fork source", { timeout: 10000 }, async (t, complete) => {
	const f = fixture(t);
	const folder = createChangeFolder();
	const dir = createChangeDirectory(f.cwd, folder, f.folder);
	const store = new SlateStore({} as never);
	Object.assign(store, { currentChange: folder, sourceChange: f.folder, changeOwnerSessionId: "owner", orchestratorMode: true });
	const ctx = { cwd: f.cwd, sessionManager: { getSessionId: () => "owner" } };
	const earlier = join(f.path, "track-1.2-research-log.md");
	const retained = Buffer.from([0xff, 13, 10, 0x41]);
	writeFileSync(earlier, retained);
	const create = (track: string | number, checkpoint?: (point: string) => void) =>
		createSlateLog(store, { checkpoint })("id", { action: "create", track }, undefined, undefined, ctx);
	await create("1.2");
	const written = join(dir, "track-1.2-research-log.md");
	const reference = Buffer.from(`Read-only earlier log: slate-changes/${f.folder}/track-1.2-research-log.md\n`);
	assert.deepEqual(readFileSync(written), reference);
	assert.deepEqual(readFileSync(earlier), retained);
	await assert.rejects(create("1.2"), /already exists/);
	assert.deepEqual(readFileSync(written), reference);
	const occupant = join(dir, "track-2-research-log.md");
	await assert.rejects(create(2, point => { if (point === "create-ready") writeFileSync(occupant, retained); }), /already exists.*no-write/);
	assert.deepEqual(readFileSync(occupant), retained);
	await create(3);
	assert.deepEqual(readFileSync(join(dir, "track-3-research-log.md")), initial);
	symlinkSync(earlier, join(f.path, "track-4-research-log.md"), "file");
	await assert.rejects(create(4), /unsafe record file/);
	assert.equal(existsSync(join(dir, "track-4-research-log.md")), false);
	await assert.rejects(create(5, point => {
		if (point === "create-ready") writeFileSync(join(f.path, "track-5-research-log.md"), retained);
	}), /earlier log changed.*no-write/);
	assert.equal(existsSync(join(dir, "track-5-research-log.md")), false);
	complete();
});
