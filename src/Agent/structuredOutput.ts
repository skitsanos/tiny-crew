/**
 * Checks answers against the response schema.
 *
 * The API makes the model stick to a schema's structure, but not to all of its
 * rules, and other servers may ignore the schema altogether.
 */

import type { $ZodIssue } from 'zod/v4/core';

import { StructuredOutputError, toError } from '../utils/errors';
import type { ResponseSchema } from '../utils/types';

function describeIssue({ path, message }: $ZodIssue): string {
    return path.length > 0
        ? `${path.map(String).join('.')}: ${message}`
        : message;
}

/** Turn an answer into what the schema describes; throws if it does not match */
export async function parseStructuredAnswer<T>(
    text: string,
    { schema, name }: ResponseSchema<T>,
): Promise<T> {
    let json: unknown;
    try {
        json = JSON.parse(text);
    } catch (error) {
        throw new StructuredOutputError(
            `The answer is not valid JSON: ${toError(error).message}`,
            text,
            error,
        );
    }

    const result = await schema.safeParseAsync(json);
    if (!result.success) {
        const issues = result.error.issues.map(describeIssue).join('; ');
        throw new StructuredOutputError(
            `The answer does not match the schema "${name}": ${issues}`,
            text,
            result.error,
        );
    }
    return result.data;
}
