# Creating Custom Tools

Tools allow agents to interact with external services, perform computations, and take actions in the real world. This guide covers creating custom tools and extending TinyCrew's capabilities.

## Tool Interface

All tools implement the `Tool` interface:

```typescript
interface Tool {
    name: string;
    description: string;
    schema: ToolSchema;
    use(args: any, context?: ToolContext): Promise<any>;

    // Optional
    validateInput?(args: any): boolean | Promise<boolean>;
    explainInvalidInput?(args: any): string | undefined | Promise<string | undefined>;
    getCapabilities?(): string[];
    parallel?: boolean;
}
```

An agent may call tools several times in a row before it answers. `maxToolRounds` in its configuration limits this (default: 10).

Outputs longer than `maxToolOutputChars` (default: 100,000 characters) are cut before they go to the model, and the model is told so. If your tool can return a lot, let the model ask for a part of it.

## Basic Tool Example

```typescript
import type { Tool, ToolSchema } from 'tiny-crew/utils/types';
import Logger from 'tiny-crew/utils/logger';

export class WeatherTool implements Tool {
    public readonly name = 'WeatherTool';
    public readonly description = 'Get current weather for a location';
    private readonly logger: Logger;
    private readonly apiKey: string;

    constructor(apiKey: string) {
        this.logger = new Logger('WeatherTool');
        this.apiKey = apiKey;
    }

    public readonly schema: ToolSchema = {
        name: this.name,
        description: this.description,
        parameters: {
            type: 'object',
            properties: {
                location: {
                    type: 'string',
                    description: 'City name or coordinates'
                },
                units: {
                    type: 'string',
                    description: 'Temperature units',
                    enum: ['celsius', 'fahrenheit'],
                    default: 'celsius'
                }
            },
            required: ['location', 'units']
        }
    };

    public validateInput(args: any): boolean {
        if (!args.location || typeof args.location !== 'string') {
            return false;
        }
        if (!['celsius', 'fahrenheit'].includes(args.units)) {
            return false;
        }
        return true;
    }

    public async use(args: { location: string; units: string }): Promise<any> {
        this.logger.info(`Getting weather for ${args.location}`);

        // Call weather API
        const query = new URLSearchParams(args);
        const response = await fetch(
            `https://api.weather.com/v1/current?${query}`,
            { headers: { 'Authorization': `Bearer ${this.apiKey}` } }
        );

        const data = await response.json();
        return {
            location: args.location,
            temperature: data.temperature,
            conditions: data.conditions,
            units: args.units
        };
    }

    public getCapabilities(): string[] {
        return ['weather', 'forecast', 'climate'];
    }
}
```

## Parallel Calls

A model can ask for several tool calls at once. They run one after another, in the order it gave, unless the tools have `parallel` set to `true`:

```typescript
export class WeatherTool implements Tool {
    public readonly parallel = true;
    // ...
}
```

Set it for tools that only read, or whose calls do not get in each other's way. `WebScrapeTool` and `TextPromptTool` have it set, `FileWriteTool` does not. A tool without it never runs at the same time as another: it waits for the calls before it, and the ones after it wait for it.

## Cancellation

Agents pass a `context` with a `signal` to `use()`. It aborts when the [task is cancelled or the tool takes too long](./running-tasks.md). The agent stops waiting at that moment, but your code keeps running unless it uses the signal. Most APIs accept one:

```typescript
public async use(args: { url: string }, context?: ToolContext): Promise<any> {
    const response = await fetch(args.url, { signal: context?.signal });
    const data = await response.json();

    // Before anything that cannot be undone
    context?.signal.throwIfAborted();
    return this.save(data);
}
```

There is no context when you call a tool yourself without one.

## Token Usage

If your tool calls a model, report the tokens, so that they are part of the [agent's usage](./running-tasks.md#token-usage):

```typescript
import { usageOf } from 'tiny-crew';

