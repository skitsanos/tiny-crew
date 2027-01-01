/**
 * Reporting the tokens that requests use
 */

import { describe, expect, it } from 'bun:test';

import { Agent } from '@tinycrew/Agent';
import { Crew } from '@tinycrew/Crew';
import { ModelRouter } from '@tinycrew/ModelRouter';
import { TextPromptTool } from '@tinycrew/Tools/TextPromptTool';
import { AgentEvent, type TokenUsage } from '@tinycrew/utils/types';

import {
    makeTool,
    scriptedClient,
    streamOf,
    textResponse,
    toolCallResponse,
} from './utils/scripted-client';

const apiUsage = (input: number, output: number) => ({
    input_tokens: input,
    input_tokens_details: { cached_tokens: 3, cache_write_tokens: 2 },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: 1 },
    total_tokens: input + output,
});

/** What `requests` requests with these sums add up to */
const used = (
    requests: number,
    inputTokens: number,
    outputTokens: number,
): TokenUsage => ({
    requests,
    inputTokens,
    cachedInputTokens: 3 * requests,
    cacheWriteTokens: 2 * requests,
    outputTokens,
    reasoningTokens: requests,
    totalTokens: inputTokens + outputTokens,
});

const text = (input: number, output: number, answer = 'ok') => ({
    ...textResponse(answer),
    usage: apiUsage(input, output),
});

const agentWith = (client: any, config = {}, tools: any[] = []) =>
    new Agent(
        {
            name: 'A',
            goal: 'g',
            model: 'big',
            capabilities: ['research'],
            ...config,
        },
        client,
        tools,
    );

const sumOf = (report: { requests: number; totalTokens: number }) => [
    report.requests,
    report.totalTokens,
];

describe('agent', () => {
    it('adds up the requests of a task', async () => {
        const { client } = scriptedClient([
            {
                ...toolCallResponse([{ name: 'Look' }]),
                usage: apiUsage(100, 10),
            },
            text(200, 20),
        ]);
        const agent = agentWith(client, {}, [makeTool('Look', async () => '')]);
        const results: any[] = [];
        agent.on(AgentEvent.TASK_COMPLETED, (r) => results.push(r));

        await agent.performTask('t');

        const expected = {
            ...used(2, 300, 30),
            byModel: { big: used(2, 300, 30) },
        };
        expect(results[0].metadata.usage).toEqual(expected);
        expect(agent.getTasks()[0]?.usage).toEqual(expected);
        expect(agent.getUsage()).toEqual(expected);
    });

    it('keeps models apart', async () => {
        const { client } = scriptedClient([text(10, 1), text(20, 2)]);
        const agent = agentWith(client);
        agent.setModelRouter(
            new ModelRouter({
                defaultModel: 'big',
                models: { reflection: 'small' },
            }),
        );

        await agent.performTask('t');
        await agent.reflect(agent.getTasks()[0]!.id);

        expect(agent.getUsage()).toEqual({
            ...used(2, 30, 3),
            byModel: { big: used(1, 10, 1), small: used(1, 20, 2) },
        });
        expect(sumOf(agent.getTasks()[0]!.usage!)).toEqual([1, 11]);
    });

    it('tells the caller about each request', async () => {
        const { client } = scriptedClient([text(10, 1)]);
        const seen: unknown[] = [];

        await agentWith(client).chat('hi', '', {
            onUsage: (model, usage) => seen.push([model, usage]),
        });

        expect(seen).toEqual([['big', used(1, 10, 1)]]);
    });

    it.each(['completed', 'incomplete', 'failed'])(
        'reads it from a stream that is %s',
        async (status) => {
            const { client } = scriptedClient([
                () =>
                    streamOf([
                        { type: 'response.output_text.delta', delta: 'Hi' },
                        {
                            type: `response.${status}`,
                            response: {
                                id: 'r',
                                output: [],
                                usage: apiUsage(10, 1),
                            },
                        },
                    ]),
            ]);
            const agent = agentWith(client);

            try {
                for await (const _ of agent.chatStream('hi'));
            } catch {
                // Expected for the failed one
            }

            expect(sumOf(agent.getUsage())).toEqual([1, 11]);
        },
    );

    it('counts requests that did not give an answer', async () => {
        const { client } = scriptedClient([
            {
                id: 'r',
                status: 'failed',
                error: { message: 'broken' },
                output: [],
                usage: apiUsage(10, 0),
            },
        ]);
        const agent = agentWith(client);
        const errors: any[] = [];
        agent.on(AgentEvent.TASK_FAILED, (e) => errors.push(e));

        await expect(agent.performTask('t')).rejects.toThrow('broken');

        expect(sumOf(errors[0].metadata.usage)).toEqual([1, 10]);
        expect(sumOf(agent.getUsage())).toEqual([1, 10]);
    });

    it('works with servers that do not report it', async () => {
        const { client } = scriptedClient([textResponse('ok')]);
        const agent = agentWith(client);

        await agent.performTask('t');

        expect(sumOf(agent.getUsage())).toEqual([1, 0]);
    });

    it('includes summaries of the history', async () => {
        const { client } = scriptedClient([text(50, 5), text(10, 1)]);
        const agent = agentWith(client, {
            maxHistoryMessages: 2,
            enableSummarization: true,
            summarizationThreshold: 0,
            summarizationModel: 'small',
        });
        agent.setHistory([
            { role: 'user', content: 'one' },
            { role: 'assistant', content: 'two' },
        ]);
        const models: string[] = [];

        await agent.chat('hi', '', { onUsage: (model) => models.push(model) });

        expect(models.slice(0, 2)).toEqual(['small', 'big']);
        expect(agent.getUsage().requests).toBe(models.length);
    });

    it('includes what its tools used', async () => {
        const { client } = scriptedClient([
            {
                ...toolCallResponse([
                    { name: 'Prompt', args: { text: 'x' }, callId: 'call_1' },
                    { name: 'Own', callId: 'call_2' },
                ]),
                usage: apiUsage(100, 10),
            },
            text(10, 1),
            text(200, 20),
        ]);
        const agent = agentWith(client, {}, [
            new TextPromptTool(
                {
                    name: 'Prompt',
                    description: 'd',
                    promptTemplate: '{text}',
                    model: 'small',
                },
                client,
            ),
            makeTool('Own', async (_args, context) => {
                context?.reportUsage?.('other', used(1, 7, 1));
            }),
        ]);

        await agent.performTask('t');

        expect(agent.getTasks()[0]?.usage?.byModel).toEqual({
            big: used(2, 300, 30),
            small: used(1, 10, 1),
            other: used(1, 7, 1),
        });
    });

    it('gives out copies', () => {
        const agent = agentWith(scriptedClient([]).client);

        agent.getUsage().requests = 5;

        expect(agent.getUsage()).toEqual({
            requests: 0,
            inputTokens: 0,
            cachedInputTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
            totalTokens: 0,
            byModel: {},
        });
    });
});

