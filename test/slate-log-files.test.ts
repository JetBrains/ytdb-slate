import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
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
	await assert.rejects(createSlateLog(store)("id", { action: "create", track: 2 }, undefined, undefined, ctx), /interrupted creation.*no-write/);
	await assert.rejects(createSlateLog(store)("id", { action: "append", track: 2, type: "evidence", title: "Check", body: "Text" },
		undefined, undefined, ctx), /interrupted creation.*no-write/);
	assert.deepEqual(readFileSync(second), initial);
	assert.equal(lstatSync(second).nlink, 2);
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
