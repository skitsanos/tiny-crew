/**
 * Helpers to stop waiting when an AbortSignal aborts.
 *
 * They also work with code that ignores the signal: that may run on in the
 * background, but nothing waits for it any longer.
 */

/** Longer timers would overflow and fire at once */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Wait for work until it is done or the signal aborts. Rejects with the
 * signal's reason if it aborts, whatever error that causes in the work itself.
 */
export async function abortable<T>(
    signal: AbortSignal | undefined,
    work: () => PromiseLike<T>,
): Promise<T> {
    if (!signal) return work();
    signal.throwIfAborted();

    let onAbort = () => {};
    const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason);
    });
    signal.addEventListener('abort', onAbort);
    try {
        return await Promise.race([work(), aborted]);
    } catch (error) {
        throw signal.aborted ? signal.reason : error;
    } finally {
        signal.removeEventListener('abort', onAbort);
    }
}

/**
 * Pass on the items of a source until the signal aborts. Sources that just end
 * when they are aborted, as OpenAI's streams do, reject here as well.
 */
export async function* abortableItems<T>(
    signal: AbortSignal | undefined,
    source: AsyncIterable<T>,
): AsyncGenerator<T, void, unknown> {
    const iterator = source[Symbol.asyncIterator]();
    let ended = false;
    try {
        while (true) {
            const next = await abortable(signal, () => iterator.next());
            ended = next.done === true;
            signal?.throwIfAborted();
            if (next.done) return;
            yield next.value;
        }
    } finally {
        if (!ended) {
            const closed = Promise.resolve(iterator.return?.());
            // A source that hangs cannot be closed either
            if (signal?.aborted) closed.catch(() => {});
            else await closed;
        }
    }
}

/** A controller that also aborts along with another signal, until released */
export function followSignal(parent: AbortSignal | undefined): {
    controller: AbortController;
    release: () => void;
} {
    parent?.throwIfAborted();
    const controller = new AbortController();
    const follow = () => controller.abort(parent?.reason);
    parent?.addEventListener('abort', follow);
    return {
        controller,
        release: () => parent?.removeEventListener('abort', follow),
    };
}

/**
 * Do work with a signal of its own, which aborts along with `parent` or when
 * the time limit is over. Limits that are not positive do not count.
 */
export async function withTimeLimit<T>(
    limit: { parent?: AbortSignal; ms: number; error: () => Error },
    work: (signal: AbortSignal) => PromiseLike<T>,
): Promise<T> {
    const { parent, ms, error } = limit;
    const { controller, release } = followSignal(parent);
    const timer =
        ms > 0 && ms <= MAX_TIMER_MS
            ? setTimeout(() => controller.abort(error()), ms)
            : undefined;
    try {
        return await abortable(controller.signal, () =>
            work(controller.signal),
        );
    } finally {
        clearTimeout(timer);
        release();
    }
}
