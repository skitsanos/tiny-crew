/** Turn anything that was thrown into an Error */
export function toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

/** The model declined to answer */
export class RefusalError extends Error {
    override readonly name = 'RefusalError';

    constructor(
        /** The model's explanation */
        readonly refusal: string,
    ) {
        super(`The model refused to answer: ${refusal}`);
    }
}

/** An answer is not what the response schema asks for */
export class StructuredOutputError extends Error {
    override readonly name = 'StructuredOutputError';

    constructor(
        message: string,
        /** The model's answer */
        readonly text: string,
        cause: unknown,
    ) {
        super(message, { cause });
    }
}
