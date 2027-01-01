/**
 * Shared helpers for building OpenAI Responses API input items and reading
 * text back out of responses. Used by both Agent and Crew.
 */

import { randomUUID } from 'node:crypto';

import type OpenAI from 'openai';
import type {
    Response,
    ResponseCreateParamsNonStreaming,
    ResponseInputItem,
    ResponseOutputMessage,
} from 'openai/resources/responses/responses';

import { abortable } from './abort';
import { RefusalError } from './errors';
import type Logger from './logger';
import type { ConversationMessage, LlmConfig, RunOptions } from './types';
import { usageOf } from './usage';

/** Build a user/system/developer input message */
export function buildMessage(
    role: 'system' | 'user' | 'developer',
    content: string,
): ResponseInputItem {
    return {
        type: 'message',
        role,
        content: [
            {
                type: 'input_text',
                text: content,
            },
        ],
    };
}

/** Build an assistant output message (for replaying prior turns) */
export function buildAssistantOutput(content: string): ResponseOutputMessage {
    return {
        id: `msg_${randomUUID()}`,
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [
            {
                type: 'output_text',
                text: content,
                annotations: [],
                logprobs: [],
            },
        ],
    };
}

/** Convert a stored conversation message into a Responses API input item */
export function toResponseInputItem(
    message: ConversationMessage,
): ResponseInputItem {
    if (message.role === 'assistant') {
        return buildAssistantOutput(message.content);
    }

    if (message.role === 'developer') {
        return buildMessage('developer', message.content);
    }

    return buildMessage(message.role, message.content);
}

/** Extract plain text from a response, falling back to message content blocks */
export function extractTextFromResponse(response: Response): string {
    if (response.output_text && response.output_text.trim().length > 0) {
        return response.output_text;
    }

    const texts: string[] = [];
    for (const item of response.output ?? []) {
        if (item.type === 'message') {
            for (const content of item.content) {
                if (content.type === 'output_text') {
                    texts.push(content.text);
                }
            }
        }
    }

    return texts.join('\n').trim();
}

/** Throw if the API could not produce the response or the model refused to */
export function assertResponseSucceeded(
    response: Pick<Response, 'status' | 'error' | 'output'>,
): void {
    if (response.status === 'failed' || response.status === 'cancelled') {
        throw new Error(
            response.error?.message ?? `The response was ${response.status}`,
        );
    }

    for (const item of response.output ?? []) {
        if (item.type !== 'message') continue;
        for (const part of item.content ?? []) {
            if (part.type === 'refusal') throw new RefusalError(part.refusal);
        }
    }
}

/** Why a response ends early; undefined if it is complete */
export function incompleteReason(
    response: Pick<Response, 'status' | 'incomplete_details'>,
): string | undefined {
    return response.status === 'incomplete'
        ? (response.incomplete_details?.reason ?? 'unknown')
        : undefined;
}

/** For a response that ends too early to be of any use */
export function cutShortError(reason: string): Error {
    return new Error(
        `The response was cut short before it was usable (reason: ${reason})`,
    );
}

export function warnCutShort(logger: Logger, reason: string): void {
    logger.warn(`The response was cut short (reason: ${reason})`);
}

export type GenerationParams = Pick<
    ResponseCreateParamsNonStreaming,
    'temperature' | 'max_output_tokens' | 'reasoning'
>;

/**
 * Generation params to spread into responses.create. Each is only included when
 * configured, so that models fall back to their own defaults otherwise (and
 * reasoning models are not sent a temperature, which they reject).
 */
export function generationParams({
    temperature,
    maxTokens,
    reasoningEffort,
}: Pick<
    LlmConfig,
    'temperature' | 'maxTokens' | 'reasoningEffort'
>): GenerationParams {
    return {
        ...(temperature !== undefined ? { temperature } : {}),
        ...(maxTokens !== undefined ? { max_output_tokens: maxTokens } : {}),
        ...(reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {}),
    };
}

/**
 * Make a single request and return the text of the response. Text that was cut
 * short is returned with a warning.
 */
export async function requestText(
    client: OpenAI,
    request: ResponseCreateParamsNonStreaming,
    logger: Logger,
    { signal, onUsage }: RunOptions = {},
): Promise<string> {
    const response = await abortable(signal, () =>
        client.responses.create(request, { signal }),
    );
    onUsage?.(request.model as string, usageOf(response));
    assertResponseSucceeded(response);

    const text = extractTextFromResponse(response);
    const reason = incompleteReason(response);
    if (reason) {
        if (!text) throw cutShortError(reason);
        warnCutShort(logger, reason);
    }
    return text;
}
