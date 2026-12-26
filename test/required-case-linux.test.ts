import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { selectRequiredFiles } from "../verification/required-case-roster.ts";

test("Linux required cases pass under the required case reporter", {
	timeout: 30000,
	skip: process.platform !== "linux" && "Requires the Linux required case roster",
}, () => {
		const env: NodeJS.ProcessEnv = { ...process.env, CI: "true", NODE_V8_COVERAGE: undefined };
		delete env.NODE_TEST_CONTEXT;
		const files = [...selectRequiredFiles().keys()];
		assert.ok(files.includes(fileURLToPath(new URL("./slate-status-files.test.ts", import.meta.url))));
		const result = spawnSync(process.execPath, ["--test", "--test-reporter=./verification/required-case-reporter.ts",
			...files], {
			cwd: fileURLToPath(new URL("../", import.meta.url)), env, encoding: "utf8", timeout: 25000,
		});
		assert.equal(result.error, undefined);
		const output = result.stdout + result.stderr;
		assert.equal(result.status, 0, output);
		assert.match(output, /^REQUIRED CASE VERDICT: PASS$/m);
});
