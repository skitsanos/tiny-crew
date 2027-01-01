/**
 * Logger output tests. The logger writes straight to the process streams, so
 * each case runs in a child process and inspects what was really printed.
 */

import { describe, expect, it } from 'bun:test';

async function run(
    code: string,
    env: Record<string, string> = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const proc = Bun.spawn(
        [
            process.execPath,
            '-e',
            `import { Logger } from '@tinycrew/utils/logger'; ${code}`,
        ],
        {
            cwd: `${import.meta.dir}/..`,
            env: {
                ...process.env,
                LOG_LEVEL: 'INFO',
                LOG_COLORIZE: 'false',
                ...env,
            },
            stdout: 'pipe',
            stderr: 'pipe',
        },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
    ]);
    return { stdout, stderr, exitCode };
}

describe('Logger', () => {
    it('accepts level names in any case', async () => {
        const { stdout } = await run(`new Logger('t').debug('visible');`, {
            LOG_LEVEL: 'debug',
        });
        expect(stdout).toContain('visible');
    });

    it('prints error details in text mode', async () => {
        const { stdout } = await run(
            `new Logger('t').error('Request failed:', new Error('socket closed'));`,
        );
        expect(stdout).toContain('socket closed');
    });

    it('includes errors in JSON mode', async () => {
        const { stdout } = await run(
            `new Logger('t').error('Request failed:', new Error('socket closed'));`,
            { LOG_OUTPUT_FORMAT: 'json' },
        );
        expect(JSON.parse(stdout).error.message).toBe('socket closed');
    });

    it('prints structured fields in text mode', async () => {
        const { stdout } = await run(
            `new Logger('t').info('Stored:', { key: 'task_1' });`,
        );
        expect(stdout).toContain('task_1');
    });

    it('survives values that cannot be serialized', async () => {
        const { stdout, exitCode } = await run(
            `const loop = { n: 1n }; loop.self = loop;
             new Logger('t').warn('odd value', { loop });
             await Bun.sleep(10);
             console.log('still alive');`,
        );
        expect(stdout).toContain('odd value');
        expect(stdout).toContain('still alive');
        expect(exitCode).toBe(0);
    });

    it('does not lose the last message when the process exits', async () => {
        const { stdout } = await run(
            `const log = new Logger('t');
             for (let i = 0; i < 50; i++) log.info('line ' + i);
             log.fatal('final words'); process.exit(1);`,
        );
        expect(stdout).toContain('final words');
        expect(stdout.trim().split('\n')).toHaveLength(51);
    });
});
