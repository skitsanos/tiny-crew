import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { Agent } from '../src/Agent';
import { ModelRouter } from '../src/ModelRouter';
import { TextPromptTool } from '../src/Tools/TextPromptTool';
import type { ModelPurpose } from '../src/utils/types';
import { scriptedClient, textResponse } from './utils/scripted-client';

describe('ModelRouter', () => {
    // Store original env values
    const originalEnv: Record<string, string | undefined> = {};

    beforeEach(() => {
        // Save original env values
        originalEnv.DEFAULT_MODEL = process.env.DEFAULT_MODEL;
        originalEnv.MODEL_AGENT_SELECTION = process.env.MODEL_AGENT_SELECTION;
        originalEnv.MODEL_TASK_EXECUTION = process.env.MODEL_TASK_EXECUTION;
        originalEnv.MODEL_REFLECTION = process.env.MODEL_REFLECTION;

        // Clear env for clean tests
        delete process.env.DEFAULT_MODEL;
        delete process.env.MODEL_AGENT_SELECTION;
        delete process.env.MODEL_TASK_EXECUTION;
        delete process.env.MODEL_REFLECTION;
    });

    afterEach(() => {
        // Restore original env values
        if (originalEnv.DEFAULT_MODEL !== undefined) {
            process.env.DEFAULT_MODEL = originalEnv.DEFAULT_MODEL;
        } else {
            delete process.env.DEFAULT_MODEL;
        }
        if (originalEnv.MODEL_AGENT_SELECTION !== undefined) {
            process.env.MODEL_AGENT_SELECTION =
                originalEnv.MODEL_AGENT_SELECTION;
        } else {
            delete process.env.MODEL_AGENT_SELECTION;
        }
        if (originalEnv.MODEL_TASK_EXECUTION !== undefined) {
            process.env.MODEL_TASK_EXECUTION = originalEnv.MODEL_TASK_EXECUTION;
        } else {
            delete process.env.MODEL_TASK_EXECUTION;
        }
        if (originalEnv.MODEL_REFLECTION !== undefined) {
            process.env.MODEL_REFLECTION = originalEnv.MODEL_REFLECTION;
        } else {
            delete process.env.MODEL_REFLECTION;
        }
    });

    test('agents and prompt tools fall back to the same model', async () => {
        const { client, requests } = scriptedClient([textResponse('ok')]);
        const tool = new TextPromptTool(
            { name: 'T', description: 'd', promptTemplate: '{text}' },
            client,
        );

        await new Agent({ name: 'A', goal: 'g' }, client).chat('hi');
        await tool.use({ text: 'hi' });

        const fallback = new ModelRouter().getDefaultModel();
        expect(requests.map((r) => r.model)).toEqual([fallback, fallback]);
    });

    describe('constructor', () => {
        test('should use hardcoded default when no config provided', () => {
            const router = new ModelRouter();
            expect(router.getDefaultModel()).toBe('gpt-6-luna');
        });

        test('should use provided default model', () => {
            const router = new ModelRouter({ defaultModel: 'gpt-6.2-sol' });
            expect(router.getDefaultModel()).toBe('gpt-6.2-sol');
        });

        test('should store purpose-specific models', () => {
            const router = new ModelRouter({
                defaultModel: 'gpt-6.2-sol',
                models: {
                    agent_selection: 'gpt-6-luna',
                    reflection: 'gpt-6.1-terra',
                },
            });

            expect(router.getModel('agent_selection')).toBe('gpt-6-luna');
            expect(router.getModel('reflection')).toBe('gpt-6.1-terra');
            expect(router.getModel('task_execution')).toBe('gpt-6.2-sol'); // Falls back to default
        });
    });

    describe('fromEnv', () => {
        test('should use hardcoded default when DEFAULT_MODEL not set', () => {
            const router = ModelRouter.fromEnv();
            expect(router.getDefaultModel()).toBe('gpt-6-luna');
        });

        test('should use DEFAULT_MODEL from environment', () => {
            process.env.DEFAULT_MODEL = 'gpt-6.2-sol';
            const router = ModelRouter.fromEnv();
            expect(router.getDefaultModel()).toBe('gpt-6.2-sol');
        });

        test('should load purpose-specific models from environment', () => {
            process.env.DEFAULT_MODEL = 'gpt-6.2-sol';
            process.env.MODEL_AGENT_SELECTION = 'gpt-6-luna';
            process.env.MODEL_REFLECTION = 'gpt-6.1-terra';

            const router = ModelRouter.fromEnv();

            expect(router.getModel('agent_selection')).toBe('gpt-6-luna');
            expect(router.getModel('reflection')).toBe('gpt-6.1-terra');
            expect(router.getModel('task_execution')).toBe('gpt-6.2-sol');
        });
    });

    describe('getModel', () => {
        test('should return purpose-specific model when configured', () => {
            const router = new ModelRouter({
                defaultModel: 'gpt-6.2-sol',
                models: {
                    agent_selection: 'gpt-6-luna',
                },
            });

            expect(router.getModel('agent_selection')).toBe('gpt-6-luna');
        });

        test('should fall back to default when purpose not configured', () => {
            const router = new ModelRouter({
                defaultModel: 'gpt-6.2-sol',
                models: {
                    agent_selection: 'gpt-6-luna',
                },
            });

            expect(router.getModel('task_execution')).toBe('gpt-6.2-sol');
            expect(router.getModel('reflection')).toBe('gpt-6.2-sol');
        });

        test('should work for all defined purposes', () => {
            const purposes: ModelPurpose[] = [
                'agent_selection',
                'task_execution',
                'tool_synthesis',
                'final_response',
                'goal_achievement',
                'reflection',
                'summarization',
                'translation',
                'planning',
            ];

            const router = new ModelRouter({
                defaultModel: 'gpt-6-luna',
            });

            for (const purpose of purposes) {
                expect(router.getModel(purpose)).toBe('gpt-6-luna');
            }
        });
    });

    describe('resolveModel', () => {
        test('should return override when provided', () => {
            const router = new ModelRouter({
                defaultModel: 'gpt-6.2-sol',
                models: {
                    agent_selection: 'gpt-6-luna',
                },
            });

            expect(router.resolveModel('agent_selection', 'custom-model')).toBe(
                'custom-model',
            );
        });

        test('should return purpose model when no override', () => {
            const router = new ModelRouter({
                defaultModel: 'gpt-6.2-sol',
                models: {
                    agent_selection: 'gpt-6-luna',
                },
            });

            expect(router.resolveModel('agent_selection')).toBe('gpt-6-luna');
        });

        test('should return default when no override and no purpose model', () => {
            const router = new ModelRouter({ defaultModel: 'gpt-6.2-sol' });

            expect(router.resolveModel('task_execution')).toBe('gpt-6.2-sol');
        });
    });

    describe('hasModelFor', () => {
        test('should return true for configured purposes', () => {
            const router = new ModelRouter({
                defaultModel: 'gpt-6.2-sol',
                models: {
                    agent_selection: 'gpt-6-luna',
                },
            });

            expect(router.hasModelFor('agent_selection')).toBe(true);
        });

        test('should return false for unconfigured purposes', () => {
            const router = new ModelRouter({
                defaultModel: 'gpt-6.2-sol',
                models: {
                    agent_selection: 'gpt-6-luna',
                },
            });

            expect(router.hasModelFor('task_execution')).toBe(false);
        });
    });

    describe('getConfiguredModels', () => {
        test('should return all configured models including default', () => {
            const router = new ModelRouter({
                defaultModel: 'gpt-6.2-sol',
                models: {
                    agent_selection: 'gpt-6-luna',
                    reflection: 'gpt-6.1-terra',
                },
            });

            const configured = router.getConfiguredModels();

            expect(configured.default).toBe('gpt-6.2-sol');
            expect(configured.agent_selection).toBe('gpt-6-luna');
            expect(configured.reflection).toBe('gpt-6.1-terra');
            expect(configured.task_execution).toBeUndefined();
        });

        test('should return only default when no purpose models configured', () => {
            const router = new ModelRouter({ defaultModel: 'gpt-6.2-sol' });

            const configured = router.getConfiguredModels();

            expect(Object.keys(configured)).toEqual(['default']);
            expect(configured.default).toBe('gpt-6.2-sol');
        });
    });

    describe('validation', () => {
        test('should trim whitespace from model names', () => {
            const router = new ModelRouter({
                defaultModel: '  gpt-6.2-sol  ',
                models: {
                    agent_selection: '  gpt-6-luna  ',
                },
            });

            expect(router.getDefaultModel()).toBe('gpt-6.2-sol');
            expect(router.getModel('agent_selection')).toBe('gpt-6-luna');
        });

        test('should ignore empty model names', () => {
            const router = new ModelRouter({
                defaultModel: 'gpt-6.2-sol',
                models: {
                    agent_selection: '',
                    reflection: '   ',
                },
            });

            // Empty models should fall back to default
            expect(router.getModel('agent_selection')).toBe('gpt-6.2-sol');
            expect(router.getModel('reflection')).toBe('gpt-6.2-sol');
            expect(router.hasModelFor('agent_selection')).toBe(false);
        });

        test('should fall back to hardcoded default for empty defaultModel', () => {
            const router = new ModelRouter({
                defaultModel: '',
            });

            expect(router.getDefaultModel()).toBe('gpt-6-luna');
        });

        test('should accept any non-empty model name', () => {
            // Without an allowlist, arbitrary names are accepted as-is
            const router = new ModelRouter({
                defaultModel: 'my-custom-model',
                models: {
                    agent_selection: 'another-custom-model',
                },
            });

            expect(router.getDefaultModel()).toBe('my-custom-model');
            expect(router.getModel('agent_selection')).toBe(
                'another-custom-model',
            );
        });

        test('should validate against allowlist when provided', () => {
            const router = new ModelRouter({
                defaultModel: 'gpt-6.2-sol',
                models: {
                    agent_selection: 'gpt-6-luna',
                    reflection: 'unknown-model', // Not in allowlist
                },
                allowedModels: ['gpt-6.2-sol', 'gpt-6-luna', 'gpt-6.1-terra'],
            });

            // All models should still be set (validation is warnings only)
            expect(router.getDefaultModel()).toBe('gpt-6.2-sol');
            expect(router.getModel('agent_selection')).toBe('gpt-6-luna');
            expect(router.getModel('reflection')).toBe('unknown-model');
        });
    });
});
