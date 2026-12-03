import { pyStrip } from "../frontmatter.js";
import {
  DreamerError,
  type Dreamer,
  type MaybePromise,
  describeValue,
  isPlainObject,
  requireStageAndPayload,
  typeName,
} from "./base.js";

export type StageHandler = (
  payload: Record<string, unknown>,
) => MaybePromise<Record<string, unknown>>;

export type StageHandlerMap = Record<string, StageHandler> | Map<string, StageHandler>;

export interface ScriptedDreamerOptions {
  handlers?: StageHandlerMap | null;
}

function defaultAudit(_payload: Record<string, unknown>): Record<string, unknown> {
  return { corrections: [] };
}

function defaultConsolidate(_payload: Record<string, unknown>): Record<string, unknown> {
  return { pages: [], archive_notes: [], link_repairs: [] };
}

function defaultCurate(payload: Record<string, unknown>): Record<string, unknown> {
  return {
    memory_md: payload.current_memory_md ?? "",
    promoted: [],
    demoted: [],
  };
}

function createHandlerTable(
  initial?: Record<string, StageHandler>,
): Record<string, StageHandler> {
  return Object.assign(Object.create(null) as Record<string, StageHandler>, initial);
}

function lookupHandler(
  table: Record<string, StageHandler>,
  stage: unknown,
): StageHandler | undefined {
  if (typeof stage !== "string" || !Object.hasOwn(table, stage)) {
    return undefined;
  }
  return table[stage];
}

function validateStageName(stage: unknown): asserts stage is string {
  if (typeof stage !== "string" || !pyStrip(stage)) {
    throw new Error(`stage must be a non-empty string, got ${describeValue(stage)}`);
  }
}

function validateHandler(handler: unknown, label: string): asserts handler is StageHandler {
  if (typeof handler !== "function") {
    throw new Error(`${label} must be callable, got ${typeName(handler)}`);
  }
}

function copyHandlers(handlers: StageHandlerMap): Record<string, StageHandler> {
  const entries: Iterable<[unknown, unknown]> =
    handlers instanceof Map ? handlers.entries() : Object.entries(handlers);
  const copied = createHandlerTable();
  for (const [stage, handler] of entries) {
    validateStageName(stage);
    validateHandler(handler, `handler for stage ${JSON.stringify(stage)}`);
    copied[stage] = handler;
  }
  return copied;
}

export class ScriptedDreamer implements Dreamer {
  static DEFAULT_HANDLERS: Record<string, StageHandler> = createHandlerTable({
    audit: defaultAudit,
    consolidate: defaultConsolidate,
    curate: defaultCurate,
  });

  readonly handlers: Record<string, StageHandler>;

  constructor(handlersOrOptions?: StageHandlerMap | ScriptedDreamerOptions | null) {
    let handlers: StageHandlerMap | null | undefined;
    if (
      handlersOrOptions != null &&
      !(handlersOrOptions instanceof Map) &&
      isPlainObject(handlersOrOptions) &&
      Object.hasOwn(handlersOrOptions, "handlers")
    ) {
      handlers = (handlersOrOptions as ScriptedDreamerOptions).handlers;
    } else {
      handlers = handlersOrOptions as StageHandlerMap | null | undefined;
    }

    if (handlers == null) {
      this.handlers = createHandlerTable();
      return;
    }
    if (!(handlers instanceof Map) && !isPlainObject(handlers)) {
      throw new Error(
        `handlers must be a mapping of stage names to callables, got ${typeName(handlers)}`,
      );
    }
    this.handlers = copyHandlers(handlers);
  }

  static registerDefaultHandler(stage: string, handler: StageHandler): void {
    validateStageName(stage);
    validateHandler(handler, "handler");
    ScriptedDreamer.DEFAULT_HANDLERS[stage] = handler;
  }

  static defaultHandler(stage: string): StageHandler | undefined;
  static defaultHandler(
    stage: string,
    payload: Record<string, unknown>,
  ): MaybePromise<Record<string, unknown>> | undefined;
  static defaultHandler(
    stage: string,
    payload?: Record<string, unknown>,
  ): StageHandler | MaybePromise<Record<string, unknown>> | undefined {
    const handler = lookupHandler(ScriptedDreamer.DEFAULT_HANDLERS, stage);
    if (handler === undefined || payload === undefined) {
      return handler;
    }
    if (!isPlainObject(payload)) {
      throw new Error(`payload must be a dict, got ${typeName(payload)}`);
    }
    return handler(payload);
  }

  hasCustomHandler(stage: string): boolean {
    return Object.hasOwn(this.handlers, stage);
  }

  defaultHandler(stage: string): StageHandler | undefined {
    const ctor = this.constructor as typeof ScriptedDreamer;
    const table = ctor.DEFAULT_HANDLERS ?? ScriptedDreamer.DEFAULT_HANDLERS;
    return lookupHandler(table, stage);
  }

  async completeJson(
    stage: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    requireStageAndPayload(stage, payload);

    const handler = lookupHandler(this.handlers, stage) ?? this.defaultHandler(stage);
    if (handler === undefined) {
      throw new DreamerError(`No handler registered for dream stage ${JSON.stringify(stage)}`);
    }

    const result = await handler(payload);
    if (!isPlainObject(result)) {
      throw new DreamerError(
        `Handler for stage ${JSON.stringify(stage)} returned ${typeName(result)}, expected dict`,
      );
    }
    return { ...result };
  }
}
