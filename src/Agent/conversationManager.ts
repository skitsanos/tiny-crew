/**
 * Conversation state management for Agent.
 *
 * Owns the message history and rolling summary, plus the trim/auto-summarize
 * policy. The Agent delegates its public history methods here and injects a
 * `summarize` function (which closes over the OpenAI client + model choice).
 */

import type Logger from '../utils/logger';
import type { ConversationMessage, RunOptions } from '../utils/types';
import { AgentEvent } from '../utils/types';
import {
    isSummaryMessage,
    startsWithSystemPrompt,
    type SummarizeResult,
} from './conversation';

/** Recent messages that summarization leaves as they are */
const DEFAULT_KEEP_RECENT = 10;

type EmitFn = (event: AgentEvent, payload: Record<string, unknown>) => void;

export interface ConversationManagerOptions {
    agentName: string;
    logger: Logger;
    emit: EmitFn;
    maxHistoryMessages: number;
    autoManageHistory: boolean;
    enableSummarization: boolean;
    summarizationThreshold: number;
    /** Summarize older history, keeping the most recent `keepRecentCount` */
    summarize: (
        history: ConversationMessage[],
        existingSummary: string,
        keepRecentCount: number,
        options: RunOptions,
    ) => Promise<SummarizeResult>;
}

export class ConversationManager {
    private history: ConversationMessage[] = [];
    private summary = '';
    private readonly opts: ConversationManagerOptions;

    constructor(opts: ConversationManagerOptions) {
        this.opts = opts;
    }

    /** A copy of the current history */
    get(): ConversationMessage[] {
        return [...this.history];
    }

    length(): number {
        return this.history.length;
    }

    /** What came before a message of this history, as context for its task */
    historyBefore(message: ConversationMessage): ConversationMessage[] {
        return this.opts.autoManageHistory
            ? this.history.slice(0, this.history.lastIndexOf(message))
            : [];
    }

    /** Take back a message, e.g. because it never got an answer */
    remove(message: ConversationMessage): void {
        const index = this.history.lastIndexOf(message);
        if (index !== -1) this.history.splice(index, 1);
    }

    clear(): void {
        const previousLength = this.history.length;
        this.history = [];
        this.summary = '';
        this.opts.emit(AgentEvent.HISTORY_CLEARED, {
            agent: this.opts.agentName,
            previousLength,
            timestamp: Date.now(),
        });
        this.opts.logger.info(
            `Conversation history cleared (was ${previousLength} messages)`,
        );
    }

    /**
     * Append a message, trimming/summarizing if over the limit. Rejects when
     * that is cancelled; the message is in the history even so.
     */
    async add(
        message: ConversationMessage,
        options: RunOptions = {},
    ): Promise<void> {
        this.history.push(message);
        this.opts.emit(AgentEvent.MESSAGE_ADDED, {
            agent: this.opts.agentName,
            role: message.role,
            timestamp: Date.now(),
        });

        if (this.history.length > this.opts.maxHistoryMessages) {
            await this.trim(options);
        }
    }

    /**
     * Trim to maxHistoryMessages, preserving a leading system message and the
     * rolling summary. When summarization is enabled and history is large,
     * summarize first.
     */
    private async trim(options: RunOptions = {}): Promise<void> {
        const max = this.opts.maxHistoryMessages;

        if (
            this.opts.enableSummarization &&
            this.estimateTokens() > this.opts.summarizationThreshold
        ) {
            await this.summarize(
                Math.min(DEFAULT_KEEP_RECENT, Math.max(1, Math.floor(max / 2))),
                options,
            );
        }

        const toRemove = this.history.length - max;
        if (toRemove <= 0) return;

        this.history.splice(
            Math.min(this.leadingCount(), Math.max(0, max - 1)),
            toRemove,
        );

        this.opts.emit(AgentEvent.HISTORY_TRIMMED, {
            agent: this.opts.agentName,
            removedCount: toRemove,
            currentLength: this.history.length,
            timestamp: Date.now(),
        });
        this.opts.logger.debug(`Trimmed ${toRemove} messages from history`);
    }

    /** Number of messages at the start that trimming should not touch */
    private leadingCount(): number {
        const systemCount = startsWithSystemPrompt(this.history) ? 1 : 0;
        const next = this.history[systemCount];
        return next && isSummaryMessage(next) ? systemCount + 1 : systemCount;
    }

    /** Rough token estimate (~4 chars/token) including the summary */
    estimateTokens(): number {
        let totalChars = this.summary.length;
        for (const message of this.history) {
            totalChars += message.content.length;
        }
        return Math.ceil(totalChars / 4);
    }

    /** Summarize older history, keeping the most recent `keepRecentCount` */
    async summarize(
        keepRecentCount = DEFAULT_KEEP_RECENT,
        options: RunOptions = {},
    ): Promise<string> {
        const current = this.history;
        const snapshot = [...current];
        const result = await this.opts.summarize(
            snapshot,
            this.summary,
            keepRecentCount,
            options,
        );

        // Cleared, replaced or summarized by someone else in the meantime
        if (this.history !== current) return this.summary;

        const arrivedSince = current.filter((m) => !snapshot.includes(m));
        this.history = [...result.history, ...arrivedSince];

        if (result.didSummarize) {
            this.summary = result.summary;
            this.opts.emit(AgentEvent.HISTORY_SUMMARIZED, {
                agent: this.opts.agentName,
                previousLength: result.previousLength,
                newLength: this.history.length,
                summarizedCount: result.summarizedCount,
                summaryLength: result.summary.length,
                timestamp: Date.now(),
            });
        }

        return result.summary;
    }

    getSummary(): string {
        return this.summary;
    }

    setSummary(summary: string): void {
        this.summary = summary;
    }

    isSummarizationEnabled(): boolean {
        return this.opts.enableSummarization;
    }

    set(history: ConversationMessage[]): void {
        this.history = [...history];
        this.opts.logger.info(
            `Conversation history set to ${history.length} messages`,
        );
    }
}
