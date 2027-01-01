/**
 * HTML parsing helpers for WebScrapeTool.
 *
 * The parsing libraries (cheerio, jsdom) are optional and slow to load, so they
 * are only imported once a page actually has to be parsed. Their types may be
 * missing too, so the parts used here are declared below, and `as string` keeps
 * the compiler from looking up the imports.
 */

import { createRequire } from 'node:module';

import type Logger from '../../utils/logger';

export const SCRAPE_TYPES = [
    'text',
    'html',
    'table',
    'links',
    'images',
    'metadata',
] as const;

export type ScrapeType = (typeof SCRAPE_TYPES)[number];

export interface ParseOptions {
    type: ScrapeType;
    /** CSS selector for `text` and `html`; empty for the whole page */
    selector: string;
    /** Query with a full DOM (jsdom); only makes a difference with a selector */
    parseDom: boolean;
    logger: Logger;
}

type ElementCallback<T> = (index: number, element: unknown) => T;

interface CheerioSelection {
    text(): string;
    attr(name: string): string | undefined;
    first(): CheerioSelection;
    find(selector: string): CheerioSelection;
    each(callback: ElementCallback<void>): unknown;
    map(callback: ElementCallback<string>): { get(): string[] };
}

interface CheerioAPI {
    (target: unknown): CheerioSelection;
    html(element: unknown): string;
}

interface CheerioModule {
    load(html: string): CheerioAPI;
}

interface DomElement {
    outerHTML: string;
    textContent: string | null;
}

interface JsdomModule {
    JSDOM: new (
        html: string,
        options: { url: string },
    ) => {
        window: {
            document: {
                body: DomElement;
                querySelectorAll(selector: string): Iterable<DomElement>;
            };
        };
    };
}

type Parser = (html: string, finalUrl: string) => unknown;

const require = createRequire(import.meta.url);

function isInstalled(name: string): boolean {
    try {
        require.resolve(name);
        return true;
    } catch {
        return false;
    }
}

/** Report which optional parsing dependencies are installed */
export function getParserAvailability(): {
    available: boolean;
    missing: string[];
} {
    const missing = ['cheerio', 'jsdom'].filter((name) => !isInstalled(name));
    return { available: !missing.includes('cheerio'), missing };
}

/** Load the library a request needs, and return the function to parse with */
export async function createParser(options: ParseOptions): Promise<Parser> {
    const { type, parseDom } = options;
    return parseDom && (type === 'text' || type === 'html')
        ? createDomParser(type, options)
        : createCheerioParser(options);
}

async function createDomParser(
    type: 'text' | 'html',
    { selector }: ParseOptions,
): Promise<Parser> {
    const { JSDOM }: JsdomModule = await import('jsdom' as string).catch(
        (cause) => {
            throw new Error(
                'WebScrapeTool with parseDom=true requires jsdom. Install it with: bun add jsdom',
                { cause },
            );
        },
    );

    return (html, finalUrl) => {
        const { document } = new JSDOM(html, { url: finalUrl }).window;
        if (!selector) {
            return type === 'html' ? html : document.body.textContent?.trim();
        }
        return Array.from(document.querySelectorAll(selector))
            .map((element) =>
                type === 'html'
                    ? element.outerHTML
                    : element.textContent?.trim(),
            )
            .filter(Boolean);
    };
}

async function createCheerioParser({
    type,
    selector,
    logger,
}: ParseOptions): Promise<Parser> {
    const cheerio: CheerioModule = await import('cheerio' as string).catch(
        (cause) => {
            throw new Error(
                'WebScrapeTool requires cheerio. Install it with: bun add cheerio',
                { cause },
            );
        },
    );

    return (html, finalUrl) => {
        const $ = cheerio.load(html);
        switch (type) {
            case 'links':
                return extractLinks($, finalUrl, logger);
            case 'images':
                return extractImages($, finalUrl, logger);
            case 'table':
                return extractTables($);
            case 'metadata':
                return extractMetadata($);
            case 'html':
                return selector
                    ? $(selector)
                          .map((_, element) => $.html(element))
                          .get()
                    : html;
            case 'text':
                return selector
                    ? $(selector)
                          .map((_, element) => $(element).text().trim())
                          .get()
                    : $('body').text().trim();
        }
    };
}

/** Extract metadata (title + meta tags) from the document */
function extractMetadata($: CheerioAPI): Record<string, string> {
    const metadata: Record<string, string> = {};

    const title = $('title').first().text();
    if (title) metadata.title = title;

    $('meta').each((_, element) => {
        const meta = $(element);
        const name = meta.attr('name') || meta.attr('property');
        const content = meta.attr('content');
        if (name && content) metadata[name] = content;
    });

    return metadata;
}

/** Extract links, resolving relative URLs against the base URL */
function extractLinks(
    $: CheerioAPI,
    baseUrl: string,
    logger: Logger,
): Array<{ text: string; url: string }> {
    const links: Array<{ text: string; url: string }> = [];
    $('a[href]').each((_, element) => {
        const linkElement = $(element);
        const href = linkElement.attr('href') || '';
        const text = linkElement.text().trim();
        try {
            links.push({ text, url: new URL(href, baseUrl).href });
        } catch {
            logger.debug(`Skipping invalid URL: ${href}`);
        }
    });
    return links;
}

/** Extract images, resolving relative URLs against the base URL */
function extractImages(
    $: CheerioAPI,
    baseUrl: string,
    logger: Logger,
): Array<{ alt: string; url: string }> {
    const images: Array<{ alt: string; url: string }> = [];
    $('img[src]').each((_, element) => {
        const imgElement = $(element);
        const src = imgElement.attr('src') || '';
        const alt = imgElement.attr('alt') || '';
        try {
            images.push({ alt, url: new URL(src, baseUrl).href });
        } catch {
            logger.debug(`Skipping invalid image URL: ${src}`);
        }
    });
    return images;
}

/** Extract tables as arrays of rows of cell text */
function extractTables($: CheerioAPI): Array<Array<Array<string>>> {
    const tables: Array<Array<Array<string>>> = [];
    $('table').each((_, tableEl) => {
        const table: Array<Array<string>> = [];
        $(tableEl)
            .find('tr')
            .each((_, rowEl) => {
                const row: Array<string> = [];
                $(rowEl)
                    .find('th, td')
                    .each((_, cellEl) => {
                        row.push($(cellEl).text().trim());
                    });
                if (row.length > 0) table.push(row);
            });
        if (table.length > 0) tables.push(table);
    });
    return tables;
}