const response = await openai.responses.create({ model, input });
context?.reportUsage?.(model, usageOf(response));
```

## Tool Schema Requirements

When every parameter is required, TinyCrew turns on OpenAI's strict mode, which guarantees that the arguments match your schema:

```typescript
// Strict mode: every parameter is required
parameters: {
    type: 'object',
    properties: {
        url: { type: 'string', description: 'URL to process' },
        // Nullable instead of optional
        format: { type: ['string', 'null'], description: 'Output format, or null for JSON' }
    },
    required: ['url', 'format']
}

// No strict mode: 'format' is optional
parameters: {
    type: 'object',
    properties: {
        url: { type: 'string', description: 'URL to process' },
        format: { type: 'string', description: 'Output format' }
    },
    required: ['url']
}
```

Both work. Without strict mode the model usually follows the schema but may not, so check the arguments in `validateInput`.

## Registering Tools with Agents

```typescript
import { Agent } from 'tiny-crew';
import { WeatherTool } from './tools/WeatherTool';
import { FileWriteTool } from 'tiny-crew/Tools/FileWriteTool';

const weatherTool = new WeatherTool(process.env.WEATHER_API_KEY);
const fileWriteTool = new FileWriteTool({ basePath: './data' });

const agent = new Agent({
    name: 'WeatherReporter',
    goal: 'Report weather conditions and save reports',
    capabilities: ['weather', 'file_management']
}, openai, [weatherTool, fileWriteTool]);
```

## Built-in Tools

TinyCrew includes several built-in tools:

### FileWriteTool

Securely write files to disk:

```typescript
import { FileWriteTool } from 'tiny-crew/Tools/FileWriteTool';

const fileWriter = new FileWriteTool({
    basePath: './data',
    allowedExtensions: ['.txt', '.md', '.json', '.py']
});
```

Files outside `basePath` are refused, including those reached through a symbolic link. The model is told which file types are allowed, and why a file is refused.

### WebScrapeTool

Scrape web pages with security controls:

```typescript
import { WebScrapeTool } from 'tiny-crew/Tools/WebScrapeTool';

const scraper = new WebScrapeTool({
    allowedDomains: ['example.com', 'api.example.com'],
    blockedDomains: ['malicious.com'],
    defaultTimeout: 30000,            // Default: 10 seconds
    maxResponseSize: 1024 * 1024      // Default: 5MB
});
```

Subdomains are included. The model is told which domains are allowed, and why a URL is rejected.

Pages are decoded with the character encoding they declare, or as UTF-8.

Addresses on this machine and its private networks are blocked, also when a page redirects to them. Set `allowPrivateNetworks: true` to scrape internal sites, but only if you control the URLs.

> **Note:** The host name is looked up once for this check and again for the request. Someone who controls the DNS server can change the answer in between, so restrict outgoing traffic on the network as well if agents handle untrusted URLs.

### TextPromptTool

Create custom LLM-powered tools:

```typescript
import { TextPromptTool } from 'tiny-crew/Tools/TextPromptTool';

const translator = new TextPromptTool({
    name: 'Translator',
    description: 'Translate text between languages',
    model: 'gpt-6-luna',
    promptTemplate: 'Translate the following text from {source_lang|English} to {target_lang}:\n\n{text}'
}, openai);

await translator.use({ text: 'Good morning', target_lang: 'Greek' });
```

`{text}` is the input. Every other placeholder becomes an option the agent can set, with an optional default after `|`.

### DatabaseQueryTool

Let an agent query your database. Any object with a `query` method will do:

```typescript
import { Database } from 'bun:sqlite';
import { DatabaseQueryTool } from 'tiny-crew/Tools/DatabaseQueryTool';

const shop = new Database('shop.sqlite', { readonly: true });

