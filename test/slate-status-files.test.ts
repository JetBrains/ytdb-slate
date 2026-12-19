import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type test from "node:test";
import { createChangeFolder } from "../extension/artifact-names.ts";
import { createChangeDirectory } from "../extension/slate-files.ts";
import { createSlateStatus } from "../extension/slate-status.ts";
import { SlateStore } from "../extension/state.ts";
import { requiredCase } from "./required-case.ts";

const before = "Earlier\r\n版本!";
const next = "Pending\r\n🌱\nComplete";
const temporary = ".slate-log-status.md-12345678-1234-4234-8234-123456789abc.tmp";

function fixture(t: test.TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "slate-status-file-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const folder = createChangeFolder();
	const dir = createChangeDirectory(cwd, folder);
	rmSync(join(dir, "research-log.md"));
	const path = join(dir, "status.md");
	const store = new SlateStore({} as ExtensionAPI);
	Object.assign(store, { currentChange: folder, changeOwnerSessionId: "owner", orchestratorMode: true });
	const ctx = { cwd, sessionManager: { getSessionId: () => "owner" } };
	const call = (content: string, options?: Parameters<typeof createSlateStatus>[1]) =>
		createSlateStatus(store, options)("id", { content }, undefined, undefined, ctx);
	return { cwd, folder, dir, path, call };
}

function stop(f: ReturnType<typeof fixture>, point: string, content: string) {
	const moduleUrl = (file: string) => JSON.stringify(new URL(file, import.meta.url).href);
	const child = spawnSync(process.execPath, ["--input-type=module", "--eval", `
		import assert from "node:assert/strict";
		import fs from "node:fs";
		import { syncBuiltinESMExports } from "node:module";
		import { createSlateStatus } from ${moduleUrl("../extension/slate-status.ts")};
		import { SlateStore } from ${moduleUrl("../extension/state.ts")};
		const [cwd, folder, stop, content, path, previous] = process.argv.slice(1);
		const expected = Buffer.from(content);
		let publication;
		const { linkSync, renameSync } = fs;
		fs.linkSync = (stage, target) => {
			assert.equal(target, path);
			assert.equal(fs.existsSync(target), false);
			assert.deepEqual(fs.readFileSync(stage), expected);
			linkSync(stage, target);
			assert.deepEqual(fs.readFileSync(target), expected);
			publication = "create-visible";
		};
		fs.renameSync = (stage, target) => {
			assert.equal(target, path);
			assert.deepEqual(fs.readFileSync(target), Buffer.from(previous));
			assert.deepEqual(fs.readFileSync(stage), expected);
			renameSync(stage, target);
			assert.deepEqual(fs.readFileSync(target), expected);
			publication = "replace-visible";
		};
		syncBuiltinESMExports();
		const store = new SlateStore({});
		Object.assign(store, { currentChange: folder, changeOwnerSessionId: "owner", orchestratorMode: true });
		await createSlateStatus(store, { checkpoint(point) {
			if (point !== stop) return;
			assert.equal(publication, point.endsWith("-visible") ? point : undefined);
			process.exit(73);
		} })("id", { content }, undefined, undefined, { cwd, sessionManager: { getSessionId: () => "owner" } });
	`, "--", f.cwd, f.folder, point, content, f.path, before], { encoding: "utf8", timeout: 5000,
		env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: undefined } });
	assert.equal(child.error, undefined);
	assert.equal(child.status, 73, `${point}: ${child.stderr}`);
}

