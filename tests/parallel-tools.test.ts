/**
 * Tool calls that the model asks for in one turn
 */

import { describe, expect, it } from 'bun:test';

import { Agent } from '@tinycrew/Agent';
import { FileWriteTool } from '@tinycrew/Tools/FileWriteTool';
import { TextPromptTool } from '@tinycrew/Tools/TextPromptTool';
import { WebScrapeTool } from '@tinycrew/Tools/WebScrapeTool';
import type { StreamChunk, Tool } from '@tinycrew/utils/types';

import {
    makeTool,
    scriptedClient,
    textResponse,
    textStream,
    toolCallResponse,
    toolCallStream,
} from './utils/scripted-client';

/** Tools that take `ms` and write down when they start and end */
function recordingTools(durations: Record<string, number>, parallel = true) {
    const log: string[] = [];
    const tools = Object.entries(durations).map(([name, ms]) =>
        makeTool(
            name,
            async () => {
                log.push(`${name} starts`);
                await Bun.sleep(ms);
                log.push(`${name} ends`);
                return `${name} output`;
            },
            { parallel },
        ),
    );
    return { log, tools };
}

const callsTo = (...names: string[]) =>
    names.map((name, i) => ({ name, callId: `call_${i}` }));

async function runCalls(names: string[], tools: Tool[]) {
    const { client, requests } = scriptedClient([
        toolCallResponse(callsTo(...names)),
        textResponse('done'),
    ]);
    const agent = new Agent({ name: 'A', goal: 'g' }, client, tools);
    await agent.performTask('t');
    return requests[1].input.map((item: any) => [item.call_id, item.output]);
}

describe('tool calls in one turn', () => {
    it('run at the same time when the tools allow it', async () => {
        const { log, tools } = recordingTools({ Slow: 30, Quick: 5 });

        const outputs = await runCalls(['Slow', 'Quick'], tools);

        expect(log).toEqual([
            'Slow starts',
            'Quick starts',
            'Quick ends',
            'Slow ends',
        ]);
        expect(outputs).toEqual([
            ['call_0', 'Slow output'],
            ['call_1', 'Quick output'],
        ]);
    });

    it('run one after another by default', async () => {
        const { log, tools } = recordingTools({ A: 5, B: 1 }, false);

        await runCalls(['A', 'B'], tools);

        expect(log).toEqual(['A starts', 'A ends', 'B starts', 'B ends']);
    });

    it('keep their order around a tool that runs alone', async () => {
        const { log, tools } = recordingTools({ Read: 5 });
        const write = makeTool('Write', async () => {
            log.push('Write starts');
            await Bun.sleep(1);
            log.push('Write ends');
        });

        await runCalls(['Read', 'Write', 'Read', 'Read'], [...tools, write]);

        expect(log).toEqual([
            'Read starts',
            'Read ends',
            'Write starts',
            'Write ends',
            'Read starts',
            'Read starts',
            'Read ends',
            'Read ends',
        ]);
    });

    it('do not affect each other when one fails', async () => {
        const { tools } = recordingTools({ Works: 5 });
        const fails = makeTool(
            'Fails',
            async () => {
                throw new Error('broken');
            },
            { parallel: true },
        );

        const outputs = await runCalls(['Fails', 'Works'], [...tools, fails]);

        expect(outputs).toEqual([
            ['call_0', '{"error":"broken"}'],
            ['call_1', 'Works output'],
        ]);
    });

    it('are streamed as they finish', async () => {
        const { tools } = recordingTools({ Slow: 30, Quick: 5 });
        const { client, requests } = scriptedClient([
            toolCallStream(callsTo('Slow', 'Quick')),
            textStream(['done']),
        ]);
        const agent = new Agent({ name: 'A', goal: 'g' }, client, tools);
        const chunks: StreamChunk[] = [];

        for await (const chunk of agent.performTaskStream('t')) {
            chunks.push(chunk);
        }

        expect(
            chunks
                .filter((c) => c.toolName)
                .map((c) => [c.type, c.toolName, c.toolCallId]),
        ).toEqual([
            ['tool_call_start', 'Slow', 'call_0'],
            ['tool_call_start', 'Quick', 'call_1'],
            ['tool_call_end', 'Quick', 'call_1'],
            ['tool_call_end', 'Slow', 'call_0'],
        ]);
        expect(requests[1].input.map((i: any) => i.call_id)).toEqual([
            'call_0',
            'call_1',
        ]);
    });

    it('stop when nobody reads the stream any longer', async () => {
        const { tools } = recordingTools({ Quick: 1 });
        let signal: AbortSignal | undefined;
        const hangs = makeTool(
            'Hangs',
            (_args, context) => {
                signal = context?.signal;
                return new Promise(() => {});
            },
            { parallel: true },
        );
        const { client } = scriptedClient([
            toolCallStream(callsTo('Hangs', 'Quick')),
        ]);
        const agent = new Agent({ name: 'A', goal: 'g' }, client, [
            hangs,
            ...tools,
        ]);

        for await (const chunk of agent.performTaskStream('t')) {
            if (chunk.type === 'tool_call_end') break;
        }

        expect(signal?.aborted).toBe(true);
    });
});

describe('built-in tools', () => {
    const { client } = scriptedClient([]);
    it.each<[string, Tool, boolean]>([
        ['WebScrapeTool', new WebScrapeTool(), true],
        [
            'TextPromptTool',
            new TextPromptTool(
                { name: 'P', description: 'd', promptTemplate: '{text}' },
                client,
            ),
            true,
        ],
        ['FileWriteTool', new FileWriteTool({ basePath: './data' }), false],
    ])('%s', (_name, tool, parallel) => {
        expect(tool.parallel ?? false).toBe(parallel);
    });
});
