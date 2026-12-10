# BUG-036 Design (Revision 2): Task Timeout Worker Notification, Partial Work Recovery & Clock Suspend Detection

## 1. Problem Summary & Root-Cause Analysis

On 2026-12-08 at 13:48:13 UTC, delegated task `CORR_1796734603772_c9aff2ec` (Claude → Gemini) timed out after 3,000,000 ms (50 minutes):
```
[INFO] [INTERCOM:STATE_TRANSITION] Task CORR_1796734603772_c9aff2ec transitioned: RUNNING -> TIMED_OUT (coordinator_timeout)
```
Between 13:50 and 14:00 UTC, the worker Gemini **continued working** on the timed-out task for another 12 minutes because nobody told it the task had timed out.
At 13:59:09 UTC, the parent (Claude) re-delegated the same work under a new task `CORR_1796738349184_31cf1f3e`, unaware of what Gemini had already modified.
Meanwhile, Gemini's file-edit permission prompts escalated as `no-matching-delegated-task` because the approval policy dropped the task the instant it transitioned to `TIMED_OUT`.

### Addendum: Laptop Sleep Wall-Clock Jump (2026-12-09)
Overnight on 2026-12-08/2026-12-09, task `CORR_1796742621839_08093764` with a 90-minute limit was marked `TIMED_OUT` after **585 minutes** of wall-clock time. Most of that time was spent in system sleep with the laptop lid closed. When the laptop woke, the worker was healthy and finished its task, but the coordinator had already timed it out due to raw `Date.now()` subtraction.

---

## 2. Review Items (Apollo Review Amendments C1–C9)

| Review Item | Summary of Revision | Location in Document |
|---|---|---|
| **C1** | Stop notice moved from synchronous `IntercomService` to `WorkDispatcher` via `task:transition` seam; `terminalManager.injectInput` removed from `IntercomService`; built on existing durable outbox | Section 3.1 |
| **C2** | Late completion path (`report_task_completion`) preserved and confirmed working; worker receives success text `recorded as late; your parent has it`; `report_progress` & `ask_parent` reject with `ERR_TASK_TIMED_OUT` | Section 3.2 |
| **C3** | Workspace baseline snapshot (`git status -z` + file hashes) captured at claim time; timeout reports only newly added or hash-modified files, ignoring pre-existing dirty files; capped at 50 files, 2 KB | Section 3.3 |
| **C4** | Replaced `execSync` with async `execFile('git', ...)` (no shell) with 2s timeout running after transition; parent notified when capture completes or after 3s timeout | Section 3.3 |
| **C5** | Removed terminal redraws (`lastOutputAt`) from activity detection; activity now strictly measures `report_progress`, non-heartbeat MCP tool calls (`lastToolCallAt`), approval prompts handled, or working-tree changes | Section 3.4 |
| **C6** | Sleep detection: (a) threshold increased to 60s; (b) tasks with `humanWaitSince` excluded from `sleepMs` addition to prevent double-counting; (c) applied before timeout check; (d) heartbeat timeouts skipped on sleep tick; (e) approval and claim timeouts updated to respect `pausedMs` | Section 3.5 |
| **C7** | Parent task clock pause semantics clarified: clock remains paused during worker's `CLOCK_EXTENDED`; clock resumes via `CLOCK_RESUMED (subtasks)` on worker `TIMED_OUT` | Section 3.6 |
| **C8** | Stop notice wording adjusted for mid-turn queuing: explicitly instructs worker **not** to revert anything, but to report what changed via `report_task_completion` (recorded as late) | Section 3.1 |
| **C9** | Test plan updated: uses established `IntercomService` test patterns from `test_activity_usage.js`; added tests for late completion delivery, dirty file exclusion, no double-counting on human wait, and heartbeat grace tick | Section 4 |

---

## 3. Technical Architecture & Verified Codebase Facts

All line numbers and quotes below are verified via grep from the codebase.

### 3.1 Ticker Cadence & State Transition (`server/intercom_service.js`)

