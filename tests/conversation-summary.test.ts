/**
 * Regression tests for rolling conversation summaries
 */

import { describe, expect, it } from 'bun:test';

import { Agent } from '@tinycrew/Agent';

import { scriptedClient, textResponse } from './utils/scripted-client';

async function fill(agent: Agent, count: number, prefix = 'm') {
    for (let i = 0; i < count; i++) {
        await agent.addToHistory({ role: 'user', content: `${prefix}${i}` });
    }
}

function summaries(agent: Agent): string[] {
    return agent
        .getHistory()
        .filter((m) => m.role === 'system')
        .map((m) => m.content);
}

describe('rolling summaries', () => {
    it('replaces the previous summary instead of keeping it', async () => {
        const { client } = scriptedClient([
            textResponse('first summary'),
            textResponse('second summary'),
        ]);
        const agent = new Agent({ name: 'A', goal: 'g' }, client);

        await fill(agent, 10, 'a');
        await agent.summarizeHistory(2);
        await fill(agent, 10, 'b');
        await agent.summarizeHistory(2);

        expect(summaries(agent)).toHaveLength(1);
        expect(summaries(agent)[0]).toContain('second summary');
    });

    it('does not send the generation options of the agent, which the summarization model may reject', async () => {
        const { client, requests } = scriptedClient([textResponse('summary')]);
        const agent = new Agent(
            {
                name: 'A',
                goal: 'g',
                temperature: 0.7,
                reasoningEffort: 'none',
            },
            client,
        );

        await fill(agent, 5);
        await agent.summarizeHistory(1);

        expect(Object.keys(requests[0]).sort()).toEqual(['input', 'model']);
    });

    it('can summarize everything', async () => {
        const { client } = scriptedClient([textResponse('all of it')]);
        const agent = new Agent({ name: 'A', goal: 'g' }, client);

        await fill(agent, 5);
        await agent.summarizeHistory(0);

        expect(agent.getHistoryLength()).toBe(1);
    });

    it('forgets the summary when history is cleared', async () => {
        const { client } = scriptedClient([textResponse('secret')]);
        const agent = new Agent({ name: 'A', goal: 'g' }, client);

        await fill(agent, 5);
        await agent.summarizeHistory(1);
        agent.clearHistory();

        expect(agent.getConversationSummary()).toBe('');
    });

    it('respects a maxHistoryMessages smaller than the default keep count', async () => {
        const { client } = scriptedClient([textResponse('s')]);
        const agent = new Agent(
            {
                name: 'A',
                goal: 'g',
                maxHistoryMessages: 4,
                enableSummarization: true,
                summarizationThreshold: 1,
            },
            client,
        );

        await fill(agent, 9, 'long enough message ');

        expect(agent.getHistoryLength()).toBeLessThanOrEqual(4);
        expect(agent.getHistory().at(-1)?.content).toBe(
            'long enough message 8',
        );
    });

    it('keeps messages that arrive while a summary is being written', async () => {
        const gate = Promise.withResolvers<void>();
        const { client } = scriptedClient([
            async () => {
                await gate.promise;
                return textResponse('s');
            },
        ]);
        const agent = new Agent({ name: 'A', goal: 'g' }, client);
        await fill(agent, 5);

        const summarizing = agent.summarizeHistory(1);
        await agent.addToHistory({ role: 'user', content: 'late' });
        gate.resolve();
        await summarizing;

        expect(agent.getHistory().map((m) => m.content)).toEqual([
            expect.stringContaining('s'),
            'm4',
            'late',
        ]);
    });

    it('does not bring history back when it is cleared during a summary', async () => {
        const gate = Promise.withResolvers<void>();
        const { client } = scriptedClient([
            async () => {
                await gate.promise;
                return textResponse('s');
            },
        ]);
        const agent = new Agent({ name: 'A', goal: 'g' }, client);
        await fill(agent, 5);

        const summarizing = agent.summarizeHistory(1);
        agent.clearHistory();
        gate.resolve();
        await summarizing;

        expect(agent.getHistory()).toEqual([]);
        expect(agent.getConversationSummary()).toBe('');
    });
});
