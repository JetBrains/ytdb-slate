import { updateRuleHashes } from "./rule-hashes.ts";

try {
  updateRuleHashes(process.cwd(), process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  console.error("Actor: orchestrator");
  process.exitCode = 1;
}
