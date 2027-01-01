/**
 * Core type definitions for the TinyCrew framework
 */

import type { ZodType } from 'zod';

// Task-related interfaces
export interface TaskResult {
    agent: string;
    task: string;
    result: string;
    timestamp: number;
    metadata?: Record<string, any>;
}

export interface TaskError {
    agent: string;
    task: string;
    error: Error;
    timestamp: number;
    metadata?: Record<string, any>;
}

export enum TaskStatus {
    PENDING = 'pending',
    IN_PROGRESS = 'in_progress',
    COMPLETED = 'completed',
    FAILED = 'failed',
}

/** Tokens used by one or more requests to a model */
export interface TokenUsage {
    requests: number;
    inputTokens: number;
    /** The part of the input tokens that was read from the prompt cache */
    cachedInputTokens: number;
    /** The part of the input tokens that was written to the prompt cache */
    cacheWriteTokens: number;
    outputTokens: number;
    /** The part of the output tokens that the model used for reasoning */
    reasoningTokens: number;
    totalTokens: number;
}

export interface UsageReport extends TokenUsage {
    /** The same for each model, because their prices differ */
    byModel: Record<string, TokenUsage>;
}

export type UsageListener = (model: string, usage: TokenUsage) => void;

/** How a queued crew task ended */
export type TaskOutcome =
    | {
          task: string;
          status: TaskStatus.COMPLETED;
          agent: string;
          result: string;
          error?: undefined;
          /** Includes choosing the agent */
          usage: UsageReport;
      }
    | {
          task: string;
          status: TaskStatus.FAILED;
          /** Missing when no agent could be selected */
          agent?: string;
          result?: undefined;
          error: Error;
          usage: UsageReport;
      };

export interface Task {
    id: string;
    description: string;
    status: TaskStatus;
    assignedAgent?: string;
    result?: string;
    error?: Error;
    createdAt: number;
    updatedAt: number;
    /** Tokens used for the task; set when it is over */
    usage?: UsageReport;
    priority?: number;
    dependencies?: string[]; // IDs of tasks that must be completed first
    metadata?: Record<string, any>;
}

/**
 * Reasoning effort for reasoning-capable models. Lower effort is faster and
 * cheaper. Note that the accepted values vary by model: gpt-6-luna and
 * gpt-6.1-terra start at 'none', gpt-6.2-sol and gpt-6.3-astra at 'low'.
 * The framework passes the value through; the model validates it.
 */
export type ReasoningEffort =
    'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

/** What an answer has to look like, as a Zod schema */
export interface ResponseSchema<T = unknown> {
    schema: ZodType<T>;
    /** Name of the schema for the API: letters, digits, `_` and `-` */
    name: string;
}

/** Options for a single piece of work, such as one task */
export interface RunOptions {
    /**
     * Cancels the work when it aborts: it then rejects with the signal's
     * reason. Use `AbortSignal.timeout()` for a time limit.
     */
    signal?: AbortSignal;
    /** Called with the tokens that each request used, when it has finished */
    onUsage?: UsageListener;
}

