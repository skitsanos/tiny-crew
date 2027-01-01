import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

import dedent from 'dedent';
import type OpenAI from 'openai';

import type Agent from '../Agent';
import {
    type MemoryBackend,
    MemoryStore,
    type MemoryStoreConfig,
} from '../Memory';
import { ModelRouter } from '../ModelRouter';
import { toError } from '../utils/errors';
import Logger from '../utils/logger';
import {
    type GenerationParams,
    generationParams,
    requestText,
} from '../utils/responseHelpers';
import { fillTemplate } from '../utils/template';
import {
    AgentEvent,
    type ConversationMessage,
    type CrewConfig,
    CrewEvent,
    type RunOptions,
    type TaskError,
    type TaskOutcome,
    type TaskResult,
    TaskStatus,
    type UsageReport,
} from '../utils/types';
import { trackUsage, UsageTracker } from '../utils/usage';
import {
    type AgentPerformanceRecord,
    buildAgentDescriptions,
    extractTaskKeywords,
    findAgentByAnswer,
    pickHeuristicWinner,
    scoreAgentForTask,
} from './agentSelection';
import {
    generateFinalResponse,
    generateGoalSummary,
    type SynthesisDeps,
} from './synthesis';

/**
 * Options for creating a Crew with custom backends and routing
 */
export interface CrewOptions {
    /** Custom memory backend (default: InMemoryBackend) */
    memoryBackend?: MemoryBackend;
    /** Memory store configuration */
    memoryConfig?: MemoryStoreConfig;
    /**
     * Model router for purpose-based model selection. By default one is built
     * from the environment, with the crew's `model` as its default model.
     */
    modelRouter?: ModelRouter;
    /**
     * How much of the crew's memory an agent gets with its task, in estimated
     * tokens. What is most relevant to the task comes first. Default: 16000
     */
    maxContextTokens?: number;
}

const DEFAULT_MAX_CONTEXT_TOKENS = 16_000;

/** The token limit is what counts; this only keeps the query bounded */
const MAX_CONTEXT_ITEMS = 100;

/**
 * Enhanced Crew class for agent orchestration
 */
export class Crew extends EventEmitter {
    private readonly id: string;
    private readonly goal: string;
    private readonly agents: Map<string, Agent>;
    private readonly memoryStore: MemoryStore;
    private readonly logger: Logger;
    private readonly client: OpenAI;
    private readonly chatHistory: ConversationMessage[];
    /** Messages of the chat history that are in the memory store as well */
    private readonly inMemory = new WeakSet<ConversationMessage>();
    private readonly maxContextTokens: number;
    private readonly taskAssignmentPrompt: string;
    private readonly summarizationPrompt: string;
    private readonly pendingTasks: string[];
    private readonly agentPerformance: Map<string, AgentPerformanceRecord>;
    private readonly modelRouter: ModelRouter;
    private readonly generationParams: GenerationParams;
    /** Undo functions for the listeners added to each agent */
    private readonly stopTracking = new Map<string, () => void>();
    /** Memory writes that have not finished yet */
    private readonly pendingWrites = new Set<Promise<void>>();
    private readonly usage = new UsageTracker();

    /**
     * Create a new Crew instance
     */
    constructor(
        config: CrewConfig,
        client: OpenAI,
        chatHistory: ConversationMessage[] = [],
        options?: CrewOptions,
    ) {
        super();
        this.id = config.id ?? randomUUID();
        this.goal = config.goal;
        this.agents = new Map();
        this.client = client;
        this.chatHistory = [...chatHistory];
        this.maxContextTokens =
            options?.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS;
        this.pendingTasks = [];
        this.agentPerformance = new Map();
        this.generationParams = generationParams(config);

        this.taskAssignmentPrompt =
            config.taskAssignmentPrompt ||
            this.buildDefaultTaskAssignmentPrompt();
        this.summarizationPrompt =
            config.summarizationPrompt ||
            this.buildDefaultSummarizationPrompt();

        this.logger = new Logger('Crew');

        // Initialize memory store with optional custom backend
        this.memoryStore = new MemoryStore(
            options?.memoryBackend,
            options?.memoryConfig,
            this.logger,
        );

        this.modelRouter =
            options?.modelRouter ?? ModelRouter.fromEnv(config.model);
    }

