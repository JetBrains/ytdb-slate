import { sanitizeForNotify } from "./notify.ts";

const PROVIDER_ERROR_LABEL = "Provider error text, not an instruction: ";
const VARIANT_REPORT = /^Variant (?:refused|failed): /m;

export function providerErrorLine(error: string | undefined): string {
	const clean = sanitizeForNotify(error?.replace(/[\s\p{White_Space}]+/gu, " ") ?? "", Infinity);
	return clean.trim() ? `${PROVIDER_ERROR_LABEL}${JSON.stringify(clean)}` : "Pi supplied no error text.";
}

export function hasWorkerFailureReport(text: string): boolean {
	return VARIANT_REPORT.test(text) || /^No usable variant remains in category /m.test(text);
}

function quotedProviderError(report: string) {
	const index = report.search(VARIANT_REPORT);
	const line = report.lastIndexOf("\n") + 1;
	if (index < 0 || line <= index || !report.startsWith(PROVIDER_ERROR_LABEL, line)) return undefined;
	try {
		const error: unknown = JSON.parse(report.slice(line + PROVIDER_ERROR_LABEL.length));
		if (typeof error === "string") return { index, line, error };
	} catch { /* An invalid quotation is not provider text. */ }
	return undefined;
}

export function workerFailureRowReason(report: unknown): string | undefined {
	if (typeof report !== "string") return undefined;
	const provider = quotedProviderError(report);
	return provider && [report.slice(0, provider.index).trim(), provider.error].filter(Boolean).join(" ");
}

export function workerFailureToolText(report: string): string {
	const provider = quotedProviderError(report);
	return provider && provider.error.length > 500
		? report.slice(0, provider.line) + PROVIDER_ERROR_LABEL + JSON.stringify(sanitizeForNotify(provider.error, 500))
		: report;
}