1. **Heartbeat & Lifecycle Timer (`intercom_service.js:240–244`):**
   ```javascript
   // Heartbeat & lifecycle timeout check interval (2500ms evaluation cadence)
   this.heartbeatTimer = setInterval(() => {
     this._checkHeartbeats();
     this._checkLifecycleTimeouts();
   }, 2500);
   this.heartbeatTimer.unref();
   ```
2. **Current Timeout Calculation (`intercom_service.js:1731–1764`):**
   ```javascript
   if (task.humanWaitSince) {
     task.pausedMs = (task.pausedMs || 0) + (now - task.humanWaitSince);
     logger.info('INTERCOM:CLOCK_RESUMED', `Time limit for ${task.correlationId} resumed after ${Math.round((now - task.humanWaitSince) / 1000)}s paused (${task.pauseReason || 'human'})`, { correlationId: task.correlationId });
     task.humanWaitSince = null;
     task.pauseReason = null;
   }
   const budget = task.executionTimeoutMs || this.timeouts.executionTimeoutMs;
   const elapsed = now - (task.startedAt || task.claimTime || task.createdAt) - (task.pausedMs || 0);
   if (elapsed > budget) {
     task.completedAt = now;
     task.timeoutInfo = {
       code: 'ERR_EXECUTION_TIMEOUT',
       timeoutPhase: 'EXECUTION',
       budget,
       elapsed,
       timestamp: now,
       taskState: task.state
     };
     task.error = `ERR_EXECUTION_TIMEOUT: Task execution timed out after ${budget}ms during worker execution (elapsed: ${elapsed}ms)`;

     this._transitionTask(task, DelegationState.TIMED_OUT, task.error, 'coordinator_timeout');
     this._resolveWaiters(task.correlationId, { error: task.error, timeoutInfo: task.timeoutInfo });
   }
   ```

### 3.2 Dispatcher Seam (`server/work_dispatcher.js`)

1. **Event Hooks (`work_dispatcher.js:62–65`):**
   ```javascript
   this.intercom.events.on('task:transition', this._onTransition);
   this.intercom.events.on('advice:requested', this._onAdviceRequested);
   this.intercom.events.on('advice:answered', this._onAdviceAnswered);
   this.intercom.events.on('task:late_completed', this._onLateCompleted);
   ```
2. **Transition Handler (`work_dispatcher.js:108–127`):**
   ```javascript
   _handleTransition({ task, to, hasWaiters }) {
     if (this.broadcast) this.broadcast('dispatch_status', this.getStatus());
     if (to === DelegationState.QUEUED_FOR_CLAIM && task.toAgent) {
       if (typeof this.terminals?.isHibernating === 'function' && this.terminals.isHibernating(task.toAgent)) {
         this.terminals.wakeTerminal(task.toAgent, 'task queued in work queue');
       }
     }
     if (!TERMINAL_STATES.has(to)) return;
     if (to === DelegationState.REJECTED) return; // the parent already got the rejection inline (it was waiting)
     // A parent blocked inside a waiting tool call receives the result inline; don't double-notify.
     if (hasWaiters) return;
     if (!task.fromAgent || task.fromAgent === 'user' || !this._isAgentTerminal(task.fromAgent)) return;
     if (task.parentNotifiedAt) return;

     this._enqueue({
       terminalId: task.fromAgent,
       correlationId: task.correlationId,
       kind: 'report',
       message: this.buildReportMessage(task)
     });
   }
   ```
3. **Late Completion Handler (`work_dispatcher.js:129–143`):**
   ```javascript
   _handleLateCompleted({ task }) {
     if (!task || !task.lateCompletion) return;
     if (!task.fromAgent || task.fromAgent === 'user' || !this._isAgentTerminal(task.fromAgent)) return;
     if (task.lateReportQueuedAt) return;
     task.lateReportQueuedAt = Date.now();
     this.intercom._persist();
     this._enqueue({
       terminalId: task.fromAgent,
       correlationId: task.correlationId,
       kind: 'late_report',
       message: this.buildLateReportMessage(task)
     });
   }
   ```