requiredCase("status first creation exposes only complete bytes and recovers its temporary name", { timeout: 12000 }, async (t, complete) => {
	for (const point of ["create-ready", "create-visible"]) {
		const f = fixture(t);
		stop(f, point, next);
		const stages = readdirSync(f.dir).filter(name => name.endsWith(".tmp"));
		assert.equal(stages.length, 1);
		const stage = join(f.dir, stages[0]!);
		assert.deepEqual(readFileSync(stage), Buffer.from(next));
		if (point === "create-ready") {
			assert.equal(existsSync(f.path), false);
			assert.equal(lstatSync(stage).nlink, 1);
		} else {
			const old = lstatSync(f.path, { bigint: true });
			assert.equal(old.nlink, 2n);
			assert.deepEqual(readFileSync(f.path), Buffer.from(next));
			let checked = false;
			await f.call(next, { checkpoint(point) {
				if (point !== "replace-ready") return;
				checked = true;
				const recovered = lstatSync(f.path, { bigint: true });
				assert.deepEqual([recovered.dev, recovered.ino, recovered.nlink], [old.dev, old.ino, 1n]);
				assert.equal(existsSync(stage), false);
				assert.deepEqual(readFileSync(f.path), Buffer.from(next));
			} });
			assert.equal(checked, true);
			assert.equal(lstatSync(f.path).nlink, 1);
			assert.deepEqual(readdirSync(f.dir), ["status.md"]);
			assert.deepEqual(readFileSync(f.path), Buffer.from(next));
		}
	}
	complete();
});

requiredCase("status recovery preserves ineligible names and bytes", {}, async (t, complete) => {
	for (const shape of ["outside", "ordinary", "different", "three"]) {
		const f = fixture(t);
		const bytes = Buffer.from(before);
		const alias = join(shape === "outside" ? f.cwd : f.dir, shape === "outside" ? temporary : "ordinary");
		const stage = join(f.dir, temporary);
		const names = [f.path, alias];
		writeFileSync(f.path, bytes);
		linkSync(f.path, alias);
		if (shape === "different") {
			const unrelated = join(f.dir, "unrelated");
			writeFileSync(stage, bytes);
			linkSync(stage, unrelated);
			names.push(stage, unrelated);
			assert.equal(lstatSync(stage).nlink, 2);
			assert.equal(lstatSync(f.path).nlink, 2);
		}
		if (shape === "three") {
			linkSync(f.path, stage);
			names.push(stage);
		}
		const observe = () => ({
			root: readdirSync(f.cwd).sort(), folder: readdirSync(f.dir).sort(),
			records: names.map(name => {
				const { dev, ino, nlink } = lstatSync(name, { bigint: true });
				return { dev, ino, nlink, bytes: readFileSync(name) };
			}),
		});
		const saved = observe();
		await assert.rejects(f.call(next), /record has multiple names.*no-write/, shape);
		assert.deepEqual(observe(), saved, shape);
	}
	complete();
});

requiredCase("status replacement exposes only complete versions across stops", { timeout: 12000 }, (t, complete) => {
	for (const point of ["replace-ready", "replace-visible"]) {
		const f = fixture(t);
		writeFileSync(f.path, before);
		stop(f, point, next);
		const visible = point === "replace-visible";
		assert.deepEqual(readFileSync(f.path), Buffer.from(visible ? next : before));
		assert.equal(lstatSync(f.path).nlink, 1);
		const stages = readdirSync(f.dir).filter(name => name.endsWith(".tmp"));
		assert.equal(stages.length, visible ? 0 : 1);
		if (stages[0]) assert.deepEqual(readFileSync(join(f.dir, stages[0])), Buffer.from(next));
	}
	complete();
});

requiredCase("status first creation does not replace an occupant", {}, async (t, complete) => {
	const f = fixture(t);
	const occupant = Buffer.from([0xff, 0x00, 0x0d]);
	let placed = false;
	await assert.rejects(f.call(next, { checkpoint(point) {
		if (point !== "create-ready") return;
		writeFileSync(f.path, occupant, { flag: "wx" });
		placed = true;
	} }), /record already exists.*no-write/);
	assert.equal(placed, true);
	assert.deepEqual(readFileSync(f.path), occupant);
	assert.deepEqual(readdirSync(f.dir), ["status.md"]);
	complete();
});
