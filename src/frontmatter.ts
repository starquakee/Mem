export const FRONTMATTER_FENCE = "---";

export type FrontmatterScalar = string | number | boolean;
export type FrontmatterValue = FrontmatterScalar | FrontmatterScalar[];
export type FrontmatterMetadata = Record<string, FrontmatterValue>;

export class FrontmatterError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "FrontmatterError";
  }
}

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const INT_RE = /^[+-]?[0-9]+$/;
const FLOAT_RE = /^[+-]?(?:[0-9]+\.[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const BOOL_LITERALS: Readonly<Record<string, boolean>> = Object.freeze({
  true: true,
  True: true,
  TRUE: true,
  false: false,
  False: false,
  FALSE: false,
});
const NULL_LITERALS: ReadonlySet<string> = new Set(["null", "Null", "NULL", "~"]);
const FORBIDDEN_BARE_START = new Set([
  '"',
  "'",
  "[",
  "]",
  "{",
  "}",
  ",",
  "#",
  "&",
  "*",
  "!",
  "|",
  ">",
  "%",
  "@",
  "`",
  "?",
]);

const PY_WHITESPACE_CLASS =
  "\\u0009-\\u000d\\u001c-\\u001f\\u0020\\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const PY_STRIP_RE = new RegExp(`^[${PY_WHITESPACE_CLASS}]+|[${PY_WHITESPACE_CLASS}]+$`, "g");
const PY_LSTRIP_RE = new RegExp(`^[${PY_WHITESPACE_CLASS}]+`);
const PY_ISSPACE_RE = new RegExp(`^[${PY_WHITESPACE_CLASS}]$`);

function typeName(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  return typeof value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function fullMatch(re: RegExp, value: string): boolean {
  const match = re.exec(value);
  return match !== null && match[0] === value;
}

export function pyStrip(value: string): string {
  return value.replace(PY_STRIP_RE, "");
}

function pyLStrip(value: string): string {
  return value.replace(PY_LSTRIP_RE, "");
}

function pyIsspace(ch: string): boolean {
  return PY_ISSPACE_RE.test(ch);
}

function hasControlChars(value: string): boolean {
  return CONTROL_CHARS_RE.test(value);
}

function needsQuotes(value: string, inList: boolean): boolean {
  if (!value || value !== pyStrip(value)) {
    return true;
  }
  if (FORBIDDEN_BARE_START.has(value[0]) || value.startsWith("- ") || value.startsWith(": ")) {
    return true;
  }
  if (value.endsWith(":") || value.includes(": ") || value.includes(" #")) {
    return true;
  }
  if (hasControlChars(value)) {
    return true;
  }
  if (Object.hasOwn(BOOL_LITERALS, value) || NULL_LITERALS.has(value)) {
    return true;
  }
  if (fullMatch(INT_RE, value) || fullMatch(FLOAT_RE, value)) {
    return true;
  }
  if (/[\[\]{}"]/.test(value) || value.includes("'")) {
    return true;
  }
  return inList && value.includes(",");
}

function formatScalar(value: unknown, inList: boolean): string {
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new FrontmatterError(
        `Unsupported frontmatter number ${String(value)}; expected a safe int, str, bool, or a list of those`,
      );
    }
    return String(value);
  }
  if (typeof value === "string") {
    if (LONE_SURROGATE_RE.test(value)) {
      throw new FrontmatterError("Frontmatter strings must not contain lone surrogates");
    }
    return needsQuotes(value, inList) ? JSON.stringify(value) : value;
  }
  throw new FrontmatterError(
    `Unsupported frontmatter scalar type ${typeName(value)}; expected str, int, bool, or a list of those`,
  );
}

function validateKey(key: unknown): string {
  if (typeof key !== "string" || !fullMatch(KEY_RE, key)) {
    throw new FrontmatterError(
      `Invalid frontmatter key ${JSON.stringify(key)}; keys must match ${KEY_RE.source}`,
    );
  }
  return key;
}

export function dumpFrontmatter(metadata: Readonly<Record<string, unknown>>): string {
  if (!isPlainObject(metadata)) {
    throw new FrontmatterError(`metadata must be a mapping, got ${typeName(metadata)}`);
  }
  let output = "";
  for (const [key, value] of Object.entries(metadata)) {
    validateKey(key);
    const rendered = Array.isArray(value)
      ? `[${value.map((item) => formatScalar(item, true)).join(", ")}]`
      : formatScalar(value, false);
    output += `${key}: ${rendered}\n`;
  }
  return output;
}

function parseSingleQuoted(token: string, context: string): string {
  let result = "";
  let index = 1;
  while (index < token.length) {
    const ch = token[index];
    if (ch === "'") {
      if (index + 1 < token.length && token[index + 1] === "'") {
        result += "'";
        index += 2;
        continue;
      }
      if (pyStrip(token.slice(index + 1))) {
        throw new FrontmatterError(
          `Unexpected trailing content after single-quoted string in ${context}`,
        );
      }
      return result;
    }
    result += ch;
    index += 1;
  }
  throw new FrontmatterError(`Unterminated single-quoted string in ${context}`);
}

function parseDoubleQuoted(token: string, context: string): string {
  let escaped = false;
  for (let index = 1; index < token.length; index += 1) {
    const ch = token[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      const candidate = token.slice(0, index + 1);
      let value: unknown;
      try {
        value = JSON.parse(candidate);
      } catch (err) {
        throw new FrontmatterError(
          `Invalid double-quoted string in ${context}: ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
      if (typeof value !== "string" || pyStrip(token.slice(index + 1))) {
        throw new FrontmatterError(
          `Unexpected trailing content after quoted string in ${context}`,
        );
      }
      return value;
    }
  }
  throw new FrontmatterError(`Invalid double-quoted string in ${context}: unterminated string`);
}

function splitInlineList(inner: string, context: string): string[] {
  if (!pyStrip(inner)) {
    return [];
  }
  const items: string[] = [];
  let buf = "";
  let quote: string | null = null;
  let escaped = false;
  let itemStarted = false;
  for (const ch of inner) {
    if (quote !== null) {
      buf += ch;
      if (quote === '"' && escaped) {
        escaped = false;
      } else if (quote === '"' && ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (!itemStarted && pyIsspace(ch)) {
      buf += ch;
      continue;
    }
    if (!itemStarted && (ch === '"' || ch === "'")) {
      quote = ch;
      itemStarted = true;
      buf += ch;
    } else if (ch === ",") {
      items.push(buf);
      buf = "";
      itemStarted = false;
    } else if (ch === "[" || ch === "]") {
      throw new FrontmatterError(`Nested or unbalanced brackets in inline list for ${context}`);
    } else {
      itemStarted = true;
      buf += ch;
    }
  }
  if (quote !== null) {
    throw new FrontmatterError(`Unterminated quoted string in inline list for ${context}`);
  }
  items.push(buf);
  return items;
}

function parseInlineList(token: string, context: string): FrontmatterScalar[] {
  if (!token.endsWith("]")) {
    throw new FrontmatterError(`Unterminated inline list in ${context}: ${JSON.stringify(token)}`);
  }
  const rawItems = splitInlineList(token.slice(1, -1), context);
  return rawItems.map((item) => {
    const parsed = parseScalar(item, `list item in ${context}`);
    if (Array.isArray(parsed)) {
      throw new FrontmatterError(`Nested lists are not supported in ${context}`);
    }
    return parsed;
  });
}

function parseBareString(token: string, context: string): string {
  if (NULL_LITERALS.has(token)) {
    throw new FrontmatterError(
      `Null value ${JSON.stringify(token)} is not supported in ${context}; quote it as a string`,
    );
  }
  if (
    FORBIDDEN_BARE_START.has(token[0]) ||
    token.startsWith("- ") ||
    token.startsWith(": ")
  ) {
    throw new FrontmatterError(
      `Unsupported YAML construct starting with ${JSON.stringify(token[0])} in ${context}`,
    );
  }
  if (token.endsWith(":") || token.includes(": ")) {
    throw new FrontmatterError(
      `Unquoted ': ' in bare scalar for ${context}; quote the string explicitly`,
    );
  }
  if (hasControlChars(token)) {
    throw new FrontmatterError(`Control character in bare scalar for ${context}; quote the string`);
  }
  if (/[\[\]{}]/.test(token)) {
    throw new FrontmatterError(
      `Unquoted bracket/brace in bare scalar for ${context}; quote the string`,
    );
  }
  return token;
}

function parseScalar(raw: string, context: string): FrontmatterValue {
  const token = pyStrip(raw);
  if (!token) {
    throw new FrontmatterError(`Missing value for ${context}; use '""' for an empty string`);
  }
  if (token.startsWith('"')) {
    return parseDoubleQuoted(token, context);
  }
  if (token.startsWith("'")) {
    return parseSingleQuoted(token, context);
  }
  if (token.startsWith("[")) {
    return parseInlineList(token, context);
  }
  if (Object.hasOwn(BOOL_LITERALS, token)) {
    return BOOL_LITERALS[token];
  }
  if (fullMatch(INT_RE, token)) {
    const parsed = Number(token);
    if (!Number.isSafeInteger(parsed)) {
      throw new FrontmatterError(
        `Integer value ${JSON.stringify(token)} in ${context} exceeds the safe integer range`,
      );
    }
    return parsed === 0 ? 0 : parsed;
  }
  if (fullMatch(FLOAT_RE, token)) {
    throw new FrontmatterError(
      `Float value ${JSON.stringify(token)} is not supported in ${context}; expected str, int, bool, or list`,
    );
  }
  return parseBareString(token, context);
}

export function parseFrontmatterBlock(block: string): FrontmatterMetadata {
  if (typeof block !== "string") {
    throw new FrontmatterError(`frontmatter block must be a str, got ${typeName(block)}`);
  }
  const entries: Array<[string, FrontmatterValue]> = [];
  const seen = new Set<string>();
  const lines = block.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const lineno = index + 1;
    const rawLine = lines[index];
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!pyStrip(line)) {
      continue;
    }
    if (line !== pyLStrip(line)) {
      throw new FrontmatterError(`Line ${lineno}: unexpected indentation in frontmatter`);
    }
    const colonIndex = line.indexOf(":");
    if (colonIndex === -1) {
      throw new FrontmatterError(
        `Line ${lineno}: expected 'key: value', got ${JSON.stringify(line)}`,
      );
    }
    const key = validateKey(line.slice(0, colonIndex));
    if (seen.has(key)) {
      throw new FrontmatterError(`Line ${lineno}: duplicate frontmatter key ${JSON.stringify(key)}`);
    }
    seen.add(key);
    const rawValue = line.slice(colonIndex + 1);
    entries.push([key, parseScalar(rawValue, `key ${JSON.stringify(key)} on line ${lineno}`)]);
  }
  return Object.fromEntries(entries);
}

function isFence(line: string): boolean {
  return line === FRONTMATTER_FENCE || line === `${FRONTMATTER_FENCE}\r`;
}

function stripNewlines(value: string): string {
  return value.replace(/^\n+|\n+$/g, "");
}

export function parseFrontmatter(text: string): [FrontmatterMetadata, string] {
  if (typeof text !== "string") {
    throw new FrontmatterError(`text must be a str, got ${typeName(text)}`);
  }
  const lines = text.split("\n");
  if (!isFence(lines[0])) {
    throw new FrontmatterError(
      "Document must start with a '---' frontmatter fence on the first line",
    );
  }
  let closingIndex = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (isFence(lines[index])) {
      closingIndex = index;
      break;
    }
  }
  if (closingIndex === -1) {
    throw new FrontmatterError("Unterminated frontmatter block: missing closing '---' fence");
  }
  const metadata = parseFrontmatterBlock(lines.slice(1, closingIndex).join("\n"));
  const body = stripNewlines(lines.slice(closingIndex + 1).join("\n"));
  return [metadata, body];
}

export function serializeFrontmatter(
  metadata: Readonly<Record<string, unknown>>,
  body: string,
): string {
  if (typeof body !== "string") {
    throw new FrontmatterError(`body must be a str, got ${typeName(body)}`);
  }
  const frontmatter = dumpFrontmatter(metadata);
  const normalized = stripNewlines(body);
  if (normalized) {
    return `${FRONTMATTER_FENCE}\n${frontmatter}${FRONTMATTER_FENCE}\n\n${normalized}\n`;
  }
  return `${FRONTMATTER_FENCE}\n${frontmatter}${FRONTMATTER_FENCE}\n`;
}
