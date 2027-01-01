import type OpenAI from 'openai';

import type { ModelRouter } from '../../ModelRouter';
import { FALLBACK_MODEL } from '../../utils/fallbackModel';
import Logger from '../../utils/logger';
import { generationParams, requestText } from '../../utils/responseHelpers';
import type {
    ModelPurpose,
    Tool,
    ToolContext,
    ToolParameter,
    ToolSchema,
} from '../../utils/types';

export interface TextPromptConfig {
    name: string;
    description: string;
    /**
     * Prompt with placeholders that are filled from the tool's arguments:
     * - `{text}`: the input text
     * - `{name}` or `{name|default}`: an option; left as it is when it has
     *   neither a value nor a default
     * - `{options.name}`: an option; left out when it has no value
     */
    promptTemplate: string;
    systemPrompt?: string;
    /** Model for this tool (overrides the model router) */
    model?: string;
    temperature?: number;
    maxTokens?: number;
    /** Purpose for model routing (default: 'summarization') */
    purpose?: ModelPurpose;
    /** Optional model router for purpose-based model selection */
    modelRouter?: ModelRouter;
}

interface TextPromptArgs {
    text: string;
    [key: string]: any; // Additional parameters that can be used in the prompt template
}

const PLACEHOLDER = /\{(options\.)?(\w+)(?:\|([^}]*))?\}/g;

/** Describe the options a template refers to, so that a model can set them */
function describeOptions(template: string): Record<string, ToolParameter> {
    const options: Record<string, ToolParameter> = {};
    for (const [, , name, fallback] of template.matchAll(PLACEHOLDER)) {
        if (!name || name === 'text') continue;
        options[name] = {
            type: 'string',
            description: fallback
                ? `Value for "${name}" in the prompt (default: ${fallback})`
                : `Value for "${name}" in the prompt`,
        };
    }
    return options;
}

/** A named argument, or undefined if it is missing or null */
function readArgument(args: unknown, name: string): string | undefined {
    if (typeof args !== 'object' || args === null) return undefined;
    if (!Object.hasOwn(args, name)) return undefined;

    const value = (args as Record<string, unknown>)[name];
    if (value === undefined || value === null) return undefined;
    return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/**
 * TextPromptTool - A configurable tool for text transformations using LLM prompts
 * Similar to Semantic Kernel's prompt functions
 */
export class TextPromptTool implements Tool {
    public readonly name: string;
    public readonly description: string;
    public readonly schema: ToolSchema;
    public readonly parallel = true;
    private readonly promptTemplate: string;
    private readonly systemPrompt: string;
    private readonly model?: string;
    private readonly temperature?: number;
    private readonly maxTokens?: number;
    private readonly logger: Logger;
    private readonly client: OpenAI;
    private readonly purpose: ModelPurpose;
    private readonly modelRouter?: ModelRouter;

    constructor(config: TextPromptConfig, client: OpenAI, logger?: Logger) {
        this.name = config.name;
        this.description = config.description;
        this.promptTemplate = config.promptTemplate;
        this.systemPrompt =
            config.systemPrompt ||
            'You are a helpful assistant that processes text according to instructions.';
        this.model = config.model;
        this.temperature = config.temperature; // undefined if not set
        this.maxTokens = config.maxTokens; // undefined if not set
        this.purpose = config.purpose || 'summarization';
        this.modelRouter = config.modelRouter;
        this.client = client;
        this.logger = logger || new Logger(`TextPromptTool-${this.name}`);

        const options = describeOptions(config.promptTemplate);
        const hasOptions = Object.keys(options).length > 0;
        this.schema = {
            name: this.name,
            description: this.description,
            parameters: {
                type: 'object',
                properties: {
                    text: {
                        type: 'string',
                        description: 'The input text to process',
                    },
                    ...(hasOptions
                        ? {
                              options: {
                                  type: 'object',
                                  description:
                                      'Additional options for text processing',
                                  properties: options,
                              },
                          }
                        : {}),
                },
                required: ['text'],
            },
        };
    }

    /**
     * Says why validateInput() rejects arguments
     */
    public explainInvalidInput({ text }: TextPromptArgs): string | undefined {
        return text && typeof text === 'string'
            ? undefined
            : 'text must be a string that is not empty';
    }

    /**
     * Validates the input arguments
     */
    public validateInput(args: TextPromptArgs): boolean {
        const reason = this.explainInvalidInput(args);
        if (reason) this.logger.warn(reason);
        return !reason;
    }

    /**
     * Returns the capabilities of this tool
     */
    public getCapabilities(): string[] {
        return [
            'text_processing',
            'llm_prompt_execution',
            this.name.toLowerCase(),
        ];
    }

    /**
     * Get the model to use for this tool
     */
    private getModel(): string {
        return (
            this.modelRouter?.resolveModel(this.purpose, this.model) ??
            (this.model || process.env.DEFAULT_MODEL || FALLBACK_MODEL)
        );
    }

    /**
     * Populate the template with values from args
     */
    private populateTemplate(template: string, args: TextPromptArgs): string {
        return template.replace(
            PLACEHOLDER,
            (placeholder, optionsPrefix, name, fallback) => {
                const value =
                    (optionsPrefix ? undefined : readArgument(args, name)) ??
                    readArgument(args.options, name);
                return value ?? fallback ?? (optionsPrefix ? '' : placeholder);
            },
        );
    }

    /**
     * Process text using the configured prompt template
     */
    public async use(
        args: TextPromptArgs,
        context?: ToolContext,
    ): Promise<string> {
        if (!this.validateInput(args)) {
            const reason = this.explainInvalidInput(args);
            throw new Error(
                `Invalid arguments for ${this.name}${reason ? `: ${reason}` : ''}`,
            );
        }

        try {
            this.logger.debug(`Processing text with ${this.name}`, {
                textLength: args.text.length,
                args: Object.keys(args).filter((k) => k !== 'text'),
            });

            // Populate the prompt template with args
            const populatedPrompt = this.populateTemplate(
                this.promptTemplate,
                args,
            );

            const result = await requestText(
                this.client,
                {
                    model: this.getModel(),
                    input: [
                        { role: 'system', content: this.systemPrompt },
                        { role: 'user', content: populatedPrompt },
                    ],
                    ...generationParams({
                        temperature: this.temperature,
                        maxTokens: this.maxTokens,
                    }),
                },
                this.logger,
                { signal: context?.signal, onUsage: context?.reportUsage },
            );
            if (!result) {
                throw new Error('Empty response from LLM');
            }

            this.logger.debug(`Successfully processed text with ${this.name}`, {
                inputLength: args.text.length,
                outputLength: result.length,
            });

            return result;
        } catch (error) {
            if (!context?.signal.aborted) {
                this.logger.error(
                    `Error processing text with ${this.name}:`,
                    error,
                );
            }
            throw error;
        }
    }
}

export default TextPromptTool;