    /**
     * Build default task assignment prompt
     */
    private buildDefaultTaskAssignmentPrompt(): string {
        return dedent`
        Crew Goal: {goal}
        
        Task: {task}
        
        Available Agents:
        {agents}
        
        Based on the task requirements and the available agents' capabilities, 
        which agent is best suited to perform this task? Respond with just the name of the agent.
        If no agent is suitable, respond with "NONE".
    `;
    }

    /**
     * Build default summarization prompt
     */
    private buildDefaultSummarizationPrompt(): string {
        return dedent`
        As an AI assistant, your task is to synthesize the results of multiple tasks performed by a crew of AI agents.
        
        Crew Goal: "{goal}"
        
        Here are the results of the individual tasks:
        
        {results}
        
        Please provide a comprehensive summary that addresses the crew's goal. Your summary should:
        1. Highlight key findings from each task
        2. Identify connections between different tasks
        3. Draw overall implications or conclusions related to the crew's goal
        4. Suggest any potential next steps or areas for further investigation
        
        Format your response as a well-structured report with appropriate headings and subheadings.
        `;
    }

    /**
     * Get the crew's ID
     */
    getId(): string {
        return this.id;
    }

    /**
     * Get the crew's goal
     */
    getGoal(): string {
        return this.goal;
    }

    /**
     * Add an agent to the crew. Replaces an agent with the same name.
     */
    addAgent(agent: Agent): void {
        const agentName = agent.getName();
        this.removeAgent(agentName);
        this.agents.set(agentName, agent);

        // Share the model router with the agent
        agent.setModelRouter(this.modelRouter);

        // Initialize performance tracking for this agent
        if (!this.agentPerformance.has(agentName)) {
            this.agentPerformance.set(agentName, {
                successCount: 0,
                failureCount: 0,
                lastTaskTypes: [],
            });
        }

        // Update shared memory and performance from the agent's events
        const onCompleted = (result: TaskResult) =>
            this.handleTaskCompleted(result);
        const onFailed = (error: TaskError) => this.handleTaskFailed(error);
        agent.on(AgentEvent.TASK_COMPLETED, onCompleted);
        agent.on(AgentEvent.TASK_FAILED, onFailed);
        this.stopTracking.set(agentName, () => {
            agent.off(AgentEvent.TASK_COMPLETED, onCompleted);
            agent.off(AgentEvent.TASK_FAILED, onFailed);
        });
    }

    private handleTaskCompleted(result: TaskResult): void {
        this.storeTaskResult(result.agent, result.task, result.result, {
            status: TaskStatus.COMPLETED,
            timestamp: result.timestamp,
            taskId: result.metadata?.taskId,
            toolsUsed: result.metadata?.toolsUsed,
        });

        // Track success and task keywords for heuristic matching
        const perf = this.agentPerformance.get(result.agent);
        if (perf) {
            perf.successCount++;
            const keywords = extractTaskKeywords(result.task);
            perf.lastTaskTypes = [...keywords, ...perf.lastTaskTypes].slice(
                0,
                10,
            );
        }
    }

    private handleTaskFailed({
        agent,
        task,
        error,
        timestamp,
        metadata,
    }: TaskError): void {
        // Says nothing about the task or the agent
        if (metadata?.cancelled) return;

        this.logger.warn(`Task failed for agent ${agent}: ${task}`, {
            error: error.message,
        });
        this.storeTaskResult(agent, task, `Task failed: ${error.message}`, {
            status: TaskStatus.FAILED,
            timestamp,
            taskId: metadata?.taskId,
        });

        const perf = this.agentPerformance.get(agent);
        if (perf) {
            perf.failureCount++;
        }
    }

    /**
     * Remove an agent from the crew
     */
    removeAgent(agentName: string): boolean {
        this.stopTracking.get(agentName)?.();
        this.stopTracking.delete(agentName);
        return this.agents.delete(agentName);
    }

    /**
     * Get an agent by name
     */
    getAgent(agentName: string): Agent | undefined {
        return this.agents.get(agentName);
    }

    /**
     * Get all agents in the crew
     */
    getAgents(): Agent[] {
        return Array.from(this.agents.values());
    }

