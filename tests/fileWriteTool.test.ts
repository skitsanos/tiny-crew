import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
} from 'bun:test';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { Agent } from '@tinycrew/Agent';
import FileWriteTool from '@tinycrew/Tools/FileWriteTool';

import {
    scriptedClient,
    textResponse,
    toolCallResponse,
} from './utils/scripted-client';

describe('FileWriteTool path validation', () => {
    let baseDir: string;
    let tool: FileWriteTool;

    beforeAll(() => {
        baseDir = mkdtempSync(join(tmpdir(), 'tiny-crew-filewrite-'));
        tool = new FileWriteTool({ basePath: baseDir });
    });

    afterAll(() => {
        rmSync(baseDir, { recursive: true, force: true });
    });

    it('writes files inside the configured base directory', async () => {
        const result = await tool.use({
            filename: 'notes/safe.txt',
            content: 'hello tiny crew',
        });

        expect(result).toContain('Content successfully written');

        const saved = readFileSync(join(baseDir, 'notes', 'safe.txt'), 'utf8');
        expect(saved).toBe('hello tiny crew');
    });

    it('rejects path traversal attempts', async () => {
        expect(
            tool.validateInput({ filename: '../escape.txt', content: 'nope' }),
        ).toBe(false);

        await expect(
            tool.use({ filename: '../escape.txt', content: 'nope' }),
        ).rejects.toThrow('Invalid file path or content');
    });

    it('rejects absolute paths outside the base directory', async () => {
        const outsidePath = resolve(baseDir, '../outside.txt');

        expect(
            tool.validateInput({ filename: outsidePath, content: 'nope' }),
        ).toBe(false);

        await expect(
            tool.use({ filename: outsidePath, content: 'nope' }),
        ).rejects.toThrow('Invalid file path or content');
    });

    it('allows empty content for truncating files', async () => {
        // First write some content
        await tool.use({
            filename: 'truncate-test.txt',
            content: 'initial content',
        });

        let saved = readFileSync(join(baseDir, 'truncate-test.txt'), 'utf8');
        expect(saved).toBe('initial content');

        // Now truncate with empty content
        const result = await tool.use({
            filename: 'truncate-test.txt',
            content: '',
        });

        expect(result).toContain('Content successfully written');
        saved = readFileSync(join(baseDir, 'truncate-test.txt'), 'utf8');
        expect(saved).toBe('');
    });

    it('validates empty content passes validation', () => {
        expect(tool.validateInput({ filename: 'empty.txt', content: '' })).toBe(
            true,
        );
    });

    it('rejects undefined content', () => {
        expect(
            tool.validateInput({ filename: 'test.txt', content: undefined }),
        ).toBe(false);
    });

    it('rejects null content', () => {
        expect(
            tool.validateInput({ filename: 'test.txt', content: null }),
        ).toBe(false);
    });
});

describe('FileWriteTool and symlinks', () => {
    let root: string;
    let outside: string;
    let tool: FileWriteTool;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'tiny-crew-symlink-'));
        outside = join(root, 'outside');
        mkdirSync(outside);
        mkdirSync(join(root, 'base', 'real'), { recursive: true });
        tool = new FileWriteTool({ basePath: join(root, 'base') });
    });

    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    it('does not write through a linked directory that leads outside', async () => {
        symlinkSync(outside, join(root, 'base', 'link'));

        await expect(
            tool.use({ filename: 'link/new/escape.txt', content: 'x' }),
        ).rejects.toThrow(
            'Invalid file path or content: link/new/escape.txt (A link on this path leads outside the base directory)',
        );
        expect(existsSync(join(outside, 'new'))).toBe(false);
    });

    it('does not create the missing target of a linked file', async () => {
        symlinkSync(
            join(outside, 'escape.txt'),
            join(root, 'base', 'link.txt'),
        );

        await expect(
            tool.use({ filename: 'link.txt', content: 'x' }),
        ).rejects.toThrow('Invalid file path');
        expect(existsSync(join(outside, 'escape.txt'))).toBe(false);
    });

    it('follows links that stay inside the base directory', async () => {
        symlinkSync(join(root, 'base', 'real'), join(root, 'base', 'link'));

        await tool.use({ filename: 'link/file.txt', content: 'x' });

        expect(
            readFileSync(join(root, 'base', 'real', 'file.txt'), 'utf8'),
        ).toBe('x');
    });
});

describe('what the model is told about files', () => {
    const tool = new FileWriteTool({
        basePath: '/srv/secret-place',
        allowedExtensions: ['.md', '.txt'],
    });

    async function writeWithAgent(args: Record<string, unknown>) {
        const { client, requests } = scriptedClient([
            toolCallResponse([{ name: 'FileWrite', args }]),
            textResponse('done'),
        ]);
        await new Agent({ name: 'A', goal: 'g' }, client, [tool]).performTask(
            't',
        );
        return {
            definition: requests[0].tools[0],
            output: JSON.parse(requests[1].input[0].output),
        };
    }

    it('lists the allowed file types in the description', async () => {
        const { definition } = await writeWithAgent({});

        expect(definition.description).toEndWith(
            'Allowed file types: .md, .txt',
        );
        expect(tool.description).toBe(definition.description);
        expect(new FileWriteTool().description).toContain('.json');
    });

    it.each([
        [
            { filename: 'run.sh', content: 'x' },
            'run.sh has a file type that is not allowed. Allowed file types: .md, .txt',
        ],
        [
            { filename: 'notes/README', content: 'x' },
            'notes/README has no file type. Allowed file types: .md, .txt',
        ],
        [
            { filename: '../a.md', content: 'x' },
            '../a.md is not inside the base directory. Use a relative path without ".."',
        ],
        [
            { filename: '/etc/a.md', content: 'x' },
            '/etc/a.md is not inside the base directory. Use a relative path without ".."',
        ],
        [{ filename: ' ', content: 'x' }, 'The filename is missing'],
        [
            { filename: 'a.md' },
            'The content is missing. Use an empty string to clear the file',
        ],
    ])('says why %j is rejected', async (args, reason) => {
        const { output } = await writeWithAgent(args);

        expect(output.error).toBe(
            `Invalid arguments for tool FileWrite: ${reason}`,
        );
        expect(tool.validateInput(args)).toBe(false);
    });

    it('does not reveal where the base directory is', async () => {
        const { definition, output } = await writeWithAgent({
            filename: '../a.md',
            content: 'x',
        });

        expect(JSON.stringify([definition, output])).not.toContain('secret');
    });

    it('has nothing to say about valid arguments', () => {
        const args = { filename: 'notes/a.md', content: '' };

        expect(tool.explainInvalidInput(args)).toBeUndefined();
        expect(tool.validateInput(args)).toBe(true);
    });
});
