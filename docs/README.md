# TinyCrew Documentation

Welcome to the TinyCrew documentation. TinyCrew is a TypeScript framework for building multi-agent AI systems using OpenAI's API.

## Quick Links

| Guide | Description |
|-------|-------------|
| [Overview](./overview.md) | Introduction, architecture, and key features |
| [Getting Started](./getting-started.md) | Installation, configuration, and first steps |
| [Memory System](./memory-system.md) | Knowledge sharing between agents |
| [Multi-Model Routing](./multi-model-routing.md) | Cost optimization with model routing |
| [Conversation History](./conversation-history.md) | Multi-turn conversations and summarization |
| [Response Streaming](./streaming.md) | Real-time response streaming |
| [Cancellation and Token Usage](./running-tasks.md) | Stopping tasks, time limits for tools, and counting tokens |
| [Agent Messaging](./agent-messaging.md) | Agent-to-agent communication |
| [Structured Output](./structured-output.md) | Type-safe JSON responses with Zod schemas |
| [Memory Tools](./memory-tools.md) | Design for agent-managed memory (not implemented) |
| [Custom Tools](./custom-tools.md) | Creating your own tools |
| [Advanced Patterns](./advanced-patterns.md) | Persona agents, behavioral modeling, structured protocols |
| [Testing Guide](./testing.md) | Mock clients and testing patterns |
| [Use Cases](./use-cases.md) | Practical implementation scenarios |

## Core Concepts

### Agents

Specialized AI assistants with distinct goals, capabilities, and tools. Each agent focuses on specific tasks like research, analysis, or writing.

```typescript
const agent = new Agent({
    name: 'Researcher',
    goal: 'Find and analyze information',
    capabilities: ['research', 'analysis']
}, openai);
```

### Crews

Coordinators that orchestrate multiple agents to achieve a common goal. The crew assigns tasks to appropriate agents and synthesizes results.

```typescript
const crew = new Crew({
    goal: 'Produce a comprehensive market report'
}, openai);

crew.addAgent(researcher);
crew.addAgent(analyst);
crew.addAgent(writer);
```

### Memory

Shared knowledge store that enables agents to build on each other's work. Supports both in-memory and persistent storage.

### Tools

Extensions that allow agents to interact with external services, files, and APIs.

## Agent API Reference

### Methods

