# Cancellation, Time Limits and Token Usage

Agents and crews can run for minutes and send many requests. This guide shows how to stop them, how to limit how long tools may take, and how to find out how many tokens they used.

## Cancelling Work

Every method that calls a model takes an options object as its last argument. Pass an [`AbortSignal`](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal) in it to be able to cancel:

```typescript
const controller = new AbortController();
stopButton.onclick = () => controller.abort(new Error('Stopped by the user'));

const report = await agent.performTask('Write a report', '', [], {
    signal: controller.signal
});
```

When the signal aborts, the request to the model is cancelled and the method rejects with the signal's reason. The agent does not wait for tools that are still running.

For a time limit, use `AbortSignal.timeout()`:

```typescript
const answer = await agent.chat('Summarize this page', '', {
    signal: AbortSignal.timeout(60_000)
});
```

It covers the whole task, with all tool calls and the requests in between.

### What Is Left Behind

- `chat()` and `chatStream()` remove the unanswered message from the history again.
- The task is recorded as `FAILED`, and its `TASK_FAILED` event has `cancelled: true` in its `metadata`.
- Files that were written and other things that tools did are not undone.

### Crews

```typescript
const outcomes = await crew.executeAllTasks({
    signal: AbortSignal.timeout(300_000)
});
```

`executeAllTasks()` does not reject. The task that was running gets a `FAILED` outcome with the signal's reason as its `error`, and the tasks after it stay in the queue. Call the method again to go on with them. `executeTasksInParallel()` returns an outcome for every task, because they all started.

`assignTask()`, `achieveCrewGoal()` and `provideFinalResponse()` reject.

A cancelled task is not stored in the crew's memory and does not count against the agent when the crew chooses one for later tasks.

## Time Limits for Tools

By default, tools may take as long as they need. Set `toolTimeoutMs` to limit every tool call of an agent:

```typescript
const agent = new Agent({
    name: 'Researcher',
    goal: 'Find information',
    toolTimeoutMs: 30_000
}, openai, [new WebScrapeTool()]);
```

When a tool takes longer, the task goes on: the model is told that the tool did not finish in time and can try something else.

The agent stops waiting, but it cannot stop the tool's code. Tools have to do that themselves, with the `signal` they get: see [Cancellation in Custom Tools](./custom-tools.md#cancellation). The built-in tools do so.

## Token Usage

Agents and crews add up the tokens of all their requests:

```typescript
const { requests, inputTokens, outputTokens, byModel } = crew.getUsage();
```

| Field | Description |
|-------|-------------|
| `requests` | Number of requests to a model |
| `inputTokens` | All input tokens, including the next two |
| `cachedInputTokens` | Input tokens read from the prompt cache |
| `cacheWriteTokens` | Input tokens written to the prompt cache |
| `outputTokens` | All output tokens, including the next one |
| `reasoningTokens` | Output tokens used for reasoning |
| `totalTokens` | Input and output tokens |
| `byModel` | The same fields for each model, by its name |

`byModel` is there because models differ in price. To get the cost, multiply by the prices in [OpenAI's price list](https://developers.openai.com/api/docs/pricing).

- `agent.getUsage()` covers everything the agent did, including summaries of its history and reflections.
- `crew.getUsage()` covers the work of the crew: choosing agents, their tasks, and final responses. What you let its agents do directly is not included.

### For a Single Task

The `usage` of a [task outcome](./README.md#task-outcomes) covers that task, including the choice of the agent:

```typescript
for (const { task, usage } of await crew.executeAllTasks()) {
    console.log(`${task}: ${usage.totalTokens} tokens`);
}
```

For an agent, it is in `agent.getTask(id).usage` and in the `metadata` of the `TASK_COMPLETED` and `TASK_FAILED` events.

To follow any other call, pass `onUsage`. It is called after every request:

```typescript
await agent.chat('Hello!', '', {
    onUsage: (model, usage) => console.log(model, usage.totalTokens)
});
```

### What Is Not Counted

- **Cancelled requests.** They may cost something, but the API does not report how much.
- **Tools that call a model themselves**, unless they [report what they used](./custom-tools.md#token-usage). `TextPromptTool` does.
- **Servers that do not report usage.** Their requests count, with 0 tokens.

## See Also

- [Custom Tools](./custom-tools.md) - Creating your own tools
- [Response Streaming](./streaming.md) - Real-time responses
