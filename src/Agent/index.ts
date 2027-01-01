import { randomUUID } from 'node:crypto';
import EventEmitter from 'node:events';

import dedent from 'dedent';
import type OpenAI from 'openai';
import { zodTextFormat } from 'openai/helpers/zod';
import type {
    Response,
    ResponseCreateParamsNonStreaming,
    ResponseInputItem,
} from 'openai/resources/responses/responses';

import type { ModelRouter } from '../ModelRouter';
import {
    abortable,
    abortableItems,
    followSignal,
    withTimeLimit,
} from '../utils/abort';
import { toError } from '../utils/errors';
import { FALLBACK_MODEL } from '../utils/fallbackModel';
import Logger from '../utils/logger';
import {
    assertResponseSucceeded,
    buildMessage,
    cutShortError,
    extractTextFromResponse,
    generationParams,
    incompleteReason,
    toResponseInputItem,
    warnCutShort,
} from '../utils/responseHelpers';
import {
    type AgentConfig,
    AgentEvent,
    type AgentMessage,
    type ConversationMessage,
    type LlmConfig,
    type MessageHandler,
    type ModelPurpose,
    type ResponseSchema,
    type RunOptions,
    type StreamChunk,
    type Task,
    type TaskError,
    type TaskResult,
    TaskStatus,
    type Tool,
    type ToolContext,
    type UsageReport,
} from '../utils/types';
import { trackUsage, usageOf, UsageTracker } from '../utils/usage';
import { summarizeConversation } from './conversation';
import { ConversationManager } from './conversationManager';
import type { MessageBus, SendMessageOptions } from './MessageBus';
import { AgentMessaging } from './messaging';
import { accumulateStreamEvent, createStreamState } from './streaming';
import { parseStructuredAnswer } from './structuredOutput';
import {
    buildToolDefinitions,
    buildToolInstruction,
    type ExtractedToolCall,
    extractToolCalls,
    groupToolCalls,
    limitToolOutput,
    parseToolArguments,
} from './toolCalling';

const DEFAULT_MAX_TOOL_ROUNDS = 10;
const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 100_000;
const DEFAULT_MAX_TASK_RECORDS = 1000;

/** One model response: its text and the tool calls it asks for */
interface Turn {
    text: string;
    toolCalls: ExtractedToolCall[];
    responseId?: string;
    /** Why the response was cut short, if it was */
    incompleteReason?: string;
}

/** How a task is run, as opposed to what it is about */
interface RunMode extends RunOptions {
    streaming: boolean;
    /** Used instead of the agent's own schema */
    responseSchema?: ResponseSchema;
}

interface TaskOutput {
    text: string;
    responseId?: string;
    toolsUsed: string[];
    /** The parsed answer, if there is a response schema */
    data?: unknown;
}

/** Pass a generator through, showing each item to an observer first */
async function* observe<T, R>(
    source: AsyncGenerator<T, R, unknown>,
    observer?: (item: T) => void,
): AsyncGenerator<T, R, unknown> {
    try {
        let next = await source.next();
        while (!next.done) {
            observer?.(next.value);
            yield next.value;
            next = await source.next();
        }
        return next.value;
    } finally {
        // Lets the source clean up when the consumer stops early
        await source.return(undefined as R);
    }
}

/** Run a generator to its end, for what it returns */
async function finish<R>(run: AsyncGenerator<unknown, R, unknown>): Promise<R> {
    let next = await run.next();
    while (!next.done) next = await run.next();
    return next.value;
}

/**
 * Enhanced Agent class with improved state management and tool handling
 */
export class Agent extends EventEmitter {
    private readonly id: string;
    private readonly name: string;
    private readonly goal: string;
    private readonly expectedOutput?: string;
    private readonly systemPrompt: string;
    private readonly capabilities: string[];
    private readonly llmConfig: LlmConfig;
    private readonly tools: Map<string, Tool>;
    private readonly logger: Logger;
    private readonly client: OpenAI;
    private taskHistory: Map<string, Task>;
    private modelRouter?: ModelRouter;
    private readonly model?: string;
    private readonly preferredModel?: string;
    private readonly maxToolRounds: number;
    private readonly maxToolOutputChars: number;
    private readonly toolTimeoutMs: number;
    private readonly maxTaskRecords: number;
    private readonly responseSchema?: ResponseSchema;
    private readonly usage = new UsageTracker();

    /** Conversation history + summarization (multi-turn chats) */
    private readonly conversation: ConversationManager;
    /** Agent-to-agent messaging (bus connection + inbound handlers) */
    private readonly messaging: AgentMessaging;

