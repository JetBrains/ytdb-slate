import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeWorkflowConfig } from "../extension/state.ts";

function sanitize(raw: unknown): { result: ReturnType<typeof sanitizeWorkflowConfig>; warnings: string[] } {
  const warnings: string[] = [];
  const result = sanitizeWorkflowConfig(raw, (warning) => warnings.push(warning));
  return { result, warnings };
}

test("workflow deferred-issue prompt accepts true", () => {
  const { result, warnings } = sanitize({ followUpIssues: true });
  assert.equal(result.followUpIssues, true);
  assert.equal(result.routingRecommendations, false);
  assert.deepEqual(warnings, []);
});

test("workflow deferred-issue prompt accepts false", () => {
  const { result, warnings } = sanitize({ followUpIssues: false });
  assert.equal(result.followUpIssues, false);
  assert.equal(result.routingRecommendations, false);
  assert.deepEqual(warnings, []);
});

test("workflow deferred-issue prompt defaults to false when the key is absent", () => {
  const { result, warnings } = sanitize({});
  assert.equal(result.followUpIssues, false);
  assert.equal(result.routingRecommendations, false);
  assert.deepEqual(warnings, []);
});

test("workflow deferred-issue prompt defaults to false when workflow is absent", () => {
  const { result, warnings } = sanitize(undefined);
  assert.deepEqual(result, { followUpIssues: false, routingRecommendations: false, asyncThreadScheduling: false, inSessionHandoff: false });
  assert.deepEqual(warnings, []);
});

test("workflow deferred-issue prompt defaults to false when workflow is null", () => {
  const { result, warnings } = sanitize(null);
  assert.deepEqual(result, { followUpIssues: false, routingRecommendations: false, asyncThreadScheduling: false, inSessionHandoff: false });
  assert.deepEqual(warnings, []);
});

test("workflow deferred-issue prompt defaults to false when workflow is an array", () => {
  const { result, warnings } = sanitize([]);
  assert.deepEqual(result, { followUpIssues: false, routingRecommendations: false, asyncThreadScheduling: false, inSessionHandoff: false });
  assert.deepEqual(warnings, []);
});

test("workflow deferred-issue prompt defaults to false when workflow is a string", () => {
  const { result, warnings } = sanitize("invalid workflow");
  assert.deepEqual(result, { followUpIssues: false, routingRecommendations: false, asyncThreadScheduling: false, inSessionHandoff: false });
  assert.deepEqual(warnings, []);
});

test("workflow deferred-issue prompt defaults to false when workflow is a number", () => {
  const { result, warnings } = sanitize(42);
  assert.deepEqual(result, { followUpIssues: false, routingRecommendations: false, asyncThreadScheduling: false, inSessionHandoff: false });
  assert.deepEqual(warnings, []);
});

test("workflow deferred-issue prompt warns and defaults to false for a non-boolean value", () => {
  const { result, warnings } = sanitize({ followUpIssues: "yes" });
  assert.equal(result.followUpIssues, false);
  assert.equal(result.routingRecommendations, false);
  assert.deepEqual(warnings, [
    'slate: ignoring workflow.followUpIssues "yes". Expected true or false. Slate uses false.',
  ]);
});

test("workflow sanitization preserves draftPRs beside deferred-issue prompt", () => {
  const { result, warnings } = sanitize({ draftPRs: "unchanged", followUpIssues: true });
  assert.equal(result.draftPRs, "unchanged");
  assert.equal(result.followUpIssues, true);
  assert.equal(result.routingRecommendations, false);
  assert.deepEqual(warnings, []);
});

test("workflow deferred-issue prompt renders a symbol through the string fallback", () => {
  const { result, warnings } = sanitize({ followUpIssues: Symbol("unsupported") });
  assert.equal(result.followUpIssues, false);
  assert.deepEqual(warnings, [
    "slate: ignoring workflow.followUpIssues Symbol(unsupported). Expected true or false. Slate uses false.",
  ]);
});

test("workflow deferred-issue prompt contains an unprintable fallback value", () => {
  const value = {
    toJSON: () => undefined,
    [Symbol.toPrimitive]: () => { throw new Error("cannot render"); },
  };
  const { result, warnings } = sanitize({ followUpIssues: value });
  assert.equal(result.followUpIssues, false);
  assert.deepEqual(warnings, [
    "slate: ignoring workflow.followUpIssues [unprintable object]. Expected true or false. Slate uses false.",
  ]);
});