describe('crew', () => {
    const crewWith = (steps: unknown[]) => {
        const { client } = scriptedClient(steps);
        const crew = new Crew({ goal: 'g' }, client, [], {
            modelRouter: new ModelRouter({
                defaultModel: 'small',
                models: { task_execution: 'big' },
            }),
        });
        crew.addAgent(agentWith(client));
        return crew;
    };

    it('reports it for each task and in total', async () => {
        const crew = crewWith([
            text(10, 1),
            text(20, 2, 'A'),
            text(40, 4),
            text(80, 8),
        ]);
        crew.addTask('research something');
        crew.addTask('something else'); // A model has to choose the agent

        const outcomes = await crew.executeAllTasks();
        await crew.achieveCrewGoal();

        expect(outcomes.map((o) => o.usage)).toEqual([
            { ...used(1, 10, 1), byModel: { big: used(1, 10, 1) } },
            {
                ...used(2, 60, 6),
                byModel: { small: used(1, 20, 2), big: used(1, 40, 4) },
            },
        ]);
        expect(crew.getUsage()).toEqual({
            ...used(4, 150, 15),
            byModel: { big: used(2, 50, 5), small: used(2, 100, 10) },
        });
    });

    it('reports it for tasks that fail', async () => {
        const crew = crewWith([
            { status: 'failed', output: [], usage: apiUsage(10, 0) },
        ]);
        crew.addTask('research something');

        const [outcome] = await crew.executeAllTasks();

        expect(outcome?.error).toBeDefined();
        expect(sumOf(outcome!.usage)).toEqual([1, 10]);
    });

    it('tells the caller, and ignores other work of its agents', async () => {
        const crew = crewWith([text(10, 1)]);
        let requests = 0;
        const options = { onUsage: () => requests++ };

        await crew.assignTask('research something', options);
        await crew.provideFinalResponse(undefined, options);
        await crew.getAgents()[0]!.chat('hi');

        expect(requests).toBe(2);
        expect(crew.getUsage().requests).toBe(2);
    });
});
