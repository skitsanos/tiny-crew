/**
 * Choosing an agent for a task without asking a model
 */

import { describe, expect, it } from 'bun:test';

import { Agent } from '@tinycrew/Agent';
import {
    extractTaskKeywords,
    pickHeuristicWinner,
    scoreAgentForTask,
} from '@tinycrew/Crew/agentSelection';
import type { Tool } from '@tinycrew/utils/types';

import { scriptedClient } from './utils/scripted-client';

const { client } = scriptedClient([]);

function agent(name: string, capabilities: string[], toolNames: string[] = []) {
    const tools = toolNames.map((toolName): Tool => ({
        name: toolName,
        description: toolName,
        schema: {
            name: toolName,
            description: toolName,
            parameters: { type: 'object', properties: {}, required: [] },
        },
        use: async () => 'ok',
    }));
    return new Agent({ name, goal: '', capabilities }, client, tools);
}

/** Name of the agent the heuristics settle on, if they do */
function choose(task: string, agents: Agent[]): string | undefined {
    const keywords = extractTaskKeywords(task);
    const scored = agents
        .map((candidate) => ({
            agent: candidate,
            score: scoreAgentForTask(candidate, keywords, undefined),
        }))
        .sort((a, b) => b.score - a.score);
    return pickHeuristicWinner(scored)?.getName();
}

const researcher = agent('Researcher', ['research', 'analysis']);
const writer = agent('Writer', ['writing', 'summarization']);

describe('matching capabilities', () => {
    it.each([
        ['Tell me about the sea', [researcher, writer]],
        ['Explain the maintenance plan', [agent('ML', ['ai']), writer]],
        ['Start the quarterly party', [agent('Painter', ['art']), writer]],
        ['Describe a planet', [agent('Planner', ['plan']), writer]],
    ])('does not match parts of words: %p', (task, agents) => {
        expect(choose(task, agents)).toBeUndefined();
    });

    it.each([
        ['Write a poem about the sea', 'Writer'],
        ['She writes a story about an arch', 'Writer'],
        ['Research the market', 'Researcher'],
        ['Keep researching the market', 'Researcher'],
    ])('matches whole words and their forms: %p', (task, expected) => {
        expect(choose(task, [researcher, writer])).toBe(expected);
    });

    it.each([
        ['testing', 'Run the tests'],
        ['planning', 'Plan the launch'],
        ['summaries', 'Create a summary'],
        ['translation', 'Order a translation'],
        ['data_analysis', 'Look at the data'],
        ['Data Analysis', 'Look at the data'],
    ])('finds the capability %p for %p', (capability, task) => {
        expect(choose(task, [agent('Match', [capability]), researcher])).toBe(
            'Match',
        );
    });

    it('works for tasks that are not in English', () => {
        expect(extractTaskKeywords('Übersetze die Verträge')).toEqual([
            'übersetze',
            'die',
            'verträge',
        ]);
        expect(
            choose('Γράψε μια αναφορά', [agent('Match', ['αναφορά']), writer]),
        ).toBe('Match');
    });
});

describe('matching tools', () => {
    it.each([
        ['FileWrite', 'Write the report to disk'],
        ['FileWrite', 'Use FileWrite for the report'],
        ['FileWrite', 'Save the report'],
        ['WebScrape', 'Scrape the homepage'],
        ['WebScrape', 'Fetch the homepage'],
        ['web_search', 'Call web_search for news'],
        ['HTMLParser', 'Turn the html into text'],
    ])('finds %p for %p', (tool, task) => {
        expect(choose(task, [agent('Match', [], [tool]), researcher])).toBe(
            'Match',
        );
    });

    it('does not take a profile for a file', () => {
        expect(
            choose('Save the report', [
                agent('HR', [], ['UserProfile']),
                researcher,
            ]),
        ).toBeUndefined();
    });
});
