# Multi-Model Routing

TinyCrew supports routing different LLM operations to different models based on their purpose. This enables cost optimization by using cheaper/faster models for routine tasks while reserving more capable models for complex reasoning.

## Overview

Different operations have different requirements:
- **Agent selection** needs to be fast and cheap (runs frequently)
- **Task execution** needs capability (core work)
- **Reflection** can use a cheaper model (self-analysis)

Multi-model routing lets you optimize for both cost and quality.

## Model Purposes

| Purpose | Description | Recommended Model |
|---------|-------------|-------------------|
| `agent_selection` | Selecting which agent handles a task | `gpt-6-luna` |
| `task_execution` | Agent task execution | `gpt-6.2-sol` |
| `tool_synthesis` | Synthesizing tool outputs into responses | `gpt-6.2-sol` |
| `final_response` | Crew's final response generation | `gpt-6.2-sol` |
| `goal_achievement` | Crew goal summary | `gpt-6.2-sol` |
| `reflection` | Agent self-reflection | `gpt-6-luna` |
| `summarization` | Text summarization tasks | `gpt-6-luna` |
| `translation` | Text translation tasks | `gpt-6-luna` |
| `planning` | Task planning | `gpt-6.2-sol` |

[Choosing a Model](./getting-started.md#choosing-a-model) compares the GPT-6 models. Agents and crews send their `temperature` and `reasoningEffort` to every model they are routed to, so only set values that all of those models support. Conversation summaries are the exception: they use the model's defaults.

## Configuration Methods

### 1. Environment Variables (Simplest)

Set environment variables for automatic configuration:

```bash
# .env file
DEFAULT_MODEL=gpt-6.2-sol               # Fallback for all purposes
MODEL_AGENT_SELECTION=gpt-6-luna        # Cheap model for agent selection
MODEL_TASK_EXECUTION=gpt-6.2-sol        # Capable model for task work
MODEL_TOOL_SYNTHESIS=gpt-6.2-sol        # Synthesizing tool outputs
MODEL_FINAL_RESPONSE=gpt-6.2-sol        # Crew final response
MODEL_GOAL_ACHIEVEMENT=gpt-6.2-sol      # Crew goal summary
MODEL_REFLECTION=gpt-6-luna             # Cheap model for reflection
MODEL_SUMMARIZATION=gpt-6-luna          # Summarization tasks
MODEL_TRANSLATION=gpt-6-luna            # Translation tasks
MODEL_PLANNING=gpt-6.2-sol              # Task planning
```

TinyCrew automatically loads these when creating a Crew:

```typescript
// Automatically uses ModelRouter.fromEnv()
const crew = new Crew({ goal: 'Research AI trends' }, openai);
```

### 2. Programmatic Configuration

For more control, create a `ModelRouter` explicitly:

```typescript
import { Crew, ModelRouter } from 'tiny-crew';

const router = new ModelRouter({
    defaultModel: 'gpt-6.2-sol',
    models: {
        agent_selection: 'gpt-6-luna',
        reflection: 'gpt-6-luna',
        task_execution: 'gpt-6.2-sol'
    }
});

const crew = new Crew(
    { goal: 'Research AI trends' },
    openai,
    [],  // chatHistory
    { modelRouter: router }
);
```

### 3. Per-Agent Model Override

Individual agents can specify a `preferredModel` that overrides the router:

```typescript
const cheapAgent = new Agent({
    name: 'Summarizer',
    goal: 'Summarize content quickly',
    preferredModel: 'gpt-6-luna',  // Always uses Luna for task execution
    capabilities: ['summarization']
}, openai);

const powerAgent = new Agent({
    name: 'Analyst',
    goal: 'Deep analysis requiring strong reasoning',
    preferredModel: 'gpt-6.2-sol',  // Uses more capable model
    capabilities: ['analysis', 'reasoning']
}, openai);

crew.addAgent(cheapAgent);
crew.addAgent(powerAgent);
```

> **Note:** `preferredModel` only affects `task_execution` and `tool_synthesis` purposes. Other purposes (like `reflection`) still use the router.

## Model Resolution Priority

When determining which model to use for an operation:

1. **Agent's preferredModel** (for task_execution/tool_synthesis only)
2. **ModelRouter's purpose-specific model** (if configured)
3. **Agent's model**
4. **ModelRouter's defaultModel**: the crew's `model`, then `DEFAULT_MODEL`, unless you pass your own router
5. **Hardcoded fallback**: `gpt-6-luna`

## Default Model Fallback

When no environment variables are set and no explicit configuration is provided, TinyCrew uses `gpt-6-luna` as the hardcoded fallback. This ensures the system works out of the box without configuration.

**Complete fallback chain:**
1. Purpose-specific env var (e.g., `MODEL_TASK_EXECUTION`)
2. The `model` of the agent or crew
3. `DEFAULT_MODEL` env var
4. Hardcoded fallback: `gpt-6-luna`

## Model Name Validation

ModelRouter accepts any non-empty model name as-is — the OpenAI API is the
source of truth for whether a model exists and reports unknown models clearly.
Empty/whitespace names are ignored and fall back to the default.

### Restricting models with an allowlist

To guard against accidental use of unexpected (e.g. expensive) models, pass an
`allowedModels` list. Models outside the list are still used but trigger a
warning:

```typescript
const router = new ModelRouter({
    defaultModel: 'gpt-6-luna',
    allowedModels: ['gpt-6-luna', 'gpt-6.1-terra'],
});
// Console (if a model outside the list is configured):
// [ModelRouter] Model "gpt-6.3-astra" for <purpose> is not in allowed list
```

### Using an Allowlist

For strict validation:

```typescript
const router = new ModelRouter({
    defaultModel: 'gpt-6.2-sol',
    allowedModels: ['gpt-6.2-sol', 'gpt-6-luna', 'gpt-6.1-terra']
});
// Warns if any configured model is not in the allowlist
```

## Cost Optimization Strategy

A typical cost-optimized configuration:

```bash
# Use Luna for routine, deterministic tasks
MODEL_AGENT_SELECTION=gpt-6-luna
MODEL_REFLECTION=gpt-6-luna
MODEL_SUMMARIZATION=gpt-6-luna

# Use capable model for complex reasoning
MODEL_TASK_EXECUTION=gpt-6.2-sol
MODEL_FINAL_RESPONSE=gpt-6.2-sol
MODEL_GOAL_ACHIEVEMENT=gpt-6.2-sol
MODEL_PLANNING=gpt-6.2-sol

# Fallback
DEFAULT_MODEL=gpt-6.2-sol
```

**Expected savings:** at OpenAI's list prices of January 2027, `gpt-6-luna` costs 95% less per token than `gpt-6.2-sol`.

### Cost Breakdown Example

For a typical workflow with 10 tasks:

| Operation | Count | Without Routing | With Routing |
|-----------|-------|-----------------|--------------|
| Agent Selection | 10 | gpt-6.2-sol | gpt-6-luna |
| Task Execution | 10 | gpt-6.2-sol | gpt-6.2-sol |
| Reflection | 10 | gpt-6.2-sol | gpt-6-luna |
| Final Response | 1 | gpt-6.2-sol | gpt-6.2-sol |

With routing, you use the cheaper model for 20 of 31 LLM calls.

To see what your own crew uses, look at `crew.getUsage().byModel`. [Token Usage](./running-tasks.md#token-usage) explains it.

## API Reference

### ModelRouter Class

```typescript
class ModelRouter {
    constructor(config?: ModelRouterConfig);

    // Create from environment variables. The argument replaces DEFAULT_MODEL
    static fromEnv(defaultModel?: string): ModelRouter;

    // Get model for a specific purpose
    getModel(purpose: ModelPurpose): string;

    // Resolve model with optional override
    resolveModel(purpose: ModelPurpose, override?: string): string;

    // Get the default model
    getDefaultModel(): string;

    // Check if a specific model is configured for a purpose
    hasModelFor(purpose: ModelPurpose): boolean;

    // Get all configured purpose-model mappings
    getConfiguredModels(): Record<string, string>;
}
```

### ModelRouterConfig Interface

```typescript
interface ModelRouterConfig {
    // Default model used when no purpose-specific model is configured
    defaultModel: string;

    // Purpose-specific model overrides
    models?: Partial<Record<ModelPurpose, string>>;

    // Allowlist of valid model names (warns when model not in list)
    allowedModels?: string[];
}
```

### ModelPurpose Type

```typescript
type ModelPurpose =
    | 'agent_selection'
    | 'task_execution'
    | 'tool_synthesis'
    | 'final_response'
    | 'goal_achievement'
    | 'reflection'
    | 'summarization'
    | 'translation'
    | 'planning';
```

## See Also

- [Getting Started](./getting-started.md) - Basic setup and configuration
- [Conversation History](./conversation-history.md) - History summarization uses model routing