    /**
     * Create a new Agent instance
     */
    constructor(config: AgentConfig, client: OpenAI, tools: Tool[] = []) {
        super();
        this.id = randomUUID();
        this.name = config.name;
        this.goal = config.goal;
        this.expectedOutput = config.expectedOutput;
        this.systemPrompt =
            config.systemPrompt || this.buildDefaultSystemPrompt();
        this.capabilities = config.capabilities || [];
        this.model = config.model;
        this.preferredModel = config.preferredModel;
        this.maxToolRounds = config.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS;
        this.maxToolOutputChars =
            config.maxToolOutputChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS;
        this.toolTimeoutMs = config.toolTimeoutMs ?? 0;
        this.maxTaskRecords = config.maxTaskRecords ?? DEFAULT_MAX_TASK_RECORDS;
        this.responseSchema = config.responseSchema;
        this.llmConfig = {
            model: config.model || process.env.DEFAULT_MODEL || FALLBACK_MODEL,
            temperature: config.temperature, // undefined if not set - let model use its default
            maxTokens: config.maxTokens, // undefined if not set - let model use its default
            reasoningEffort: config.reasoningEffort, // undefined = model default
        };
        this.client = client;
        this.tools = new Map(tools.map((tool) => [tool.name, tool]));
        this.taskHistory = new Map();
        this.logger = new Logger(`Agent-${this.name}`);
        this.messaging = new AgentMessaging(this.name, this.logger, (e, p) =>
            this.emit(e, p),
        );

        // Conversation history + summarization. The summarize closure resolves
        // the model lazily (the router may be attached after construction).
        const summarizationModel = config.summarizationModel;
        this.conversation = new ConversationManager({
            agentName: this.name,
            logger: this.logger,
            emit: (e, p) => this.emit(e, p),
            maxHistoryMessages: config.maxHistoryMessages ?? 50,
            autoManageHistory: config.autoManageHistory ?? true,
            enableSummarization: config.enableSummarization ?? false,
            summarizationThreshold: config.summarizationThreshold ?? 3000,
            summarize: (history, existingSummary, keepRecentCount, options) =>
                summarizeConversation({
                    history,
                    existingSummary,
                    keepRecentCount,
                    client: this.client,
                    model:
                        summarizationModel ||
                        this.getModelForPurpose('summarization'),
                    logger: this.logger,
                    options: trackUsage(options, this.usage),
                }),
        });

        // Register default event handlers
        this.on(AgentEvent.TASK_COMPLETED, this.handleTaskComplete.bind(this));
        this.on(AgentEvent.TASK_FAILED, this.handleTaskError.bind(this));
    }

    /**
     * Set the model router for purpose-based model selection
     * Typically called by Crew when adding the agent
     */
    setModelRouter(router: ModelRouter): void {
        this.modelRouter = router;
    }

    /**
     * Get the model for a specific purpose
     * Priority: preferredModel (task execution and tool synthesis only) >
     * the router's model for this purpose > the agent's own model >
     * the router's default > DEFAULT_MODEL
     */
    private getModelForPurpose(purpose: ModelPurpose): string {
        if (
            this.preferredModel &&
            (purpose === 'task_execution' || purpose === 'tool_synthesis')
        ) {
            return this.preferredModel;
        }

        if (this.modelRouter?.hasModelFor(purpose)) {
            return this.modelRouter.getModel(purpose);
        }

        return (
            this.model ??
            this.modelRouter?.getDefaultModel() ??
            this.llmConfig.model
        );
    }

    /**
     * Build the default system prompt if none provided
     */
    private buildDefaultSystemPrompt(): string {
        return `You are ${this.name}, an AI assistant with the goal: ${this.goal}.
    
Your responses should be helpful, harmless, and honest.

${this.expectedOutput ? `Expected output format: ${this.expectedOutput}` : ''}`;
    }

    /**
     * Get the agent's unique ID
     */
    getId(): string {
        return this.id;
    }

    /**
     * Get the agent's name
     */
    getName(): string {
        return this.name;
    }

    /**
     * Get the agent's goal
     */
    getGoal(): string {
        return this.goal;
    }

    /**
     * Get the agent's expected output format
     */
    getExpectedOutput(): string | undefined {
        return this.expectedOutput;
    }

    /**
     * Get the agent's capabilities
     */
    getCapabilities(): string[] {
        return [...this.capabilities];
    }

    /**
     * Get all tools available to this agent
     */
    getTools(): Tool[] {
        return Array.from(this.tools.values());
    }

    /**
     * Check if the agent has a specific tool
     */
    hasTool(toolName: string): boolean {
        return this.tools.has(toolName);
    }

    /**
     * Add a new tool to the agent
     */
    addTool(tool: Tool): void {
        this.tools.set(tool.name, tool);
    }