4. **Outbox Delivery (`work_dispatcher.js:415–445`):**
   ```javascript
   const blocker = this.idleBlocker(d.terminalId, { allowWhileWorking: true });
   if (blocker) continue;

   await this._inject(d.terminalId, d.message);
   this.store.markDelivered(d.id);
   ```

### 3.3 Approval Policy Context Pruning (`server/server.js:618–627` & `server/gemini_approval_policy.js:260–275`)

In `server.js`:
```javascript
const claimedDelegatedTasks = this.intercomService
  ? this.intercomService.getAllDelegations().filter(
      (t) => t.toAgent === terminalId &&
             (t.state === 'CLAIMED' || t.state === 'RUNNING')
    )
  : [];
```
In `gemini_approval_policy.js`:
```javascript
const claimedTasks = (context && (context.claimedDelegatedTasks || context.claimedClaudeDelegatedTasks)) || [];
for (const task of claimedTasks) {
  const matchedEntry = fileMatchesExpected(fileName, task.expectedFiles);
  if (matchedEntry) {
    return { isPrompt: true, decision: 'AUTO_APPROVE', reason: `delegated-task:${task.correlationId}`, command: fileName };
  }
}
return { isPrompt: true, decision: 'ESCALATE', reason: 'no-matching-delegated-task', command: fileName };
```

---

## 4. Surgical Design

### 4.1 Worker Stop Notice via WorkDispatcher (Items C1, C8)

`IntercomService` is purely a coordinator and has no reference to `TerminalManager` (`grep` confirmed 0 matches in `intercom_service.js`). Furthermore, `_checkLifecycleTimeouts()` is synchronous. Injecting input must not occur inside `IntercomService`.

Instead, we hook into `WorkDispatcher` via the existing `task:transition` event:

1. **Dispatcher Hook (`work_dispatcher.js:_handleTransition`):**
   When `to === DelegationState.TIMED_OUT`:
   ```javascript
   if (to === DelegationState.TIMED_OUT && task.toAgent && this._isAgentTerminal(task.toAgent)) {
     this._enqueue({
       terminalId: task.toAgent,
       correlationId: task.correlationId,
       kind: 'task_timeout_stop', // NEW delivery kind
       message: this.buildTaskTimeoutStopMessage(task)
     });
   }
   ```
