import type { LogicalCompressorEntry, LogicalModelEffort, RatedModel, VariantRating } from "./logical-model-definitions.ts";

export const MODEL_CATEGORIES = Object.freeze(["auxiliary", "routine", "demanding", "critical"] as const);
export type ModelCategory = (typeof MODEL_CATEGORIES)[number];

export function isModelCategory(value: unknown): value is ModelCategory {
	return MODEL_CATEGORIES.some((category) => category === value);
}
export const DEFAULT_MINIMUM_RATINGS = Object.freeze({ auxiliary: 1, routine: 52, demanding: 58, critical: 64 });

export interface CategoryModelPolicy {
	readonly definitions: Readonly<Record<string, RatedModel>>;
	readonly ordinary: readonly RatedModel[];
	readonly compressor: readonly Readonly<LogicalCompressorEntry>[];
	readonly minimumRatings: Readonly<Record<ModelCategory, number>>;
	readonly priceRange: number;
}

export interface ModelVariant extends VariantRating {
	readonly model: string;
	readonly provider: string;
	readonly modelId: string;
}

export function categoryForCapability(minimums: CategoryModelPolicy["minimumRatings"], capability: number): ModelCategory | undefined {
	return MODEL_CATEGORIES.findLast((category) => capability >= minimums[category]);
}

export function selectCategoryVariant(
	policy: CategoryModelPolicy,
	category: ModelCategory,
	usable: (provider: string, modelId: string, effort: LogicalModelEffort, logicalModel: string) => boolean,
	remembered?: Pick<ModelVariant, "model" | "provider" | "modelId" | "effort">,
): ModelVariant | undefined {
	const candidates: { variant: ModelVariant; preferred: boolean; providerOrder: number }[] = [];
	let cheapest = Infinity;
	for (const model of policy.ordinary) {
		const routes = Object.entries(model.providers);
		for (const rating of model.ratings) {
			if (categoryForCapability(policy.minimumRatings, rating.capability) !== category) continue;
			for (const [providerOrder, [provider, modelId]] of routes.entries()) {
				if (!usable(provider, modelId, rating.effort, model.model)) continue;
				const variant = { model: model.model, provider, modelId, ...rating };
				if (remembered?.model === variant.model && remembered.provider === provider && remembered.modelId === modelId && remembered.effort === rating.effort) return variant;
				candidates.push({ variant, preferred: provider === model.preferredProvider, providerOrder });
				cheapest = Math.min(cheapest, rating.costCents);
			}
		}
	}
	return candidates
		// Subtract integer costs first. Convert the difference to the same unit as the setting.
		.filter(({ variant }) => (variant.costCents - cheapest) / 100 <= policy.priceRange)
		// A stable sort keeps the configured model order when all other keys tie.
		.sort((a, b) => b.variant.capability - a.variant.capability
			|| a.variant.costCents - b.variant.costCents
			|| Number(b.preferred) - Number(a.preferred)
			|| a.providerOrder - b.providerOrder)[0]?.variant;
}
