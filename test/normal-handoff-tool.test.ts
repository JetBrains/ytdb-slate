import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createHandoffTool } from "../extension/tools.ts";

test("handoff registration controls exposure, ownership and acceptance", { timeout: 2000 }, async () => {
	const ctx = {} as ExtensionToolContext;
	let registered: ToolDefinition | undefined;
	let active: string[] = [];
	const accepted: unknown[][] = [];
	const pi = {
		registerTool(definition: ToolDefinition) { registered = definition; },
		getAllTools: () => registered ? [registered] : [],
		getActiveTools: () => active,
	} as unknown as ExtensionAPI;
	const tool = createHandoffTool(pi, (...args) => accepted.push(args));
	const call = () => registered!.execute("call", { brief: " brief ", purpose: "post-check" }, undefined, undefined, ctx);
	tool.setEnabled(false);
	assert.equal(registered, undefined);
	assert.deepEqual(tool.allowedNames(), []);
	assert.equal(tool.callRefusal("handoff"), undefined);
	tool.setEnabled(true);
	assert.equal(registered!.exposure, "direct");
	assert.deepEqual(tool.allowedNames(), ["handoff"]);
	assert.equal(tool.withheld("handoff"), true);
	assert.equal(tool.withheld("read"), false);
	assert.match(tool.callRefusal("handoff")!, /not active/);
	await assert.rejects(call, /not active/);
	active = ["handoff"];
	assert.equal(tool.callRefusal("handoff"), undefined);
	const result = await call();
	assert.equal(result.terminate, true);
	assert.match(JSON.stringify(result.content), /Acceptance does not prove a transfer/);
	assert.deepEqual(accepted, [[ctx, "call", " brief ", "post-check"]]);

	for (const brief of [null, 12, false]) assert.throws(() => registered!.prepareArguments!({ brief }), /brief as text/);
	for (const purpose of [null, 12, false]) assert.throws(() => registered!.prepareArguments!({ brief: "brief", purpose }), /purpose as text/);
	const original = registered!;
	registered = { ...original, parameters: { ...original.parameters } };
	assert.deepEqual(tool.allowedNames(), []);
	assert.equal(tool.withheld("handoff"), false);
	assert.equal(tool.callRefusal("handoff"), undefined);
	await assert.rejects(call, /not active/);
	registered = original;
	tool.setEnabled(false);
	assert.equal(registered.exposure, "hidden");
	assert.deepEqual(tool.allowedNames(), []);
	assert.match(tool.callRefusal("handoff")!, /requires orchestrator mode/);
	await assert.rejects(call, /requires orchestrator mode/);
	assert.equal(accepted.length, 1);
});
