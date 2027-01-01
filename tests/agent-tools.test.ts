/**
 * Tool calling, structured output and failure handling in the Agent workflows
 */

import { describe, expect, it } from 'bun:test';

import { Agent } from '@tinycrew/Agent';
import { ModelRouter } from '@tinycrew/ModelRouter';
import {
    type AgentConfig,
    AgentEvent,
    type StreamChunk,
    TaskStatus,
    type Tool,
} from '@tinycrew/utils/types';
import { z } from 'zod';

import {
    scriptedClient,
    streamOf,
    textResponse,
    textStream,
    toolCallResponse,
    toolCallStream,
} from './utils/scripted-client';

function makeTool(
    name: string,
    use: Tool['use'],
    parameters?: Partial<Tool['schema']['parameters']>,
): Tool {
    return {
        name,
        description: `${name} tool`,
        schema: {
            name,
            description: `${name} tool`,
            parameters: {
                type: 'object',
                properties: {},
                required: [],
                ...parameters,
            },
        },
        use,
    };
}

async function collect(
    stream: AsyncGenerator<StreamChunk, string>,
): Promise<{ chunks: StreamChunk[]; result: string }> {
    const chunks: StreamChunk[] = [];
    while (true) {
        const next = await stream.next();
        if (next.done) return { chunks, result: next.value };
        chunks.push(next.value);
    }
}

const schema = { schema: z.object({ answer: z.string() }), name: 'answer' };

describe('multi-step tool use', () => {
    it('keeps calling tools until the model answers', async () => {
        const order: string[] = [];
        const { client, requests } = scriptedClient([
            toolCallResponse([{ name: 'Search', callId: 'c1' }], 'r1'),
            toolCallResponse([{ name: 'Save', callId: 'c2' }], 'r2'),
            textResponse('Found and saved', 'r3'),
        ]);
        const agent = new Agent({ name: 'A', goal: 'g' }, client, [
            makeTool('Search', async () => order.push('Search')),
            makeTool('Save', async () => order.push('Save')),
        ]);

        const result = await agent.performTask('search then save');

        expect(result).toBe('Found and saved');
        expect(order).toEqual(['Search', 'Save']);
        expect(requests.map((r) => r.previous_response_id)).toEqual([
            undefined,
            'r1',
            'r2',
        ]);
        expect(requests[1].tools).toHaveLength(2);
    });

    it('stops at maxToolRounds and asks for a final answer', async () => {
        let executions = 0;
        const { client, requests } = scriptedClient([
            (request: any) =>
                request.tool_choice === 'none'
                    ? textResponse('Best effort answer')
                    : toolCallResponse([{ name: 'Loop' }]),
        ]);
        const agent = new Agent(
            { name: 'A', goal: 'g', maxToolRounds: 2 },
            client,
            [makeTool('Loop', async () => ++executions)],
        );

        expect(await agent.performTask('loop')).toBe('Best effort answer');
        expect(executions).toBe(2);
        expect(requests).toHaveLength(3);
    });

    it('supports several tool rounds when streaming', async () => {
        const { client, requests } = scriptedClient([
            toolCallStream([{ name: 'Search', callId: 'c1' }], 'r1'),
            toolCallStream([{ name: 'Search', callId: 'c2' }], 'r2'),
            textStream(['All ', 'done'], 'r3'),
        ]);
        const agent = new Agent({ name: 'A', goal: 'g' }, client, [
            makeTool('Search', async () => 'hit'),
        ]);

        const { chunks, result } = await collect(agent.performTaskStream('go'));

        expect(result).toBe('All done');
        expect(
            chunks.filter((c) => c.type === 'text').map((c) => c.content),
        ).toEqual(['All ', 'done']);
        expect(requests).toHaveLength(3);
    });

    it('sends only tool outputs on a streaming follow-up', async () => {
        const { client, requests } = scriptedClient([
            toolCallStream([{ name: 'Search' }], 'r1'),
            textStream(['ok']),
        ]);
        const agent = new Agent({ name: 'A', goal: 'g' }, client, [
            makeTool('Search', async () => 'hit'),
        ]);

        await collect(agent.performTaskStream('go'));

        expect(requests[1].previous_response_id).toBe('r1');
        expect(requests[1].input.map((item: any) => item.type)).toEqual([
            'function_call_output',
        ]);
    });
});

describe('structured output', () => {
    it('is still requested after a tool call', async () => {
        const { client, requests } = scriptedClient([
            toolCallResponse([{ name: 'Search' }]),
            textResponse('{"answer":"42"}'),
        ]);
        const agent = new Agent(
            { name: 'A', goal: 'g', responseSchema: schema },
            client,
            [makeTool('Search', async () => 'hit')],
        );

        await agent.performTask('go');

        expect(requests[1].text?.format?.name).toBe('answer');
    });

    it('is requested when streaming', async () => {
        const { client, requests } = scriptedClient([
            textStream(['{"answer":"42"}']),
        ]);
        const agent = new Agent(
            { name: 'A', goal: 'g', responseSchema: schema },
            client,
        );

        await collect(agent.performTaskStream('go'));

        expect(requests[0].text?.format?.name).toBe('answer');
    });
});

