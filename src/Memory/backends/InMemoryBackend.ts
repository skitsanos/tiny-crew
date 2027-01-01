/**
 * In-memory storage backend for MemoryStore
 * Default backend that stores all data in memory (no persistence)
 */

import { isExpired, queryItems } from '../query';
import type { MemoryBackend, MemoryItem, MemoryQuery } from '../types';

export class InMemoryBackend implements MemoryBackend {
    readonly name = 'InMemory';

    /** Storage: crewId -> (key -> MemoryItem) */
    private storage: Map<string, Map<string, MemoryItem>> = new Map();

    async load(crewId: string): Promise<Map<string, MemoryItem>> {
        return this.getOrCreateCrewMemory(crewId);
    }

    async save(
        _crewId: string,
        _memory: Map<string, MemoryItem>,
    ): Promise<void> {
        // In-memory backend doesn't need explicit save - data is already in memory
        // This is a no-op for compatibility with the interface
    }

    async get(crewId: string, key: string): Promise<MemoryItem | null> {
        const crewMemory = this.storage.get(crewId);
        if (!crewMemory) return null;

        const item = crewMemory.get(key);
        if (!item) return null;

        // Check expiration
        if (isExpired(item)) {
            crewMemory.delete(key);
            return null;
        }

        return item;
    }

    async set(crewId: string, key: string, item: MemoryItem): Promise<void> {
        const crewMemory = this.getOrCreateCrewMemory(crewId);
        crewMemory.set(key, item);
    }

    async delete(crewId: string, key: string): Promise<boolean> {
        const crewMemory = this.storage.get(crewId);
        if (!crewMemory) return false;
        return crewMemory.delete(key);
    }

    async query(crewId: string, filter: MemoryQuery): Promise<MemoryItem[]> {
        return queryItems(this.storage.get(crewId)?.values() ?? [], filter);
    }

    async clear(crewId: string): Promise<void> {
        this.storage.delete(crewId);
    }

    async isReady(): Promise<boolean> {
        return true;
    }

    async close(): Promise<void> {
        this.storage.clear();
    }

    /**
     * Get or create memory map for a crew
     */
    private getOrCreateCrewMemory(crewId: string): Map<string, MemoryItem> {
        let crewMemory = this.storage.get(crewId);
        if (!crewMemory) {
            crewMemory = new Map();
            this.storage.set(crewId, crewMemory);
        }
        return crewMemory;
    }

    /**
     * Get total item count across all crews (for testing/debugging)
     */
    getTotalItemCount(): number {
        let count = 0;
        for (const crewMemory of this.storage.values()) {
            count += crewMemory.size;
        }
        return count;
    }

    /**
     * Get crew IDs (for testing/debugging)
     */
    getCrewIds(): string[] {
        return Array.from(this.storage.keys());
    }
}

export default InMemoryBackend;