    /**
     * Remove a tool from the agent
     */
    removeTool(toolName: string): boolean {
        return this.tools.delete(toolName);
    }

    /**
     * Get a task by ID
     */
    getTask(taskId: string): Task | undefined {
        return this.taskHistory.get(taskId);
    }

    /**
     * Get all tasks
     */
    getTasks(): Task[] {
        return Array.from(this.taskHistory.values());
    }

    /**
     * Get the tokens used by all requests of this agent so far, including
     * those of its tools. Cancelled requests are missing: the API does not
     * report what they used.
     */
    getUsage(): UsageReport {
        return this.usage.report();
    }

    // ==========================================
    // Conversation History Management
    // ==========================================

    /**
     * Get the current conversation history
     */
    getHistory(): ConversationMessage[] {
        return this.conversation.get();
    }

    /**
     * Get the number of messages in history
     */
    getHistoryLength(): number {
        return this.conversation.length();
    }

    /**
     * Clear the conversation history
     */
    clearHistory(): void {
        this.conversation.clear();
    }

    /**
     * Add a message to history (may trigger trim/summarization)
     */
    async addToHistory(message: ConversationMessage): Promise<void> {
        await this.conversation.add(message);
    }

    /**
     * Estimate the number of tokens in the conversation history.
     */
    estimateHistoryTokens(): number {
        return this.conversation.estimateTokens();
    }

    /**
     * Summarize older conversation history to reduce context size while preserving key information.
     *
     * @param keepRecentCount - Number of recent messages to keep without summarizing (default: 10)
     * @param options - Lets you cancel it, which leaves the history as it is
     * @returns The generated summary
     */
    async summarizeHistory(
        keepRecentCount: number = 10,
        options: RunOptions = {},
    ): Promise<string> {
        return this.conversation.summarize(keepRecentCount, options);
    }

    /**
     * Get the current conversation summary (if any exists from previous summarizations)
     */
    getConversationSummary(): string {
        return this.conversation.getSummary();
    }

    /**
     * Set the conversation summary (useful for restoring state)
     */
    setConversationSummary(summary: string): void {
        this.conversation.setSummary(summary);
    }

    /**
     * Check if summarization is enabled for this agent
     */
    isSummarizationEnabled(): boolean {
        return this.conversation.isSummarizationEnabled();
    }

    /**
     * Chat with the agent using auto-managed conversation history.
     * This is the recommended method for multi-turn conversations.
     *
     * @param message - The user message
     * @param context - Optional additional context to include
     * @param options - Lets you cancel it, which leaves no trace in the history
     * @returns The agent's response
     */
    async chat(
        message: string,
        context: string = '',
        options: RunOptions = {},
    ): Promise<string> {
        const userMessage: ConversationMessage = {
            role: 'user',
            content: message,
        };

        let response: string;
        try {
            await this.conversation.add(userMessage, options);
            response = await this.performTask(
                message,
                context,
                this.conversation.historyBefore(userMessage),
                options,
            );
        } catch (error) {
            this.conversation.remove(userMessage);
            throw error;
        }

        await this.rememberAnswer(response, options);
        return response;
    }

    /** Cancelling this only keeps the history from being shortened right now */
    private async rememberAnswer(
        content: string,
        options: RunOptions,
    ): Promise<void> {
        try {
            await this.conversation.add(
                { role: 'assistant', content },
                options,
            );
        } catch (error) {
            if (!options.signal?.aborted) throw error;
        }
    }

    /**
     * Set the conversation history (useful for restoring state)
     */
    setHistory(history: ConversationMessage[]): void {
        this.conversation.set(history);
    }

    /**
     * Chat with streaming response. Yields chunks as they arrive from the LLM.
     * Automatically manages conversation history. Nothing is added to it when
     * the request fails or the consumer stops reading before the end.
     *
     * The stream only runs while it is being iterated.
     *
     * @param message - The user message
     * @param context - Optional additional context to include
     * @param onChunk - Optional observer, called before each chunk is yielded
     * @param options - Lets you cancel it, also while the model is silent
     * @yields StreamChunk objects containing text fragments and completion status
     * @returns The complete response text after iteration completes
     *
     * @example
     * ```typescript
     * let fullResponse = '';
     * for await (const chunk of agent.chatStream('Hello')) {
     *     if (chunk.content) {
     *         process.stdout.write(chunk.content);
     *         fullResponse += chunk.content;
     *     }
     * }
     * ```
     */
    async *chatStream(
        message: string,
        context: string = '',
        onChunk?: (chunk: StreamChunk) => void,
        options: RunOptions = {},
    ): AsyncGenerator<StreamChunk, string, unknown> {
        const userMessage: ConversationMessage = {
            role: 'user',
            content: message,
        };

        let answered = false;
        try {
            await this.conversation.add(userMessage, options);
            const { text } = yield* observe(
                this.runTask(
                    message,
                    context,
                    this.conversation.historyBefore(userMessage),
                    { ...options, streaming: true },
                ),
                onChunk,
            );
            answered = true;
            await this.rememberAnswer(text, options);

            const done: StreamChunk = { type: 'done', isComplete: true };
            onChunk?.(done);
            yield done;
            return text;
        } finally {
            if (!answered) this.conversation.remove(userMessage);
        }
    }

