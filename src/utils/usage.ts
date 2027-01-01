/**
 * Adding up the tokens that requests to models use.
 */

import type { Response } from 'openai/resources/responses/responses';

import type {
    RunOptions,
    TokenUsage,
    UsageListener,
    UsageReport,
} from './types';

const noUsage = (): TokenUsage => ({
    requests: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
});

/**
 * The usage of a single response. Counts are 0 where the server does not
 * report them.
 */
export function usageOf(
    response: Partial<Pick<Response, 'usage'>>,
): TokenUsage {
    const { usage } = response;
    // Not every version of the API and of the client has both of these
    const input: { cached_tokens?: number; cache_write_tokens?: number } =
        usage?.input_tokens_details ?? {};
    return {
        requests: 1,
        inputTokens: usage?.input_tokens ?? 0,
        cachedInputTokens: input.cached_tokens ?? 0,
        cacheWriteTokens: input.cache_write_tokens ?? 0,
        outputTokens: usage?.output_tokens ?? 0,
        reasoningTokens: usage?.output_tokens_details?.reasoning_tokens ?? 0,
        totalTokens: usage?.total_tokens ?? 0,
    };
}

function addTo(sum: TokenUsage, usage: TokenUsage): void {
    for (const key of Object.keys(sum) as (keyof TokenUsage)[]) {
        sum[key] += usage[key];
    }
}

/** Adds up usage per model */
export class UsageTracker {
    private readonly byModel = new Map<string, TokenUsage>();

    readonly add: UsageListener = (model, usage) => {
        const sum = this.byModel.get(model) ?? noUsage();
        addTo(sum, usage);
        this.byModel.set(model, sum);
    };

    report(): UsageReport {
        const total = noUsage();
        const byModel: Record<string, TokenUsage> = {};
        for (const [model, usage] of this.byModel) {
            addTo(total, usage);
            byModel[model] = { ...usage };
        }
        return { ...total, byModel };
    }
}

/** Options that also add the usage to trackers */
export function trackUsage<T extends RunOptions>(
    options: T,
    ...trackers: UsageTracker[]
): T {
    return {
        ...options,
        onUsage: (model, usage) => {
            for (const tracker of trackers) tracker.add(model, usage);
            options.onUsage?.(model, usage);
        },
    };
}
