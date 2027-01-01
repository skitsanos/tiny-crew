/**
 * Scripted OpenAI client for tests that care about the exact request payloads.
 *
 * Each `responses.create` call consumes the next script step (the last step
 * repeats) and the request body is recorded as it would go over the wire.
 */

import type { Tool } from '@tinycrew/utils/types';
import type OpenAI from 'openai';

type Step =
    unknown | ((request: any, options?: { signal?: AbortSignal }) => unknown);

export function scriptedClient(script: Step[]): {
    client: OpenAI;
    requests: any[];
} {
    const requests: any[] = [];
    const client = {
        responses: {
            create: async (
                request: any,
                options?: { signal?: AbortSignal },
            ) => {
                requests.push(JSON.parse(JSON.stringify(request)));
                const step =
                    script[Math.min(requests.length - 1, script.length - 1)];
                return typeof step === 'function'
                    ? step(request, options)
                    : step;
            },
        },
    } as unknown as OpenAI;
    return { client, requests };
}

export function textResponse(text: string, id = 'resp_text') {
    return {
        id,
        status: 'completed',
        output_text: text,
        output: [
            {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text }],
            },
        ],
    };
}

interface FakeCall {
    name: string;
    args?: Record<string, unknown>;
    callId?: string;
}

function functionCallItem({ name, args = {}, callId = 'call_1' }: FakeCall) {
    return {
        type: 'function_call',
        id: `fc_${callId}`,
        call_id: callId,
        name,
        arguments: JSON.stringify(args),
    };
}

export function toolCallResponse(calls: FakeCall[], id = 'resp_tools') {
    return {
        id,
        status: 'completed',
        output_text: '',
        output: calls.map(functionCallItem),
    };
}

/** A tool without parameters */
export function makeTool(
    name: string,
    use: Tool['use'],
    extra: Partial<Tool> = {},
): Tool {
    return {
        name,
        description: `${name} tool`,
        schema: {
            name,
            description: `${name} tool`,
            parameters: { type: 'object', properties: {}, required: [] },
        },
        use,
        ...extra,
    };
}

export async function* streamOf(events: any[]): AsyncGenerator<any> {
    yield* events;
}

export function textStream(deltas: string[], id = 'resp_text') {
    return () =>
        streamOf([
            ...deltas.map((delta) => ({
                type: 'response.output_text.delta',
                delta,
            })),
            { type: 'response.completed', response: { id, output: [] } },
        ]);
}

export function toolCallStream(calls: FakeCall[], id = 'resp_tools') {
    return () =>
        streamOf([
            ...calls.map((call) => ({
                type: 'response.output_item.done',
                item: functionCallItem(call),
            })),
            {
                type: 'response.completed',
                response: { id, output: calls.map(functionCallItem) },
            },
        ]);
}