    /**
     * Perform a task with streaming response.
     * Yields chunks as they arrive from the LLM.
     *
     * @param taskDescription - The task to perform
     * @param memoryContext - Pre-built context string from MemoryStore.buildContext()
     * @param chatHistory - Previous conversation messages
     * @param options - Lets you cancel the task
     * @yields StreamChunk objects containing text fragments, tool info, and completion status
     */
    async *performTaskStream(
        taskDescription: string,
        memoryContext: string = '',
        chatHistory: ConversationMessage[] = [],
        options: RunOptions = {},
    ): AsyncGenerator<StreamChunk, string, unknown> {
        const { text } = yield* this.runTask(
            taskDescription,
            memoryContext,
            chatHistory,
            { ...options, streaming: true },
        );
        yield { type: 'done', isComplete: true };
        return text;
    }

    /**
     * Run a task from start to finish: tracks its status, emits its events and
     * yields progress. Shared by the streaming and non-streaming entry points.
     */
    private async *runTask(
        taskDescription: string,
        memoryContext: string,
        chatHistory: ConversationMessage[],
        mode: RunMode,
    ): AsyncGenerator<StreamChunk, TaskOutput, unknown> {
        const { streaming, signal } = mode;
        const usage = new UsageTracker();
        const task = this.createTask(taskDescription);
        this.updateTaskStatus(task.id, TaskStatus.IN_PROGRESS);

        this.logger.info(
            `Starting task: ${taskDescription.substring(0, 50)}...`,
        );
        this.emit(AgentEvent.TASK_STARTED, {
            agent: this.name,
            task: taskDescription,
            taskId: task.id,
            timestamp: Date.now(),
            ...(streaming ? { streaming } : {}),
        });

        let settled = false;
        try {
            const output = yield* this.runToolLoop(
                this.buildConversation(
                    taskDescription,
                    memoryContext,
                    chatHistory,
                ),
                trackUsage(mode, this.usage, usage),
            );
            settled = true;
            task.usage = usage.report();
            this.completeTask(task, output, streaming);
            return output;
        } catch (error) {
            // A throwing event listener must not turn a finished task around
            if (!settled) {
                settled = true;
                task.usage = usage.report();
                this.failTask(task, toError(error), signal?.aborted);
            }
            throw error;
        } finally {
            if (!settled) {
                task.usage = usage.report();
                this.failTask(
                    task,
                    new Error('The stream was closed before the task finished'),
                    true,
                );
            }
        }
    }

    private completeTask(
        task: Task,
        { text, responseId, toolsUsed }: TaskOutput,
        streaming: boolean,
    ): void {
        this.updateTaskStatus(task.id, TaskStatus.COMPLETED, text);

        if (streaming) {
            this.emit(AgentEvent.STREAM_END, {
                agent: this.name,
                task: task.description,
                taskId: task.id,
                fullText: text,
                toolsUsed,
                timestamp: Date.now(),
            });
        }

        const taskResult: TaskResult = {
            agent: this.name,
            task: task.description,
            result: text,
            timestamp: Date.now(),
            metadata: {
                taskId: task.id,
                model: this.getModelForPurpose('task_execution'),
                responseId,
                toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
                usage: task.usage,
                ...(streaming ? { streaming } : {}),
            },
        };
        this.emit(AgentEvent.TASK_COMPLETED, taskResult);
    }

    private failTask(task: Task, error: Error, cancelled = false): void {
        this.updateTaskStatus(task.id, TaskStatus.FAILED, undefined, error);

        const taskError: TaskError = {
            agent: this.name,
            task: task.description,
            error,
            timestamp: Date.now(),
            metadata: {
                taskId: task.id,
                model: this.getModelForPurpose('task_execution'),
                usage: task.usage,
                ...(cancelled ? { cancelled } : {}),
            },
        };
        this.emit(AgentEvent.TASK_FAILED, taskError);
    }

    /** Assemble the input items for the first request of a task */
    private buildConversation(
        taskDescription: string,
        memoryContext: string,
        chatHistory: ConversationMessage[],
    ): ResponseInputItem[] {
        const conversation = [buildMessage('system', this.systemPrompt)];
        if (this.tools.size > 0) {
            conversation.push(
                buildMessage('system', buildToolInstruction(this.tools)),
            );
        }
        if (memoryContext.length > 0) {
            conversation.push(buildMessage('system', memoryContext));
        }
        conversation.push(...chatHistory.map(toResponseInputItem));
        conversation.push(buildMessage('user', taskDescription));
        return conversation;
    }

