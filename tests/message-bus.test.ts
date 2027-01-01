/**
 * Regression tests for MessageBus request/reply and handler delivery
 */

import { describe, expect, it } from 'bun:test';

import { Agent } from '@tinycrew/Agent';
import { MessageBus, MessageBusEvent } from '@tinycrew/Agent/MessageBus';

import { scriptedClient } from './utils/scripted-client';

describe('sendAndWait', () => {
    it('resolves overlapping requests from a sender that is not registered', async () => {
        const bus = new MessageBus();
        bus.registerAgent('Fast', async (ctx) => {
            await Bun.sleep(5);
            ctx.reply('fast');
        });
        bus.registerAgent('Slow', async (ctx) => {
            await Bun.sleep(20);
            ctx.reply('slow');
        });

        const replies = await Promise.all([
            bus.sendAndWait('Outsider', 'Fast', 'hi', {}, 200),
            bus.sendAndWait('Outsider', 'Slow', 'hi', {}, 200),
        ]);

        expect(replies.map((r) => r.content)).toEqual(['fast', 'slow']);
        expect(bus.isAgentRegistered('Outsider')).toBe(false);
        expect(bus.getQueueLength('Outsider')).toBe(0);
    });

    it('rejects pending requests when the bus is reset', async () => {
        const bus = new MessageBus();
        bus.registerAgent('Silent', () => {});
        const pending = bus.sendAndWait('A', 'Silent', 'hi', {}, 5000);

        bus.reset();

        const outcome = await Promise.race([
            pending.catch((error: Error) => error.message),
            Bun.sleep(100).then(() => 'still pending'),
        ]);
        expect(outcome).toContain('reset');
    });
});

describe('handlers', () => {
    function connectedAgent(bus: MessageBus): Agent {
        const agent = new Agent(
            { name: 'Receiver', goal: 'g' },
            scriptedClient([]).client,
        );
        agent.connectToMessageBus(bus);
        return agent;
    }

    it('runs every handler when one unsubscribes itself', async () => {
        const bus = new MessageBus();
        const agent = connectedAgent(bus);
        const calls: string[] = [];
        const off = agent.onMessage(() => {
            calls.push('once');
            off();
        });
        agent.onMessage(() => {
            calls.push('always');
        });

        bus.send('Sender', 'Receiver', 'hi');
        await Bun.sleep(5);

        expect(calls).toEqual(['once', 'always']);
    });

    it('runs the remaining handlers when one throws, and reports the failure', async () => {
        const bus = new MessageBus();
        const agent = connectedAgent(bus);
        const calls: string[] = [];
        let failure: Error | undefined;
        bus.on(MessageBusEvent.MESSAGE_FAILED, (e) => {
            failure = e.error;
        });
        agent.onMessage(() => {
            throw new Error('broken handler');
        });
        agent.onMessage(() => {
            calls.push('second');
        });

        bus.send('Sender', 'Receiver', 'hi');
        await Bun.sleep(5);

        expect(calls).toEqual(['second']);
        expect(failure?.message).toBe('broken handler');
    });
});
