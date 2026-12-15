// A validator for the JSON Schema subset the phase result schemas use (`result-schema.ts`), so a test can say whether a
// value is schema-valid without a dependency. It throws on a keyword it does not know, so a schema that grows beyond
// the subset fails loudly instead of being half checked. Test-only by its `-fixtures` name.

type Schema = Record<string, unknown>;

const KNOWN_KEYWORDS = new Set([
  "type",
  "enum",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "pattern",
  "anyOf",
]);

function typeOf(value: unknown) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/** Whether `value` satisfies `schema`. */
export function schemaAccepts(schema: Schema, value: unknown): boolean {
  for (const keyword of Object.keys(schema))
    if (!KNOWN_KEYWORDS.has(keyword))
      throw new Error(`Unsupported schema keyword: ${keyword}`);
  if (schema.anyOf !== undefined)
    return (schema.anyOf as Schema[]).some((branch) =>
      schemaAccepts(branch, value),
    );
  if (schema.type !== undefined) {
    const types = ([] as unknown[]).concat(schema.type);
    const kind = typeOf(value);
    const integer = kind === "number" && Number.isInteger(value);
    if (!types.includes(kind) && !(integer && types.includes("integer")))
      return false;
  }
  if (schema.enum && !(schema.enum as unknown[]).includes(value)) return false;
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength)
      return false;
    if (
      typeof schema.maxLength === "number" &&
      Array.from(value).length > schema.maxLength
    )
      return false;
    if (typeof schema.pattern === "string")
      return new RegExp(schema.pattern, "u").test(value);
    return true;
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems)
      return false;
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems)
      return false;
    if (schema.items)
      return value.every((item) => schemaAccepts(schema.items as Schema, item));
    return true;
  }
  if (value && typeof value === "object") {
    const properties = (schema.properties ?? {}) as Record<string, Schema>;
    const record = value as Record<string, unknown>;
    for (const key of (schema.required ?? []) as string[])
      if (!Object.hasOwn(record, key)) return false;
    for (const [key, member] of Object.entries(record)) {
      if (properties[key]) {
        if (!schemaAccepts(properties[key], member)) return false;
      } else if (schema.additionalProperties === false) return false;
    }
  }
  return true;
}