describe('tool definitions', () => {
    async function definitionFor(
        parameters: Partial<Tool['schema']['parameters']>,
    ) {
        const { client, requests } = scriptedClient([textResponse('ok')]);
        const agent = new Agent({ name: 'A', goal: 'g' }, client, [
            makeTool('T', async () => 'x', parameters),
        ]);
        await agent.performTask('go');
        return requests[0].tools[0];
    }

    it('uses strict mode when every property is required', async () => {
        const definition = await definitionFor({
            properties: { q: { type: 'string', description: 'query' } },
            required: ['q'],
        });

        expect(definition.strict).toBe(true);
        expect(definition.parameters.additionalProperties).toBe(false);
    });

    it('opts out of strict mode when a property is optional', async () => {
        const definition = await definitionFor({
            properties: {
                q: { type: 'string', description: 'query' },
                limit: { type: 'number', description: 'max results' },
            },
            required: ['q'],
        });

        expect(definition.strict).toBe(false);
    });

    it('closes nested objects in strict mode', async () => {
        const definition = await definitionFor({
            properties: {
                filter: {
                    type: 'object',
                    description: 'filter',
                    properties: { tag: { type: 'string', description: 't' } },
                    required: ['tag'],
                },
            },
            required: ['filter'],
        });

        expect(definition.strict).toBe(true);
        expect(
            definition.parameters.properties.filter.additionalProperties,
        ).toBe(false);
    });
});

describe('tool results', () => {
    it('always sends a string output, even when the tool returns nothing', async () => {
        const { client, requests } = scriptedClient([
            toolCallResponse([{ name: 'Fire' }]),
            textResponse('ok'),
        ]);
        const agent = new Agent({ name: 'A', goal: 'g' }, client, [
            makeTool('Fire', async () => undefined),
        ]);

        await agent.performTask('go');

        expect(typeof requests[1].input[0].output).toBe('string');
    });

    it('keeps raw tool output out of the chat history', async () => {
        const { client } = scriptedClient([
            toolCallStream([{ name: 'Search' }]),
            textStream(['The answer is 4']),
        ]);
        const agent = new Agent({ name: 'A', goal: 'g' }, client, [
            makeTool('Search', async () => 'RAW TOOL OUTPUT'),
        ]);

        await collect(agent.chatStream('hi'));

        expect(agent.getHistory().at(-1)?.content).toBe('The answer is 4');
    });
});

describe('failed responses', () => {
    it('rejects when the API reports status "failed"', async () => {
        const { client } = scriptedClient([
            {
                id: 'r1',
                status: 'failed',
                error: { code: 'server_error', message: 'model exploded' },
                output: [],
            },
        ]);
        const agent = new Agent({ name: 'A', goal: 'g' }, client);

        await expect(agent.performTask('go')).rejects.toThrow('model exploded');
    });

    it.each([
        [
            'response.failed',
            {
                type: 'response.failed',
                response: { id: 'r1', error: { message: 'model exploded' } },
            },
        ],
        ['error', { type: 'error', message: 'model exploded' }],
    ])('rejects a stream that emits %s', async (_name, event) => {
        const { client } = scriptedClient([() => streamOf([event])]);
        const agent = new Agent({ name: 'A', goal: 'g' }, client);
        let failed = false;
        agent.on(AgentEvent.TASK_FAILED, () => {
            failed = true;
        });

        await expect(collect(agent.performTaskStream('go'))).rejects.toThrow(
            'model exploded',
        );
        expect(failed).toBe(true);
    });

    it('does not leave an unanswered message in history after chat() fails', async () => {
        const { client } = scriptedClient([
            () => {
                throw Object.assign(new Error('bad request'), { status: 400 });
            },
            textResponse('hello'),
        ]);
        const agent = new Agent({ name: 'A', goal: 'g' }, client);

        await expect(agent.chat('hi')).rejects.toThrow('bad request');
        expect(agent.getHistory()).toEqual([]);

        await agent.chat('hi');
        expect(agent.getHistory().map((m) => m.role)).toEqual([
            'user',
            'assistant',
        ]);
    });

    it('cleans up when the consumer stops reading a chat stream', async () => {
        const { client } = scriptedClient([textStream(['a', 'b', 'c'])]);
        const agent = new Agent({ name: 'A', goal: 'g' }, client);

        for await (const _ of agent.chatStream('hi')) {
            break;
        }

        expect(agent.getHistory()).toEqual([]);
        expect(agent.getTasks()[0]?.status).toBe(TaskStatus.FAILED);
    });
});

