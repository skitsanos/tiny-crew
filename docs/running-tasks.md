# Cancellation and Time Limits

Agents and crews can run for minutes. This guide shows how to stop them and how to limit how long tools may take.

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

## See Also

- [Custom Tools](./custom-tools.md) - Creating your own tools
- [Response Streaming](./streaming.md) - Real-time responses