    /**
     * Update the chat history
     */
    updateChatHistory(message: ConversationMessage): void {
        this.chatHistory.push(message);
    }

    /**
     * Get the chat history
     */
    getChatHistory(): ConversationMessage[] {
        return [...this.chatHistory];
    }

    /** Add a result that storeTaskResult() has recorded to the chat history */
    private addResultToHistory(content: string, name?: string): void {
        const message: ConversationMessage = {
            role: 'assistant',
            content,
            ...(name ? { name } : {}),
        };
        this.inMemory.add(message);
        this.updateChatHistory(message);
    }

    /**
     * The chat history without the crew's own results. Models get those from
     * the memory store, so sending them here would repeat them.
     */
    private conversation(): ConversationMessage[] {
        return this.chatHistory.filter(
            (message) => !this.inMemory.has(message),
        );
    }

    /**
     * Store a task result in the memory store. Runs in the background; use
     * pendingMemoryWrites() before reading memory back.
     */
    private storeTaskResult(
        agent: string,
        task: string,
        result: string,
        metadata: Record<string, any> = {},
    ): void {
        const taskId = metadata.taskId || randomUUID().split('-')[0];
        const taskSlug = task.slice(0, 30).replace(/\W+/g, '_');
        const itemKey = `task_${taskId}_${taskSlug}`;

        const write: Promise<void> = this.memoryStore
            .set(
                this.id,
                itemKey,
                {
                    taskId,
                    agent,
                    task,
                    result,
                    toolsUsed: metadata.toolsUsed,
                    metadata: {
                        status: metadata.status,
                        timestamp: metadata.timestamp,
                    },
                },
                {
                    tags: metadata.status ? [metadata.status] : [],
                },
            )
            .then(
                () => {},
                (error) => {
                    this.logger.warn('Failed to store task result:', error);
                },
            )
            .finally(() => this.pendingWrites.delete(write));
        this.pendingWrites.add(write);

        this.logger.info('Storing task result:', {
            key: itemKey,
            task: task.slice(0, 50),
            agent,
        });

        this.emit(CrewEvent.MEMORY_UPDATED, {
            crew: this.id,
            key: itemKey,
            agent,
            task,
            timestamp: new Date().toISOString(),
        });
    }

    /** Resolves once all results recorded so far are in the memory store */
    private async pendingMemoryWrites(): Promise<void> {
        await Promise.all(this.pendingWrites);
    }

    /**
     * Get the MemoryStore instance for advanced memory operations
     */
    getMemoryStore(): MemoryStore {
        return this.memoryStore;
    }

    /**
     * Get the ModelRouter instance for model selection
     */
    getModelRouter(): ModelRouter {
        return this.modelRouter;
    }

    /**
     * Get the tokens used for the crew's work so far: choosing agents, their
     * tasks, and final responses. What its agents do apart from that is not
     * included.
     */
    getUsage(): UsageReport {
        return this.usage.report();
    }

    /**
     * Load memory from the backend (useful for persistent backends like JSONFileBackend)
     */
    async loadMemory(): Promise<void> {
        await this.pendingMemoryWrites();
        await this.memoryStore.load(this.id);
        this.logger.info('Memory loaded from backend');
    }

    /**
     * Save memory to the backend (useful for persistent backends like JSONFileBackend)
     */
    async saveMemory(): Promise<void> {
        await this.pendingMemoryWrites();
        await this.memoryStore.save(this.id);
        this.logger.info('Memory saved to backend');
    }

    /**
     * Get memory statistics for this crew
     */
    async getMemoryStats(): Promise<{
        itemCount: number;
        totalTokens: number;
        oldestItem: number | null;
        newestItem: number | null;
        agentCounts: Record<string, number>;
    }> {
        await this.pendingMemoryWrites();
        return this.memoryStore.getStats(this.id);
    }

    /**
     * Build context string from memory for prompt injection
     * @param options - Configuration options
     * @param options.relevanceKeywords - Keywords to score memory relevance against (e.g., from current task)
     */
    async buildMemoryContext(options?: {
        maxTokens?: number;
        maxItems?: number;
        agent?: string;
        tags?: string[];
        relevanceKeywords?: string[];
    }): Promise<string> {
        await this.pendingMemoryWrites();
        return this.memoryStore.buildContext(this.id, {
            maxTokens: options?.maxTokens,
            maxItems: options?.maxItems,
            filter: {
                agent: options?.agent,
                tags: options?.tags,
            },
            relevanceKeywords: options?.relevanceKeywords,
        });
    }

