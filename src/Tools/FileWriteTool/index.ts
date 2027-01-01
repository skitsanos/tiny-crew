import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, extname, relative, resolve, sep } from 'node:path';

import Logger from '../../utils/logger';
import type {
    Tool,
    ToolContext,
    ToolResultMetadata,
    ToolSchema,
} from '../../utils/types';

interface FileWriteArgs {
    filename: string;
    content: string;
    overwrite?: boolean;
}

const invalidRequest = (filename: string, reason?: string) =>
    new Error(
        `Invalid file path or content: ${filename}${reason ? ` (${reason})` : ''}`,
    );

/** Whether there is something at this path, without following links */
async function pathExists(path: string): Promise<boolean> {
    return lstat(path).then(
        () => true,
        () => false,
    );
}

/**
 * Enhanced FileWriteTool with safety features and validation
 */
export class FileWriteTool implements Tool {
    public readonly name = 'FileWrite';
    public readonly description: string =
        'Write content to a file on the local filesystem with path validation';
    private readonly basePath: string;
    private readonly logger: Logger;
    private readonly allowedExtensions: string[];

    constructor(
        options: {
            basePath?: string;
            allowedExtensions?: string[];
            logger?: Logger;
        } = {},
    ) {
        this.basePath = resolve(options.basePath || process.cwd());
        this.allowedExtensions = options.allowedExtensions || [
            '.txt',
            '.md',
            '.json',
            '.js',
            '.ts',
            '.py',
            '.html',
            '.css',
        ];
        this.description += `. ${this.describeAllowedExtensions()}`;
        this.schema.description = this.description;
        this.logger = options.logger || new Logger('FileWriteTool');
    }

    public readonly schema: ToolSchema = {
        name: this.name,
        description: this.description,
        parameters: {
            type: 'object',
            properties: {
                filename: {
                    type: 'string',
                    description:
                        'The name of the file to write to, including path if necessary',
                },
                content: {
                    type: 'string',
                    description: 'The content to write to the file',
                },
                overwrite: {
                    type: 'boolean',
                    description: 'Whether to overwrite the file if it exists',
                    default: true,
                },
            },
            required: ['filename', 'content', 'overwrite'],
        },
    };

    private describeAllowedExtensions(): string {
        return `Allowed file types: ${this.allowedExtensions.join(', ') || 'none'}`;
    }

    /**
     * Why a file may not be written, or undefined if it may. The model is told,
     * so this does not reveal where the base path is.
     */
    private explainInvalidPath(filePath: string): string | undefined {
        const absolutePath = resolve(this.basePath, filePath);

        // Ensure the resolved path stays within the configured base path
        const relativePath = relative(this.basePath, absolutePath);
        const normalizedRelative = relativePath.replace(/\\/g, '/');
        const escapesBase =
            normalizedRelative.length === 0 ||
            normalizedRelative === '.' ||
            normalizedRelative.startsWith('..') ||
            normalizedRelative.split('/').some((segment) => segment === '..');

        if (escapesBase) {
            return `${filePath} is not inside the base directory. Use a relative path without ".."`;
        }

        // Check file extension is allowed
        const ext = extname(absolutePath).toLowerCase();
        if (!this.allowedExtensions.includes(ext)) {
            const problem = ext
                ? 'has a file type that is not allowed'
                : 'has no file type';
            return `${filePath} ${problem}. ${this.describeAllowedExtensions()}`;
        }

        return undefined;
    }

    /**
     * Whether a path is still inside the base path once symbolic links are
     * followed. Parts of the path that do not exist yet cannot be links.
     */
    private async staysInsideBase(absolutePath: string): Promise<boolean> {
        await mkdir(this.basePath, { recursive: true });
        const realBase = await realpath(this.basePath);

        let existing = absolutePath;
        while (!(await pathExists(existing))) existing = dirname(existing);

        try {
            const target = await realpath(existing);
            return target === realBase || target.startsWith(realBase + sep);
        } catch {
            // A link whose target is missing; writing would create the target
            return false;
        }
    }