// Agent configuration interfaces
export interface AgentConfig {
    name: string;
    /**
     * Model for this agent. Used for every purpose the ModelRouter has no
     * specific model for.
     */
    model?: string;
    goal: string;
    expectedOutput?: string;
    systemPrompt?: string;
    /**
     * Left to the model when not set. Reasoning models reject it; gpt-6-luna
     * and gpt-6.1-terra accept it with `reasoningEffort: 'none'`.
     */
    temperature?: number;
    maxTokens?: number;
    /** Reasoning effort for reasoning-capable models (e.g. gpt-6.x) */
    reasoningEffort?: ReasoningEffort;
    capabilities?: string[]; // What this agent is good at
    /**
     * How many times in a row the model may call tools before it has to give
     * its final answer. Default: 10
     */
    maxToolRounds?: number;
    /**
     * Longest tool output to send to the model, in characters. Anything after
     * that is cut, and the model is told so. Default: 100000 (about 25000
     * tokens of English text)
     */
    maxToolOutputChars?: number;
    /**
     * How long a tool may take, in milliseconds. The model is told when a tool
     * takes longer, and the signal in its context aborts. Default: no limit
     */
    toolTimeoutMs?: number;
    /**
     * How many tasks getTask() and getTasks() remember. The oldest finished
     * ones are forgotten first. Default: 1000
     */
    maxTaskRecords?: number;
    metadata?: Record<string, any>;
    /** Preferred model for task execution (overrides ModelRouter for this agent) */
    preferredModel?: string;
    /**
     * Zod schema for structured output. The agent's answers are JSON that
     * matches it; a task fails with a `StructuredOutputError` otherwise.
     */
    responseSchema?: {
        schema: any; // Zod schema
        name: string; // Schema name for the API
    };
    /**
     * Maximum number of messages to keep in conversation history.
     * Older messages are removed when limit is exceeded.
     * Default: 50
     */
    maxHistoryMessages?: number;
    /**
     * Whether to automatically manage conversation history.
     * When true, the chat() method will maintain context across calls.
     * Default: true
     */
    autoManageHistory?: boolean;
    /**
     * Whether to enable automatic summarization of conversation history.
     * When enabled, old messages are summarized instead of being truncated.
     * Default: false
     */
    enableSummarization?: boolean;
    /**
     * Estimated token threshold that triggers automatic summarization.
     * When history exceeds this threshold, older messages are summarized.
     * Default: 3000
     */
    summarizationThreshold?: number;
    /**
     * Optional model to use for summarization (defaults to agent's model).
     * Can use a faster/cheaper model for summarization tasks.
     */
    summarizationModel?: string;
}

// Tool-related interfaces
export interface ToolParameter {
    /** JSON Schema type; use e.g. `['string', 'null']` for a nullable value */
    type: string | string[];
    description?: string;
    enum?: any[];
    default?: any;
    minimum?: number;
    maximum?: number;
    format?: string;
    pattern?: string;
    /** Element schema, for arrays */
    items?: ToolParameter;
    /** Property schemas, for objects */
    properties?: Record<string, ToolParameter>;
    required?: string[];
    additionalProperties?: boolean;
}

export interface ToolSchema {
    name: string;
    description: string;
    parameters: {
        type: string;
        properties: {
            [key: string]: ToolParameter;
        };
        required: string[];
        additionalProperties?: boolean;
    };
}

/** What an agent passes to a tool along with the arguments */
export interface ToolContext {
    /** Aborts when nobody waits for the tool's result any longer */
    signal: AbortSignal;
    /** Adds tokens that the tool used itself to those of the agent's task */
    reportUsage?: UsageListener;
}

export interface Tool {
    name: string;
    description: string;
    schema: ToolSchema;
    /** The context is missing when the tool is not called by an agent */
    use: (args: any, context?: ToolContext) => Promise<any>;
    /**
     * Whether calls may run at the same time as others. Set this for tools
     * that only read, or whose calls do not get in each other's way.
     * Default: false
     */
    parallel?: boolean;
    validateInput?: (args: any) => boolean | Promise<boolean>;
    /**
     * What is wrong with arguments that validateInput() rejects. The model is
     * told, so that it can correct its call.
     */
    explainInvalidInput?: (
        args: any,
    ) => string | undefined | Promise<string | undefined>;
    getCapabilities?: () => string[];
    annotateResult?: (result: any) => ToolResultMetadata;
}

export interface ToolResultMetadata {
    success: boolean;
    message?: string;
}

// Crew-related interfaces
export interface CrewConfig {
    /**
     * Identifies the crew's memory. Set a stable value to find the same memory
     * again in a later run; by default every crew gets a random id.
     */
    id?: string;
    goal: string;
    /**
     * Default model for the crew and its agents (overrides DEFAULT_MODEL).
     * Ignored when a custom ModelRouter is passed.
     */
    model?: string;
    temperature?: number;
    maxTokens?: number;
    /** Reasoning effort for reasoning-capable models (e.g. gpt-6.x) */
    reasoningEffort?: ReasoningEffort;
    summarizationPrompt?: string;
    taskAssignmentPrompt?: string;
    metadata?: Record<string, any>;
}

