import type { MessageHandler, MessageHandlerContext } from '../utils/types';

/**
 * Call handlers one after another. A failing handler does not keep the others
 * from running; its error is rethrown once all of them have finished.
 */
export async function runHandlers(
    handlers: readonly MessageHandler[],
    context: MessageHandlerContext,
): Promise<void> {
    const errors: unknown[] = [];
    // Copied, because handlers may unsubscribe while they run
    for (const handler of [...handlers]) {
        try {
            await handler(context);
        } catch (error) {
            errors.push(error);
        }
    }

    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
        throw new AggregateError(
            errors,
            `${errors.length} message handlers failed`,
        );
    }
}