    /**
     * Query the model, run the tools it asks for and feed the outputs back,
     * until it answers without calling a tool or runs out of rounds.
     */
    private async *runToolLoop(
        conversation: ResponseInputItem[],
        mode: RunMode,
    ): AsyncGenerator<StreamChunk, TaskOutput, unknown> {
        const { responseSchema = this.responseSchema } = mode;
        const toolsUsed: string[] = [];
        let input = conversation;
        let previousResponseId: string | undefined;

        for (let round = 0; ; round++) {
            const request = this.buildRequest(
                input,
                round,
                previousResponseId,
                responseSchema,
            );
            const turn = mode.streaming
                ? yield* this.streamTurn(request, mode)
                : await this.requestTurn(request, mode);

            if (turn.toolCalls.length === 0 || round >= this.maxToolRounds) {
                // Half of a JSON document is no use either
                if (turn.incompleteReason && (!turn.text || responseSchema)) {
                    throw cutShortError(turn.incompleteReason);
                }
                if (!turn.text) {
                    this.logger.warn('The model returned no text');
                }
                return {
                    text: turn.text,
                    responseId: turn.responseId,
                    toolsUsed,
                    data:
                        responseSchema &&
                        (await parseStructuredAnswer(
                            turn.text,
                            responseSchema,
                        )),
                };
            }

            // previous_response_id keeps the conversation and the calls on the
            // API side, so only the outputs need to be sent.
            input = yield* this.runToolCalls(turn.toolCalls, mode);
            toolsUsed.push(...turn.toolCalls.map((call) => call.name));
            previousResponseId = turn.responseId;
        }
    }

    /** Build the request for a task's first turn, or for a tool follow-up */
    private buildRequest(
        input: ResponseInputItem[],
        round: number,
        previousResponseId?: string,
        responseSchema?: ResponseSchema,
    ): ResponseCreateParamsNonStreaming {
        const request: ResponseCreateParamsNonStreaming = {
            model: this.getModelForPurpose(
                round === 0 ? 'task_execution' : 'tool_synthesis',
            ),
            input,
            ...generationParams(this.llmConfig),
        };

        if (previousResponseId) {
            request.previous_response_id = previousResponseId;
        }

        if (responseSchema) {
            request.text = {
                format: zodTextFormat(
                    responseSchema.schema,
                    responseSchema.name,
                ),
            };
        }

        if (this.tools.size > 0) {
            request.tools = buildToolDefinitions(this.tools);
            // Out of rounds: make the model answer with what it has
            request.tool_choice = round < this.maxToolRounds ? 'auto' : 'none';
        }

        return request;
    }

    /** Get a complete response */
    private async requestTurn(
        request: ResponseCreateParamsNonStreaming,
        options: RunOptions,
    ): Promise<Turn> {
        const response = await this.createResponse(request, options);
        return {
            text: extractTextFromResponse(response),
            toolCalls: extractToolCalls(response.output ?? []),
            responseId: response.id,
            incompleteReason: incompleteReason(response),
        };
    }

    private async createResponse(
        request: ResponseCreateParamsNonStreaming,
        { signal, onUsage }: RunOptions,
    ): Promise<Response> {
        this.logger.debug('Request:', request);
        const response = await abortable(signal, () =>
            this.client.responses.create(request, { signal }),
        );
        onUsage?.(request.model as string, usageOf(response));
        assertResponseSucceeded(response);
        const reason = incompleteReason(response);
        if (reason) warnCutShort(this.logger, reason);
        return response;
    }

    /** Get a response as a stream, yielding its text as it arrives */
    private async *streamTurn(
        request: ResponseCreateParamsNonStreaming,
        { signal, onUsage }: RunOptions,
    ): AsyncGenerator<StreamChunk, Turn, unknown> {
        this.logger.debug('Streaming request:', request);
        const stream = await abortable(signal, () =>
            this.client.responses.create(
                { ...request, stream: true },
                { signal },
            ),
        );

        const state = createStreamState();
        try {
            for await (const event of abortableItems(signal, stream)) {
                if (event.type !== 'response.output_text.delta') {
                    accumulateStreamEvent(event, state);
                    continue;
                }

                state.fullText += event.delta;
                const chunk: StreamChunk = {
                    type: 'text',
                    content: event.delta,
                    isComplete: false,
                };
                this.emit(AgentEvent.STREAM_CHUNK, {
                    agent: this.name,
                    chunk,
                    timestamp: Date.now(),
                });
                yield chunk;
            }
        } finally {
            if (state.response) {
                onUsage?.(request.model as string, usageOf(state.response));
            }
        }
        if (state.incompleteReason) {
            warnCutShort(this.logger, state.incompleteReason);
        }

        return {
            text: state.fullText,
            toolCalls: state.toolCalls,
            responseId: state.responseId,
            incompleteReason: state.incompleteReason,
        };
    }

