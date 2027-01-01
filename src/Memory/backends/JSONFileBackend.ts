/**
 * JSON file storage backend for MemoryStore
 * Persists memory to JSON files with atomic writes
 */

import { randomUUID } from 'node:crypto';
import {
    access,
    mkdir,
    readFile,
    rename,
    rm,
    writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';

import { isExpired, queryItems } from '../query';
import type { MemoryBackend, MemoryItem, MemoryQuery } from '../types';

export interface JSONFileBackendConfig {
    /** Directory to store memory files */
    basePath: string;

    /** File name pattern (default: '{crewId}.memory.json') */
    filePattern?: string;

    /** Pretty print JSON (default: false for smaller files) */
    prettyPrint?: boolean;

    /** Create directory if it doesn't exist (default: true) */
    createDir?: boolean;
}

interface MemoryFileData {
    version: number;
    crewId: string;
    updatedAt: number;
    items: Record<string, MemoryItem>;
}

const CURRENT_VERSION = 1;

export class JSONFileBackend implements MemoryBackend {
    readonly name = 'JSONFile';

    private readonly basePath: string;
    private readonly filePattern: string;
    private readonly prettyPrint: boolean;
    private readonly createDir: boolean;

    /** In-memory cache for loaded data */
    private readonly cache = new Map<string, Map<string, MemoryItem>>();

    /** Crews with changes that no completed or running write covers */
    private readonly dirty = new Set<string>();

    /** Reads in progress, so overlapping first loads share one Map */
    private readonly loading = new Map<
        string,
        Promise<Map<string, MemoryItem>>
    >();

    /** Writes waiting to start; changes made meanwhile are included in them */
    private readonly queuedWrites = new Map<string, Promise<void>>();

    /** Tail of each crew's file operations, which run strictly in order */
    private readonly operations = new Map<string, Promise<void>>();

    /** Maps that were cleared while a caller may still hold on to them */
    private readonly cleared = new WeakSet<Map<string, MemoryItem>>();

    constructor(config: JSONFileBackendConfig) {
        this.basePath = config.basePath;
        this.filePattern = config.filePattern ?? '{crewId}.memory.json';
        this.prettyPrint = config.prettyPrint ?? false;
        this.createDir = config.createDir ?? true;
    }

    async load(crewId: string): Promise<Map<string, MemoryItem>> {
        const cached = this.cache.get(crewId) ?? this.loading.get(crewId);
        if (cached) return cached;

        const filePath = this.getFilePath(crewId);
        const loading = this.enqueue(crewId, () => this.readItems(filePath))
            .then((memory) => {
                if (this.loading.get(crewId) === loading) {
                    this.cache.set(crewId, memory);
                } else {
                    this.cleared.add(memory);
                }
                return memory;
            })
            .finally(() => {
                if (this.loading.get(crewId) === loading) {
                    this.loading.delete(crewId);
                }
            });
        this.loading.set(crewId, loading);
        return loading;
    }

    async save(crewId: string, memory: Map<string, MemoryItem>): Promise<void> {
        // Saving a map that was cleared in the meantime would bring it back
        if (this.cleared.has(memory)) return;

        const filePath = this.getFilePath(crewId);
        this.cache.set(crewId, memory);
        this.dirty.add(crewId);

        let write = this.queuedWrites.get(crewId);
        if (!write) {
            write = this.enqueue(crewId, () => this.write(crewId, filePath));
            this.queuedWrites.set(crewId, write);
        }
        return write;
    }

    async get(crewId: string, key: string): Promise<MemoryItem | null> {
        const memory = await this.load(crewId);
        const item = memory.get(key);

        if (!item) return null;

        // Check expiration
        if (isExpired(item)) {
            memory.delete(key);
            this.dirty.add(crewId);
            return null;
        }

        return item;
    }

    async set(crewId: string, key: string, item: MemoryItem): Promise<void> {
        const memory = await this.load(crewId);
        memory.set(key, item);

        // Auto-save on set for durability
        await this.save(crewId, memory);
    }

    async delete(crewId: string, key: string): Promise<boolean> {
        const memory = await this.load(crewId);
        const existed = memory.delete(key);

        if (existed) {
            await this.save(crewId, memory);
        }

        return existed;
    }

    async query(crewId: string, filter: MemoryQuery): Promise<MemoryItem[]> {
        const memory = await this.load(crewId);
        return queryItems(memory.values(), filter);
    }

    async clear(crewId: string): Promise<void> {
        const filePath = this.getFilePath(crewId);

        const memory = this.cache.get(crewId);
        if (memory) this.cleared.add(memory);
        this.cache.delete(crewId);
        this.loading.delete(crewId);
        this.queuedWrites.delete(crewId);
        this.dirty.delete(crewId);

        await this.enqueue(crewId, () => rm(filePath, { force: true }));
    }

    async isReady(): Promise<boolean> {
        try {
            if (this.createDir) {
                await mkdir(this.basePath, { recursive: true });
            }
            await access(this.basePath);
            return true;
        } catch {
            return false;
        }
    }

    async close(): Promise<void> {
        await this.flush();
        this.cache.clear();
        this.dirty.clear();
    }

    /**
     * Write all pending changes to disk, including writes already under way
     */
    async flush(): Promise<void> {
        const pending = [...this.dirty].flatMap((crewId) => {
            const memory = this.cache.get(crewId);
            return memory ? [this.save(crewId, memory)] : [];
        });
        await Promise.all(pending);
        await Promise.all(this.operations.values());
    }

    /**
     * Check if there are unsaved changes
     */
    hasPendingChanges(): boolean {
        return this.dirty.size > 0;
    }

    /**
     * Get the file path for a crew's memory
     */
    private getFilePath(crewId: string): string {
        const fileName = this.filePattern.replace('{crewId}', () => crewId);
        const filePath = join(this.basePath, fileName);
        const fromBase = relative(this.basePath, filePath);
        if (fromBase.split(/[\\/]/)[0] === '..' || isAbsolute(fromBase)) {
            throw new Error(
                `Memory file for crew "${crewId}" is outside of ${this.basePath}`,
            );
        }
        return filePath;
    }

    /**
     * Run a file operation once the crew's earlier ones have settled
     */
    private enqueue<T>(crewId: string, task: () => Promise<T>): Promise<T> {
        const previous = this.operations.get(crewId) ?? Promise.resolve();
        const result = previous.then(task);
        const settled = result
            .then(
                () => {},
                () => {},
            )
            .then(() => {
                if (this.operations.get(crewId) === settled) {
                    this.operations.delete(crewId);
                }
            });
        this.operations.set(crewId, settled);
        return result;
    }

    private async readItems(
        filePath: string,
    ): Promise<Map<string, MemoryItem>> {
        let content: string;
        try {
            content = await readFile(filePath, 'utf-8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                return new Map();
            }
            throw error;
        }

        const data: MemoryFileData = JSON.parse(content);
        if (data.version !== CURRENT_VERSION) {
            console.warn(
                `Memory file version mismatch: expected ${CURRENT_VERSION}, got ${data.version}`,
            );
            // Future: implement migration logic here
        }
        return new Map(Object.entries(data.items));
    }

    /** Write the crew's current items; does nothing if it has been cleared */
    private async write(crewId: string, filePath: string): Promise<void> {
        this.queuedWrites.delete(crewId);
        const memory = this.cache.get(crewId);
        if (!memory) return;

        const data: MemoryFileData = {
            version: CURRENT_VERSION,
            crewId,
            updatedAt: Date.now(),
            items: Object.fromEntries(memory),
        };
        const content = JSON.stringify(
            data,
            null,
            this.prettyPrint ? 2 : undefined,
        );
        this.dirty.delete(crewId);

        try {
            await this.replaceFile(filePath, content);
        } catch (error) {
            if (this.cache.get(crewId) === memory) this.dirty.add(crewId);
            throw error;
        }
    }

    /**
     * Write to a temp file, then rename it over the target. rename() is atomic
     * on POSIX filesystems, so a crash never leaves a partial file behind.
     */
    private async replaceFile(
        filePath: string,
        content: string,
    ): Promise<void> {
        if (this.createDir) {
            await mkdir(dirname(filePath), { recursive: true });
        }
        const tempPath = `${filePath}.${randomUUID()}.tmp`;
        try {
            await writeFile(tempPath, content, 'utf-8');
            await rename(tempPath, filePath);
        } catch (error) {
            await rm(tempPath, { force: true });
            throw error;
        }
    }
}

export default JSONFileBackend;