test("workflow deferred-issue prompt contains a deeply nested invalid value", () => {
  let value: Record<string, unknown> = {};
  for (let depth = 0; depth < 100_000; depth += 1) value = { nested: value };
  const { result, warnings } = sanitize({ followUpIssues: value });
  assert.equal(result.followUpIssues, false);
  assert.deepEqual(warnings, [
    "slate: ignoring workflow.followUpIssues [object Object]. Expected true or false. Slate uses false.",
  ]);
});

test("workflow deferred-issue prompt ignores an inherited value", () => {
  const workflow = Object.create({ followUpIssues: true }) as Record<string, unknown>;
  const { result, warnings } = sanitize(workflow);
  assert.deepEqual(result, { followUpIssues: false, routingRecommendations: false, asyncThreadScheduling: false, inSessionHandoff: false });
  assert.deepEqual(warnings, []);
});

test("workflow sanitization drops inherited draftPRs", () => {
  const workflow = Object.create({ draftPRs: true }) as Record<string, unknown>;
  workflow.followUpIssues = false;
  const { result, warnings } = sanitize(workflow);
  assert.deepEqual(result, { followUpIssues: false, routingRecommendations: false, asyncThreadScheduling: false, inSessionHandoff: false });
  assert.equal(Object.prototype.hasOwnProperty.call(result, "draftPRs"), false);
  assert.deepEqual(warnings, []);
});

test("workflow routing recommendations accept true and false", () => {
  assert.deepEqual(sanitize({ routingRecommendations: true }), {
    result: { followUpIssues: false, routingRecommendations: true, asyncThreadScheduling: false, inSessionHandoff: false }, warnings: [],
  });
  assert.deepEqual(sanitize({ routingRecommendations: false }), {
    result: { followUpIssues: false, routingRecommendations: false, asyncThreadScheduling: false, inSessionHandoff: false }, warnings: [],
  });
});

test("workflow routing recommendations warn and default invalid values to false", () => {
  const { result, warnings } = sanitize({ routingRecommendations: "yes" });
  assert.deepEqual(result, { followUpIssues: false, routingRecommendations: false, asyncThreadScheduling: false, inSessionHandoff: false });
  assert.deepEqual(warnings, [
    'slate: ignoring workflow.routingRecommendations "yes". Expected true or false. Slate uses false.',
  ]);
});

test("workflow routing recommendations ignore an inherited value", () => {
  const workflow = Object.create({ routingRecommendations: true }) as Record<string, unknown>;
  assert.deepEqual(sanitize(workflow), {
    result: { followUpIssues: false, routingRecommendations: false, asyncThreadScheduling: false, inSessionHandoff: false }, warnings: [],
  });
});

test("workflow sanitization preserves every own workflow key", () => {
  assert.deepEqual(sanitize({ draftPRs: "unchanged", followUpIssues: true, routingRecommendations: true }), {
    result: { draftPRs: "unchanged", followUpIssues: true, routingRecommendations: true, asyncThreadScheduling: false, inSessionHandoff: false }, warnings: [],
  });
});

test("async scheduling defaults to false without a warning", () => {
  for (const raw of [undefined, {}, Object.create({ asyncThreadScheduling: true })]) {
    const { result, warnings } = sanitize(raw);
    assert.equal(result.asyncThreadScheduling, false);
    assert.deepEqual(warnings, []);
  }
});

for (const [invalid, literal] of [[1, "1"], [0, "0"], [null, "null"], [[], "[]"], [{}, "{}"]] as const) {
  test(`async scheduling rejects ${literal} and warns`, () => {
    const { result, warnings } = sanitize({ asyncThreadScheduling: invalid });
    assert.equal(result.asyncThreadScheduling, false, `invalid ${literal} resolves to false`);
    assert.deepEqual(warnings, [
      `slate: ignoring workflow.asyncThreadScheduling ${literal}. Expected true or false. Slate uses false.`,
    ]);
  });
}

test("async scheduling rejects a string and warns", () => {
  const { result, warnings } = sanitize({ asyncThreadScheduling: "true" });
  assert.equal(result.asyncThreadScheduling, false);
  assert.deepEqual(warnings, [
    'slate: ignoring workflow.asyncThreadScheduling "true". Expected true or false. Slate uses false.',
  ]);
});

test("workflow hard handoff accepts booleans and warns on an invalid value", () => {
  for (const inSessionHandoff of [true, false]) {
    const { result, warnings } = sanitize({ inSessionHandoff });
    assert.equal(result.inSessionHandoff, inSessionHandoff);
    assert.deepEqual(warnings, []);
  }
  const { result, warnings } = sanitize({ inSessionHandoff: "true" });
  assert.equal(result.inSessionHandoff, false);
  assert.deepEqual(warnings, [
    'slate: ignoring workflow.inSessionHandoff "true". Expected true or false. Slate uses false.',
  ]);
});