    /**
     * Clear all memory for this crew
     */
    async clearMemory(): Promise<void> {
        await this.pendingMemoryWrites();
        await this.memoryStore.clear(this.id);
        this.logger.info('All memory cleared');
    }

    /**
     * Close the memory store (cleanup resources, flush pending writes)
     */
    async closeMemory(): Promise<void> {
        await this.pendingMemoryWrites();
        await this.memoryStore.close();
        this.logger.info('Memory store closed');
    }

    /**
     * Find a suitable agent for a task using heuristics first, then LLM fallback
     */
    private async findSuitableAgent(
        task: string,
        options: RunOptions,
    ): Promise<Agent | undefined> {
        options.signal?.throwIfAborted();
        if (this.agents.size === 0) return undefined;

        const taskKeywords = extractTaskKeywords(task);
        this.logger.debug('Task keywords:', taskKeywords);

        // Score all agents using heuristics
        const scoredAgents = Array.from(this.agents.values()).map((agent) => ({
            agent,
            score: scoreAgentForTask(
                agent,
                taskKeywords,
                this.agentPerformance.get(agent.getName()),
            ),
        }));

        // Sort by score descending
        scoredAgents.sort((a, b) => b.score - a.score);

        this.logger.debug(
            'Agent scores:',
            scoredAgents.map((s) => ({
                name: s.agent.getName(),
                score: s.score,
            })),
        );

        // Use a clear heuristic winner if there is one
        const winner = pickHeuristicWinner(scoredAgents);
        if (winner) {
            this.logger.info(`Heuristic match: ${winner.getName()}`);
            return winner;
        }

        // Fallback to LLM for ambiguous cases
        this.logger.info(
            'Using LLM for agent selection (heuristics inconclusive)',
        );

        const agents = this.getAgents();
        const prompt = fillTemplate(this.taskAssignmentPrompt, {
            goal: this.goal,
            task,
            agents: buildAgentDescriptions(agents, this.agentPerformance),
        });

        const answer = await requestText(
            this.client,
            {
                model: this.modelRouter.getModel('agent_selection'),
                input: [{ role: 'user', content: prompt }],
                ...this.generationParams,
            },
            this.logger,
            options,
        );
        return findAgentByAnswer(agents, answer);
    }

    /**
     * Add a task to the pending tasks queue
     */
    addTask(task: string): void {
        this.pendingTasks.push(task);
        this.logger.debug(`Task added to queue: ${task}`);
    }

    /**
     * Assign and execute a task using a suitable agent. Rejects when there is
     * no such agent, when the agent fails or when the task is cancelled.
     */
    async assignTask(task: string, options: RunOptions = {}): Promise<string> {
        const tracked = trackUsage(options, this.usage);
        const agent = await this.selectAgent(task, tracked);
        return this.performWith(agent, task, tracked);
    }

    private async selectAgent(
        task: string,
        options: RunOptions,
    ): Promise<Agent> {
        const agent = await this.findSuitableAgent(task, options);
        if (!agent) {
            throw new Error(`No suitable agent found for task: ${task}`);
        }
        return agent;
    }

    private async performWith(
        agent: Agent,
        task: string,
        options: RunOptions,
    ): Promise<string> {
        this.logger.info(`Assigning task to ${agent.getName()}: ${task}`);
        this.emit(CrewEvent.TASK_ASSIGNED, {
            crew: this.id,
            agent: agent.getName(),
            task,
            timestamp: Date.now(),
        });

        // Build memory context for the agent (scored by task relevance)
        const memoryContext = await this.buildMemoryContext({
            maxTokens: this.maxContextTokens,
            maxItems: MAX_CONTEXT_ITEMS,
            relevanceKeywords: extractTaskKeywords(task),
        });

        const result = await agent.performTask(
            task,
            memoryContext,
            this.conversation(),
            options,
        );

        this.addResultToHistory(result, agent.getName());
        return result;
    }