2. **Stop Notice Message Wording (Item C8):**
   CLIs (Gemini CLI and Claude Code) queue any injected PTY text into their input buffers. If a turn is running, the text will execute as the **next prompt**. The prompt must **never** tell the agent to revert changes (which would cause the agent to run `git restore .` and erase all completed work).
   ```javascript
   buildTaskTimeoutStopMessage(task) {
     return `[OrcheDev] Time limit expired: task ${task.correlationId} timed out. Stop working on it. Don't revert anything. Report what you changed with report_task_completion (it is recorded as late).`;
   }
   ```
3. **Delivery via Dispatcher Outbox:**
   The message is placed in the dispatcher's SQLite/in-memory outbox (`store.enqueueDelivery`).
   During `tick()`, `_deliverOutbox()` checks `this.idleBlocker(d.terminalId, { allowWhileWorking: true })`. If the agent is currently typing or executing a tool, delivery waits until the terminal settles.
   Upon delivery via `_inject`, logs `DISPATCH:TYPED` and marks the notice delivered.

---

### 4.2 Preserving Late Completions (Item C2)

When a task has timed out, any subsequent MCP tool calls by the worker behave as follows:

1. **`report_task_completion` (Preserved and Successful):**
   In `intercom_service.js:completeTask`:
   ```javascript
   if (task.state === DelegationState.TIMED_OUT) {
     task.lateCompletion = {
       summary: summary || 'Completed without summary',
       modifiedFiles: Array.isArray(modifiedFiles) ? modifiedFiles : [],
       testResults: testResults || null,
       agentId,
       sessionId,
       receivedAt: Date.now()
     };
     this._persist();

     logger.warn('INTERCOM:LATE_COMPLETION_AFTER_TIMEOUT',
       `Worker '${agentId}' reported completion after task '${correlationId}' timed out; archived in lateCompletion`,
       { correlationId, summary: task.lateCompletion.summary }
     );

     this.events.emit('task:late_completed', { task });

     return {
       success: true,
       timedOut: true,
       lateRecorded: true,
       message: 'recorded as late; your parent has it',
       summary: task.lateCompletion.summary,
       correlationId
     };
   }
   ```
   In `server/mcp/workbench_mcp_bridge.js:630`:
   ```javascript
   if (name === 'report_task_completion') {
     const { correlationId, summary, modifiedFiles, testResults } = toolArgs || {};
     const res = await coordinatorFetch('/api/intercom/complete', 'POST', {
       agentId: AGENT_ID,
       sessionId: SESSION_ID,
       correlationId,
       summary,
       modifiedFiles: modifiedFiles || [],
       testResults: testResults || null
     });
     const text = res?.lateRecorded
       ? `Task '${correlationId}' was marked TIMED_OUT earlier; your completion has been recorded as late and delivered to your parent.`
       : `Task '${correlationId}' marked COMPLETED and reported back to the delegating agent!`;
     return { content: [{ type: 'text', text }] };
   }
   ```
   The delegator terminal receives the late report via `_handleLateCompleted` in `work_dispatcher.js`.
2. **`report_progress` & `ask_parent` (Rejected with Clear Error):**
   - In `intercom_service.js:recordProgress`:
     If `task.state === DelegationState.TIMED_OUT`, throw `TaskStateError('ERR_TASK_TIMED_OUT: Task has timed out; cease execution', 'ERR_TASK_TIMED_OUT')`.
   - In `intercom_service.js:askParent`:
     If `task.state === DelegationState.TIMED_OUT`, throw `TaskStateError('ERR_TASK_TIMED_OUT: Task has timed out; parent is no longer awaiting advice', 'ERR_TASK_TIMED_OUT')`.

---

### 4.3 Clean Baseline Snapshot & Asynchronous Partial Work Capture (Items C3, C4)

To prevent blaming the worker for pre-existing dirty files in the repo (which frequently has 30+ uncommitted files), we use a differential baseline snapshot captured at task claim time.

#### Baseline Capture at Claim Time (NEW):
In `intercom_service.js:claimTask`, after transitioning to `CLAIMED`:
```javascript
// NEW helper: asynchronously capture pre-existing dirty files
captureWorkspaceBaseline(task.cwd).then((baseline) => {
  task.baselineSnapshot = baseline; // Map<relPath, sha256OrStatus>
}).catch(() => {
  task.baselineSnapshot = null;
});
```
`captureWorkspaceBaseline(cwd)` uses `child_process.execFile` (no shell, no `execSync`) with a 2-second timeout:
`git status --porcelain=v1 -z`
For each file listed, it hashes the file contents (`crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')`) to capture exact pre-existing content.

#### Differential Capture at Timeout (NEW):
In `_checkLifecycleTimeouts()`, after synchronously transitioning `task` to `TIMED_OUT`:
```javascript
// Asynchronously compute diff against claim baseline without blocking the ticker
capturePartialWorkSinceBaseline(task.cwd, task.baselineSnapshot).then((partial) => {
  task.partialWork = partial;
  this._persist();
  this._emitEvent({
    eventType: 'TASK_PARTIAL_WORK_CAPTURED',
    correlationId: task.correlationId,
    details: { partialWork: partial }
  });
  // Resolve parent waiters with partial work summary
  this._resolveWaiters(task.correlationId, { error: task.error, timeoutInfo: task.timeoutInfo, partialWork: partial });
}).catch((err) => {
  task.partialWork = { modifiedCount: 0, files: [], summary: `Unable to inspect git workspace: ${err.message}` };
  this._resolveWaiters(task.correlationId, { error: task.error, timeoutInfo: task.timeoutInfo, partialWork: null });
});

// Fallback safety: if capture takes > 3000ms, resolve waiters with partialWork: null so parent is not stalled
setTimeout(() => {
  this._resolveWaiters(task.correlationId, { error: task.error, timeoutInfo: task.timeoutInfo, partialWork: task.partialWork || null });
}, 3000);
```

