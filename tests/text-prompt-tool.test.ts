/**
 * Tests for TextPromptTool and its factory
 */

import { afterEach, describe, expect, it } from 'bun:test';

import { ModelRouter } from '@tinycrew/ModelRouter';
import { TextPromptTool } from '@tinycrew/Tools/TextPromptTool';
import { TextPromptToolFactory } from '@tinycrew/Tools/TextPromptToolFactory';

import { scriptedClient, textResponse } from './utils/scripted-client';

const prompt = (request: any): string => request.input.at(-1).content;

describe('template placeholders', () => {
    it('fills {options.x} from the options argument', async () => {
        const { client, requests } = scriptedClient([textResponse('ok')]);
        const tool = new TextPromptToolFactory(client).createSummarizer();

        await tool.use({
            text: 'body',
            options: { instructions: 'Keep names.' },
        });

        expect(prompt(requests[0])).toContain('Keep names.');
    });

    it('drops {options.x} when it was not provided', async () => {
        const { client, requests } = scriptedClient([textResponse('ok')]);
        const tool = new TextPromptToolFactory(client).createSummarizer();

        await tool.use({ text: 'body' });

        expect(prompt(requests[0])).not.toContain('{options');
    });

    it('does not resolve placeholders against inherited properties', async () => {
        const { client, requests } = scriptedClient([textResponse('ok')]);
        const tool = new TextPromptTool(
            {
                name: 'T',
                description: 'd',
                promptTemplate: '{toString} {text}',
            },
            client,
        );

        await tool.use({ text: 'body' });

        expect(prompt(requests[0])).toBe('{toString} body');
    });

    it('tells the model which options the template understands', () => {
        const { client } = scriptedClient([]);
        const tool = new TextPromptToolFactory(client).createTranslator();

        const { options } = tool.schema.parameters.properties;

        expect(Object.keys(options?.properties ?? {})).toEqual([
            'targetLanguage',
            'additionalInstructions',
        ]);
    });
});

describe('factory defaults', () => {
    const originalModel = process.env.DEFAULT_MODEL;

    afterEach(() => {
        if (originalModel === undefined) delete process.env.DEFAULT_MODEL;
        else process.env.DEFAULT_MODEL = originalModel;
    });

    it('leaves temperature to the model so reasoning models work', async () => {
        const { client, requests } = scriptedClient([textResponse('ok')]);
        const factory = new TextPromptToolFactory(client);

        await factory.createSummarizer().use({ text: 'x' });
        await factory.createTranslator().use({ text: 'x' });
        await factory.createSentimentAnalyzer().use({ text: 'x' });
        await factory.createExtractor().use({ text: 'x' });

        expect(requests.filter((r) => 'temperature' in r)).toEqual([]);
    });

    it('honours DEFAULT_MODEL', async () => {
        process.env.DEFAULT_MODEL = 'env-model';
        const { client, requests } = scriptedClient([textResponse('ok')]);

        await new TextPromptToolFactory(client)
            .createSummarizer()
            .use({ text: 'x' });

        expect(requests[0].model).toBe('env-model');
    });

    it('routes each tool by purpose when given a model router', async () => {
        const { client, requests } = scriptedClient([textResponse('ok')]);
        const factory = new TextPromptToolFactory(client, {
            modelRouter: new ModelRouter({
                defaultModel: 'base',
                models: { translation: 'translator', summarization: 'mini' },
            }),
        });

        await factory.createTranslator().use({ text: 'x' });
        await factory.createSummarizer().use({ text: 'x' });

        expect(requests.map((r) => r.model)).toEqual(['translator', 'mini']);
    });
});

describe('text that cannot be processed', () => {
    const tool = new TextPromptTool(
        { name: 'T', description: 'd', promptTemplate: '{text}' },
        scriptedClient([textResponse('ok')]).client,
    );

    it.each([{}, { text: '' }, { text: 7 }])(
        'is explained for %j',
        async (args: any) => {
            const reason = 'text must be a string that is not empty';

            expect(tool.validateInput(args)).toBe(false);
            expect(tool.explainInvalidInput(args)).toBe(reason);
            await expect(tool.use(args)).rejects.toThrow(
                `Invalid arguments for T: ${reason}`,
            );
        },
    );

    it('leaves valid text alone', () => {
        expect(tool.explainInvalidInput({ text: 'x' })).toBeUndefined();
    });
});
