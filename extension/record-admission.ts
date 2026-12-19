import { isChangeFolder } from "./artifact-names.ts";
import type { SlateStore } from "./state.ts";

export const RECORD_WRITE_REASONS = Object.freeze([
	"SHA-256 mismatch",
	"append comparison failed",
	"append could not be verified",
	"cancelled",
	"change ownership changed",
	"creation could not be verified",
	"creation staging check failed",
	"earlier log changed",
	"earlier write is unknown",
	"hash source changed",
	"hash source is the destination log",
	"invalid change folder",
	"invalid entry type",
	"invalid expected SHA-256",
	"invalid hash file name",
	"invalid log action",
	"invalid log text",
	"invalid record arguments",
	"invalid status text",
	"invalid track identifier",
	"log entry exceeds 64 KiB",
	"log title exceeds 300 bytes",
	"missing or unsafe record file",
	"open owned change required",
	"orchestrator mode required",
	"ownership transfer active",
	"publication comparison failed",
	"record already exists",
	"record check failed",
	"record file changed",
	"record folder changed",
	"record has multiple names, possibly due to interrupted creation",
	"record tool registration unavailable",
	"recovery comparison failed",
	"replacement could not be verified",
	"replacement staging check failed",
	"reserved log line",
	"status exceeds 256 KiB",
	"status line exceeds 4 KiB",
	"status recovery could not be verified",
	"track log recovery could not be verified",
	"unsafe record folder",
	"write made no progress",
] as const);

export class RecordWriteError extends Error {
	readonly writeState: "no-write" | "unknown";

	constructor(reason: string, writeState: "no-write" | "unknown" = "no-write", facts = "") {
		super(`slate record: ${reason}. Write state: ${writeState}.${facts}`);
		this.reason = reason;
		this.facts = facts;
		this.writeState = writeState;
	}

	private readonly reason: string;
	private readonly facts: string;

	withFact(note: string): RecordWriteError {
		return new RecordWriteError(this.reason, this.writeState, this.facts + note);
	}
}

/** Queue writes for one owner. A generation marks waiters behind an unknown result. */
export class RecordAdmission {
	private readonly queues = new Map<string, { tail: Promise<void>; generation: number }>();
	private active = 0;
	private transitioning = false;
	private epoch = 0;

	assertIdle(): void {
		if (this.active || this.transitioning) throw new Error("Slate cannot change ownership while a record operation or transfer is active.");
	}

	invalidate(): void {
		this.assertIdle();
		this.epoch++;
	}

	beginTransfer(): () => void {
		this.invalidate();
		this.transitioning = true;
		return () => { this.transitioning = false; };
	}

	async run<T>(store: SlateStore, sessionId: () => string, name: string, signal: AbortSignal | undefined,
		write: (folder: string, source: string | undefined, recheck: () => void) => T | Promise<T>): Promise<T> {
		if (!store.orchestratorMode) throw new RecordWriteError("orchestrator mode required");
		const { currentChange: folder, changeOwnerSessionId: owner, sourceChange: source } = store;
		if (!isChangeFolder(folder) || !owner || owner !== sessionId()) throw new RecordWriteError("open owned change required");
		if (this.transitioning) throw new RecordWriteError("ownership transfer active");
		const epoch = this.epoch;
		const key = `${folder}/${name}`;
		const queue = this.queues.get(key) ?? { tail: Promise.resolve(), generation: 0 };
		const { tail: predecessor, generation } = queue;
		let release!: () => void;
		const tail = new Promise<void>(resolve => { release = resolve; });
		queue.tail = tail;
		this.queues.set(key, queue);
		await predecessor;
		this.active++;
		try {
			if (queue.generation !== generation) throw new RecordWriteError("earlier write is unknown");
			const recheck = () => {
				if (this.transitioning || this.epoch !== epoch || !store.orchestratorMode || store.currentChange !== folder ||
					store.changeOwnerSessionId !== owner || store.sourceChange !== source || sessionId() !== owner) {
					throw new RecordWriteError("change ownership changed");
				}
				if (signal?.aborted) throw new RecordWriteError("cancelled");
			};
			recheck();
			return await write(folder, source, recheck);
		} catch (error) {
			if (error instanceof RecordWriteError && error.writeState === "unknown") queue.generation++;
			throw error;
		} finally {
			this.active--;
			if (queue.tail === tail) this.queues.delete(key);
			release();
		}
	}
}
