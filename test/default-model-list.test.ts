import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { DEFAULT_LOGICAL_MODEL_NAMES, DEFAULT_MODEL_LIST, NEW_MODEL_NAMES, loadDefaultModelList, type DefaultModelListResult } from "../extension/logical-model-definitions.ts";
import { resolveCategoryModelPolicy } from "../extension/logical-model-resolver.ts";

const formerPool = ["luna-6", "sol-6.2", "astra-6.3", "opus-5-6"];
const fullPool = [...formerPool, "sonnet-5-6", "gemini-4-neon", "gemini-helium"];
const disabled = ["claude-sonnet-5.5", "sol-6.1", "gemini-3.8-flash", "claude-opus-5.5", "gpt-6-astra", "fable-5-2", "astra-6.2"];
const entry = {
  providers: { sample: "Sample-1", "sample-next": "gateway/sample:2" },
  preferredProvider: "sample-next",
  levels: { high: { capability: 64, cost: 0.29 } },
  cautions: ["Check the result."],
  enabled: true,
};

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "slate-default-model-list-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "default-model-list.json");
  const url = pathToFileURL(path);
  const loadText = (text: string) => {
    writeFileSync(path, text);
    return loadDefaultModelList(url);
  };
  const load = (value: unknown) => loadText(JSON.stringify(value));
  return { path, url, load, loadText };
}

function errors(result: DefaultModelListResult): readonly string[] {
  assert.ok("errors" in result, "invalid input must not yield a list");
  return result.errors;
}

test("the shipped list orders seven enabled models before seven disabled models", () => {
  assert.ok("models" in DEFAULT_MODEL_LIST);
  assert.deepEqual(DEFAULT_MODEL_LIST.models.map(({ model }) => model), [...fullPool, ...disabled]);
  assert.deepEqual(DEFAULT_MODEL_LIST.enabled, fullPool);
  assert.deepEqual(resolveCategoryModelPolicy({ trusted: false }).policy?.ordinary.map(({ model }) => model), fullPool);
});

test("shipped enabled names match the router.models pool order", () => {
  assert.ok("models" in DEFAULT_MODEL_LIST);
  assert.deepEqual(DEFAULT_MODEL_LIST.enabled, [...DEFAULT_LOGICAL_MODEL_NAMES, ...NEW_MODEL_NAMES]);
});

test("the loader defaults each omitted optional field", (t) => {
  const { load } = fixture(t);
  const { providers, preferredProvider, levels, cautions } = entry;
  const required = { providers, preferredProvider, levels };
  const list = load({ models: {
    "both-omitted": required,
    "cautions-omitted": { ...required, enabled: false },
    "enabled-omitted": { ...required, cautions },
  } });
  assert.ok("models" in list);
  assert.deepEqual(list.enabled, ["both-omitted", "enabled-omitted"]);
  assert.deepEqual(list.models.map((model) => model.cautions), [[], [], cautions]);
});

test("the loader keeps provider order and checks levels in canonical order with exact cents", (t) => {
  const { load } = fixture(t);
  const list = load({ models: { sample: { ...entry, levels: {
    max: { capability: 100, cost: 90_000_000_000_000 },
    xhigh: { capability: 75, cost: 1.01 },
    high: { capability: 64, cost: 0.29 },
    medium: { capability: 52, cost: 0.1 },
    low: { capability: 20, cost: 0.05 },
    minimal: { capability: 10, cost: 0.01 },
    off: { capability: 1, cost: 0 },
  } } } });
  assert.ok("models" in list);
  const [model] = list.models;
  assert.ok(model);
  assert.equal(model.model, "sample");
  assert.equal(model.preferredProvider, "sample-next");
  assert.equal(Object.getPrototypeOf(model.providers), null);
  assert.deepEqual(Object.entries(model.providers), [["sample", "Sample-1"], ["sample-next", "gateway/sample:2"]]);
  assert.deepEqual(model.cautions, ["Check the result."]);
  assert.deepEqual(model.ratings.map(({ effort, capability, costCents }) => [effort, capability, costCents]), [
    ["off", 1, 0], ["minimal", 10, 1], ["low", 20, 5], ["medium", 52, 10],
    ["high", 64, 29], ["xhigh", 75, 101], ["max", 100, 9_000_000_000_000_000],
  ]);
  assert.deepEqual(list.enabled, ["sample"]);
  assert.equal(Object.hasOwn(model, "enabled"), false);
  for (const value of [list, list.models, list.enabled, model, model.providers, model.cautions, model.ratings, model.ratings[0]]) {
    assert.ok(Object.isFrozen(value));
  }
});

