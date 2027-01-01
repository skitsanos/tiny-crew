import type { Tool, ToolContext, ToolSchema } from '../../utils/types';

/**
 * The database that the tool queries: any object with a `query` method, which
 * runs a query and resolves to its results.
 */
export abstract class Database {
    abstract query(
        query: string,
        options?: { signal?: AbortSignal },
    ): Promise<unknown>;
}

/**
 * Lets a model query a database. The model writes the queries, so connect with
 * a user that may only do what the model may do.
 */
export class DatabaseQueryTool implements Tool {
    public readonly name = 'DatabaseQuery';
    public readonly description: string;
    public readonly schema: ToolSchema;
    private readonly db: Database;

    constructor(
        db: Database,
        options: {
            /** What the model is told, such as which tables there are */
            description?: string;
        } = {},
    ) {
        this.db = db;
        this.description =
            options.description ?? 'Query the database for information';
        this.schema = {
            name: this.name,
            description: this.description,
            parameters: {
                type: 'object',
                properties: {
                    query: {
                        type: 'string',
                        description: 'The SQL query to execute on the database',
                    },
                },
                required: ['query'],
            },
        };
    }

    public explainInvalidInput({
        query,
    }: {
        query?: unknown;
    }): string | undefined {
        return typeof query === 'string' && query.trim().length > 0
            ? undefined
            : 'query must be a string that is not empty';
    }

    public validateInput(args: { query?: unknown }): boolean {
        return !this.explainInvalidInput(args);
    }

    public getCapabilities(): string[] {
        return ['database_query', 'data_retrieval'];
    }

    public async use(
        { query }: { query: string },
        context?: ToolContext,
    ): Promise<unknown> {
        return this.db.query(query, { signal: context?.signal });
    }
}

export default DatabaseQueryTool;