// LLM-related interfaces
export interface LlmConfig {
    model: string;
    temperature?: number;
    maxTokens?: number;
    /** Reasoning effort for reasoning-capable models (e.g. gpt-6.x) */
    reasoningEffort?: ReasoningEffort;
    topP?: number;
    frequencyPenalty?: number;
    presencePenalty?: number;
    metadata?: Record<string, any>;
}

/**
 * Model purpose types for routing LLM calls to appropriate models
 * Different purposes can use different models for cost optimization
 */
export type ModelPurpose =
    | 'agent_selection' // Selecting which agent handles a task
    | 'task_execution' // Agent performing its assigned task
    | 'tool_synthesis' // Synthesizing results after tool use
    | 'final_response' // Generating final crew response
    | 'goal_achievement' // Summarizing for crew goal
    | 'reflection' // Agent self-reflection
    | 'summarization' // Summarization tasks
    | 'translation' // Translation tasks
    | 'planning'; // Task planning

/**
 * Configuration for ModelRouter
 */
export interface ModelRouterConfig {
    /** Default model used when no purpose-specific model is configured */
    defaultModel: string;
    /** Purpose-specific model overrides */
    models?: Partial<Record<ModelPurpose, string>>;
    /** Allowlist of valid model names (if set, warns when model not in list) */
    allowedModels?: string[];
}

// Events
export enum AgentEvent {
    TASK_STARTED = 'task_started',
    TASK_COMPLETED = 'task_completed',
    TASK_FAILED = 'task_failed',
    TOOL_USED = 'tool_used',
    MESSAGE_ADDED = 'message_added',
    HISTORY_CLEARED = 'history_cleared',
    HISTORY_TRIMMED = 'history_trimmed',
    HISTORY_SUMMARIZED = 'history_summarized',
    STREAM_CHUNK = 'stream_chunk',
    STREAM_END = 'stream_end',
    // Agent-to-agent messaging events
    MESSAGE_SENT = 'agent_message_sent',
    MESSAGE_RECEIVED = 'agent_message_received',
}

/**
 * Streaming chunk types for progressive response delivery
 */
export type StreamChunkType =
    'text' | 'tool_call_start' | 'tool_call_end' | 'done';

export interface StreamChunk {
    type: StreamChunkType;
    content?: string;
    toolName?: string;
    toolCallId?: string;
    isComplete: boolean;
}

export enum CrewEvent {
    TASK_ASSIGNED = 'task_assigned',
    MEMORY_UPDATED = 'memory_updated',
    GOAL_ACHIEVED = 'goal_achieved',
    GOAL_FAILED = 'goal_failed',
}

// Interface for plugins to extend functionality
export interface TinyCrewPlugin {
    name: string;
    description: string;
    initialize: (context: any) => Promise<void>;
    hooks: {
        [key: string]: (...args: any[]) => any | Promise<any>;
    };
}

export type ConversationRole = 'system' | 'user' | 'assistant' | 'developer';

export interface ConversationMessage {
    role: ConversationRole;
    content: string;
    name?: string;
}

// Agent-to-Agent Messaging Types
export type AgentMessageType =
    | 'request' // Request for action or information
    | 'response' // Response to a request
    | 'notification' // One-way notification
    | 'handoff' // Transfer of task/conversation
    | 'broadcast'; // Message to multiple agents

export interface AgentMessage {
    id: string;
    from: string; // Sender agent name
    to: string | string[]; // Recipient agent name(s)
    type: AgentMessageType;
    content: string;
    metadata?: Record<string, any>;
    timestamp: number;
    replyTo?: string; // ID of message being replied to
    priority?: 'low' | 'normal' | 'high' | 'urgent';
}

export interface MessageHandlerContext {
    message: AgentMessage;
    reply: (content: string, metadata?: Record<string, any>) => void;
}

export type MessageHandler = (
    context: MessageHandlerContext,
) => void | Promise<void>;
