import { describe, expect, it } from 'bun:test';

import { Agent } from '@tinycrew/Agent';
import type { Tool } from '@tinycrew/utils/types';

import { createMockToolClient } from './utils/mock-openai';

describe('createMockToolClient', () => {
    it('calls the tool once, then answers with the final response', async () => {
        const queries: string[] = [];
        const search: Tool = {
            name: 'search',
            description: 'Search',
            schema: {
                name: 'search',
                description: 'Search',
                parameters: {
                    type: 'object',
                    properties: { query: { type: 'string' } },
                    required: ['query'],
                },
            },
            use: async ({ query }) => {
                queries.push(query);
                return 'found';
            },
        };
        const { client, stats } = createMockToolClient(
            [{ name: 'search', arguments: { query: 'test' } }],
            'Search completed',
        );
        const agent = new Agent({ name: 'Test', goal: 'Test' }, client, [
            search,
        ]);

        expect(await agent.performTask('Find it')).toBe('Search completed');
        expect(queries).toEqual(['test']);
        expect(stats.totalCalls).toBe(2);
    });
});