describe('finished chat streams', () => {
    it('count as completed when the consumer stops at the done chunk', async () => {
        const { client } = scriptedClient([textStream(['hello'])]);
        const agent = new Agent({ name: 'A', goal: 'g' }, client);

        for await (const chunk of agent.chatStream('hi')) {
            if (chunk.type === 'done') break;
        }

        expect(agent.getHistory().map((m) => m.content)).toEqual([
            'hi',
            'hello',
        ]);
        expect(agent.getTasks()[0]?.status).toBe(TaskStatus.COMPLETED);
    });
});

describe('model choice', () => {
    async function modelUsed(
        config: { model?: string; preferredModel?: string },
        router: ModelRouter,
    ) {
        const { client, requests } = scriptedClient([textResponse('ok')]);
        const agent = new Agent({ name: 'A', goal: 'g', ...config }, client);
        agent.setModelRouter(router);
        await agent.performTask('go');
        return requests[0].model;
    }

    it("prefers the agent's own model over the router default", async () => {
        const router = new ModelRouter({ defaultModel: 'router-default' });

        expect(await modelUsed({ model: 'own' }, router)).toBe('own');
        expect(await modelUsed({}, router)).toBe('router-default');
    });

    it("prefers a purpose-specific model over the agent's own model", async () => {
        const router = new ModelRouter({
            defaultModel: 'router-default',
            models: { task_execution: 'for-tasks' },
        });

        expect(await modelUsed({ model: 'own' }, router)).toBe('for-tasks');
    });
});

describe('task metadata', () => {
    it('reports the model that actually ran the task', async () => {
        const { client, requests } = scriptedClient([textResponse('ok')]);
        const agent = new Agent(
            { name: 'A', goal: 'g', model: 'base', preferredModel: 'special' },
            client,
        );
        let model: string | undefined;
        agent.on(AgentEvent.TASK_COMPLETED, (result) => {
            model = result.metadata?.model;
        });

        await agent.performTask('go');

        expect(requests[0].model).toBe('special');
        expect(model).toBe('special');
    });
});

describe('large tool outputs', () => {
    const run = async (
        output: unknown,
        config: Partial<AgentConfig> = {},
    ): Promise<{ sent: string; used: unknown[] }> => {
        const { client, requests } = scriptedClient([
            toolCallResponse([{ name: 'Read' }]),
            textResponse('done'),
        ]);
        const agent = new Agent({ name: 'A', goal: 'g', ...config }, client, [
            makeTool('Read', async () => output),
        ]);
        const used: unknown[] = [];
        agent.on(AgentEvent.TOOL_USED, (e) => used.push(e.result));
        await agent.performTask('t');
        return { sent: requests[1].input[0].output, used };
    };

    it('are cut before they are sent, and the model is told', async () => {
        const output = 'x'.repeat(4_000_000);

        const { sent, used } = await run(output);

        expect(sent.length).toBeLessThan(101_000);
        expect(sent).toStartWith('xxx');
        expect(sent).toContain('first 100000 of 4000000 characters');
        // Listeners still get what the tool returned
        expect(used).toEqual([output]);
    });

    it('are cut at the configured length', async () => {
        const { sent } = await run(
            { text: 'y'.repeat(500) },
            {
                maxToolOutputChars: 50,
            },
        );

        expect(sent).toStartWith('{"text":"yyy');
        expect(sent).toContain('first 50 of 511 characters');
    });

    it('are left alone up to the limit', async () => {
        const output = 'z'.repeat(50);

        expect((await run(output, { maxToolOutputChars: 50 })).sent).toBe(
            output,
        );
    });

    it('are not cut in the middle of a character', async () => {
        const { sent } = await run('😀'.repeat(50), { maxToolOutputChars: 51 });

        expect(sent.isWellFormed()).toBe(true);
        expect(sent).toStartWith(`${'😀'.repeat(25)}\n`);
    });
});

describe('arguments that a tool rejects', () => {
    it.each([
        ['without a reason', {}, 'Invalid arguments for tool T'],
        [
            'with the reason',
            { explainInvalidInput: () => 'n is too big' },
            'Invalid arguments for tool T: n is too big',
        ],
        [
            'with a reason that takes time to find',
            { explainInvalidInput: async () => 'n is taken' },
            'Invalid arguments for tool T: n is taken',
        ],
        [
            'when the tool finds no reason',
            { explainInvalidInput: () => undefined },
            'Invalid arguments for tool T',
        ],
    ])('are reported %s', async (_name, extra, error) => {
        const { client, requests } = scriptedClient([
            toolCallResponse([{ name: 'T' }]),
            textResponse('ok'),
        ]);
        let used = false;
        const use = async () => {
            used = true;
        };
        const agent = new Agent({ name: 'A', goal: 'g' }, client, [
            { ...makeTool('T', use), validateInput: () => false, ...extra },
        ]);

        await agent.performTask('go');

        expect(JSON.parse(requests[1].input[0].output)).toEqual({ error });
        expect(used).toBe(false);
    });
});
