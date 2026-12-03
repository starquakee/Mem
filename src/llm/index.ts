export {
  DREAM_STAGES,
  SYSTEM_PROMPT,
  DreamerError,
  buildStagePrompt,
  extractJson,
} from "./base.js";
export type { Dreamer, DreamStage, MaybePromise } from "./base.js";
export { ScriptedDreamer } from "./scripted.js";
export type { ScriptedDreamerOptions, StageHandler, StageHandlerMap } from "./scripted.js";
export {
  DEFAULT_BASE_URL,
  DEFAULT_OPENAI_TIMEOUT_SECONDS,
  OpenAICompatibleDreamer,
} from "./openai.js";
export type { OpenAICompatibleDreamerOptions } from "./openai.js";
export {
  CLIDreamer,
  DEFAULT_CLI_TIMEOUT_SECONDS,
  DEFAULT_COMMAND,
  createDreamer,
} from "./cli.js";
export type { CLIDreamerOptions, CreateDreamerOptions, DreamerProvider } from "./cli.js";
