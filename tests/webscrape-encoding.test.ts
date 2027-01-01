/**
 * Character encodings of the pages WebScrapeTool reads
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import { WebScrapeTool } from '@tinycrew/Tools/WebScrapeTool';

const ascii = (text: string) => [...Buffer.from(text, 'latin1')];

/** "Привет" in windows-1251 */
const PRIVET = [0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2];
/** "日本" in Shift_JIS */
const NIHON = [0x93, 0xfa, 0x96, 0x7b];

const html = (head: string, body: number[]) =>
    new Uint8Array([
        ...ascii(`<html><head>${head}</head><body>`),
        ...body,
        ...ascii('</body></html>'),
    ]);

const utf8 = (text: string) => [...new TextEncoder().encode(text)];

const pages: Record<string, { type: string; body: Uint8Array<ArrayBuffer> }> = {
    '/header': {
        type: 'text/html; charset=windows-1251',
        body: html('', PRIVET),
    },
    '/quoted-header': {
        type: 'text/html; Charset="Windows-1251"',
        body: html('', PRIVET),
    },
    '/meta': {
        type: 'text/html',
        body: html('<meta charset="windows-1251">', PRIVET),
    },
    '/old-meta': {
        type: 'text/html',
        body: html(
            '<meta http-equiv="Content-Type" content="text/html; charset=Shift_JIS">',
            NIHON,
        ),
    },
    '/header-wins': {
        type: 'text/html; charset=utf-8',
        body: html('<meta charset="windows-1251">', utf8('Привет')),
    },
    '/utf-16': {
        type: 'text/html',
        body: new Uint8Array([
            0xff,
            0xfe,
            ...Buffer.from('<html><body>Привет</body></html>', 'utf16le'),
        ]),
    },
    '/utf-8': { type: 'text/html', body: html('', utf8('Привет')) },
    '/unknown': {
        type: 'text/html; charset=made-up',
        body: html('', utf8('Привет')),
    },
};

let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch(request) {
            const page = pages[new URL(request.url).pathname];
            return page
                ? new Response(page.body, {
                      headers: { 'Content-Type': page.type },
                  })
                : new Response('not found', { status: 404 });
        },
    });
});

afterAll(() => server.stop(true));

describe('page encodings', () => {
    it.each([
        ['/header', 'Привет'],
        ['/quoted-header', 'Привет'],
        ['/meta', 'Привет'],
        ['/old-meta', '日本'],
        ['/header-wins', 'Привет'],
        ['/utf-16', 'Привет'],
        ['/utf-8', 'Привет'],
        ['/unknown', 'Привет'],
    ])('reads %s', async (path, expected) => {
        const tool = new WebScrapeTool({ allowPrivateNetworks: true });

        const result = await tool.use({
            url: `http://127.0.0.1:${server.port}${path}`,
            selector: 'body',
            type: 'text',
            parseDom: false,
            timeout: 5000,
            userAgent: '',
        });

        expect(result).toEqual([expected]);
    });
});
