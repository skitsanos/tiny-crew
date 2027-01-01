/**
 * Cancelling work, and time limits for tools
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { Agent } from '@tinycrew/Agent';
import { Crew } from '@tinycrew/Crew';
import { FileWriteTool } from '@tinycrew/Tools/FileWriteTool';
import { TextPromptTool } from '@tinycrew/Tools/TextPromptTool';
import { WebScrapeTool } from '@tinycrew/Tools/WebScrapeTool';
import { RateLimiter, withRateLimit } from '@tinycrew/utils/rateLimiter';
import {
    AgentEvent,
    TaskStatus,
    type ToolContext,
} from '@tinycrew/utils/types';

import {
    makeTool,
    scriptedClient,
    textResponse,
    textStream,
    toolCallResponse,
} from './utils/scripted-client';

const never = () => new Promise<never>(() => {});

/** Fails like the OpenAI client does when its signal aborts */
const untilClientAborts = (_request: unknown, options?: ToolContext | any) =>
    new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () =>
            reject(new Error('Request was aborted.')),
        );
    });

/** Ends without an error when its signal aborts, as OpenAI streams do */
async function* untilStreamAborts(_request: unknown, options: any) {
    yield { type: 'response.output_text.delta', delta: 'Once upon' };
    await new Promise<void>((resolve) =>
        options.signal.addEventListener('abort', () => resolve()),
    );
}

function cancelSoon() {
    const controller = new AbortController();
    const reason = new Error('changed my mind');
    setTimeout(() => controller.abort(reason), 20);
    return { signal: controller.signal, reason };
}

const agentWith = (client: any, config = {}, tools: any[] = []) =>
    new Agent(
        { name: 'A', goal: 'g', capabilities: ['research'], ...config },
        client,
        tools,
    );

describe('cancelling an agent', () => {
    it.each([
        ['a client that stops', untilClientAborts],
        ['a client that ignores it', never],
    ])('rejects with the reason, using %s', async (_name, response) => {
        const { client, requests } = scriptedClient([response]);
        const agent = agentWith(client);
        const { signal, reason } = cancelSoon();

        const error = await agent
            .performTask('t', '', [], { signal })
            .catch((e) => e);

        expect(error).toBe(reason);
        expect(requests).toHaveLength(1);
        expect(agent.getTasks()[0]).toMatchObject({
            status: TaskStatus.FAILED,
            error: reason,
        });
    });

    it('sends nothing when it was cancelled before', async () => {
        const { client, requests } = scriptedClient([textResponse('ok')]);
        const agent = agentWith(client);
        const signal = AbortSignal.abort(new Error('too late'));

        await expect(agent.chat('hi', '', { signal })).rejects.toThrow(
            'too late',
        );

        expect(requests).toHaveLength(0);
        expect(agent.getHistory()).toEqual([]);
    });

    it('supports time limits', async () => {
        const { client } = scriptedClient([untilClientAborts]);

        const error = await agentWith(client)
            .performTask('t', '', [], { signal: AbortSignal.timeout(20) })
            .catch((e) => e);

        expect(error.name).toBe('TimeoutError');
    });

    it('does not take a cancelled stream for an answer', async () => {
        const { client } = scriptedClient([untilStreamAborts]);
        const agent = agentWith(client);
        const { signal, reason } = cancelSoon();
        const failures: any[] = [];
        agent.on(AgentEvent.TASK_FAILED, (e) => failures.push(e));
        let text = '';

        const error = await (async () => {
            const stream = agent.chatStream('t', '', undefined, { signal });
            for await (const chunk of stream) text += chunk.content ?? '';
        })().catch((e) => e);

        expect(error).toBe(reason);
        expect(text).toBe('Once upon');
        expect(agent.getHistory()).toEqual([]);
        expect(failures).toHaveLength(1);
        expect(failures[0].metadata.cancelled).toBe(true);
    });

    it('does not wait for a tool, or ask the model again', async () => {
        const { client, requests } = scriptedClient([
            toolCallResponse([{ name: 'Hang' }]),
            textResponse('done'),
        ]);
        let context: ToolContext | undefined;
        const agent = agentWith(client, {}, [
            makeTool('Hang', (_args, c) => {
                context = c;
                return never();
            }),
        ]);
        const { signal, reason } = cancelSoon();

        const error = await agent
            .performTask('t', '', [], { signal })
            .catch((e) => e);

        expect(error).toBe(reason);
        expect(context?.signal.aborted).toBe(true);
        expect(requests).toHaveLength(1);
    });

    it('works for reflections', async () => {
        const { client } = scriptedClient([textResponse('ok'), never]);
        const agent = agentWith(client);
        await agent.performTask('t');
        const { signal, reason } = cancelSoon();

        const error = await agent
            .reflect(agent.getTasks()[0]!.id, { signal })
            .catch((e) => e);

        expect(error).toBe(reason);
    });

    it('leaves the history as it was when summarizing it is cancelled', async () => {
        const { client, requests } = scriptedClient([never]);
        const agent = agentWith(client, {
            maxHistoryMessages: 4,
            enableSummarization: true,
            summarizationThreshold: 0,
        });
        const history = [1, 2, 3, 4].map((n) => ({
            role: 'user' as const,
            content: `message ${n}`,
        }));
        agent.setHistory(history);
        const { signal, reason } = cancelSoon();

        const error = await agent.chat('hi', '', { signal }).catch((e) => e);

        expect(error).toBe(reason);
        expect(requests).toHaveLength(1);
        expect(agent.getHistory()).toEqual(history);
    });

    it('still returns an answer that arrived before', async () => {
        const { client } = scriptedClient([textResponse('answer'), never]);
        const agent = agentWith(client, {
            maxHistoryMessages: 1,
            enableSummarization: true,
            summarizationThreshold: 0,
        });

        const answer = await agent.chat('hi', '', {
            signal: cancelSoon().signal,
        });

        expect(answer).toBe('answer');
        expect(agent.getHistory().map((m) => m.content)).toEqual([
            'hi',
            'answer',
        ]);
    });

    it('leaves no listeners behind on the signal', async () => {
        const { client } = scriptedClient([
            toolCallResponse([{ name: 'Quick' }]),
            textResponse('done'),
        ]);
        const { signal } = new AbortController();
        let listeners = 0;
        const { addEventListener, removeEventListener } = signal;
        signal.addEventListener = (...args: any[]) => {
            listeners++;
            return (addEventListener as any).apply(signal, args);
        };
        signal.removeEventListener = (...args: any[]) => {
            listeners--;
            return (removeEventListener as any).apply(signal, args);
        };

        await agentWith(client, {}, [
            makeTool('Quick', async () => 'ok'),
        ]).performTask('t', '', [], { signal });

        expect(listeners).toBe(0);
    });
});

