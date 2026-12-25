// Provides the pi-coding-agent bindings imported by extension/worker.ts,
// extension/episodes.ts, extension/paths.ts and extension/render.ts. Session
// factories throw by default; tests can replace methods on codingAgentStub.
export const CONFIG_DIR_NAME = ".pi";
export const buildSessionProjection = () => { throw new Error("buildSessionProjection stub called"); };
export const DEFAULT_COMPACTION_SETTINGS = {
  enabled: true,
  reserveTokens: 16384,
  keepRecentTokens: 20000,
};
export const codingAgentStub = {
  getAgentDir: () => "/tmp/slate-node-test-agent",
  shouldCompact: () => false,
  convertToLlm: (messages) => messages,
  serializeConversation: (messages) => JSON.stringify(messages),
  createAgentSession: async () => { throw new Error("createAgentSession stub called"); },
  openSession: () => { throw new Error("SessionManager.open stub called"); },
  createSession: () => ({}),
  createSettings: () => ({
    getGlobalSettings: () => ({}),
    getProjectSettings: () => ({}),
    getRetrySettings: () => ({ enabled: true, maxRetries: 2, baseDelayMs: 1 }),
  }),
  settingsFromStorage: () => ({
    getDefaultThinkingLevel: () => "medium",
  }),
};
export const createCodemodeExtension = () => (pi) => pi.registerTool({
  name: "codemode", label: "codemode", description: "codemode fixture",
  parameters: { type: "object", properties: {} },
  execute: async () => { throw new Error("codemode fixture must not execute"); },
});
export const getAgentDir = (...args) => codingAgentStub.getAgentDir(...args);
export const parseArgs = () => { throw new Error("parseArgs stub called"); };
export const shouldCompact = (...args) => codingAgentStub.shouldCompact(...args);
const ESTIMATED_IMAGE_CHARS = 4800;
function estimateTextAndImageContentChars(content) {
  if (typeof content === "string") return content.length;
  let chars = 0;
  for (const block of content) {
    if (block.type === "text" && block.text) chars += block.text.length;
    else if (block.type === "image") chars += ESTIMATED_IMAGE_CHARS;
  }
  return chars;
}
export const estimateTokens = (message) => {
  let chars = 0;
  switch (message.role) {
    case "user":
      return Math.ceil(estimateTextAndImageContentChars(message.content) / 4);
    case "assistant":
      for (const block of message.content) {
        if (block.type === "text") chars += block.text.length;
        else if (block.type === "thinking") chars += block.thinking.length;
        else if (block.type === "toolCall") chars += block.name.length + JSON.stringify(block.arguments).length;
      }
      return Math.ceil(chars / 4);
    case "custom":
    case "toolResult":
      return Math.ceil(estimateTextAndImageContentChars(message.content) / 4);
    case "bashExecution":
      return Math.ceil((message.command.length + message.output.length) / 4);
    case "branchSummary":
    case "compactionSummary":
      return Math.ceil(message.summary.length / 4);
    default:
      return 0;
  }
};
export const convertToLlm = (...args) => codingAgentStub.convertToLlm(...args);
export const serializeConversation = (...args) => codingAgentStub.serializeConversation(...args);
export const createAgentSession = async (options) => {
  const result = await codingAgentStub.createAgentSession(options);
  result.session.getActiveToolNames ??= () => (options.tools ?? []).filter((name) => !(options.excludeTools ?? []).includes(name));
  return result;
};
export class DefaultResourceLoader {
  constructor(options) { this.options = options; }
  async reload() {
    this.extensions = [];
    for (const [index, input] of (this.options.extensionFactories ?? []).entries()) {
      const tools = new Map();
      const handlers = new Map();
      const factory = typeof input === "function" ? input : input.factory;
      await factory({ registerTool(tool) { tools.set(tool.name, tool); }, on(name, handler) { handlers.set(name, handler); } });
      this.extensions.push({ path: `<inline:${typeof input === "function" ? index + 1 : input.name}>`, tools, handlers });
    }
  }
  getExtensions() { return { extensions: this.extensions ?? [], errors: [] }; }
}
export class SessionManager {
  static open(...args) { return codingAgentStub.openSession(...args); }
  static create(...args) { return codingAgentStub.createSession(...args); }
}
export class SettingsManager {
  static create(...args) { return codingAgentStub.createSettings(...args); }
  static fromStorage(...args) { return codingAgentStub.settingsFromStorage(...args); }
}
export const getMarkdownTheme = () => ({});
export const getLanguageFromPath = () => undefined;

function realDisplayOnly() { throw new Error("Use the real Pi package to draw transcripts."); }
class RealDisplayOnly { constructor() { realDisplayOnly(); } }
export {
  RealDisplayOnly as AssistantMessageComponent,
  RealDisplayOnly as UserMessageComponent,
  RealDisplayOnly as CustomMessageComponent,
  RealDisplayOnly as CompactionSummaryMessageComponent,
  RealDisplayOnly as BranchSummaryMessageComponent,
  RealDisplayOnly as ToolExecutionComponent,
  realDisplayOnly as createReadToolDefinition,
  realDisplayOnly as createWriteToolDefinition,
  realDisplayOnly as createEditToolDefinition,
  realDisplayOnly as createBashToolDefinition,
  realDisplayOnly as createPowerShellToolDefinition,
  realDisplayOnly as createFindToolDefinition,
  realDisplayOnly as createGrepToolDefinition,
  realDisplayOnly as createLsToolDefinition,
};
export const keyHint = (key) => key;