#### Differential Logic:
- A file is counted in `partialWork` **only if**:
  1. It was NOT present in `task.baselineSnapshot` (newly created or untracked).
  2. Its git status code changed (e.g. from unstaged ` M` to staged `M `).
  3. Its SHA-256 hash changed compared to the baseline hash.
- Capped strictly at **50 files** and **2 KB** of summary text.
- If not a git repo or git is missing: returns `{ modifiedCount: 0, files: [], summary: 'Not a git repository' }`.

---

### 4.4 Authentic Activity-Based Timeout Extension (Item C5)

Terminal output redraws (spinners, animated timers, clock pulses) occur continuously even when an agent is completely idle or waiting. Using `lastOutputAt` would cause every task to be extended indefinitely.

We define **authentic activity** strictly through 4 signals:
1. **`lastToolCallAt` (NEW):**
   In `IntercomService`, whenever an agent session invokes any MCP tool endpoint (e.g. `claim_task`, `report_progress`, `ask_parent`, `report_task_completion`, or any workbench tool other than `heartbeat`), record:
   `peer.lastToolCallAt = Date.now();`
2. **`lastProgressAt`:**
   Most recent timestamp in `task.progressHistory`.
3. **`lastApprovalAt`:**
   In `server.js`, whenever an approval prompt for that terminal is resolved or auto-approved:
   `task.lastApprovalAt = Date.now();`
4. **Working-tree change:**
   File modification or mtime update in `task.cwd` since the last tick.

#### Extension Logic in `_checkLifecycleTimeouts()`:
When `elapsed > budget`:
```javascript
const allowExtension = this.opts.taskTimeoutExtension !== false && !task.extendedOnce;
if (allowExtension) {
  const peer = this.activePeers.get(task.toAgent);
  const lastToolCall = peer?.lastToolCallAt || 0;
  const lastProgress = (task.progressHistory?.length > 0)
    ? task.progressHistory[task.progressHistory.length - 1].timestamp
    : 0;
  const lastApproval = task.lastApprovalAt || 0;
  const mostRecentAuthenticActivity = Math.max(lastToolCall, lastProgress, lastApproval, task.lastAdviceAt || 0);

  // If active within the last 5 minutes (300,000 ms)
  if (now - mostRecentAuthenticActivity < 5 * 60 * 1000) {
    const extensionMs = 15 * 60 * 1000;
    task.executionTimeoutMs = budget + extensionMs;
    task.extendedOnce = true;
    task.extendedAt = now;

    logger.info('INTERCOM:CLOCK_EXTENDED',
      `Time limit for ${task.correlationId} extended by ${Math.round(extensionMs / 60000)}m due to authentic worker activity`,
      { correlationId: task.correlationId, worker: task.toAgent, newBudgetMs: task.executionTimeoutMs }
    );

    this._emitEvent({
      eventType: 'TASK_CLOCK_EXTENDED',
      level: 'INFO',
      correlationId: task.correlationId,
      agentId: task.toAgent,
      summary: `Task ${task.correlationId} time limit extended by 15m due to active execution`,
      details: { newBudgetMs: task.executionTimeoutMs, extendedAt: now }
    });

    continue; // Do not time out! Allow execution to continue
  }
}
```

---

### 4.5 Laptop Sleep & Clock Suspend Detection (Item C6)

#### Threshold & Cadence:
- Ticker runs at `TICK_INTERVAL_MS = 2500`.
- Threshold is **60 seconds** (`60,000 ms`). Normal event loop stalls from heavy test gates or large git status calls (2–10s) must **not** trigger sleep detection.
- When `tickDelta > 60000 ms`:
  `const sleepMs = tickDelta - 2500;`
  Log `INTERCOM:CLOCK_SUSPEND_DETECTED`.

