import { join } from "node:path";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";

type Candidate = NonNullable<ExtensionContext["model"]>;

// OpenAI model pages (developers.openai.com/api/docs/models), read 2026-12-27.
const CONFIRMED_INPUT_LIMIT = 922_000;
export const CONFIRMED_OPENAI_MODELS: ReadonlySet<string> = new Set([
	"gpt-6-luna",
	"gpt-6-astra",
	"gpt-6.1-sol",
	"gpt-6.2-sol",
	"gpt-6.2-astra",
	"gpt-6.3-astra",
]);

export function warnLowContextWindows(
	ctx: ExtensionContext,
	model: ExtensionContext["model"],
	listed: Set<string>,
	ordinary: readonly { providers: Readonly<Record<string, string>> }[] = [],
): void {
	const affected = new Map<string, number>();
	const consider = (candidate: Candidate) => {
		if (candidate.provider === "openai" &&
			CONFIRMED_OPENAI_MODELS.has(candidate.id) &&
			candidate.contextWindow < CONFIRMED_INPUT_LIMIT &&
			URL.parse(candidate.baseUrl)?.origin === "https://api.openai.com" &&
			!listed.has(candidate.id) && !affected.has(candidate.id)) {
			affected.set(candidate.id, candidate.contextWindow);
		}
	};
	if (model) consider(model);
	for (const route of ordinary) {
		const id = route.providers.openai;
		if (!id || affected.has(id) || listed.has(id) || !CONFIRMED_OPENAI_MODELS.has(id)) continue;
		const worker = ctx.modelRegistry.find("openai", id);
		if (worker && ctx.modelRegistry.hasConfiguredAuth(worker)) consider(worker);
	}
	if (affected.size === 0) return;

	const format = (tokens: number) => tokens.toLocaleString("en-US");
	const limit = format(CONFIRMED_INPUT_LIMIT);
	const models = [...affected].map(([id, window]) =>
		`slate: Pi registers ${format(window)} tokens for openai/${id}. OpenAI accepts ${limit} input tokens.`);
	const modelOverrides = Object.fromEntries([...affected.keys()].map(id => [id, { contextWindow: CONFIRMED_INPUT_LIMIT }]));
	const json = JSON.stringify({ providers: { openai: { modelOverrides } } });
	ctx.ui.notify([
		...models,
		"With the low value, Pi summarizes older worker messages earlier, and Slate can pause the main session earlier.",
		`To raise the value, add this to ${join(getAgentDir(), "models.json")}. Merge it into the file if it exists.`,
		json,
		"Then restart Pi. You can also open /model, wait for the list to refresh and select the model again.",
		"Above 272,000 input tokens, OpenAI charges 2 times the input rate and 1.5 times the output rate for the whole request.",
		`To stop this notice, set "contextWindowCheck": false in ${join(getAgentDir(), "slate.json")}, or in .pi/slate.json of a trusted project. Then start a new session.`,
	].join("\n"), "warning");
	for (const id of affected.keys()) listed.add(id);
}
