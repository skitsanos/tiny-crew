/**
 * Strict-mode support for tool parameter schemas.
 *
 * Strict function calling guarantees schema-conformant arguments, but only
 * accepts schemas where every object is closed and every property is required.
 */

type JsonSchema = Record<string, any>;

/** Keywords the API rejects when `strict` is on */
const UNSUPPORTED_KEYWORDS = [
    'allOf',
    'dependentRequired',
    'dependentSchemas',
    'else',
    'if',
    'not',
    'oneOf',
    'patternProperties',
    'then',
];

/** At least one of these has to say what a value may be */
const TYPE_KEYWORDS = ['type', 'enum', 'const', 'anyOf', '$ref'];

/**
 * Return the schema with all of its objects closed, or null when it uses
 * something strict mode cannot express, such as an optional property.
 */
export function toStrictSchema(schema: JsonSchema): JsonSchema | null {
    if (
        UNSUPPORTED_KEYWORDS.some((keyword) => keyword in schema) ||
        !TYPE_KEYWORDS.some((keyword) => keyword in schema)
    ) {
        return null;
    }

    const strict: JsonSchema = { ...schema };

    if (hasType(schema, 'object')) {
        const properties = closeProperties(schema);
        if (!properties) return null;
        strict.properties = properties;
        strict.additionalProperties = false;
    }

    if (hasType(schema, 'array')) {
        const items = schema.items ? toStrictSchema(schema.items) : null;
        if (!items) return null;
        strict.items = items;
    }

    if (schema.anyOf) {
        const variants = schema.anyOf.map(toStrictSchema);
        if (variants.includes(null)) return null;
        strict.anyOf = variants;
    }

    if (schema.$defs) {
        const definitions = mapSchemas(schema.$defs);
        if (!definitions) return null;
        strict.$defs = definitions;
    }

    return strict;
}

function hasType(schema: JsonSchema, type: string): boolean {
    return [schema.type].flat().includes(type);
}

/** Strict versions of an object's properties; null if it is open or optional */
function closeProperties(schema: JsonSchema): JsonSchema | null {
    // `additionalProperties` may be a schema, which also leaves the object open
    if (!schema.properties || schema.additionalProperties) return null;

    const required: string[] = schema.required ?? [];
    const allRequired = Object.keys(schema.properties).every((name) =>
        required.includes(name),
    );
    return allRequired ? mapSchemas(schema.properties) : null;
}

function mapSchemas(schemas: JsonSchema): JsonSchema | null {
    const entries = Object.entries(schemas).map(
        ([name, schema]) => [name, toStrictSchema(schema)] as const,
    );
    return entries.some(([, schema]) => schema === null)
        ? null
        : Object.fromEntries(entries);
}
