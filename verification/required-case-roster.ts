import { fileURLToPath } from "node:url";

export type RequiredFile = { file: string; names: string[]; platforms?: string[] };

export const requiredRoster: RequiredFile[] = [{
	file: fileURLToPath(new URL("../test/notification-push-portable.test.ts", import.meta.url)),
	names: [
		"portable push sends exactly one ntfy request through the real localhost lookup child",
		"lookup child self-deadline closes a stalled lookup and leaves no process",
	],
}, {
	file: fileURLToPath(new URL("../test/notification-native-macos-readback.test.ts", import.meta.url)),
	names: ["macOS native notification retains exact unique text in a new operating system store record"],
	platforms: ["darwin"],
}, {
	file: fileURLToPath(new URL("../test/notification-native-windows-readback.test.ts", import.meta.url)),
	names: ["Windows native notification retains exact unique text in operating system toast history"],
	platforms: ["win32"],
}, {
	file: fileURLToPath(new URL("../test/safe-record-write.test.ts", import.meta.url)),
	names: [
		"safe record writes preserve exclusive creation and complete byte identity",
		"safe record writes reject unsafe leaves and retention aliases",
		"safe record writes report platform protections and checked fallback",
		"safe record writes detect changed identities before payload writes",
		"safe record writes retain partial bytes and primary failures",
		"safe record writes bound reports and guard the production interface"
	],
	platforms: ["win32"],
}, {
	file: fileURLToPath(new URL("../test/slate-log-files.test.ts", import.meta.url)),
	names: [
		"track log creation publishes complete bytes across interruptions",
		"track log creation preserves occupants and checks the fork source",
		"hash refuses alternate names for the destination log",
	],
}, {
	file: fileURLToPath(new URL("../test/slate-status-files.test.ts", import.meta.url)),
	names: [
		"status first creation exposes only complete bytes and recovers its temporary name",
		"status recovery preserves ineligible names and bytes",
		"status replacement exposes only complete versions across stops",
		"status first creation does not replace an occupant",
	],
}];

/** Validate the whole roster before platform selection. Names are globally unique. */
export function selectRequiredFiles(roster = requiredRoster, platform: string = process.platform) {
	const files = new Set<string>(), names = new Set<string>();
	for (const entry of roster) {
		if (!entry.file || files.has(entry.file) || entry.names.length === 0)
			throw new Error("required roster needs unique files and nonempty case lists");
		files.add(entry.file);
		for (const name of entry.names) {
			if (!name || names.has(name)) throw new Error("required roster needs globally unique nonempty names");
			names.add(name);
		}
		if (entry.platforms && (entry.platforms.length === 0 || new Set(entry.platforms).size !== entry.platforms.length))
			throw new Error("required roster needs a nonempty unique platform list");
	}
	const selected = new Map(roster.filter((entry) => !entry.platforms || entry.platforms.includes(platform))
		.map((entry) => [entry.file, entry.names]));
	if (selected.size === 0) throw new Error(`required roster has no cases for ${platform}`);
	return selected;
}
