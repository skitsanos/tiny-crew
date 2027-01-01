/**
 * The package must be importable the way the README documents it
 */

import { describe, expect, it } from 'bun:test';
import { cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = `${import.meta.dir}/..`;

const BUN_INIT_OPTIONS = {
    lib: ['ESNext'],
    target: 'ESNext',
    module: 'Preserve',
    moduleDetection: 'force',
    jsx: 'react-jsx',
    allowJs: true,
    types: ['bun'],
    moduleResolution: 'bundler',
    allowImportingTsExtensions: true,
    verbatimModuleSyntax: true,
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    noFallthroughCasesInSwitch: true,
    noUncheckedIndexedAccess: true,
    noImplicitOverride: true,
    noUnusedLocals: false,
    noUnusedParameters: false,
    noPropertyAccessFromIndexSignature: false,
};

async function evaluate(code: string): Promise<string> {
    const { OPENAI_API_KEY: _omitted, ...env } = process.env;
    const proc = Bun.spawn([process.execPath, '--no-env-file', '-e', code], {
        cwd: root,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
    });
    const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
    ]);
    return (stdout + stderr).trim();
}

describe('package entry', () => {
    it('exports the public API without side effects', async () => {
        const output = await evaluate(
            `const m = await import('tiny-crew');
             console.log(['Agent', 'Crew', 'ModelRouter', 'MessageBus', 'MemoryStore', 'JSONFileBackend', 'MemoryEvent', 'AgentEvent', 'FileWriteTool', 'WebScrapeTool', 'Logger', 'withRateLimit'].filter((name) => !(name in m)).join() || 'complete');`,
        );
        expect(output).toBe('complete');
    });

    it.each([
        'tiny-crew/Memory',
        'tiny-crew/Tools/DatabaseQueryTool',
        'tiny-crew/Tools/FileWriteTool',
        'tiny-crew/Tools/WebScrapeTool',
        'tiny-crew/Tools/TextPromptTool',
        'tiny-crew/utils/types',
        'tiny-crew/utils/logger',
        'tiny-crew/utils/rateLimiter',
    ])('resolves the documented subpath %s', async (specifier) => {
        const output = await evaluate(
            `await import('${specifier}'); console.log('ok');`,
        );
        expect(output).toBe('ok');
    });

    it('uses no tsconfig-only aliases, which break type checking for consumers', async () => {
        const offenders: string[] = [];
        for await (const file of new Bun.Glob('src/**/*.ts').scan(root)) {
            const source = await Bun.file(`${root}/${file}`).text();
            if (source.includes('@tinycrew/')) offenders.push(file);
        }
        expect(offenders).toEqual([]);
    });

    // The package ships TypeScript source, so it is checked with the compiler
    // options of whoever installs it
    it('type checks in a new project without the optional packages', async () => {
        const project = await mkdtemp(path.join(tmpdir(), 'tiny-crew-'));
        try {
            const modules = path.join(project, 'node_modules');
            await mkdir(path.join(modules, '@types'), { recursive: true });
            await cp(`${root}/src`, `${modules}/tiny-crew/src`, {
                recursive: true,
            });
            await cp(
                `${root}/package.json`,
                `${modules}/tiny-crew/package.json`,
            );
            for (const name of ['openai', 'zod', 'dayjs', 'dedent']) {
                await symlink(
                    path.resolve(root, 'node_modules', name),
                    path.join(modules, name),
                );
            }
            await symlink(
                path.resolve(root, 'node_modules/@types/bun'),
                path.join(modules, '@types/bun'),
            );
            await Bun.write(
                `${project}/index.ts`,
                `import { Agent, WebScrapeTool } from 'tiny-crew';
                 console.log(Agent, WebScrapeTool);`,
            );
            // What `bun init` generates
            await Bun.write(
                `${project}/tsconfig.json`,
                JSON.stringify({
                    compilerOptions: BUN_INIT_OPTIONS,
                }),
            );

            const check = Bun.spawnSync(
                [process.execPath, 'check', '--no-script', '--pretty', 'false'],
                { cwd: project, stdout: 'pipe', stderr: 'pipe' },
            );
            expect(check.stdout.toString()).toBe('');
            expect(check.exitCode).toBe(0);
        } finally {
            await rm(project, { recursive: true, force: true });
        }
    });
});