    /** Run tool calls, returning the items that report their outputs in order */
    private async *runToolCalls(
        toolCalls: ExtractedToolCall[],
        options: RunOptions,
    ): AsyncGenerator<StreamChunk, ResponseInputItem[], unknown> {
        const outputs: ResponseInputItem[] = [];
        for (const group of groupToolCalls(toolCalls, this.tools)) {
            outputs.push(...(yield* this.runToolGroup(group, options)));
        }
        return outputs;
    }

    /** Run tool calls at the same time, yielding each output when it is there */
    private async *runToolGroup(
        toolCalls: ExtractedToolCall[],
        options: RunOptions,
    ): AsyncGenerator<StreamChunk, ResponseInputItem[], unknown> {
        for (const call of toolCalls) {
            yield {
                type: 'tool_call_start',
                toolName: call.name,
                toolCallId: call.call_id,
                isComplete: false,
            };
        }

        const { controller, release } = followSignal(options.signal);
        const context: ToolContext = {
            signal: controller.signal,
            reportUsage: options.onUsage,
        };
        try {
            const outputs: ResponseInputItem[] = [];
            const running = new Map(
                toolCalls.map((call, index) => [
                    index,
                    this.runToolCall(call, context).then((output) => ({
                        call,
                        index,
                        output,
                    })),
                ]),
            );
            while (running.size > 0) {
                const finished = await Promise.race(running.values());
                const { call, index } = finished;
                running.delete(index);
                const output = limitToolOutput(
                    finished.output,
                    this.maxToolOutputChars,
                );
                outputs[index] = {
                    type: 'function_call_output',
                    call_id: call.call_id,
                    output,
                };

                yield {
                    type: 'tool_call_end',
                    toolName: call.name,
                    toolCallId: call.call_id,
                    content: output,
                    isComplete: false,
                };
            }
            return outputs;
        } finally {
            release();
            // The consumer may have stopped reading while tools are running
            controller.abort(new Error('The stream was closed'));
        }
    }

    /**
     * Run a single tool call. Failures are reported to the model as the call's
     * output, so that it can correct itself.
     */
    private async runToolCall(
        call: ExtractedToolCall,
        context: ToolContext,
    ): Promise<string> {
        const parsed = parseToolArguments(call.arguments);
        if (!parsed.success) {
            this.logger.error(
                `Failed to parse arguments for tool ${call.name}: ${parsed.error}`,
            );
            return JSON.stringify({
                error: 'Invalid JSON arguments',
                details: parsed.error,
                rawArguments: call.arguments,
            });
        }

        try {
            const result = await this.executeTool(
                call.name,
                parsed.args,
                context,
            );
            // stringify() returns undefined for tools that return nothing
            return typeof result === 'string'
                ? result
                : (JSON.stringify(result) ?? 'null');
        } catch (error) {
            context.signal.throwIfAborted();
            return JSON.stringify({ error: toError(error).message });
        }
    }

    /**
     * Export conversation state for persistence
     */
    exportConversationState(): {
        history: ConversationMessage[];
        summary: string;
        agentId: string;
        agentName: string;
        timestamp: number;
    } {
        return {
            history: this.getHistory(),
            summary: this.conversation.getSummary(),
            agentId: this.id,
            agentName: this.name,
            timestamp: Date.now(),
        };
    }

    // ==========================================
    // Agent-to-Agent Messaging
    // ==========================================

    /**
     * Connect this agent to a message bus for agent-to-agent communication.
     * Once connected, the agent can send and receive messages from other agents.
     *
     * @param bus - The message bus to connect to
     *
     * @example
     * ```typescript
     * const bus = new MessageBus();
     * agentA.connectToMessageBus(bus);
     * agentB.connectToMessageBus(bus);
     *
     * agentA.sendMessage('AgentB', 'Hello!');
     * ```
     */
    connectToMessageBus(bus: MessageBus): void {
        this.messaging.connect(bus);
    }

    /**
     * Disconnect this agent from the message bus
     */
    disconnectFromMessageBus(): void {
        this.messaging.disconnect();
    }

    /**
     * Check if this agent is connected to a message bus
     */
    isConnectedToMessageBus(): boolean {
        return this.messaging.isConnected();
    }