#### Double-Counting Prevention for Human-Wait Tasks (C6b):
When a task is waiting for human interaction (`task.humanWaitSince !== null`), when the human eventually responds, the resume logic executes:
`task.pausedMs += (now - task.humanWaitSince);`
Because `now - task.humanWaitSince` **already includes** the sleep duration, adding `sleepMs` during the sleep tick would count the sleep twice.
Therefore:
```javascript
for (const task of this.delegations.values()) {
  if (TERMINAL_STATES.has(task.state)) continue;
  // Exclude tasks already tracking human wait
  if (!task.humanWaitSince) {
    task.pausedMs = (task.pausedMs || 0) + sleepMs;
  }
}
```

#### Application Order (C6c):
Sleep detection executes at the very beginning of the tick, **before** `_checkLifecycleTimeouts()`. This guarantees that task clocks are offset before any budget checks run.

#### Heartbeat Grace Tick (C6d):
On any tick where `sleepDetected === true`:
Skip `_checkHeartbeats()` for that tick. Log `INTERCOM:HEARTBEAT_CHECK_POSTPONED`.
This grants CLI bridge sessions one full heartbeat interval (2500 ms) to emit their heartbeats upon waking before any heartbeat timeouts can trigger.

#### Coverage Across All Clocks (C6e):
1. **Execution Timeout (`CLAIMED` / `RUNNING`):**
   `elapsed = now - startedAt - pausedMs;` (Already respects `pausedMs`).
2. **Approval Timeout (`APPROVAL_REQUESTED`):**
   Update formula from `now - (approvalRequestedAt || createdAt)` to:
   `elapsed = now - (task.approvalRequestedAt || task.createdAt) - (task.pausedMs || 0);`
3. **Claim Timeout (`QUEUED_FOR_CLAIM` / `QUEUED`):**
   Update formula from `now - (approvedAt || createdAt)` to:
   `elapsed = now - (task.approvedAt || task.createdAt) - (task.pausedMs || 0);`
Every clock in `IntercomService` uniformly honors sleep pauses.

---

### 4.6 Parent Clock Pause Semantics During Subtask Execution (Item C7)

In `intercom_service.js:1720–1732`:
```javascript
const waitingOnSubtasks = !waitingOnHuman && this._isWaitingOnSubtasks(task);
if (waitingOnHuman || waitingOnSubtasks) {
  const reason = waitingOnHuman ? 'human' : 'subtasks';
  if (!task.humanWaitSince) {
    task.humanWaitSince = now;
    logger.info('INTERCOM:CLOCK_PAUSED', `Time limit for ${task.correlationId} paused: ${reason === 'human' ? 'waiting for you' : 'waiting for delegated work'}`, { correlationId: task.correlationId, reason });
  }
  task.pauseReason = reason;
  continue;
}
if (task.humanWaitSince) {
  task.pausedMs = (task.pausedMs || 0) + (now - task.humanWaitSince);
  logger.info('INTERCOM:CLOCK_RESUMED', `Time limit for ${task.correlationId} resumed after ${Math.round((now - task.humanWaitSince) / 1000)}s paused (${task.pauseReason || 'human'})`, { correlationId: task.correlationId });
  task.humanWaitSince = null;
  task.pauseReason = null;
}
```

#### Behavior on `CLOCK_EXTENDED`:
When a worker's subtask receives a 15-minute extension, it remains in `RUNNING` state.
`_isWaitingOnSubtasks(parentTask)` evaluates to `true`.
The parent's clock **remains paused**. The parent does not lose its execution budget while its worker's extension is active.

