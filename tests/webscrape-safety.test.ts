/**
 * Network safety limits of WebScrapeTool
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import { Agent } from '@tinycrew/Agent';
import { WebScrapeTool } from '@tinycrew/Tools/WebScrapeTool';

import {
    scriptedClient,
    textResponse,
    toolCallResponse,
} from './utils/scripted-client';

const page = `<html><head><title>T</title><meta name="description" content="D"></head>
<body><a href="/next">Next</a></body></html>`;

let server: ReturnType<typeof Bun.serve>;
let chunksSent = 0;

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        routes: {
            '/page': () =>
                new Response(page, {
                    headers: { 'Content-Type': 'text/html' },
                }),
            '/redirect-ok': () => Response.redirect('/page', 302),
            '/redirect-blocked': () =>
                Response.redirect(`http://127.0.0.1:${server.port}/page`, 302),
            '/redirect-loop': () => Response.redirect('/redirect-loop', 302),
            '/slow': async () => {
                await Bun.sleep(1000);
                return new Response(page);
            },
            '/endless': () =>
                new Response(
                    new ReadableStream({
                        async pull(controller) {
                            chunksSent++;
                            if (chunksSent > 2000) return controller.close();
                            controller.enqueue(new Uint8Array(1024).fill(97));
                            await Bun.sleep(0);
                        },
                    }),
                ),
        },
        fetch: () => new Response('not found', { status: 404 }),
    });
});

afterAll(() => server.stop(true));

const local = (path: string) => `http://localhost:${server.port}${path}`;

function request(url: string, overrides: Record<string, unknown> = {}) {
    return {
        url,
        selector: 'body',
        type: 'text',
        parseDom: false,
        timeout: 5000,
        userAgent: '',
        ...overrides,
    } as Parameters<WebScrapeTool['use']>[0];
}

const localScraper = (
    options: ConstructorParameters<typeof WebScrapeTool>[0] = {},
) =>
    new WebScrapeTool({
        allowedDomains: ['localhost'],
        blockedDomains: [],
        allowPrivateNetworks: true,
        ...options,
    });

describe('private networks', () => {
    it.each([
        'http://169.254.169.254/latest/meta-data/',
        'http://10.0.0.1/',
        'http://192.168.1.1/',
        'http://172.16.0.1/',
        'http://127.0.0.2/',
        'http://2130706433/',
        'http://[::1]/',
        'http://[::ffff:127.0.0.1]/',
        'http://[fd00::1]/',
    ])('rejects %s by default', (url) => {
        expect(new WebScrapeTool().validateInput(request(url))).toBe(false);
    });

    it('stays protected when custom blocked domains are supplied', async () => {
        const scraper = new WebScrapeTool({ blockedDomains: ['example.com'] });

        await expect(scraper.use(request(local('/page')))).rejects.toThrow(
            'private',
        );
    });

    it('still accepts public addresses', () => {
        const scraper = new WebScrapeTool();
        expect(scraper.validateInput(request('https://example.com/'))).toBe(
            true,
        );
        expect(scraper.validateInput(request('http://8.8.8.8/'))).toBe(true);
    });
});

describe('redirects', () => {
    it('follows redirects to allowed locations', async () => {
        const result = await localScraper().use(
            request(local('/redirect-ok'), { selector: 'a' }),
        );
        expect(result).toEqual(['Next']);
    });

    it('re-validates the target of every redirect', async () => {
        await expect(
            localScraper().use(request(local('/redirect-blocked'))),
        ).rejects.toThrow('Invalid scraping request');
    });

    it('gives up on redirect loops', async () => {
        await expect(
            localScraper().use(request(local('/redirect-loop'))),
        ).rejects.toThrow('Too many redirects');
    });
});

describe('limits', () => {
    it('stops downloading once maxResponseSize is exceeded', async () => {
        await expect(
            localScraper({ maxResponseSize: 10 * 1024 }).use(
                request(local('/endless')),
            ),
        ).rejects.toThrow('exceeds maximum allowed size');
        expect(chunksSent).toBeLessThan(1000);
    });

    it('reports a timeout as an Error', async () => {
        const error = await localScraper()
            .use(request(local('/slow'), { timeout: 50 }))
            .catch((e: unknown) => e);

        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain('timeout after 50ms');
    });
});

describe('content types', () => {
    it('extracts metadata with the default parser', async () => {
        expect(
            await localScraper().use(
                request(local('/page'), { type: 'metadata' }),
            ),
        ).toEqual({ title: 'T', description: 'D' });
    });

    it('extracts links when DOM parsing is requested', async () => {
        expect(
            await localScraper().use(
                request(local('/page'), { type: 'links', parseDom: true }),
            ),
        ).toEqual([{ text: 'Next', url: local('/next') }]);
    });
});

describe('what the model is told', () => {
    async function scrapeWithAgent(scraper: WebScrapeTool, url: string) {
        const { client, requests } = scriptedClient([
            toolCallResponse([
                { name: 'WebScrape', args: { ...request(url) } },
            ]),
            textResponse('done'),
        ]);
        const agent = new Agent({ name: 'A', goal: 'g' }, client, [scraper]);
        await agent.performTask('t');
        return {
            definition: requests[0].tools[0],
            output: JSON.parse(requests[1].input[0].output),
        };
    }

    it('lists the allowed domains in the description', async () => {
        const scraper = new WebScrapeTool({
            allowedDomains: ['wikipedia.org', 'bbc.com'],
        });

        const { definition } = await scrapeWithAgent(scraper, 'https://x.com');

        expect(definition.description).toContain('wikipedia.org, bbc.com');
        expect(scraper.description).toBe(definition.description);
    });

    it('mentions no domains when all are allowed', () => {
        expect(new WebScrapeTool().description).toBe(
            'Scrape content from websites with various extraction options',
        );
    });

    it.each([
        [
            'https://www.google.com/search?q=x',
            'www.google.com is not an allowed domain. Allowed domains, including their subdomains: wikipedia.org, bbc.com',
        ],
        ['https://ads.bbc.com/', 'ads.bbc.com is a blocked domain'],
        ['http://10.0.0.1/', '10.0.0.1 is a private network address'],
        ['ftp://bbc.com/', 'Only http and https URLs are allowed'],
        ['bbc', 'Not a valid URL: bbc'],
        ['', 'The URL is missing'],
    ])('says why %p is rejected', async (url, reason) => {
        const scraper = new WebScrapeTool({
            allowedDomains: ['wikipedia.org', 'bbc.com'],
            blockedDomains: ['ads.bbc.com'],
        });

        const { output } = await scrapeWithAgent(scraper, url);

        expect(output.error).toBe(
            `Invalid arguments for tool WebScrape: ${reason}`,
        );
        expect(scraper.validateInput(request(url))).toBe(false);
    });

    it('says why the target of a redirect is rejected', async () => {
        const { output } = await scrapeWithAgent(
            localScraper(),
            local('/redirect-blocked'),
        );

        expect(output.error).toContain('127.0.0.1 is not an allowed domain');
    });

    it('does not claim that anything is allowed when nothing is', () => {
        const { description } = new WebScrapeTool({ allowedDomains: [] });

        expect(description).toEndWith('subdomains: none');
    });

    it('applies the stricter rules of a subclass', async () => {
        class Nothing extends WebScrapeTool {
            override validateInput() {
                return false;
            }
        }
        const scraper = new Nothing({ allowPrivateNetworks: true });

        await expect(scraper.use(request(local('/page')))).rejects.toThrow(
            'Invalid scraping request',
        );
    });

    it('says which types there are', async () => {
        const args = request(local('/page'), { type: 'pdf' });

        expect(localScraper().explainInvalidInput(args)).toBe(
            'Unknown type: pdf. Use one of: text, html, table, links, images, metadata',
        );
    });
});
