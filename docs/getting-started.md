# Getting Started

This guide covers installation, configuration, and your first TinyCrew application.

## Prerequisites

- **Bun** (v1.2.x or newer) — TinyCrew is Bun-only and relies on Bun's runtime
- **OpenAI API key** (uses OpenAI Responses API)

## Installation

### Clone the Repository

```bash
git clone https://github.com/skitsanos/tiny-crew.git
cd tiny-crew
```

### Install Dependencies

TinyCrew is Bun-only, so install with Bun:

```bash
bun install
```

## Configuration

### Environment Variables

Create a `.env` file in the root directory:

```bash
OPENAI_API_KEY=your_api_key_here
DEFAULT_MODEL=gpt-6-luna
LOG_LEVEL=INFO
LOG_DUAL_OUTPUT=false
LOG_JSON_STREAM=stdout
```

### Choosing a Model

Agents and crews use the `model` from their configuration, then `DEFAULT_MODEL`. When neither is set, they use `gpt-6-luna`.

| Model | Good for | `reasoningEffort` starts at | `temperature` |
|-------|----------|-----------------------------|---------------|
| `gpt-6-luna` | Focused, high-volume tasks at the lowest price | `none` | Only with `reasoningEffort: 'none'` |
| `gpt-6.1-terra` | Fast visual reasoning and natural writing | `none` | Only with `reasoningEffort: 'none'` |
| `gpt-6.2-sol` | Everyday work that needs more capability | `low` | Not supported |
| `gpt-6.3-astra` | The hardest projects | `low` | Not supported |

See OpenAI's [model overview](https://developers.openai.com/api/docs/models) for current models and prices. To use different models for different steps, see [Multi-Model Routing](./multi-model-routing.md).

GPT-6 models reason before they answer. `reasoningEffort` sets how much:

```typescript
const analyst = new Agent({
    name: 'Analyst',
    goal: 'Find risks in contracts',
    model: 'gpt-6.2-sol',
    reasoningEffort: 'high'
}, openai);
```

- Lower effort is faster and cheaper. Without the option, the model uses its own default.
- `maxTokens` includes the tokens spent on reasoning, so a low limit can cut off the answer.
- A `temperature` or effort that the model does not support makes the request fail with HTTP 400.

> **Moving from `gpt-4o` or `gpt-4o-mini`:** OpenAI [shuts both down](https://developers.openai.com/api/docs/deprecations) on January 14, 2027. Replace them in your code and in `DEFAULT_MODEL` and the `MODEL_*` variables, and remove `temperature` where the new model does not support it.

### Logging Configuration

TinyCrew ships with a flexible logger built on Bun's runtime. By default it prints colorized text logs, but you can mirror structured JSON alongside them for ingestion into log pipelines:

| Variable | Description | Default |
|----------|-------------|---------|
| `LOG_LEVEL` | Log level (DEBUG, INFO, WARN, ERROR, FATAL) | INFO |
| `LOG_DUAL_OUTPUT` | Emit both text and JSON logs | false |
| `LOG_JSON_STREAM` | Where to write JSON logs (stdout, stderr) | stdout |
| `LOG_OUTPUT_FORMAT` | Switch entirely to JSON-only logging | text |
| `LOG_COLORIZE` | Enable/disable ANSI colors | true |

All options can also be overridden programmatically:

```typescript
import { Logger } from 'tiny-crew';

const logger = new Logger('MyApp', {
    level: 'DEBUG',
    colorize: true,
    jsonStream: 'stderr'
});
```

## Basic Example

Here's a minimal example to get you started:

```typescript
import { Agent, Crew } from 'tiny-crew';
import OpenAI from 'openai';

async function main() {
    // Configure OpenAI client
    const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

    // Create a crew with a goal
    const crew = new Crew(
        { goal: 'Research and summarize AI trends' },
        openai
    );

    // Create specialized agents
    const researcher = new Agent({
        name: 'Researcher',
        goal: 'Find and analyze information',
        capabilities: ['research', 'analysis']
    }, openai);

    const writer = new Agent({
        name: 'Writer',
        goal: 'Create clear summaries',
        capabilities: ['writing', 'summarization']
    }, openai);

    // Add agents to crew
    crew.addAgent(researcher);
    crew.addAgent(writer);

    // Add tasks
    crew.addTask('Research recent AI breakthroughs');
    crew.addTask('Summarize findings in 3 bullet points');

    // Execute
    await crew.executeAllTasks();
    const summary = await crew.achieveCrewGoal();

    console.log('Result:', summary);
}

main();
```

## Running Examples

The `examples/` directory contains several ready-to-run examples:

```bash
# Web researcher example
bun run examples/WebResearcher.ts

# Creative writing example
bun run examples/CreativeWriter.ts

# Persistent memory example
bun run examples/PersistentMemory.ts
```

## Working on TinyCrew

The project uses the type checker, linter, and formatter built into Bun, which need Bun v1.5 or newer. Their settings are in `bunfig.toml` and `tsconfig.json`.

| Command | What it does |
|---------|--------------|
| `bun run typecheck` | Type check with `bun check` |
| `bun run lint` | Check lint rules and formatting without changing files |
| `bun run format` | Fix lint problems and format with `bun fmt` |
| `bun test` | Run the tests |

GitHub Actions runs the type check, the lint check, and the tests on every pull request and every push to `main`. It uses the Bun version set in `.github/workflows/ci.yml` and installs from `bun.lock`, so commit the lockfile when you change dependencies.

## Project Structure

```
tiny-crew/
├── src/
│   ├── Agent/           # Agent implementation
│   ├── Crew/            # Crew orchestration
│   ├── Memory/          # Memory system
│   ├── ModelRouter/     # Multi-model routing
│   ├── Tools/           # Built-in tools
│   └── utils/           # Utilities (logger, types, etc.)
├── docs/                # Documentation
├── examples/            # Example applications
├── tests/               # Test suite
└── data/                # Output directory for examples
```

## Next Steps

- [Memory System](./memory-system.md) - Learn about knowledge sharing between agents
- [Multi-Model Routing](./multi-model-routing.md) - Optimize costs with model routing
- [Conversation History](./conversation-history.md) - Manage multi-turn conversations
- [Agent Messaging](./agent-messaging.md) - Enable agent-to-agent communication
- [Streaming](./streaming.md) - Stream responses in real-time
- [Custom Tools](./custom-tools.md) - Create your own tools