const queryShop = new DatabaseQueryTool(
    { query: async (sql) => shop.query(sql).all() },
    { description: 'Query the shop database (SQLite). Tables: products(name, price), orders(id, product, date)' }
);
```

Describe the tables and the kind of database, because the model knows nothing else about it. If a query fails, the model sees the error and can correct the query.

> **Warning:** The model writes the queries. Use a connection that can only read, and only the data that the agent's users may see.

## Tool Security Best Practices

### 1. Input Validation

Always validate inputs before processing:

```typescript
public validateInput(args: any): boolean {
    // Check required fields
    if (!args.filename || typeof args.filename !== 'string') {
        return false;
    }

    // Sanitize paths to prevent directory traversal
    if (args.filename.includes('..') || args.filename.startsWith('/')) {
        this.logger.warn('Path traversal attempt blocked');
        return false;
    }

    // Validate allowed extensions
    const ext = path.extname(args.filename);
    if (!this.allowedExtensions.includes(ext)) {
        return false;
    }

    return true;
}
```

The model is only told that its arguments are invalid. Add `explainInvalidInput` to tell it why, so that it can correct its call:

```typescript
public explainInvalidInput(args: any): string | undefined {
    const ext = path.extname(args.filename ?? '');
    if (!this.allowedExtensions.includes(ext)) {
        return `Use one of these extensions: ${this.allowedExtensions.join(', ')}`;
    }
}
```

### 2. Path Sanitization

Prevent directory traversal attacks:

```typescript
import path from 'path';

private sanitizePath(filename: string): string {
    // Resolve to absolute path within base directory
    const resolved = path.resolve(this.basePath, filename);

    // Ensure path is within base directory. Comparing with startsWith() would
    // also accept a sibling such as /data-old for /data
    const relative = path.relative(this.basePath, resolved);
    if (relative.split(path.sep)[0] === '..' || path.isAbsolute(relative)) {
        throw new Error('Path escapes base directory');
    }

    return resolved;
}
```

### 3. Rate Limiting

Protect external API calls:

```typescript
import { RateLimiter } from 'tiny-crew/utils/rateLimiter';

const limiter = new RateLimiter({
    requestsPerMinute: 60,
    tokensPerMinute: 100000
});

public async use(args: any): Promise<any> {
    return limiter.execute(async () => {
        // API call here
    });
}
```

## Reacting to Crew Activity

To add analytics, logging, or notifications, listen to events instead of writing a tool:

```typescript
import { AgentEvent, CrewEvent } from 'tiny-crew';

crew.on(CrewEvent.TASK_ASSIGNED, ({ agent, task }) => {
    console.log(`${agent} starts: ${task}`);
});

for (const agent of crew.getAgents()) {
    agent.on(AgentEvent.TOOL_USED, ({ tool, args }) => {
        console.log(`${agent.getName()} used ${tool}`, args);
    });
    agent.on(AgentEvent.TASK_FAILED, ({ task, error }) => {
        console.error(`${task} failed:`, error);
    });
}
```

## Testing Tools

Write comprehensive tests for your tools:

```typescript
import { describe, test, expect } from 'bun:test';
import { WeatherTool } from './WeatherTool';

describe('WeatherTool', () => {
    const tool = new WeatherTool('test-api-key');

    test('validates input correctly', () => {
        expect(tool.validateInput({ location: 'London', units: 'celsius' })).toBe(true);
        expect(tool.validateInput({ location: '', units: 'celsius' })).toBe(false);
        expect(tool.validateInput({ location: 'London', units: 'invalid' })).toBe(false);
    });

    test('returns capabilities', () => {
        const caps = tool.getCapabilities();
        expect(caps).toContain('weather');
    });

    test('schema is valid', () => {
        expect(tool.schema.name).toBe('WeatherTool');
        expect(tool.schema.parameters.required).toContain('location');
        expect(tool.schema.parameters.required).toContain('units');
    });
});
```

## See Also

- [Getting Started](./getting-started.md) - Basic setup and usage
