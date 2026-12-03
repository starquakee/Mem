export const PROMPT_PROFILES = ["minimal", "guided"] as const;
export type PromptProfile = (typeof PROMPT_PROFILES)[number];

export interface MemConfig {
  max_context_lines: number;
  max_context_bytes: number;
  prompt_profile: PromptProfile;
  borges_ratio_warn: number;
}

export const DEFAULT_CONFIG: Readonly<MemConfig> = Object.freeze({
  max_context_lines: 200,
  max_context_bytes: 25600,
  prompt_profile: "minimal",
  borges_ratio_warn: 0.8,
});

const CONFIG_FIELDS: ReadonlySet<string> = new Set([
  "max_context_lines",
  "max_context_bytes",
  "prompt_profile",
  "borges_ratio_warn",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function typeName(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  return typeof value;
}

function requirePositiveInt(name: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error(`${name} must be an int, got ${typeName(value)}`);
  }
  if (value <= 0) {
    throw new Error(`${name} must be positive, got ${value}`);
  }
  return value;
}

export function validateConfig(config: unknown): MemConfig {
  if (!isPlainObject(config)) {
    throw new Error(`MemConfig expects a mapping, got ${typeName(config)}`);
  }
  const maxContextLines = requirePositiveInt("max_context_lines", config.max_context_lines);
  const maxContextBytes = requirePositiveInt("max_context_bytes", config.max_context_bytes);
  const profile: unknown = config.prompt_profile;
  if (typeof profile !== "string" || !(PROMPT_PROFILES as readonly string[]).includes(profile)) {
    const allowed = JSON.stringify([...PROMPT_PROFILES].sort());
    throw new Error(`Unknown prompt_profile ${JSON.stringify(profile)}; expected one of ${allowed}`);
  }
  const ratio: unknown = config.borges_ratio_warn;
  if (typeof ratio !== "number") {
    throw new Error(`borges_ratio_warn must be a number, got ${typeName(ratio)}`);
  }
  if (!Number.isFinite(ratio) || ratio <= 0) {
    throw new Error(`borges_ratio_warn must be a finite positive number, got ${ratio}`);
  }
  return {
    max_context_lines: maxContextLines,
    max_context_bytes: maxContextBytes,
    prompt_profile: profile as PromptProfile,
    borges_ratio_warn: ratio,
  };
}

export function parseConfig(data: unknown = {}): MemConfig {
  if (!isPlainObject(data)) {
    throw new Error(`MemConfig.from_dict expects a mapping, got ${typeName(data)}`);
  }
  const unknown = Object.keys(data)
    .filter((key) => !CONFIG_FIELDS.has(key))
    .sort();
  if (unknown.length > 0) {
    throw new Error(`Unknown MemConfig fields: ${unknown.join(", ")}`);
  }
  return validateConfig({
    max_context_lines:
      data.max_context_lines === undefined
        ? DEFAULT_CONFIG.max_context_lines
        : data.max_context_lines,
    max_context_bytes:
      data.max_context_bytes === undefined
        ? DEFAULT_CONFIG.max_context_bytes
        : data.max_context_bytes,
    prompt_profile:
      data.prompt_profile === undefined ? DEFAULT_CONFIG.prompt_profile : data.prompt_profile,
    borges_ratio_warn:
      data.borges_ratio_warn === undefined
        ? DEFAULT_CONFIG.borges_ratio_warn
        : data.borges_ratio_warn,
  });
}

export function configToDict(config: unknown): MemConfig {
  return validateConfig(config);
}