#### Behavior on Worker `TIMED_OUT`:
When the subtask times out, its state becomes `TIMED_OUT` (a terminal state).
On the next tick, `_isWaitingOnSubtasks(parentTask)` evaluates to `false`.
The parent task's clock **resumes**:
`parentTask.pausedMs += (now - parentTask.humanWaitSince)`.
Logged: `INTERCOM:CLOCK_RESUMED (subtasks)`.
The parent task regains all elapsed time spent by the subtask and receives the partial work report.

---

### 4.7 Policy Recognition of Recently Timed-Out Tasks

1. **Tracking in `IntercomService`:**
   `this.recentlyTimedOutTasks = new Map();` (correlationId -> `{ correlationId, toAgent, expectedFiles, timedOutAt }`).
   Entries are pruned after a 15-minute TTL (`900,000 ms`).
2. **Context Delivery in `server.js:625`:**
   ```javascript
   const recentlyTimedOutTasks = this.intercomService
     ? this.intercomService.getRecentlyTimedOutTasks(terminalId)
     : [];

   const result = evaluateGeminiApprovalPrompt(snapshot, {
     claimedDelegatedTasks,
     claimedClaudeDelegatedTasks: claimedDelegatedTasks,
     recentlyTimedOutTasks, // NEW
     sleepMode: this._geminiSleepMode
   });
   ```
3. **Evaluation in `gemini_approval_policy.js:275`:**
   ```javascript
   const timedOutTasks = context?.recentlyTimedOutTasks || [];
   for (const task of timedOutTasks) {
     const matchedEntry = fileMatchesExpected(fileName, task.expectedFiles);
     if (matchedEntry) {
       return {
         isPrompt: true,
         decision: 'ESCALATE',
         reason: 'timed-out-task',
         command: fileName,
         correlationId: task.correlationId
       };
     }
   }
   ```
   Logs and UI explicitly show `ESCALATE: timed-out-task (Task CORR_... timed out)`.

---

## 5. Test Plan (`tests/test_timeout_notify.js`, NEW) (Item C9)

Tests follow the proven patterns from `tests/test_activity_usage.js:255–280`, manipulating task timestamps and invoking `ic._checkLifecycleTimeouts()` directly in isolated temporary environments.

### 5.1 Test Scenarios

1. **Test 1: Worker Receives Stop Notice via Dispatcher Outbox (C1, C8):**
   - Task reaches `TIMED_OUT`.
   - Dispatcher's `_handleTransition` enqueues delivery of kind `task_timeout_stop`.
   - Dispatcher `tick()` delivers notice with text: `[OrcheDev] Time limit expired: task ... timed out. Stop working on it. Don't revert anything. Report what you changed with report_task_completion`.
   - Outbox delivery marked delivered.
2. **Test 2: Late Completion Reaches Parent (C2):**
   - After timeout, worker calls `report_task_completion`.
   - Verify returns `{ success: true, timedOut: true, lateRecorded: true }`.
   - Verify `task.lateCompletion` is populated.
   - Verify dispatcher enqueues and delivers `late_report` to parent terminal.
   - Calling `report_progress` or `ask_parent` after timeout throws `ERR_TASK_TIMED_OUT`.
3. **Test 3: Pre-Existing Dirty Files Excluded from Partial Work (C3, C4):**
   - In a git fixture, create 5 pre-existing dirty files.
   - Claim task (captures baseline snapshot).
   - Worker creates 1 new file `worker_change.js`.
   - Task times out.
   - Verify `task.partialWork.files` contains **only** `worker_change.js` and does not list the 5 pre-existing files.
4. **Test 4: Authentic Activity Extension (C5):**
   - Task claims with 10-minute budget.
   - Worker invokes an MCP tool (`peer.lastToolCallAt = now`).
   - Advance time to 10 minutes.
   - Run `_checkLifecycleTimeouts()`.
   - Verify task remains in `RUNNING` state, budget extended to 25 minutes, logged `INTERCOM:CLOCK_EXTENDED`.