describe('cancelling a crew', () => {
    function crewWith(steps: unknown[]) {
        const { client, requests } = scriptedClient(steps);
        const crew = new Crew({ goal: 'g' }, client);
        crew.addAgent(agentWith(client));
        return { crew, requests };
    }

    it('stops the running task and keeps the others queued', async () => {
        const { crew } = crewWith([
            textResponse('one'),
            never,
            textResponse('two'),
            textResponse('three'),
        ]);
        for (const n of [1, 2, 3]) crew.addTask(`research ${n}`);
        const { signal, reason } = cancelSoon();

        const outcomes = await crew.executeAllTasks({ signal });

        expect(outcomes.map((o) => o.result ?? o.error)).toEqual([
            'one',
            reason,
        ]);
        const rest = await crew.executeAllTasks();
        expect(rest.map((o) => o.task)).toEqual(['research 3']);
    });

    it('does not remember the cancelled task as a failure', async () => {
        const { crew } = crewWith([never]);
        crew.addTask('research 1');

        await crew.executeAllTasks({ signal: cancelSoon().signal });

        expect((await crew.getMemoryStats()).itemCount).toBe(0);
    });

    it('does not blame an agent whose stream is not read to the end', async () => {
        const { crew } = crewWith([textStream(['Once', ' upon'])]);

        const stream = crew.getAgents()[0]!.performTaskStream('research 1');
        for await (const _ of stream) break;

        expect((await crew.getMemoryStats()).itemCount).toBe(0);
    });

    it('stops tasks that run in parallel', async () => {
        const { crew } = crewWith([never]);
        crew.addTask('research 1');
        crew.addTask('research 2');
        const { signal, reason } = cancelSoon();

        const outcomes = await crew.executeTasksInParallel({ signal });

        expect(outcomes.map((o) => o.error)).toEqual([reason, reason]);
    });

    it.each([
        ['assignTask', (c: Crew, o: any) => c.assignTask('something', o)],
        ['achieveCrewGoal', (c: Crew, o: any) => c.achieveCrewGoal(o)],
        [
            'provideFinalResponse',
            (c: Crew, o: any) => c.provideFinalResponse(undefined, o),
        ],
    ])("rejects %s with the signal's reason", async (_name, run) => {
        const { crew } = crewWith([never]);
        const { signal, reason } = cancelSoon();

        expect(await run(crew, { signal }).catch((e) => e)).toBe(reason);
    });
});

