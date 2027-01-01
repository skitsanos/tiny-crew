/**
 * Query evaluation shared by the map-based memory backends.
 */

import type { MemoryItem, MemoryQuery } from './types';
import { scoreItemByKeywords } from './types';

/** Filter, sort and limit items according to a query */
export function queryItems(
    items: Iterable<MemoryItem>,
    filter: MemoryQuery,
): MemoryItem[] {
    const now = Date.now();
    const matches = [...items].filter(
        (item) =>
            (filter.includeExpired || !isExpired(item, now)) &&
            matchesFilter(item, filter),
    );
    const sorted = sortItems(
        matches,
        filter.sortBy ?? 'recency',
        filter.relevanceKeywords ?? [],
    );
    return filter.maxItems ? sorted.slice(0, filter.maxItems) : sorted;
}

export function isExpired(item: MemoryItem, now: number = Date.now()): boolean {
    return item.expiresAt !== undefined && item.expiresAt < now;
}

function matchesFilter(item: MemoryItem, filter: MemoryQuery): boolean {
    if (filter.agent && item.agent !== filter.agent) return false;
    if (filter.after && item.createdAt < filter.after) return false;
    if (filter.before && item.createdAt > filter.before) return false;
    return (
        matchesAny(filter.tags, (tag) => item.tags.includes(tag)) &&
        matchesKeywords(item, filter.keywords)
    );
}

function matchesKeywords(item: MemoryItem, keywords?: string[]): boolean {
    if (!keywords?.length) return true;
    const text = `${item.task} ${item.result}`.toLowerCase();
    return keywords.some((keyword) => text.includes(keyword.toLowerCase()));
}

/** An absent or empty list places no restriction */
function matchesAny(
    values: string[] | undefined,
    test: (value: string) => boolean,
): boolean {
    return !values?.length || values.some(test);
}

function sortItems(
    items: MemoryItem[],
    sortBy: NonNullable<MemoryQuery['sortBy']>,
    relevanceKeywords: string[],
): MemoryItem[] {
    switch (sortBy) {
        case 'recency':
            return items.sort((a, b) => b.createdAt - a.createdAt);
        case 'accessCount':
            return items.sort((a, b) => b.accessCount - a.accessCount);
        case 'relevance':
            return sortByRelevance(items, relevanceKeywords);
        default:
            return items;
    }
}

/**
 * Keyword matches dominate; access count and recency decide between items that
 * match about equally well.
 */
function sortByRelevance(
    items: MemoryItem[],
    keywords: string[],
): MemoryItem[] {
    const scored = items.map((item) => ({
        item,
        score:
            scoreItemByKeywords(item, keywords) * 1000 +
            item.accessCount +
            item.createdAt / 1_000_000_000,
    }));
    return scored.sort((a, b) => b.score - a.score).map(({ item }) => item);
}