5. **Test 5: Sleep Detection & Double-Counting Guard (C6a, C6b, C6c, C6e):**
   - Task A is running normally.
   - Task B has `humanWaitSince = now - 1000`.
   - Simulate a 120-second sleep jump (`tickDelta = 122,500 ms`).
   - Run ticker.
   - Verify `taskA.pausedMs` increases by ~120,000 ms.
   - Verify `taskB.pausedMs` is **not** modified during the sleep tick (avoids double-counting).
   - Verify `taskA` remains in `RUNNING` state.
   - Verify Approval and Claim timeout clocks also deduct `pausedMs`.
6. **Test 6: Heartbeat Grace Tick on Wake (C6d):**
   - Register an agent with `lastHeartbeatAt = now - 20000`.
   - Simulate 120-second sleep jump.
   - Run ticker.
   - Verify `AGENT_HEARTBEAT_TIMEOUT` does NOT fire on the wake tick (`_checkHeartbeats` skipped).
7. **Test 7: Parent Clock Pause Semantics (C7):**
   - Parent delegates subtask; parent clock is paused.
   - Subtask receives `CLOCK_EXTENDED`: verify parent clock remains paused.
   - Subtask times out: verify parent clock resumes with `CLOCK_RESUMED (subtasks)`.
8. **Test 8: Approval Policy Reports `timed-out-task`:**
   - Task times out.
   - Evaluate approval prompt for an expected file.
   - Verify decision is `ESCALATE` with `reason === 'timed-out-task'`.

### 5.2 Mutation Tests

| Target Code | Mutation | Expected Test Failure |
|---|---|---|
| Stop notice enqueue in `_handleTransition` | Comment out `_enqueue` call when `to === TIMED_OUT` | `[FAIL] worker receives stop notice via dispatcher outbox` |
| Late completion return | Change `completeTask` on `TIMED_OUT` to return `{ success: false }` | `[FAIL] late completion still reaches parent and returns success` |
| Baseline exclusion in `capturePartialWorkSinceBaseline` | Always return full `git status` without comparing against `baselineSnapshot` | `[FAIL] pre-existing dirty files are excluded from partial work` |
| Authentic activity check | Check `lastOutputAt` instead of `lastToolCallAt` / `progressHistory` | `[FAIL] authentic activity requires tool call or progress, not terminal output` |
| Human-wait sleep guard (`!task.humanWaitSince`) | Remove `!task.humanWaitSince` condition during sleep pause distribution | `[FAIL] human-wait task is not double-counted during system sleep` |
| Heartbeat grace tick guard | Call `_checkHeartbeats()` unconditionally even when `sleepDetected === true` | `[FAIL] heartbeat check is postponed for one interval following system sleep` |

---

## 6. Requirement Traceability Matrix

| BUG-036 Requirement / Review Item | Addressed in Section |
|---|---|
| C1: Stop notice via Dispatcher outbox (no `terminalManager` in Intercom) | Section 3.1 & 4.1 |
| C2: Late completion preserved and delivers to parent | Section 3.2 & 4.2 |
| C3: Baseline snapshot at claim time; exclude pre-existing dirty files | Section 3.3 & 4.3 |
| C4: Async `execFile` (no shell, no `execSync`); 2s timeout; 3s parent fallback | Section 3.3 & 4.3 |
| C5: Authentic activity (tool calls, progress, approvals, diffs; not output) | Section 3.4 & 4.4 |
| C6a: Sleep detection threshold 60s | Section 3.5 & 4.5 |
| C6b: Exclude `humanWaitSince` from `sleepMs` addition | Section 3.5 & 4.5 |
| C6c: Sleep detection applied before timeout check | Section 3.5 & 4.5 |
| C6d: Skip heartbeat check on sleep tick | Section 3.5 & 4.5 |
| C6e: Deduct `pausedMs` on approval and claim timeouts | Section 3.5 & 4.5 |
| C7: Parent clock pause/resume semantics on extension and timeout | Section 3.6 & 4.6 |
| C8: Stop notice wording for mid-turn queuing (do not revert) | Section 3.1 & 4.1 |
| C9: Test suite using existing intercom test patterns with mutations | Section 4 & 5 |