describe('tool time limits', () => {
    const callHanging = async (toolTimeoutMs: number, use: any) => {
        const { client, requests } = scriptedClient([
            toolCallResponse([{ name: 'Slow' }]),
            textResponse('done'),
        ]);
        const agent = agentWith(client, { toolTimeoutMs }, [
            makeTool('Slow', use),
        ]);
        const answer = await agent.performTask('t');
        return { answer, output: requests[1].input[0].output };
    };

    it('tell the model when a tool takes too long', async () => {
        let signal: AbortSignal | undefined;

        const { answer, output } = await callHanging(
            20,
            (_args: unknown, context: ToolContext) => {
                signal = context.signal;
                return never();
            },
        );

        expect(answer).toBe('done');
        expect(JSON.parse(output).error).toBe(
            'Slow did not finish within 0.02 seconds',
        );
        expect(signal?.aborted).toBe(true);
    });

    it.each([0, Number.POSITIVE_INFINITY, 2 ** 40])(
        'can be switched off or very long: %p',
        async (toolTimeoutMs) => {
            const { output } = await callHanging(toolTimeoutMs, async () => {
                await Bun.sleep(20);
                return 'finished';
            });

            expect(output).toBe('finished');
        },
    );
});

describe('rate limiter', () => {
    it('forgets queued requests that are cancelled', async () => {
        const { client, requests } = scriptedClient([textResponse('ok')]);
        const limited = withRateLimit(client, { requestsPerMinute: 1 });
        const agent = agentWith(limited);
        await agent.performTask('first');
        const { signal, reason } = cancelSoon();

        const error = await agent
            .performTask('second', '', [], { signal })
            .catch((e) => e);

        expect(error).toBe(reason);
        expect(requests).toHaveLength(1);
        expect(limited.rateLimiter.getStats().currentQueueSize).toBe(0);
    });

    it('does not let them use up the limit', async () => {
        const limiter = new RateLimiter({
            requestsPerMinute: 600,
            tokensPerMinute: 1000,
        });
        await limiter.execute(async () => 'all of the tokens', 990);
        const ran: string[] = [];
        const { signal, reason } = cancelSoon();

        const cancelled = limiter.execute(
            async () => ran.push('cancelled'),
            1000,
            signal,
        );
        const next = limiter.execute(async () => ran.push('next'), 11);

        expect(await cancelled.catch((e) => e)).toBe(reason);
        await next;
        expect(ran).toEqual(['next']);
    });
});

describe('built-in tools', () => {
    let server: ReturnType<typeof Bun.serve>;
    beforeAll(() => {
        server = Bun.serve({
            port: 0,
            hostname: '127.0.0.1',
            fetch: async () => {
                await Bun.sleep(1000);
                return new Response('late');
            },
        });
    });
    afterAll(() => server.stop(true));

    it('stop a page from loading', async () => {
        const tool = new WebScrapeTool({ allowPrivateNetworks: true });
        const { signal, reason } = cancelSoon();

        const error = await tool
            .use(
                {
                    url: `http://127.0.0.1:${server.port}/`,
                    selector: 'body',
                    type: 'text',
                    parseDom: false,
                    timeout: 5000,
                    userAgent: '',
                },
                { signal },
            )
            .catch((e) => e);

        expect(error).toBe(reason);
    });

    it('write no file once it is too late', async () => {
        const basePath = await mkdtemp(path.join(tmpdir(), 'tiny-crew-'));
        try {
            const tool = new FileWriteTool({ basePath });
            const signal = AbortSignal.abort(new Error('too late'));

            await expect(
                tool.use({ filename: 'a.txt', content: 'x' }, { signal }),
            ).rejects.toThrow('too late');

            expect(await readdir(basePath)).toEqual([]);
        } finally {
            await rm(basePath, { recursive: true });
        }
    });

    it('stop a prompt', async () => {
        const { client } = scriptedClient([untilClientAborts]);
        const tool = new TextPromptTool(
            { name: 'P', description: 'd', promptTemplate: '{text}' },
            client,
        );
        const { signal, reason } = cancelSoon();

        const error = await tool.use({ text: 'x' }, { signal }).catch((e) => e);

        expect(error).toBe(reason);
    });
});