    /**
     * Says why validateInput() rejects arguments
     */
    public explainInvalidInput(
        rawArgs: FileWriteArgs | Record<string, any>,
    ): string | undefined {
        // Check for undefined/null content BEFORE normalizing (normalizeArgs converts them to empty string)
        if (rawArgs && typeof rawArgs === 'object') {
            const candidate = rawArgs as Record<string, unknown>;
            const contentCandidate =
                candidate.content ?? candidate.text ?? candidate.data;

            if (contentCandidate === undefined || contentCandidate === null) {
                return 'The content is missing. Use an empty string to clear the file';
            }
        }

        const { filename } = this.normalizeArgs(rawArgs);
        return filename
            ? this.explainInvalidPath(filename)
            : 'The filename is missing';
    }

    /**
     * Validates all input arguments
     */
    public validateInput(
        rawArgs: FileWriteArgs | Record<string, any>,
    ): boolean {
        const reason = this.explainInvalidInput(rawArgs);
        if (reason) this.logger.warn(reason);
        return !reason;
    }

    /**
     * Returns the capabilities of this tool
     */
    public getCapabilities(): string[] {
        return ['file_writing', 'data_persistence'];
    }

    /**
     * Write content to a file
     */
    public async use(
        rawArgs: FileWriteArgs | Record<string, any>,
        context?: ToolContext,
    ): Promise<string> {
        const args = this.normalizeArgs(rawArgs);
        const { filename, content, overwrite } = args;

        this.logger.debug(`Writing to file: ${filename}, ${this.basePath}`);

        if (!this.validateInput(args)) {
            throw invalidRequest(filename, this.explainInvalidInput(args));
        }

        const absolutePath = resolve(this.basePath, filename);
        if (!(await this.staysInsideBase(absolutePath))) {
            this.logger.warn(
                `Attempt to write outside of base path via a link: ${absolutePath}`,
            );
            throw invalidRequest(
                filename,
                'A link on this path leads outside the base directory',
            );
        }

        // Nobody expects the file any longer after a time-out
        context?.signal.throwIfAborted();

        // Create directory if it doesn't exist
        const directory = dirname(absolutePath);
        await mkdir(directory, { recursive: true });

        // Write file with appropriate flags
        const options = { flag: overwrite ? 'w' : 'wx' };

        try {
            await writeFile(absolutePath, content, options);
            this.logger.info(`Content successfully written to ${filename}`);
            return `Content successfully written to ${filename}`;
        } catch (error) {
            if (
                !overwrite &&
                (error as NodeJS.ErrnoException).code === 'EEXIST'
            ) {
                this.logger.warn(
                    `File ${filename} already exists and overwrite is set to false`,
                );
                throw new Error(
                    `File ${filename} already exists and overwrite is set to false`,
                    { cause: error },
                );
            }
            this.logger.error(`Error writing to file: ${error}`);
            throw error;
        }
    }

    public annotateResult(): ToolResultMetadata {
        return { success: true };
    }

    private isNonEmptyString(value: unknown): value is string {
        return typeof value === 'string' && value.trim().length > 0;
    }

    private normalizeArgs(
        raw: FileWriteArgs | Record<string, any>,
    ): FileWriteArgs {
        if (!raw || typeof raw !== 'object') {
            return { filename: '', content: '', overwrite: true };
        }

        const candidate = raw as Record<string, unknown>;
        const filenameCandidate =
            candidate.filename ??
            candidate.fileName ??
            candidate.path ??
            candidate.filepath ??
            candidate.file_path;
        const overwriteCandidate =
            candidate.overwrite ?? candidate.force ?? candidate.replace;

        return {
            filename: this.isNonEmptyString(filenameCandidate)
                ? filenameCandidate.trim()
                : '',
            content: this.normalizeContent(
                candidate.content ?? candidate.text ?? candidate.data,
            ),
            overwrite:
                overwriteCandidate === undefined
                    ? true
                    : Boolean(overwriteCandidate),
        };
    }

    /** Coerce arbitrary content into a string (JSON-encoding objects) */
    private normalizeContent(candidate: unknown): string {
        // Keep string content as-is (including empty strings)
        if (typeof candidate === 'string') {
            return candidate;
        }
        if (candidate === undefined || candidate === null) {
            return '';
        }
        try {
            return JSON.stringify(candidate, null, 2);
        } catch {
            return String(candidate);
        }
    }
}

export default FileWriteTool;