test("missing, unreadable, and invalid files name the file", (t) => {
  const { path, url, load, loadText } = fixture(t);
  const cannotRead = [url.href + ": could not read the default model list."];
  assert.deepEqual(errors(loadDefaultModelList(url)), cannotRead);
  mkdirSync(path);
  assert.deepEqual(errors(loadDefaultModelList(url)), cannotRead);
  rmSync(path, { recursive: true });
  assert.deepEqual(errors(loadText('{"models":')), [url.href + ": could not parse the default model list as JSON."]);
  for (const root of [null, [], "text", 12, true]) {
    assert.deepEqual(errors(load(root)), [url.href + ": the default model list must be an object."]);
  }
  for (const invalid of [undefined, null, [], 12]) {
    assert.deepEqual(errors(load({ models: invalid })), [url.href + ": models must be an object keyed by logical model name."]);
  }
  assert.deepEqual(errors(load({ models: {}, misspelt: true })), [url.href + ': ["misspelt"] is an unknown field.']);
});

test("invalid and missing entry fields name the file, model and field", (t) => {
  const { url, load, loadText } = fixture(t);
  const bad = (model: string, value: unknown, suffix: string, diagnostic: RegExp) => {
    const found = errors(load({ models: Object.fromEntries([[model, value]]) }));
    const path = url.href + ': models[' + JSON.stringify(model) + ']' + suffix;
    assert.equal(found.length, 1, JSON.stringify(found));
    assert.ok(found[0]!.startsWith(path + " "), found[0]);
    assert.match(found[0]!.slice(path.length), diagnostic);
  };
  for (const name of ["", "Sample", "provider/sample", "sample model", "__proto__"]) {
    bad(name, entry, "", /provider-free logical model name/);
  }
  for (const value of [null, [], true]) bad("sample", value, "", /must be an object/);
  bad("sample", { ...entry, inherited: true }, '["inherited"]', /unknown field/);
  for (const value of [undefined, null, [], true]) {
    bad("sample", { ...entry, providers: value }, ".providers", /must be an object/);
  }
  bad("sample", { ...entry, providers: {} }, ".providers", /at least one/);
  for (const provider of ["UPPER", "wrong/name", "__proto__", "prototype", "constructor"]) {
    bad("sample", { ...entry, providers: Object.fromEntries([[provider, "sample"]]) }, '.providers[' + JSON.stringify(provider) + ']', /exact provider name/);
  }
  for (const id of [null, "", "/leading", "id with space", "id?tag", 42]) {
    bad("sample", { ...entry, providers: { "sample-next": id } }, '.providers["sample-next"]', /exact Pi model identifier/);
  }
  for (const value of [undefined, null, "Sample", "", true, "constructor", "prototype", "__proto__"]) {
    bad("sample", { ...entry, preferredProvider: value }, ".preferredProvider", /exact provider name/);
  }
  bad("sample", { ...entry, preferredProvider: "missing" }, ".preferredProvider", /must be present in providers/);
  for (const value of [undefined, null, {}, [], "high"]) {
    bad("sample", { ...entry, levels: value }, ".levels", /at least one thinking level/);
  }
  for (const key of ["super", "HIGH", "constructor", "prototype", "__proto__"]) {
    bad("sample", { ...entry, levels: Object.fromEntries([[key, entry.levels.high]]) }, '.levels[' + JSON.stringify(key) + ']', /must use a thinking level/);
  }
  for (const value of [null, [], "high", 1]) bad("sample", { ...entry, levels: { high: value } }, ".levels.high", /must be an object/);
  bad("sample", { ...entry, levels: { high: { ...entry.levels.high, effort: "high" } } }, '.levels.high["effort"]', /unknown field/);
  for (const capability of [undefined, null, 0, -1, 1.5, 101, "64"]) {
    bad("sample", { ...entry, levels: { high: { capability, cost: 0 } } }, ".levels.high.capability", /integer from 1 through 100/);
  }
  for (const cost of [undefined, null, 0.005, 0.1 + 0.2, -0.01, 90_071_992_547_410, 1e308, "0.29"]) {
    bad("sample", { ...entry, levels: { high: { capability: 64, cost } } }, ".levels.high.cost", /US dollars.*two decimals.*safe integer cents/);
  }
  const infinite = JSON.stringify({ models: { sample: entry } }).replace('"cost":0.29', '"cost":1e400');
  assert.match(errors(loadText(infinite)).join("\n"), /models\["sample"\]\.levels\.high\.cost/);
  for (const value of [null, "caution", {}]) bad("sample", { ...entry, cautions: value }, ".cautions", /array of strings/);
  for (const caution of [null, "", " \t", 1]) bad("sample", { ...entry, cautions: [caution] }, ".cautions[0]", /non-empty string/);
  for (const value of [null, "true", 0]) bad("sample", { ...entry, enabled: value }, ".enabled", /must be a boolean/);
});