| Method | Description |
|--------|-------------|
| `chat(message, context?, options?)` | Send a message and get a response with auto-history |
| `chatStream(message, context?, onChunk?, options?)` | Stream a response with auto-history |
| `performTask(description, context?, history?, options?)` | Execute a task |
| `performStructuredTask(description, schema, context?, history?, options?)` | Execute a task and get [typed data](./structured-output.md) |
| `performTaskStream(description, context?, history?, options?)` | Stream a task response |
| `getTask(taskId)`, `getTasks()` | Get the records of the latest tasks |
| `reflect(taskId, options?)` | Let the agent review how it did a completed task |
| `getHistory()` | Get conversation history |
| `clearHistory()` | Clear conversation history |
| `summarizeHistory(keepRecentCount?, options?)` | Summarize old messages to reduce context |
| `getConversationSummary()` | Get the current conversation summary |
| `estimateHistoryTokens()` | Estimate token count of history |
| `getUsage()` | Get the [tokens used](./running-tasks.md#token-usage) so far |
| `connectToMessageBus(bus)` | Connect to message bus |
| `sendMessage(to, content, options?)` | Send message to another agent |
| `onMessage(handler)` | Register message handler |

Except for `sendMessage()`, `options` can have a `signal` that [cancels the work](./running-tasks.md), and an `onUsage` function that gets the tokens used by each request.

### Events

| Event | Description |
|-------|-------------|
| `TASK_STARTED` | Task execution started |
| `TASK_COMPLETED` | Task completed successfully |
| `TASK_FAILED` | Task failed with error |
| `TOOL_USED` | A tool was invoked |
| `MESSAGE_ADDED` | Message added to history |
| `HISTORY_CLEARED` | History was cleared |
| `HISTORY_TRIMMED` | History was trimmed |
| `HISTORY_SUMMARIZED` | History was summarized |
| `STREAM_CHUNK` | Streaming chunk received |
| `STREAM_END` | Streaming completed |
| `MESSAGE_SENT` | Agent message sent |
| `MESSAGE_RECEIVED` | Agent message received |

### Configuration

```typescript
interface AgentConfig {
    name: string;                    // Agent name
    goal: string;                    // Agent's purpose
    model?: string;                  // LLM model (default: the crew's, DEFAULT_MODEL, or gpt-6-luna)
    temperature?: number;            // Response randomness, not supported by every model
    maxTokens?: number;              // Max response tokens, including reasoning
    reasoningEffort?: ReasoningEffort; // 'none' to 'xhigh', depends on the model
    maxHistoryMessages?: number;     // History limit (default: 50)
    autoManageHistory?: boolean;     // Auto-manage in chat() (default: true)
    enableSummarization?: boolean;   // Enable auto-summarization (default: false)
    summarizationThreshold?: number; // Token threshold for summarization (default: 3000)
    summarizationModel?: string;     // Model for summarization tasks
    systemPrompt?: string;           // Custom system prompt
    capabilities?: string[];         // Agent capabilities
    maxToolRounds?: number;          // Tool call rounds before a final answer (default: 10)
    maxToolOutputChars?: number;     // Longer tool outputs are cut (default: 100000)
    toolTimeoutMs?: number;          // Time limit for each tool call (default: none)
    maxTaskRecords?: number;         // Tasks that getTasks() remembers (default: 1000)
    preferredModel?: string;         // Override model for this agent
    responseSchema?: {               // Structured output with Zod schema
        schema: ZodType;             // Every answer has to match it
        name: string;                // Schema name for the API
    };
}
```

[Choosing a Model](./getting-started.md#choosing-a-model) lists which models support `temperature` and `reasoningEffort`.

## Crew API Reference

### Methods

| Method | Description |
|--------|-------------|
| `addAgent(agent)` | Add an agent to the crew |
| `addTask(description)` | Add a task to the queue |
| `assignTask(description, options?)` | Run one task now and return its result; rejects if it fails |
| `executeAllTasks(options?)` | Execute all tasks sequentially and return their outcomes |
| `executeTasksInParallel(options?)` | Execute tasks in parallel and return their outcomes |
| `achieveCrewGoal(options?)` | Generate final summary |
| `provideFinalResponse(prompt?, options?)` | Generate custom final response |
| `getUsage()` | Get the [tokens used](./running-tasks.md#token-usage) so far |

`options` can have a `signal` that [cancels the work](./running-tasks.md#crews), and an `onUsage` function that gets the tokens used by each request.

### How a Task Finds Its Agent

The crew compares the words of a task with each agent's capabilities, tools and goal. Whole words count, in different forms: "Write a poem" matches the capability `writing`. If one agent is clearly ahead, it gets the task. Otherwise a model chooses.

### Task Outcomes

A failing task does not stop the others. Both `execute…` methods return one outcome per task, in the order the tasks were added:

```typescript
import { TaskStatus } from 'tiny-crew';

for (const outcome of await crew.executeAllTasks()) {
    if (outcome.status === TaskStatus.COMPLETED) {
        console.log(`${outcome.agent}: ${outcome.result}`);
        console.log(`Tokens used: ${outcome.usage.totalTokens}`);
    } else {
        console.error(`${outcome.task} failed:`, outcome.error);
    }
}
```

A task also fails when:
- **The model refuses to answer.** The error is a `RefusalError`, with the model's explanation in `refusal`.
- **The answer is cut short and useless**, because it has no text or should have matched a `responseSchema`. This usually means that `maxTokens` is too low.
- **The answer does not match the agent's `responseSchema`.** The error is a [`StructuredOutputError`](./structured-output.md#answers-that-do-not-match).

Other answers that are cut short are returned, and a warning is logged. The same rules apply to `achieveCrewGoal()` and `provideFinalResponse()`, which reject instead.

### Events

| Event | Description |
|-------|-------------|
| `TASK_ASSIGNED` | Task assigned to an agent |
| `MEMORY_UPDATED` | Shared memory updated |
| `GOAL_ACHIEVED` | Crew goal achieved |
| `GOAL_FAILED` | Crew goal summary could not be generated |

To follow single tasks, listen to the agents' `TASK_COMPLETED` and `TASK_FAILED` events.

## Examples

### Simple Conversation

```typescript
const agent = new Agent({
    name: 'Assistant',
    goal: 'Help users with their questions'
}, new OpenAI());

const response = await agent.chat('Hello, how are you?');
const followUp = await agent.chat('What can you help me with?');
```

### Multi-Agent Collaboration

```typescript
const crew = new Crew({ goal: 'Research and report on AI trends' }, openai);

crew.addAgent(new Agent({ name: 'Researcher', goal: 'Find information' }, openai));
crew.addAgent(new Agent({ name: 'Writer', goal: 'Create reports' }, openai));

crew.addTask('Research recent AI developments');
crew.addTask('Write a summary report');

await crew.executeAllTasks();
const report = await crew.achieveCrewGoal();
```

### Agent Messaging

```typescript
const bus = new MessageBus();
const coordinator = new Agent({ name: 'Coordinator', goal: 'Manage workflow' }, client);
const worker = new Agent({ name: 'Worker', goal: 'Execute tasks' }, client);

coordinator.connectToMessageBus(bus);
worker.connectToMessageBus(bus);

worker.onMessage(async (ctx) => {
    const result = await worker.chat(ctx.message.content);
    ctx.reply(result);
});

const response = await coordinator.sendMessageAndWait('Worker', 'Analyze this data');
```

## Testing

Run tests with Bun:

```bash
bun test
```

Tests that call the real API cost money, so they only run on request:

```bash
RUN_LIVE_TESTS=1 bun test tests/structured-output.test.ts
```

Test files:
- `tests/agent-conversation.test.ts` - Conversation history tests
- `tests/agent-streaming.test.ts` - Streaming tests
- `tests/agent-messaging.test.ts` - Messaging tests
- `tests/agent-summarization.test.ts` - Summarization tests
- `tests/conversation-summary.test.ts` - Summaries while messages keep arriving
- `tests/agent-tools.test.ts` - Tool rounds, strict schemas, failures, and model choice
- `tests/failed-answers.test.ts` - Refusals and answers that were cut short
- `tests/api-retries.test.ts` - Retries of failed API requests
- `tests/message-bus.test.ts` - Request/reply and handler delivery
- `tests/crew.test.ts` - Task outcomes, memory, and what agents get to see
- `tests/agent-selection.test.ts` - Matching tasks with agents
- `tests/model-router.test.ts` - Model routing tests
- `tests/rate-limiter.test.ts` - Rate limiter tests
- `tests/structured-output.test.ts` - Structured output with Zod schemas
- `tests/orchestration.test.ts` - Multi-agent orchestration patterns
- `tests/memory.test.ts` - Memory system tests
- `tests/memory-concurrency.test.ts` - Overlapping memory reads and writes
- `tests/fileWriteTool.test.ts` - File write tool tests
- `tests/webscrapper.test.ts` - Web scraper tool tests
- `tests/webscrape-safety.test.ts` - Web scraper redirects, limits, and private networks
- `tests/webscrape-encoding.test.ts` - Web scraper character encodings
- `tests/text-prompt-tool.test.ts` - Prompt tool templates and model choice
- `tests/logger.test.ts` - Logger tests
- `tests/package-entry.test.ts` - Package exports
- `tests/mock-openai.test.ts` - Mock client tests

### Mock Client Utility

For testing without API calls, use the mock OpenAI client:

```typescript
import { createMockOpenAIClient } from './tests/utils/mock-openai';

const { client, stats } = createMockOpenAIClient({
    responses: ['Hello!', 'How can I help?']
});

const agent = new Agent({ name: 'Test', goal: 'Test' }, client);
await agent.chat('Hi'); // Returns 'Hello!'

expect(stats.totalCalls).toBe(1);
```

## Contributing

1. Create a feature branch
2. Make changes with tests
3. Run `bun run format`, `bun run lint`, `bun run typecheck`, and `bun test`
4. Submit a pull request. GitHub Actions runs the same checks on it

## License

[MIT License](../LICENSE)
