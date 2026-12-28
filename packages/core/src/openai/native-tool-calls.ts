import type { NativeToolCall } from "../adapter/types.js";
import type { ToolDefinition } from "./tool-emulator.js";

export type { NativeToolCall };

export function declaredToolNames(tools: ToolDefinition[]): Set<string> {
  const names = new Set<string>();
  for (const t of tools) {
    const n = t.function?.name;
    if (typeof n === "string" && n.length > 0) {
      names.add(n);
    }
  }
  return names;
}

/**
 * Returns the declared tool name a native call refers to, or undefined.
 * Matching is exact: SDK built-in tool names are capitalized (Read, Grep), so a
 * case-insensitive match could capture a built-in call as a client tool named
 * e.g. "read".
 */
export function matchDeclaredToolName(
  called: string,
  declared: ReadonlySet<string>,
): string | undefined {
  return declared.has(called) ? called : undefined;
}

export function parametersSchemaFor(name: string, tools: ToolDefinition[]): unknown {
  return tools.find((t) => t.function?.name === name)?.function?.parameters;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function schemaTypes(schema: unknown): string[] {
  if (!isRecord(schema)) {
    return [];
  }
  const t = schema.type;
  if (typeof t === "string") {
    return [t];
  }
  if (Array.isArray(t)) {
    return t.filter((x): x is string => typeof x === "string");
  }
  return [];
}

function parseJsonString(value: string): unknown {
  const trimmed = value.trim();
  if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Parses JSON-encoded strings where the client schema expects an array or object.
 * Models sometimes send e.g. `{"steps": "[...]"}` through the native channel.
 */
export function coerceToSchema(value: unknown, schema: unknown): unknown {
  const types = schemaTypes(schema);
  let v = value;
  const allowsString = types.includes("string");
  if (
    typeof v === "string" &&
    !allowsString &&
    (types.includes("array") || types.includes("object"))
  ) {
    const parsed = parseJsonString(v);
    if (parsed !== undefined) {
      v = parsed;
    }
  }
  if (Array.isArray(v) && isRecord(schema) && schema.items !== undefined) {
    const items = schema.items;
    if (Array.isArray(items)) {
      return v.map((item, i) => (i < items.length ? coerceToSchema(item, items[i]) : item));
    }
    return v.map((item) => coerceToSchema(item, items));
  }
  if (
    isRecord(v) &&
    isRecord(schema) &&
    (isRecord(schema.properties) || isRecord(schema.patternProperties))
  ) {
    const props = isRecord(schema.properties) ? schema.properties : {};
    const patterns = isRecord(schema.patternProperties) ? schema.patternProperties : {};
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      let coerced = Object.hasOwn(props, k) ? coerceToSchema(val, props[k]) : val;
      for (const [pattern, sub] of Object.entries(patterns)) {
        let re: RegExp | undefined;
        try {
          re = new RegExp(pattern);
        } catch {
          re = undefined;
        }
        if (re?.test(k)) {
          const before = coerced;
          coerced = coerceToSchema(coerced, sub);
          // A later schema may decode a JSON string an earlier one left alone;
          // revisit the earlier schemas so nested fields get normalized too.
          if (coerced !== before && Object.hasOwn(props, k)) {
            coerced = coerceToSchema(coerced, props[k]);
          }
        }
      }
      Object.defineProperty(out, k, {
        value: coerced,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return v;
}

/**
 * Normalizes native call arguments into an arguments object.
 * Accepts an object, or a JSON string holding an object.
 */
export function normalizeNativeArguments(
  raw: unknown,
  schema: unknown,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  let v = raw;
  if (v === undefined || v === null) {
    v = {};
  }
  if (typeof v === "string") {
    try {
      v = JSON.parse(v) as unknown;
    } catch {
      return { ok: false, error: "Native tool call arguments are not valid JSON" };
    }
  }
  v = coerceToSchema(v, schema);
  if (!isRecord(v)) {
    return { ok: false, error: "Native tool call arguments are not an object" };
  }
  return { ok: true, value: v };
}

function typeMatches(value: unknown, type: string): boolean {
  switch (type) {
    case "object":
      return isRecord(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return true;
  }
}

/** JSON Schema equality: object key order does not matter. */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  }
  if (isRecord(a) && isRecord(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

/**
 * Validates a value against the subset of JSON Schema that clients commonly send
 * for tool parameters: type, enum, const, required, properties, items,
 * additionalProperties, minimum/maximum, exclusiveMinimum/exclusiveMaximum,
 * minItems/maxItems, minLength/maxLength. Unknown keywords are ignored.
 * Returns an error message, or undefined when valid.
 */
export function validateAgainstSchema(
  value: unknown,
  schema: unknown,
  path = "arguments",
): string | undefined {
  if (schema === true || schema === undefined) {
    return undefined;
  }
  if (schema === false) {
    return `${path} is not allowed`;
  }
  if (!isRecord(schema)) {
    return undefined;
  }

  const types = schemaTypes(schema);
  if (types.length > 0 && !types.some((t) => typeMatches(value, t))) {
    return `${path} must be ${types.join(" or ")}`;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => deepEqual(e, value))) {
    return `${path} must be one of ${JSON.stringify(schema.enum)}`;
  }
  if ("const" in schema && !deepEqual(schema.const, value)) {
    return `${path} must equal ${JSON.stringify(schema.const)}`;
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      return `${path} must be >= ${schema.minimum}`;
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      return `${path} must be <= ${schema.maximum}`;
    }
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
      return `${path} must be > ${schema.exclusiveMinimum}`;
    }
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
      return `${path} must be < ${schema.exclusiveMaximum}`;
    }
  }

  if (typeof value === "string") {
    const len = [...value].length;
    if (typeof schema.minLength === "number" && len < schema.minLength) {
      return `${path} must have at least ${schema.minLength} characters`;
    }
    if (typeof schema.maxLength === "number" && len > schema.maxLength) {
      return `${path} must have at most ${schema.maxLength} characters`;
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      return `${path} must have at least ${schema.minItems} items`;
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      return `${path} must have at most ${schema.maxItems} items`;
    }
    if (schema.items !== undefined) {
      const items = schema.items;
      for (let i = 0; i < value.length; i++) {
        const itemSchema = Array.isArray(items) ? (i < items.length ? items[i] : undefined) : items;
        if (itemSchema === undefined) {
          continue;
        }
        const err = validateAgainstSchema(value[i], itemSchema, `${path}[${i}]`);
        if (err) {
          return err;
        }
      }
    }
  }

  if (isRecord(value)) {
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === "string" && !Object.hasOwn(value, key)) {
          return `${path} is missing required property ${key}`;
        }
      }
    }
    const props = isRecord(schema.properties) ? schema.properties : {};
    for (const [key, sub] of Object.entries(props)) {
      if (Object.hasOwn(value, key)) {
        const err = validateAgainstSchema(value[key], sub, `${path}.${key}`);
        if (err) {
          return err;
        }
      }
    }
    const patterns = isRecord(schema.patternProperties) ? schema.patternProperties : {};
    for (const [key, val] of Object.entries(value)) {
      for (const [pattern, sub] of Object.entries(patterns)) {
        let re: RegExp | undefined;
        try {
          re = new RegExp(pattern);
        } catch {
          re = undefined;
        }
        if (re?.test(key)) {
          const err = validateAgainstSchema(val, sub, `${path}.${key}`);
          if (err) {
            return err;
          }
        }
      }
    }
    if (schema.additionalProperties !== undefined) {
      for (const [key, val] of Object.entries(value)) {
        const matchesPattern = Object.keys(patterns).some((pattern) => {
          try {
            return new RegExp(pattern).test(key);
          } catch {
            return false;
          }
        });
        if (!Object.hasOwn(props, key) && !matchesPattern) {
          const err = validateAgainstSchema(val, schema.additionalProperties, `${path}.${key}`);
          if (err) {
            return err;
          }
        }
      }
    }
  }

  for (const key of ["allOf"] as const) {
    if (Array.isArray(schema[key])) {
      for (const sub of schema[key]) {
        const err = validateAgainstSchema(value, sub, path);
        if (err) {
          return err;
        }
      }
    }
  }
  if (Array.isArray(schema.anyOf)) {
    if (!schema.anyOf.some((sub) => validateAgainstSchema(value, sub, path) === undefined)) {
      return `${path} does not match any allowed schema`;
    }
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter(
      (sub) => validateAgainstSchema(value, sub, path) === undefined,
    ).length;
    if (matches !== 1) {
      return `${path} must match exactly one allowed schema`;
    }
  }

  return undefined;
}
