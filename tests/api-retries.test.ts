/**
 * Retries belong to the OpenAI SDK, where users configure them (maxRetries)
 */

import { describe, expect, it } from 'bun:test';

import { Agent } from '@tinycrew/Agent';
import OpenAI from 'openai';

describe('API retries', () => {
    it('honours the maxRetries configured on the client', async () => {
        let attempts = 0;
        const client = new OpenAI({
            apiKey: 'test',
            maxRetries: 0,
            fetch: async () => {
                attempts++;
                return Response.json(
                    { error: { message: 'overloaded' } },
                    { status: 503 },
                );
            },
        });
        const agent = new Agent({ name: 'A', goal: 'g' }, client);

        await expect(agent.performTask('go')).rejects.toThrow('overloaded');

        expect(attempts).toBe(1);
    });
});
