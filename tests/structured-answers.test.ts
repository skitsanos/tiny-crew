/**
 * Checking answers against the response schema, and returning them as data
 */

import { describe, expect, it } from 'bun:test';

import { Agent } from '@tinycrew/Agent';
import { Crew } from '@tinycrew/Crew';
import { StructuredOutputError } from '@tinycrew/utils/errors';
import { TaskStatus } from '@tinycrew/utils/types';
import { z } from 'zod';

import {
    makeTool,
    scriptedClient,
    textResponse,
    textStream,
    toolCallResponse,
} from './utils/scripted-client';

const person = {
    name: 'person',
    schema: z.object({ name: z.string(), age: z.number().min(0) }),
};
const ada = { name: 'Ada', age: 36 };

const agentWith = (client: any, config = {}, tools: any[] = []) =>
    new Agent({ name: 'A', goal: 'g', ...config }, client, tools);

const answering = (answer: unknown) =>
    scriptedClient([
        textResponse(
            typeof answer === 'string' ? answer : JSON.stringify(answer),
        ),
    ]).client;

describe('agents with a responseSchema', () => {
    it('return an answer that matches as it is', async () => {
        const text = JSON.stringify(ada, null, 2);
        const agent = agentWith(answering(text), { responseSchema: person });

        expect(await agent.performTask('t')).toBe(text);
    });

    it.each([
        [
            'has wrong values',
            '{"name": "Ada", "age": "old"}',
            'The answer does not match the schema "person": age: Invalid input: expected number, received string',
        ],
        [
            'breaks a rule that the API does not enforce',
            '{"name": "Ada", "age": -1}',
            'age: Too small',
        ],
        [
            'is no object',
            '7',
            'The answer does not match the schema "person": Invalid input',
        ],
        ['is not JSON', 'Ada is 36', 'The answer is not valid JSON'],
        ['is empty', '', 'The answer is not valid JSON'],
    ])('reject one that %s', async (_name, text, message) => {
        const agent = agentWith(answering(text), { responseSchema: person });

        const error = await agent.performTask('t').catch((e) => e);

        expect(error).toBeInstanceOf(StructuredOutputError);
        expect(error.message).toContain(message);
        expect(error.text).toBe(text);
        expect(agent.getTasks()[0]?.status).toBe(TaskStatus.FAILED);
    });

    it('reject after streaming one that does not match', async () => {
        const { client } = scriptedClient([textStream(['{"name":', '1}'])]);
        const agent = agentWith(client, { responseSchema: person });
        let text = '';

        const error = await (async () => {
            for await (const chunk of agent.chatStream('t')) {
                text += chunk.content ?? '';
            }
        })().catch((e) => e);

        expect(error).toBeInstanceOf(StructuredOutputError);
        expect(text).toBe('{"name":1}');
        expect(agent.getHistory()).toEqual([]);
    });

    it('fail the task in a crew', async () => {
        const client = answering('{}');
        const crew = new Crew({ goal: 'g' }, client);
        crew.addAgent(
            agentWith(client, {
                responseSchema: person,
                capabilities: ['research'],
            }),
        );
        crew.addTask('research something');

        const [outcome] = await crew.executeAllTasks();

        expect(outcome?.status).toBe(TaskStatus.FAILED);
        expect(outcome?.error).toBeInstanceOf(StructuredOutputError);
    });
});

describe('performStructuredTask', () => {
    it('returns typed data', async () => {
        const { client, requests } = scriptedClient([
            textResponse(JSON.stringify(ada)),
        ]);

        const result = await agentWith(client).performStructuredTask(
            'Who?',
            person,
        );

        // Does not compile unless the type comes from the schema
        const age: number = result.age;
        expect(age).toBe(36);
        expect(result).toEqual(ada);
        expect(requests[0].text.format).toMatchObject({
            type: 'json_schema',
            name: 'person',
            strict: true,
        });
    });

    it('returns what the schema makes of the answer', async () => {
        const schema = z.object({
            tags: z.array(z.string()).refine((tags) => tags.length > 0),
            name: z.string().trim(),
        });

        const result = await agentWith(
            answering({ name: ' Ada ', tags: ['x'] }),
        ).performStructuredTask('t', { name: 'tagged', schema });

        expect(result).toEqual({ name: 'Ada', tags: ['x'] });
    });

    it('supports rules that are checked asynchronously', async () => {
        const schema = z.object({
            name: z.string().refine(async (name) => name === 'Bob', 'not Bob'),
        });

        const task = agentWith(answering({ name: 'Ada' }));

        await expect(
            task.performStructuredTask('t', { name: 'bob', schema }),
        ).rejects.toThrow('name: not Bob');
    });

    it('only uses the schema for this task', async () => {
        const { client, requests } = scriptedClient([
            textResponse('{"ok": true}'),
            textResponse(JSON.stringify(ada)),
        ]);
        const agent = agentWith(client, { responseSchema: person });

        await agent.performStructuredTask('t', {
            name: 'other',
            schema: z.object({ ok: z.boolean() }),
        });
        await agent.performTask('t');

        expect(requests.map((r) => r.text.format.name)).toEqual([
            'other',
            'person',
        ]);
    });

    it('works with tools, context, history and options', async () => {
        const { client, requests } = scriptedClient([
            toolCallResponse([{ name: 'Look' }]),
            textResponse(JSON.stringify(ada)),
        ]);
        const agent = agentWith(client, {}, [
            makeTool('Look', async () => 'found'),
        ]);
        let calls = 0;

        const result = await agent.performStructuredTask(
            'Who?',
            person,
            'the context',
            [{ role: 'user', content: 'earlier' }],
            { onUsage: () => calls++ },
        );

        expect(result).toEqual(ada);
        expect(JSON.stringify(requests[0].input)).toContain('the context');
        expect(JSON.stringify(requests[0].input)).toContain('earlier');
        expect(calls).toBe(2);
    });
});
