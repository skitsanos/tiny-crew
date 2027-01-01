/**
 * Memory behaviour under overlapping reads and writes
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    createMemoryItem,
    InMemoryBackend,
    JSONFileBackend,
    MemoryStore,
} from '@tinycrew/Memory';

const item = (key: string) =>
    createMemoryItem({ key, taskId: key, agent: 'A', task: 't', result: 'r' });

const data = { taskId: 't', agent: 'A', task: 't', result: 'r' };

describe('JSONFileBackend', () => {
    let dir: string;

    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), 'tinycrew-'));
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    it('keeps every item when the first writes overlap', async () => {
        const backend = new JSONFileBackend({ basePath: dir });
        const keys = Array.from({ length: 20 }, (_, i) => `k${i}`);

        await Promise.all(keys.map((k) => backend.set('crew', k, item(k))));

        const reopened = new JSONFileBackend({ basePath: dir });
        expect([...(await reopened.load('crew')).keys()].sort()).toEqual(
            [...keys].sort(),
        );
    });

    it('does not resurrect a crew that is cleared during a write', async () => {
        const backend = new JSONFileBackend({ basePath: dir });
        await backend.set('crew', 'a', item('a'));

        const write = backend.set('crew', 'b', item('b'));
        await backend.clear('crew');
        await write;

        expect(await readdir(dir)).toEqual([]);
    });

    it('refuses a crew id that points outside the base directory', async () => {
        const backend = new JSONFileBackend({ basePath: join(dir, 'memory') });

        await expect(backend.set('../escaped', 'a', item('a'))).rejects.toThrow(
            'outside',
        );
        expect(await readdir(dir)).toEqual([]);
    });
});

describe('MemoryStore', () => {
    it('keeps access counts recorded while a flush is running', async () => {
        const gate = Promise.withResolvers<void>();
        let blocked = false;
        class GatedBackend extends InMemoryBackend {
            override async save(): Promise<void> {
                if (!blocked) {
                    blocked = true;
                    await gate.promise;
                }
            }
        }
        const backend = new GatedBackend();
        const store = new MemoryStore(backend, { autoEvict: false });
        await store.set('crew', 'k', data);
        await store.get('crew', 'k');

        const flush = store.flushAccessCounts();
        await Bun.sleep(1);
        await store.get('crew', 'k');
        gate.resolve();
        await flush;
        await store.flushAccessCounts();

        expect((await backend.get('crew', 'k'))?.accessCount).toBe(2);
    });

    it('injects a stored summary instead of an oversized result', async () => {
        const store = new MemoryStore(undefined, {
            autoEvict: false,
            summarizeThreshold: 10,
        });
        await store.set('crew', 'k', {
            ...data,
            result: 'long '.repeat(50),
            summary: 'the short version',
        });

        const context = await store.buildContext('crew');

        expect(context).toContain('the short version');
        expect(context).not.toContain('long long');
    });

    it('keeps the tools recorded earlier when merging', async () => {
        const store = new MemoryStore(undefined, { autoEvict: false });
        await store.set('crew', 'k', { ...data, toolsUsed: ['Search'] });

        const merged = await store.set('crew', 'k', data, { merge: true });

        expect(merged.toolsUsed).toEqual(['Search']);
    });
});
