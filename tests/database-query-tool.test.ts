/**
 * DatabaseQueryTool, with a real database
 */

import { Database as SQLite } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';

import { Agent } from '@tinycrew/Agent';
import { DatabaseQueryTool } from '@tinycrew/index';
import { Database } from '@tinycrew/Tools/DatabaseQueryTool';

import {
    scriptedClient,
    textResponse,
    toolCallResponse,
} from './utils/scripted-client';

function shop() {
    const db = new SQLite(':memory:');
    db.run('CREATE TABLE products (name TEXT, price REAL)');
    db.run("INSERT INTO products VALUES ('Tea', 4.5), ('Mug', 12)");
    return { query: async (sql: string) => db.query(sql).all() };
}

async function askAgent(tool: DatabaseQueryTool, query: unknown) {
    const { client, requests } = scriptedClient([
        toolCallResponse([{ name: 'DatabaseQuery', args: { query } }]),
        textResponse('done'),
    ]);
    const agent = new Agent({ name: 'A', goal: 'g' }, client, [tool]);
    await agent.performTask('t');
    return { requests, output: JSON.parse(requests[1].input[0].output) };
}

describe('DatabaseQueryTool', () => {
    it('returns the rows that a query finds', async () => {
        const { output } = await askAgent(
            new DatabaseQueryTool(shop()),
            'SELECT name FROM products WHERE price > 10',
        );

        expect(output).toEqual([{ name: 'Mug' }]);
    });

    it('tells the model what is wrong with a query', async () => {
        const { output } = await askAgent(
            new DatabaseQueryTool(shop()),
            'SELECT * FROM customers',
        );

        expect(output.error).toContain('no such table: customers');
    });

    it.each(['', '  ', 7])('refuses %p as a query', async (query) => {
        const { output } = await askAgent(new DatabaseQueryTool(shop()), query);

        expect(output.error).toBe(
            'Invalid arguments for tool DatabaseQuery: query must be a string that is not empty',
        );
    });

    it('gives no wrong reason when a subclass is stricter', async () => {
        class SelectOnly extends DatabaseQueryTool {
            override validateInput(args: { query?: unknown }) {
                return (
                    super.validateInput(args) &&
                    String(args.query).startsWith('SELECT')
                );
            }
        }

        const { output } = await askAgent(
            new SelectOnly(shop()),
            'DELETE FROM products',
        );

        expect(output.error).toBe('Invalid arguments for tool DatabaseQuery');
    });

    it('can describe the tables to the model', async () => {
        const description = 'Query the shop: products(name, price)';

        const { requests } = await askAgent(
            new DatabaseQueryTool(shop(), { description }),
            'SELECT 1',
        );

        expect(requests[0].tools[0].description).toBe(description);
    });

    it('passes the signal on', async () => {
        let signal: AbortSignal | undefined;
        class Recorder extends Database {
            async query(_sql: string, options?: { signal?: AbortSignal }) {
                signal = options?.signal;
                return [];
            }
        }

        await askAgent(new DatabaseQueryTool(new Recorder()), 'SELECT 1');

        expect(signal).toBeInstanceOf(AbortSignal);
    });
});
