/**
 * Tests for Crew orchestration
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Agent } from '@tinycrew/Agent';
import { Crew, type CrewOptions } from '@tinycrew/Crew';
import { InMemoryBackend, JSONFileBackend } from '@tinycrew/Memory';
import { ModelRouter } from '@tinycrew/ModelRouter';
import {
    type AgentConfig,
    AgentEvent,
    type ConversationMessage,
    CrewEvent,
    TaskStatus,
} from '@tinycrew/utils/types';

import { scriptedClient, textResponse } from './utils/scripted-client';

const inputText = (request: any): string => JSON.stringify(request.input);

function researcher(client: any, config: Partial<AgentConfig> = {}): Agent {
    return new Agent(
        {
            name: 'Researcher',
            goal: 'find facts',
            capabilities: ['research'],
            ...config,
        },
        client,
    );
}

function writer(client: any): Agent {
    return new Agent(
        { name: 'Writer', goal: 'compose prose', capabilities: ['drafting'] },
        client,
    );
}

describe('model selection', () => {
    it('uses the model from the crew config', async () => {
        const { client, requests } = scriptedClient([textResponse('summary')]);
        const crew = new Crew({ goal: 'g', model: 'crew-model' }, client);

        await crew.achieveCrewGoal();

        expect(requests[0].model).toBe('crew-model');
    });

    it("keeps an agent's explicit model over the crew default", async () => {
        const { client, requests } = scriptedClient([textResponse('ok')]);
        const crew = new Crew({ goal: 'g', model: 'crew-model' }, client);
        crew.addAgent(researcher(client, { model: 'agent-model' }));

        await crew.assignTask('research something');

        expect(requests[0].model).toBe('agent-model');
    });

    it("lets purpose-specific routing override the agent's model", async () => {
        const { client, requests } = scriptedClient([textResponse('ok')]);
        const crew = new Crew({ goal: 'g' }, client, [], {
            modelRouter: new ModelRouter({
                defaultModel: 'router-default',
                models: { task_execution: 'routed' },
            }),
        });
        crew.addAgent(researcher(client, { model: 'agent-model' }));

        await crew.assignTask('research something');

        expect(requests[0].model).toBe('routed');
    });
});

describe('agent membership', () => {
    it('stops tracking an agent once it is removed', async () => {
        const { client } = scriptedClient([textResponse('ok')]);
        const crew = new Crew({ goal: 'g' }, client);
        const agent = researcher(client);
        crew.addAgent(agent);
        crew.removeAgent('Researcher');

        await agent.performTask('independent work');

        expect((await crew.getMemoryStats()).itemCount).toBe(0);
        expect(agent.listenerCount(AgentEvent.TASK_COMPLETED)).toBe(1);
    });

    it('records a result once when an agent is added twice', async () => {
        const { client } = scriptedClient([textResponse('ok')]);
        const crew = new Crew({ goal: 'g' }, client);
        const agent = researcher(client);
        crew.addAgent(agent);
        crew.addAgent(agent);
        let updates = 0;
        crew.on(CrewEvent.MEMORY_UPDATED, () => updates++);

        await crew.assignTask('research something');

        expect(updates).toBe(1);
    });
});

describe('agent selection', () => {
    it('does not route unrelated work to an agent just because it succeeded before', async () => {
        const { client, requests } = scriptedClient([
            textResponse('research result'),
            textResponse('Writer'),
            textResponse('a poem'),
        ]);
        const crew = new Crew({ goal: 'g' }, client);
        crew.addAgent(researcher(client));
        crew.addAgent(writer(client));
        await crew.assignTask('research something');

        const assigned: string[] = [];
        crew.on(CrewEvent.TASK_ASSIGNED, (e) => assigned.push(e.agent));
        await crew.assignTask('poem about autumn');

        expect(assigned).toEqual(['Writer']);
        expect(requests).toHaveLength(3);
    });

    it.each(['Writer.', '**Writer**', '"writer"', 'Agent: Writer'])(
        'understands the model answering %p',
        async (answer) => {
            const { client } = scriptedClient([
                textResponse(answer),
                textResponse('a poem'),
            ]);
            const crew = new Crew({ goal: 'g' }, client);
            crew.addAgent(researcher(client));
            crew.addAgent(writer(client));

            expect(await crew.assignTask('poem about autumn')).toBe('a poem');
        },
    );

    it('rejects when no agent is suitable', async () => {
        const { client } = scriptedClient([textResponse('NONE')]);
        const crew = new Crew({ goal: 'g' }, client);
        crew.addAgent(writer(client));

        await expect(crew.assignTask('fix the plumbing')).rejects.toThrow(
            'No suitable agent',
        );
    });
});

describe('prompt templates', () => {
    it('inserts results verbatim even when they contain $ patterns', async () => {
        const tricky = "cost is $$5, match $& and $' and $`";
        const { client, requests } = scriptedClient([
            textResponse(tricky),
            textResponse('summary'),
        ]);
        const crew = new Crew({ goal: 'g' }, client);
        crew.addAgent(researcher(client));
        await crew.assignTask('research something');

        await crew.achieveCrewGoal();

        expect(inputText(requests[1])).toContain(tricky);
    });

    it('does not expand placeholders found inside inserted values', async () => {
        const { client, requests } = scriptedClient([textResponse('NONE')]);
        const crew = new Crew({ goal: 'explain {task} syntax' }, client);
        crew.addAgent(writer(client));

        await crew.assignTask('something else').catch(() => {});

        expect(inputText(requests[0])).toContain('explain {task} syntax');
    });
});

describe('executing queued tasks', () => {
    it('returns one outcome per task, including duplicates', async () => {
        const { client } = scriptedClient([
            textResponse('one'),
            textResponse('two'),
        ]);
        const crew = new Crew({ goal: 'g' }, client);
        crew.addAgent(researcher(client));
        crew.addTask('research trends');
        crew.addTask('research trends');

        const outcomes = await crew.executeAllTasks();

        expect(outcomes.map((o) => o.result)).toEqual(['one', 'two']);
        expect(outcomes[0]).toMatchObject({
            task: 'research trends',
            agent: 'Researcher',
            status: TaskStatus.COMPLETED,
        });
    });

    it('marks failed tasks as failed and carries on', async () => {
        const { client } = scriptedClient([
            () => {
                throw Object.assign(new Error('boom'), { status: 400 });
            },
            textResponse('fine'),
        ]);
        const crew = new Crew({ goal: 'g' }, client);
        crew.addAgent(researcher(client));
        crew.addTask('research a');
        crew.addTask('research b');

        const [first, second] = await crew.executeAllTasks();

        expect(first?.status).toBe(TaskStatus.FAILED);
        expect(first?.error?.message).toBe('boom');
        expect(first?.result).toBeUndefined();
        expect(second?.status).toBe(TaskStatus.COMPLETED);
    });

    it('keeps tasks that are added while a parallel batch is running', async () => {
        const { client } = scriptedClient([textResponse('ok')]);
        const crew = new Crew({ goal: 'g' }, client);
        crew.addAgent(researcher(client));
        crew.addTask('research a');
        crew.once(CrewEvent.TASK_ASSIGNED, () => crew.addTask('research b'));

        await crew.executeTasksInParallel();
        const next = await crew.executeTasksInParallel();

        expect(next.map((o) => o.task)).toEqual(['research b']);
    });
});

describe('earlier results', () => {
    const count = (text: string, part: string) => text.split(part).length - 1;

    /** A crew whose n-th task is answered with `result(n)` */
    function crewAnswering(
        result: (n: number) => string,
        options?: CrewOptions,
        chatHistory?: ConversationMessage[],
    ) {
        let n = 0;
        const { client, requests } = scriptedClient([
            () => textResponse(result(++n)),
        ]);
        const crew = new Crew({ goal: 'g' }, client, chatHistory, options);
        crew.addAgent(researcher(client));
        const run = async (tasks: number) => {
            for (let i = 1; i <= tasks; i++) crew.addTask(`research ${i}`);
            await crew.executeAllTasks();
        };
        return { crew, requests, run };
    }

    it('reach a later task exactly once', async () => {
        const { requests, run } = crewAnswering((n) => `<result ${n}>`);

        await run(12);

        const lastTask = inputText(requests[11]);
        for (let n = 1; n <= 11; n++) {
            expect(count(lastTask, `<result ${n}>`)).toBe(1);
        }
    });

    it('reach the final response exactly once', async () => {
        const { crew, requests, run } = crewAnswering((n) => `<result ${n}>`);
        await run(3);

        await crew.provideFinalResponse();
        await crew.provideFinalResponse();

        // The first final response is the fourth answer
        for (let n = 1; n <= 4; n++) {
            expect(count(inputText(requests[4]), `<result ${n}>`)).toBe(1);
        }
    });

    it('stop growing at a limit', async () => {
        const { requests, run } = crewAnswering(() => 'x'.repeat(10_000));

        await run(30);

        const sizes = requests.map((request) => inputText(request).length);
        expect(Math.max(...sizes)).toBeLessThan(70_000);
    });

    it('are passed on in full when they are long', async () => {
        const report = `${'x'.repeat(40_000)}<end of report>`;
        const { requests, run } = crewAnswering(() => report);

        await run(2);

        expect(inputText(requests[1])).toContain(report);
    });

    it('can be limited further, or left out', async () => {
        const short = crewAnswering(() => 'x'.repeat(10_000), {
            maxContextTokens: 1000,
        });
        await short.run(3);
        expect(inputText(short.requests[2]).length).toBeLessThan(5000);

        const none = crewAnswering((n) => `<result ${n}>`, {
            maxContextTokens: 0,
        });
        await none.run(2);
        expect(inputText(none.requests[1])).not.toContain('result');
        expect(inputText(none.requests[1])).not.toContain('Previous Task');
    });

    it('stay in the chat history, next to the conversation', async () => {
        const { crew, requests, run } = crewAnswering(
            (n) => `<result ${n}>`,
            undefined,
            [
                { role: 'user', content: 'first question' },
                { role: 'assistant', content: 'first answer' },
            ],
        );
        await run(1);
        crew.updateChatHistory({ role: 'user', content: 'second question' });
        await run(1);

        expect(crew.getChatHistory().map((m) => m.content)).toEqual([
            'first question',
            'first answer',
            '<result 1>',
            'second question',
            '<result 2>',
        ]);
        expect(
            requests[1].input
                .slice(-4)
                .map((message: any) => message.content[0].text),
        ).toEqual([
            'first question',
            'first answer',
            'second question',
            'research 1',
        ]);
    });
});