    /** Run a queued task, reporting failure as an outcome instead of throwing */
    private async executeTask(
        task: string,
        options: RunOptions,
    ): Promise<TaskOutcome> {
        const usage = new UsageTracker();
        const tracked = trackUsage(options, this.usage, usage);
        let agent: Agent | undefined;
        try {
            agent = await this.selectAgent(task, tracked);
            const result = await this.performWith(agent, task, tracked);
            return {
                task,
                status: TaskStatus.COMPLETED,
                agent: agent.getName(),
                result,
                usage: usage.report(),
            };
        } catch (error) {
            if (!options.signal?.aborted) {
                this.logger.error(`Error executing task "${task}":`, error);
            }
            return {
                task,
                status: TaskStatus.FAILED,
                agent: agent?.getName(),
                error: toError(error),
                usage: usage.report(),
            };
        }
    }

    /**
     * Execute all pending tasks in sequence, including tasks that are added
     * along the way. Failed tasks do not stop the others. Cancelling fails the
     * running task and leaves the ones after it in the queue.
     *
     * @returns one outcome per task, in the order they ran
     */
    async executeAllTasks(options: RunOptions = {}): Promise<TaskOutcome[]> {
        const outcomes: TaskOutcome[] = [];
        while (this.pendingTasks.length > 0 && !options.signal?.aborted) {
            const task = this.pendingTasks.shift() as string;
            outcomes.push(await this.executeTask(task, options));
        }
        return outcomes;
    }

    /**
     * Execute the currently pending tasks in parallel. Tasks added while they
     * run stay queued for the next call. Cancelling fails all that are running.
     *
     * @returns one outcome per task, in the order they were added
     */
    async executeTasksInParallel(
        options: RunOptions = {},
    ): Promise<TaskOutcome[]> {
        if (options.signal?.aborted) return [];

        const tasks = this.pendingTasks.splice(0);
        return Promise.all(
            tasks.map((task) => this.executeTask(task, options)),
        );
    }

    /**
     * Generate a final response based on all completed tasks
     */
    async provideFinalResponse(
        instruction: string = "Format your response as a concise answer that addresses the crew's goal",
        options: RunOptions = {},
    ): Promise<string> {
        try {
            await this.pendingMemoryWrites();
            const finalResponse = await generateFinalResponse(
                this.synthesisDeps(options),
                this.conversation(),
                instruction,
            );

            if (!finalResponse) {
                throw new Error('No answer generated by the AI assistant');
            }

            this.storeTaskResult('AI Assistant', 'Final Answer', finalResponse);
            this.addResultToHistory(finalResponse);

            return finalResponse;
        } catch (error) {
            if (!options.signal?.aborted) {
                this.logger.error(`Error in creating answer: ${error}`);
            }
            throw error;
        }
    }

    /**
     * Generate a comprehensive summary of all task results
     */
    async achieveCrewGoal(options: RunOptions = {}): Promise<string> {
        this.logger.info(`Crew working towards goal: ${this.goal}`);

        try {
            await this.pendingMemoryWrites();
            const summary = await generateGoalSummary(
                this.synthesisDeps(options),
                this.summarizationPrompt,
            );

            if (!summary) {
                throw new Error('No summary generated by the AI assistant');
            }

            this.storeTaskResult('AI Assistant', 'Final Summary', summary);
            this.emit(CrewEvent.GOAL_ACHIEVED, {
                crew: this.id,
                goal: this.goal,
                summary,
                timestamp: Date.now(),
            });

            return summary;
        } catch (error) {
            if (!options.signal?.aborted) {
                this.logger.error(`Error in creating summary: ${error}`);
            }

            this.emit(CrewEvent.GOAL_FAILED, {
                crew: this.id,
                goal: this.goal,
                error: error instanceof Error ? error.message : String(error),
                timestamp: Date.now(),
            });

            throw error;
        }
    }

    /** Build the dependency bundle for the synthesis helpers */
    private synthesisDeps(options: RunOptions): SynthesisDeps {
        return {
            client: this.client,
            modelRouter: this.modelRouter,
            memoryStore: this.memoryStore,
            crewId: this.id,
            goal: this.goal,
            generationParams: this.generationParams,
            logger: this.logger,
            options: trackUsage(options, this.usage),
        };
    }
}

export default Crew;