    /**
     * Send a message to another agent.
     * The agent must be connected to a message bus.
     *
     * @param to - The name of the recipient agent (or array of names for multi-cast)
     * @param content - The message content
     * @param options - Optional message options (type, metadata, priority)
     * @returns The sent message object
     *
     * @example
     * ```typescript
     * // Simple notification
     * agent.sendMessage('OtherAgent', 'Task completed');
     *
     * // Request with metadata
     * agent.sendMessage('OtherAgent', 'Process this data', {
     *     type: 'request',
     *     metadata: { data: someData },
     *     priority: 'high'
     * });
     *
     * // Multi-cast to multiple agents
     * agent.sendMessage(['Agent1', 'Agent2'], 'Broadcast message');
     * ```
     */
    sendMessage(
        to: string | string[],
        content: string,
        options: SendMessageOptions = {},
    ): AgentMessage {
        return this.messaging.send(to, content, options);
    }

    /**
     * Send a message and wait for a reply.
     * Useful for request-response patterns between agents.
     *
     * @param to - The name of the recipient agent
     * @param content - The message content
     * @param options - Optional message options
     * @param timeoutMs - Timeout in milliseconds (default: 30000)
     * @returns Promise resolving to the reply message
     *
     * @example
     * ```typescript
     * const reply = await agent.sendMessageAndWait('OtherAgent', 'What is the status?');
     * console.log('Reply:', reply.content);
     * ```
     */
    async sendMessageAndWait(
        to: string,
        content: string,
        options: SendMessageOptions = {},
        timeoutMs: number = 30000,
    ): Promise<AgentMessage> {
        return this.messaging.sendAndWait(to, content, options, timeoutMs);
    }

    /**
     * Broadcast a message to all agents on the message bus.
     *
     * @param content - The message content
     * @param options - Optional message options
     * @returns The sent message object
     */
    broadcastMessage(
        content: string,
        options: Omit<SendMessageOptions, 'type'> = {},
    ): AgentMessage {
        return this.messaging.broadcast(content, options);
    }

    /**
     * Register a handler for incoming messages.
     * Multiple handlers can be registered and will be called in order.
     *
     * @param handler - Function to handle incoming messages
     * @returns A function to unregister the handler
     *
     * @example
     * ```typescript
     * const unsubscribe = agent.onMessage((ctx) => {
     *     console.log(`Received from ${ctx.message.from}: ${ctx.message.content}`);
     *
     *     // Reply if it's a request
     *     if (ctx.message.type === 'request') {
     *         ctx.reply('Here is my response');
     *     }
     * });
     *
     * // Later, to stop receiving messages:
     * unsubscribe();
     * ```
     */
    onMessage(handler: MessageHandler): () => void {
        return this.messaging.onMessage(handler);
    }

    /**
     * Get the number of registered message handlers
     */
    getMessageHandlerCount(): number {
        return this.messaging.handlerCount();
    }

    /**
     * Handle task completion event
     */
    private handleTaskComplete(result: TaskResult): void {
        this.logger.info(`Task completed: ${result.task}`);
    }

    /**
     * Handle task error event
     */
    private handleTaskError(error: TaskError): void {
        if (error.metadata?.cancelled) {
            this.logger.info(`Task cancelled: ${error.task}`);
            return;
        }
        this.logger.error(`Task failed: ${error.task}`, error.error);
    }

    /**
     * Generate a task ID
     */
    private generateTaskId(taskDescription: string): string {
        return `task_${randomUUID().split('-')[0]}_${taskDescription.slice(0, 20).replace(/\W+/g, '_')}`;
    }

    /**
     * Create a new task object
     */
    private createTask(description: string): Task {
        const taskId = this.generateTaskId(description);
        const now = Date.now();

        const task: Task = {
            id: taskId,
            description,
            status: TaskStatus.PENDING,
            assignedAgent: this.name,
            createdAt: now,
            updatedAt: now,
        };

        this.forgetOldTasks();
        this.taskHistory.set(taskId, task);
        return task;
    }

    /** Make room for the record of one more task */
    private forgetOldTasks(): void {
        for (const [id, { status }] of this.taskHistory) {
            if (this.taskHistory.size < this.maxTaskRecords) return;
            if (
                status === TaskStatus.COMPLETED ||
                status === TaskStatus.FAILED
            ) {
                this.taskHistory.delete(id);
            }
        }
    }

    /**
     * Update task status
     */
    private updateTaskStatus(
        taskId: string,
        status: TaskStatus,
        result?: string,
        error?: Error,
    ): void {
        const task = this.taskHistory.get(taskId);
        if (task) {
            task.status = status;
            task.updatedAt = Date.now();

            if (result !== undefined) {
                task.result = result;
            }

            if (error !== undefined) {
                task.error = error;
            }

            this.taskHistory.set(taskId, task);
        }
    }

