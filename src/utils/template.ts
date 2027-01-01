/**
 * Prompt template substitution.
 */

/**
 * Replace `{name}` placeholders in a single pass. Values are inserted verbatim:
 * `$` sequences are not treated as replacement patterns, and placeholders that
 * appear inside an inserted value are left alone. Unknown names are kept.
 */
export function fillTemplate(
    template: string,
    values: Record<string, string>,
): string {
    return template.replace(
        /\{(\w+)\}/g,
        (placeholder: string, name: string) =>
            (Object.hasOwn(values, name) ? values[name] : undefined) ??
            placeholder,
    );
}