describe('memory', () => {
    let dir: string | undefined;

    afterEach(async () => {
        if (dir) await rm(dir, { recursive: true, force: true });
        dir = undefined;
    });

    it('reloads memory from an earlier run that used the same crew id', async () => {
        dir = await mkdtemp(join(tmpdir(), 'tinycrew-'));
        const run = () => {
            const { client } = scriptedClient([textResponse('fact')]);
            const crew = new Crew({ id: 'kb', goal: 'g' }, client, [], {
                memoryBackend: new JSONFileBackend({ basePath: dir! }),
            });
            crew.addAgent(researcher(client));
            return crew;
        };

        const first = run();
        await first.assignTask('research something');
        await first.closeMemory();

        const second = run();
        await second.loadMemory();
        expect((await second.getMemoryStats()).itemCount).toBe(1);
    });

    it('waits for results to be stored before summarizing', async () => {
        class SlowBackend extends InMemoryBackend {
            override async set(
                ...args: Parameters<InMemoryBackend['set']>
            ): Promise<void> {
                await Bun.sleep(30);
                await super.set(...args);
            }
        }
        const { client, requests } = scriptedClient([
            textResponse('IMPORTANT FINDING'),
            textResponse('summary'),
        ]);
        const crew = new Crew({ goal: 'g' }, client, [], {
            memoryBackend: new SlowBackend(),
        });
        crew.addAgent(researcher(client));
        await crew.assignTask('research something');

        await crew.achieveCrewGoal();

        expect(inputText(requests[1])).toContain('IMPORTANT FINDING');
    });
});