    /**
     * Execute a tool by name with provided arguments
     */
    private async executeTool(
        toolName: string,
        args: any,
        context: ToolContext,
    ): Promise<any> {
        const tool = this.tools.get(toolName);

        if (!tool) {
            throw new Error(`Tool ${toolName} not found`);
        }

        this.logger.debug(`Executing tool ${toolName} with args:`, args);

        const limit = {
            parent: context.signal,
            ms: this.toolTimeoutMs,
            error: () =>
                new Error(
                    `${toolName} did not finish within ${this.toolTimeoutMs / 1000} seconds`,
                ),
        };
        try {
            const result = await withTimeLimit(limit, async (signal) => {
                if (tool.validateInput && !(await tool.validateInput(args))) {
                    const reason = await tool.explainInvalidInput?.(args);
                    throw new Error(
                        `Invalid arguments for tool ${toolName}${reason ? `: ${reason}` : ''}`,
                    );
                }
                signal.throwIfAborted();
                return tool.use(args, { ...context, signal });
            });
            this.emit(AgentEvent.TOOL_USED, {
                agent: this.name,
                tool: toolName,
                args,
                result,
                timestamp: Date.now(),
            });
            return result;
        } catch (error) {
            if (!context.signal.aborted) {
                this.logger.error(`Error executing tool ${toolName}:`, error);
            }
            throw error;
        }
    }

    /**
     * Perform a task with optional memory context and chat history
     * @param taskDescription - The task to perform
     * @param memoryContext - Pre-built context string from MemoryStore.buildContext()
     * @param chatHistory - Previous conversation messages
     * @param options - Lets you cancel the task
     */
    async performTask(
        taskDescription: string,
        memoryContext: string = '',
        chatHistory: ConversationMessage[] = [],
        options: RunOptions = {},
    ): Promise<string> {
        const { text } = await finish(
            this.runTask(taskDescription, memoryContext, chatHistory, {
                ...options,
                streaming: false,
            }),
        );
        return text;
    }

    /**
     * Perform a task and get the answer as data. It has the type that the
     * schema describes. Rejects with a StructuredOutputError if the model's
     * answer does not match.
     *
     * @param taskDescription - The task to perform
     * @param responseSchema - Used for this task instead of the agent's own
     * @param memoryContext - Pre-built context string from MemoryStore.buildContext()
     * @param chatHistory - Previous conversation messages
     * @param options - Lets you cancel the task
     *
     * @example
     * ```typescript
     * const { city } = await agent.performStructuredTask(
     *     'Where is the Eiffel Tower?',
     *     { name: 'place', schema: z.object({ city: z.string() }) },
     * );
     * ```
     */
    async performStructuredTask<T>(
        taskDescription: string,
        responseSchema: ResponseSchema<T>,
        memoryContext: string = '',
        chatHistory: ConversationMessage[] = [],
        options: RunOptions = {},
    ): Promise<T> {
        const { data } = await finish(
            this.runTask(taskDescription, memoryContext, chatHistory, {
                ...options,
                streaming: false,
                responseSchema,
            }),
        );
        return data as T;
    }

    /**
     * Perform a reflection on a completed task to improve future performance
     */
    async reflect(taskId: string, options: RunOptions = {}): Promise<string> {
        const task = this.taskHistory.get(taskId);
        if (!task) {
            throw new Error(`Task with ID ${taskId} not found`);
        }

        if (task.status !== TaskStatus.COMPLETED) {
            throw new Error(
                `Cannot reflect on task ${taskId} as it is not completed`,
            );
        }

        const reflectionPrompt = dedent`
        As ${this.name}, reflect on how you performed the following task:
        
        Task: ${task.description}
        Result: ${task.result}
        
        Analyze what went well, what could be improved, and what you learned.
        How would you approach a similar task in the future?
        `;

        try {
            const reflection = await this.createResponse(
                {
                    model: this.getModelForPurpose('reflection'),
                    input: [
                        buildMessage('system', this.systemPrompt),
                        buildMessage('user', reflectionPrompt),
                    ],
                    ...generationParams(this.llmConfig),
                },
                trackUsage(options, this.usage),
            );

            const reflectionContent =
                extractTextFromResponse(reflection) ||
                'No reflection generated';

            // Store reflection in task metadata
            if (!task.metadata) task.metadata = {};
            task.metadata.reflection = reflectionContent;
            task.updatedAt = Date.now();
            this.taskHistory.set(taskId, task);

            return reflectionContent;
        } catch (error) {
            if (!options.signal?.aborted) {
                this.logger.error(`Error during reflection: ${error}`);
            }
            throw error;
        }
    }
}

export default Agent;
