/**
 * What an agent remembers about its tasks
 */

import { describe, expect, it } from 'bun:test';

import { Agent } from '@tinycrew/Agent';
import { TaskStatus } from '@tinycrew/utils/types';

import { scriptedClient, textResponse } from './utils/scripted-client';

const descriptions = (agent: Agent) =>
    agent.getTasks().map((task) => task.description);

describe('task records', () => {
    it('are limited to the latest tasks', async () => {
        const { client } = scriptedClient([textResponse('ok')]);
        const agent = new Agent(
            { name: 'A', goal: 'g', maxTaskRecords: 2 },
            client,
        );

        for (const n of [1, 2, 3, 4]) await agent.performTask(`task ${n}`);

        expect(descriptions(agent)).toEqual(['task 3', 'task 4']);
    });

    it('are limited by default', async () => {
        const { client } = scriptedClient([textResponse('ok')]);
        const agent = new Agent({ name: 'A', goal: 'g' }, client);

        for (let n = 1; n <= 1001; n++) await agent.performTask(`task ${n}`);

        expect(agent.getTasks()).toHaveLength(1000);
    });

    it('stay while a task is running', async () => {
        const running = Promise.withResolvers<unknown>();
        const { client } = scriptedClient([
            () => running.promise,
            textResponse('ok'),
        ]);
        const agent = new Agent(
            { name: 'A', goal: 'g', maxTaskRecords: 1 },
            client,
        );

        const slow = agent.performTask('slow');
        await agent.performTask('quick 1');
        await agent.performTask('quick 2');
        expect(descriptions(agent)).toEqual(['slow', 'quick 2']);

        running.resolve(textResponse('done'));
        await slow;
        expect(agent.getTasks()[0]).toMatchObject({
            status: TaskStatus.COMPLETED,
            result: 'done',
        });
    });
});
