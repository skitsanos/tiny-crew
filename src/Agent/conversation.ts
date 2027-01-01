/**
 * Conversation summarization for Agent.
 *
 * Compresses older history into a summary while preserving the most recent
 * messages, so multi-turn chats stay within the model's context budget.
 */

import dedent from 'dedent';
import type OpenAI from 'openai';

import type Logger from '../utils/logger';
import { buildMessage, requestText } from '../utils/responseHelpers';
import type { ConversationMessage, RunOptions } from '../utils/types';

const SUMMARY_PREFIX = '[Previous conversation summary:';

export interface SummarizeParams {
    history: ConversationMessage[];
    existingSummary: string;
    keepRecentCount: number;
    client: OpenAI;
    model: string;
    logger: Logger;
    options: RunOptions;
}

export interface SummarizeResult {
    /** The summary text (new on success, otherwise the existing summary) */
    summary: string;
    /** History to apply (rebuilt on success, trimmed on failure, else as-is) */
    history: ConversationMessage[];
    /** Whether a new summary was produced and history rebuilt */
    didSummarize: boolean;
    /** Number of messages folded into the summary (0 when not summarized) */
    summarizedCount: number;
    /** History length before summarization (for event reporting) */
    previousLength: number;
}

export function isSummaryMessage(message: ConversationMessage): boolean {
    return (
        message.role === 'system' && message.content.startsWith(SUMMARY_PREFIX)
    );
}

/** Whether history opens with a system message that is not a summary */
export function startsWithSystemPrompt(
    history: ConversationMessage[],
): boolean {
    return history[0]?.role === 'system' && !isSummaryMessage(history[0]);
}

function buildSummarizationPrompt(
    messagesToSummarize: ConversationMessage[],
    existingSummary: string,
): string {
    const conversationText = messagesToSummarize
        .map((m) => `${m.role.toUpperCase()}: ${m.content}`)
        .join('\n\n');

    const existingSummaryContext = existingSummary
        ? `Previous conversation summary:\n${existingSummary}\n\n`
        : '';

    return dedent`
        ${existingSummaryContext}Summarize the following conversation, preserving:
        - Key topics discussed
        - Important decisions or conclusions
        - Any commitments or action items
        - Relevant context for continuing the conversation

        Be concise but comprehensive. The summary will be used to maintain context in future turns.

        CONVERSATION:
        ${conversationText}

        SUMMARY:
    `;
}

function rebuildHistory(
    history: ConversationMessage[],
    hasSystemFirst: boolean,
    messagesToKeep: ConversationMessage[],
    summary: string,
): ConversationMessage[] {
    const newHistory = hasSystemFirst ? history.slice(0, 1) : [];

    if (summary) {
        newHistory.push({
            role: 'system',
            content: `${SUMMARY_PREFIX} ${summary}]`,
        });
    }

    // Drop any prior summary messages so they don't stack over time
    newHistory.push(...messagesToKeep.filter((m) => !isSummaryMessage(m)));

    return newHistory;
}

/**
 * Summarize older conversation history, keeping the most recent messages.
 * Pure with respect to Agent state: returns the result for the caller to apply.
 * Only rejects when it is cancelled.
 */
export async function summarizeConversation(
    params: SummarizeParams,
): Promise<SummarizeResult> {
    const { history, existingSummary, keepRecentCount, logger } = params;

    const unchanged: SummarizeResult = {
        summary: existingSummary,
        history,
        didSummarize: false,
        summarizedCount: 0,
        previousLength: history.length,
    };

    if (history.length <= keepRecentCount) {
        logger.debug('Not enough history to summarize');
        return unchanged;
    }

    const hasSystemFirst = startsWithSystemPrompt(history);
    const keepFrom = history.length - Math.max(0, keepRecentCount);
    const messagesToKeep = history.slice(keepFrom);
    // An earlier summary reaches the prompt through `existingSummary`
    const messagesToSummarize = history
        .slice(hasSystemFirst ? 1 : 0, keepFrom)
        .filter((m) => !isSummaryMessage(m));

    if (messagesToSummarize.length === 0) {
        logger.debug('No messages to summarize');
        return unchanged;
    }

    const prompt = buildSummarizationPrompt(
        messagesToSummarize,
        existingSummary,
    );

    try {
        // The agent's generation options are left out: they are meant for its
        // own model, and the summarization model may reject them
        const summary = await requestText(
            params.client,
            {
                model: params.model,
                input: [
                    buildMessage(
                        'system',
                        'You are a helpful assistant that creates concise conversation summaries.',
                    ),
                    buildMessage('user', prompt),
                ],
            },
            logger,
            params.options,
        );

        if (!summary) {
            return unchanged;
        }

        const newHistory = rebuildHistory(
            history,
            hasSystemFirst,
            messagesToKeep,
            summary,
        );

        logger.info(
            `Summarized ${messagesToSummarize.length} messages into ${summary.length} chars, ` +
                `history reduced from ${history.length} to ${newHistory.length} messages`,
        );

        return {
            summary,
            history: newHistory,
            didSummarize: true,
            summarizedCount: messagesToSummarize.length,
            previousLength: history.length,
        };
    } catch (error) {
        params.options.signal?.throwIfAborted();
        logger.error('Error during summarization:', error);
        // Fall back to simple trimming if summarization fails
        return {
            ...unchanged,
            history: rebuildHistory(
                history,
                hasSystemFirst,
                messagesToKeep,
                existingSummary,
            ),
        };
    }
}