test("only the default form uses file membership and order", (t) => {
  const { load } = fixture(t);
  const models = Object.fromEntries([
    ["prototype", entry],
    ["sol-6.2", entry],
    ["constructor", { ...entry, cautions: [] }],
    ...[...fullPool, ...disabled].filter((name) => name !== "sol-6.2").map((name) => [name, { ...entry, enabled: false }]),
  ]);
  const list = load({ models });
  assert.ok("models" in list);
  const fresh = resolveCategoryModelPolicy({ trusted: true, projectConfig: { router: {} } }, list);
  assert.ok(fresh.policy);
  assert.deepEqual(fresh.policy.ordinary.map(({ model }) => model), ["prototype", "sol-6.2", "constructor"]);
  assert.deepEqual(fresh.policy.definitions["constructor"]?.cautions, []);
  assert.equal(fresh.policy.definitions.prototype?.model, "prototype");
  assert.equal(fresh.policy.definitions["__proto__"], undefined);
  assert.equal(Object.getPrototypeOf(fresh.policy.definitions), null);
  const oldForm = resolveCategoryModelPolicy({ trusted: true, projectConfig: { router: { models: {} } } }, list);
  assert.deepEqual(oldForm.policy?.ordinary.map(({ model }) => model), fullPool);
  const untrusted = resolveCategoryModelPolicy({ trusted: false, projectConfig: { router: { models: { include: [] } } } }, list);
  assert.deepEqual(untrusted, fresh);
  const deferred = resolveCategoryModelPolicy({ trusted: true, projectConfig: { router: { modelList: {} } } }, list);
  assert.deepEqual(deferred, { errors: ['router has unknown field "modelList".'], warnings: [] });
});

test("each session checks old-form names and the default compressor before model lookup", (t) => {
  const { url, load, loadText } = fixture(t);
  const namedModels = [...fullPool, ...disabled];
  const projectConfig = { router: { models: { include: ["missing"], exclude: ["other"], replace: [{ model: "absent" }] }, compressor: { models: [{ model: "absent" }] } } };
  const missingNames = ["luna-6", "gemini-helium", "claude-sonnet-5.5", "sol-6.2"];
  const sessions = [{ trusted: false, projectConfig }, { trusted: true }, { trusted: true, projectConfig }];
  for (const name of missingNames) {
    const list = load({ models: Object.fromEntries(namedModels.filter((item) => item !== name).map((item) => [item, entry])) });
    assert.ok("models" in list, "missing required names are a policy error, not a file format error");
    for (const session of sessions) assert.deepEqual(resolveCategoryModelPolicy(session, list), {
      errors: [url.href + ': models[' + JSON.stringify(name) + '] is required by the shipped model policy.'], warnings: [],
    });
  }
  for (const list of [loadText('{"models":'), load({ models: { "luna-6": { ...entry, enabled: null } } })]) {
    for (const session of sessions) assert.deepEqual(resolveCategoryModelPolicy(session, list), { errors: errors(list), warnings: [] });
  }
  const list = load({ models: { "luna-6": { ...entry, enabled: null } } });
  const result = resolveCategoryModelPolicy({ trusted: true, projectConfig: { router: { priceRange: null } } }, list);
  assert.deepEqual(result.errors, [...errors(list), "router.priceRange must be a finite number in US dollars, zero or more."]);
});
