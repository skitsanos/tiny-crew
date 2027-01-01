/**
 * Responses that are not an answer: refusals and answers that were cut short
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { Agent } from '@tinycrew/Agent';
import { Crew } from '@tinycrew/Crew';
import { TextPromptTool } from '@tinycrew/Tools/TextPromptTool';
import { RefusalError } from '@tinycrew/utils/errors';
import { Logger } from '@tinycrew/utils/logger';
import { AgentEvent, CrewEvent, TaskStatus } from '@tinycrew/utils/types';
import { z } from 'zod';

import {
    scriptedClient,
    streamOf,
    textResponse,
    toolCallResponse,
} from './utils/scripted-client';

const REFUSAL = 'I cannot help with that.';

const refusedOutput = [
    {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'refusal', refusal: REFUSAL }],
    },
];

const refusal = {
    id: 'resp_refusal',
    status: 'completed',
    output_text: '',
    output: refusedOutput,
};

const cutShort = (text: string) => ({
    ...textResponse(text),
    status: 'incomplete',
    incomplete_details: { reason: 'max_output_tokens' },
});

const cutShortStream = (deltas: string[]) => () =>
    streamOf([
        ...deltas.map((delta) => ({
            type: 'response.output_text.delta',
            delta,
        })),
        {
            type: 'response.incomplete',
            response: {
                id: 'resp_cut',
                status: 'incomplete',
                incomplete_details: { reason: 'max_output_tokens' },
                output: [],
            },
        },
    ]);

const refusalStream = () =>
    streamOf([
        { type: 'response.refusal.delta', delta: REFUSAL },
        { type: 'response.refusal.done', refusal: REFUSAL },
        {
            type: 'response.completed',
            response: {
                id: 'resp_refusal',
                status: 'completed',
                output: refusedOutput,
            },
        },
    ]);

const answerSchema = {
    schema: z.object({ answer: z.string() }),
    name: 'answer',
};

let warn: ReturnType<typeof spyOn<Logger, 'warn'>>;
beforeEach(() => {
    warn = spyOn(Logger.prototype, 'warn');
});
afterEach(() => warn.mockRestore());

const warnings = () => warn.mock.calls.map(([message]) => String(message));

async function drain(stream: AsyncGenerator<unknown, string>) {
    let next = await stream.next();
    while (!next.done) next = await stream.next();
    return next.value;
}

const ways: Array<[string, unknown, (agent: Agent) => Promise<string>]> = [
    ['performTask', refusal, (agent) => agent.performTask('t')],
    [
        'performTaskStream',
        refusalStream,
        (agent) => drain(agent.performTaskStream('t')),
    ],
];

describe('refusals', () => {
    it.each(ways)('fail the task in %s', async (_name, response, run) => {
        const { client } = scriptedClient([response]);
        const agent = new Agent({ name: 'A', goal: 'g' }, client);
        const failures: Error[] = [];
        agent.on(AgentEvent.TASK_FAILED, (e) => failures.push(e.error));

        const error = await run(agent).catch((e) => e);

        expect(error).toBeInstanceOf(RefusalError);
        expect(error.refusal).toBe(REFUSAL);
        expect(error.message).toContain(REFUSAL);
        expect(failures).toEqual([error]);
        expect(agent.getTasks()[0]?.status).toBe(TaskStatus.FAILED);
    });

    it('leave no trace in the conversation', async () => {
        const { client } = scriptedClient([refusal]);
        const agent = new Agent({ name: 'A', goal: 'g' }, client);

        await expect(agent.chat('hi')).rejects.toThrow(RefusalError);

        expect(agent.getHistory()).toEqual([]);
    });

    it('are reported as the outcome of a crew task', async () => {
        const { client } = scriptedClient([refusal]);
        const crew = new Crew({ goal: 'g' }, client);
        crew.addAgent(
            new Agent(
                { name: 'A', goal: 'g', capabilities: ['research'] },
                client,
            ),
        );
        crew.addTask('research something');

        const [outcome] = await crew.executeAllTasks();

        expect(outcome?.status).toBe(TaskStatus.FAILED);
        expect(outcome?.error).toBeInstanceOf(RefusalError);
    });

    it('fail the crew goal', async () => {
        const { client } = scriptedClient([refusal]);
        const crew = new Crew({ goal: 'g' }, client);
        const failures: string[] = [];
        crew.on(CrewEvent.GOAL_FAILED, (e) => failures.push(e.error));

        await expect(crew.achieveCrewGoal()).rejects.toThrow(RefusalError);

        expect(failures[0]).toContain(REFUSAL);
    });
});

describe('answers that were cut short', () => {
    it.each(['achieveCrewGoal', 'provideFinalResponse'] as const)(
        'are returned with a warning by %s',
        async (method) => {
            const { client } = scriptedClient([cutShort('The report says')]);
            const crew = new Crew({ goal: 'g' }, client);

            expect(await crew[method]()).toBe('The report says');

            expect(warnings()).toContainEqual(
                expect.stringContaining('max_output_tokens'),
            );
        },
    );

    it('are returned with a warning by a prompt tool', async () => {
        const { client } = scriptedClient([cutShort('Half of')]);
        const tool = new TextPromptTool(
            { name: 'Shorten', description: 'd', promptTemplate: '{text}' },
            client,
        );

        expect(await tool.use({ text: 'x' })).toBe('Half of');

        expect(warnings()).toContainEqual(
            expect.stringContaining('max_output_tokens'),
        );
    });

    it('fail the crew goal when there is no text at all', async () => {
        const { client } = scriptedClient([cutShort('')]);
        const crew = new Crew({ goal: 'g' }, client);

        await expect(crew.achieveCrewGoal()).rejects.toThrow(
            'max_output_tokens',
        );
    });

    it.each([
        ['performTask', cutShort(''), ways[0]![2]],
        ['performTaskStream', cutShortStream([]), ways[1]![2]],
    ] as typeof ways)(
        'fail the task in %s when there is no text at all',
        async (_name, response, run) => {
            const { client } = scriptedClient([response]);
            const agent = new Agent({ name: 'A', goal: 'g' }, client);

            await expect(run(agent)).rejects.toThrow('max_output_tokens');

            expect(agent.getTasks()[0]?.status).toBe(TaskStatus.FAILED);
        },
    );

    it.each([
        ['performTask', cutShort('{"answer":"4'), ways[0]![2]],
        ['performTaskStream', cutShortStream(['{"answer":"4']), ways[1]![2]],
    ] as typeof ways)(
        'fail the task in %s when they should match a schema',
        async (_name, response, run) => {
            const { client } = scriptedClient([response]);
            const agent = new Agent(
                { name: 'A', goal: 'g', responseSchema: answerSchema },
                client,
            );

            await expect(run(agent)).rejects.toThrow('max_output_tokens');
        },
    );

    it('are still returned by an agent when they have text', async () => {
        const { client } = scriptedClient([cutShort('Once upon')]);
        const agent = new Agent({ name: 'A', goal: 'g' }, client);

        expect(await agent.performTask('t')).toBe('Once upon');
    });
});

it('accepts an empty answer after the tools have done the work', async () => {
    const { client } = scriptedClient([
        toolCallResponse([{ name: 'Save' }]),
        textResponse(''),
    ]);
    const agent = new Agent({ name: 'A', goal: 'g' }, client, [
        {
            name: 'Save',
            description: 'd',
            schema: {
                name: 'Save',
                description: 'd',
                parameters: { type: 'object', properties: {}, required: [] },
            },
            use: async () => 'saved',
        },
    ]);

    expect(await agent.performTask('t')).toBe('');
    expect(agent.getTasks()[0]?.status).toBe(TaskStatus.COMPLETED);
});
