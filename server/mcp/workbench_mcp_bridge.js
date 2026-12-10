#!/usr/bin/env node
// D:\Ashish_P\AI-Tools\custom-OCT\server\mcp\workbench_mcp_bridge.js
// Independent Model Context Protocol (MCP) Stdio Bridge for Workbench Agents

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import crypto from 'crypto';
import { appendHandoffPrompt } from '../handoff_text.js';

// Parse command-line args and environment variables
const args = process.argv.slice(2);
function getArg(flag, envVar, defaultVal = null) {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
  if (process.env[envVar]) return process.env[envVar];
  return defaultVal;
}

const AGENT_ID = (getArg('--agent', 'WORKBENCH_AGENT_ID', 'claude')).toLowerCase();
const PORT = Number(getArg('--port', 'WORKBENCH_PORT', 0));
const TOKEN = getArg('--token', 'WORKBENCH_TOKEN', '');
const BRIDGE_CWD = getArg('--cwd', 'WORKBENCH_PROJECT_CWD', process.cwd());
// The terminal's name in OrcheDev ("Orion"); others address it by this name
const AGENT_NAME = getArg('--name', 'WORKBENCH_AGENT_NAME', '') || AGENT_ID;
const SESSION_ID = `mcp_${AGENT_ID}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

// Role decides which tools this agent sees:
//   delegator -> can delegate tasks to other agents and track them
//   worker    -> can receive, claim and report on delegated tasks
//   both      -> all of the above (default for additional plug-and-play terminals)
// Primary sessions keep their historical roles (claude = delegator, gemini = worker).
const VALID_ROLES = ['delegator', 'worker', 'both'];
function defaultRoleFor(agentId) {
  if (agentId === 'claude') return 'both'; // delegates, and claims tasks assigned to it
  if (agentId === 'gemini') return 'worker';
  return 'both';
}
const REQUESTED_ROLE = (getArg('--role', 'WORKBENCH_AGENT_ROLE', '') || '').toLowerCase();
const ROLE = VALID_ROLES.includes(REQUESTED_ROLE) ? REQUESTED_ROLE : defaultRoleFor(AGENT_ID);
const CAN_DELEGATE = ROLE === 'delegator' || ROLE === 'both';
const CAN_WORK = ROLE === 'worker' || ROLE === 'both';

if (!PORT || !TOKEN) {
  console.error(`[MCP Bridge ${AGENT_ID}] Error: WORKBENCH_PORT and WORKBENCH_TOKEN are required.`);
  process.exit(1);
}

const COORDINATOR_BASE = `http://127.0.0.1:${PORT}`;

// BUG-027: set when the first registration finds nothing listening on PORT, i.e. this bridge
// was started from a leftover Gemini extension while OrcheDev isn't running. The bridge then
// stays connected but quiet: no tools, no heartbeat, no stderr. Exiting instead would make
// Gemini report a failed MCP server.
let orphaned = false;

/** True when fetch failed because nothing accepts connections on the coordinator port. */
function isConnectionRefused(err) {
  let e = err;
  for (let i = 0; e && i < 5; i++) {
    if (e.code === 'ECONNREFUSED') return true;
    if (Array.isArray(e.errors) && e.errors.some((x) => x && x.code === 'ECONNREFUSED')) return true;
    e = e.cause;
  }
  return false;
}

// Helper for authenticated HTTP requests to Workbench Coordinator
async function coordinatorFetch(endpoint, method = 'GET', body = null) {
  const url = `${COORDINATOR_BASE}${endpoint}`;
  const options = {
    method,
    headers: {
      'X-Session-Token': TOKEN,
      'Content-Type': 'application/json'
    }
  };
  if (body) {
    options.body = JSON.stringify(body);
  }

  const res = await fetch(url, options);
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Coordinator HTTP ${res.status} on ${endpoint}: ${errText}`);
  }
  return res.json();
}

// ──────────────────────────────────────────────────────────────────────────
// MCP Server Initialization
// ──────────────────────────────────────────────────────────────────────────

const mcpServer = new Server(
  {
    name: `workbench-${AGENT_ID}-bridge`,
    version: '1.0.0'
  },
  {
    capabilities: {
      tools: {}
    },
    instructions: [
      `You are "${AGENT_NAME}", an agent terminal in OrcheDev (terminal id: ${AGENT_ID}).`,
      'OrcheDev runs several AI CLI terminals side by side; each one has a name such as Atlas or Orion.',
      'When the user says to give work to a terminal by name (for example "send the design to Orion"), call delegate_task with toAgent set to that name.',
      'Call discover_peers to see every terminal, its CLI, whether it is running, and what it is working on.',
      CAN_WORK ? 'When OrcheDev tells you a task is waiting for you, claim it with claim_task and finish with report_task_completion or report_task_failure.' : ''
    ].filter(Boolean).join(' ')
  }
);

// ──────────────────────────────────────────────────────────────────────────
// Tool Definitions
// ──────────────────────────────────────────────────────────────────────────

mcpServer.setRequestHandler(ListToolsRequestSchema, async () => {
  if (orphaned) return { tools: [] };
  console.error(`[MCP Bridge ${AGENT_ID}] ListToolsRequest received.`);
  const tools = [
    {
      name: 'discover_peers',
      description: 'List the agent terminals in OrcheDev by name (e.g. Atlas, Orion), with their CLI, role, whether they are running, their folder, and what they are working on. Use these names with delegate_task.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false
      }
    }
  ];

  if (CAN_DELEGATE) {
    tools.push(
      {
        name: 'delegate_task',
        description: 'Queue a task for another agent terminal by its name (e.g. "Orion", "Atlas"; discover_peers lists them). Tasks go into the target\'s durable FIFO queue and are picked up automatically when it is free. By default this returns immediately; when the work is done OrcheDev types a report (summary, files changed, tests) into this terminal, and if the worker needs a decision you will be asked here (answer with answer_worker). Set wait=true to block until the result instead.',
        inputSchema: {
          type: 'object',
          properties: {
            toAgent: {
              type: 'string',
              description: 'Name of the target terminal, e.g. "Orion" (its id such as "gemini-2" also works).'
            },
            plan: {
              type: 'string',
              description: 'The architectural plan or specification for the task.'
            },
            instructions: {
              type: 'string',
              description: 'Clear, actionable instructions for the target agent to execute.'
            },
            expectedFiles: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional list of files expected to be created or modified.'
            },
            timeoutSeconds: {
              type: 'number',
              description: 'Optional execution timeout in seconds once the worker starts (default: 900).'
            },
            wait: {
              type: 'boolean',
              description: 'If true, block until the worker finishes and return its result here (default: false = queue and get a report later).'
            }
          },
          required: ['toAgent', 'instructions'],
          additionalProperties: false
        }
      },
      {
        name: 'delegate_to_gemini',
        description: 'Delegate an implementation or refactoring task to the interactive Gemini CLI agent. Holds until Gemini completes.',
        inputSchema: {
          type: 'object',
          properties: {
            plan: {
              type: 'string',
              description: 'The architectural plan or specification formulated by Claude.'
            },
            instructions: {
              type: 'string',
              description: 'Clear, actionable instructions for Gemini to execute.'
            },
            expectedFiles: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional list of files expected to be created or modified.'
            },
            timeoutSeconds: {
              type: 'number',
              description: 'Optional custom timeout in seconds (default: 600).'
            }
          },
          required: ['instructions'],
          additionalProperties: false
        }
      },
      {
        name: 'answer_worker',
        description: 'Answer a question a worker asked about a task you delegated (sent to you as an "[OrcheDev] ... needs your advice" message).',
        inputSchema: {
          type: 'object',
          properties: {
            correlationId: { type: 'string', description: 'The correlation ID of the delegated task.' },
            answer: { type: 'string', description: 'Your decision or guidance for the worker.' }
          },
          required: ['correlationId', 'answer'],
          additionalProperties: false
        }
      },
      {
        name: 'get_delegation_status',
        description: 'Check the real-time status of a delegated task by its correlation ID.',
        inputSchema: {
          type: 'object',
          properties: {
            correlationId: {
              type: 'string',
              description: 'The correlation ID of the delegated task.'
            }
          },
          required: ['correlationId'],
          additionalProperties: false
        }
      }
    );
  }

  if (CAN_WORK) {
    tools.push(
      {
        name: 'get_inbox',
        description: `List the tasks waiting in this agent's (${AGENT_ID}) durable work queue, oldest first. Only the first one can be claimed (FIFO), and only when no other task is in progress.`,
        inputSchema: {
          type: 'object',
          properties: {},
          additionalProperties: false
        }
      },
      {
        name: 'claim_task',
        description: 'Claim a pending delegated task to begin execution.',
        inputSchema: {
          type: 'object',
          properties: {
            correlationId: {
              type: 'string',
              description: 'The correlation ID of the task to claim.'
            }
          },
          required: ['correlationId'],
          additionalProperties: false
        }
      },
      {
        name: 'ask_parent',
        description: 'Ask the agent (or user) who delegated your current task for a decision or clarification. Your question is delivered to them; this call waits up to ~8 minutes for the answer. If it returns without an answer, keep waiting with wait_for_advice.',
        inputSchema: {
          type: 'object',
          properties: {
            correlationId: { type: 'string', description: 'The correlation ID of the task you are working on.' },
            question: { type: 'string', description: 'What you need decided, with the options you see.' }
          },
          required: ['correlationId', 'question'],
          additionalProperties: false
        }
      },
      {
        name: 'wait_for_advice',
        description: 'Keep waiting (up to ~8 minutes) for the answer to your last ask_parent question.',
        inputSchema: {
          type: 'object',
          properties: {
            correlationId: { type: 'string', description: 'The correlation ID of the task you are working on.' }
          },
          required: ['correlationId'],
          additionalProperties: false
        }
      },
      {
        name: 'report_progress',
        description: 'Report incremental progress or the current execution step on a claimed task without changing task lifecycle state.',
        inputSchema: {
          type: 'object',
          properties: {
            correlationId: {
              type: 'string',
              description: 'The correlation ID of the claimed task.'
            },
            step: {
              type: 'string',
              description: 'Short label of current step (e.g., "Inspecting dependencies", "Running tests").'
            },
            message: {
              type: 'string',
              description: 'Optional additional detail or findings for the current step.'
            }
          },
          required: ['correlationId', 'step'],
          additionalProperties: false
        }
      },
      {
        name: 'write_handoff',
        description: 'Save a handoff summary when context is getting large so OrcheDev can restart you in a fresh session and resume this task.',
        inputSchema: {
          type: 'object',
          properties: {
            correlationId: {
              type: 'string',
              description: 'The correlation ID of the task you are working on.'
            },
            content: {
              type: 'string',
              description: 'Handoff content (50-8192 chars): goal, done so far (files changed), what is left, decisions, exact next step.'
            }
          },
          required: ['correlationId', 'content'],
          additionalProperties: false
        }
      },
      {
        name: 'report_task_completion',
        description: 'Finish the task you claimed and send your report back to the delegating agent. The summary is the report: say what you did, why, and anything they should review. OrcheDev then gives you the next queued task.',
        inputSchema: {
          type: 'object',
          properties: {
            correlationId: {
              type: 'string',
              description: 'The correlation ID of the completed task.'
            },
            summary: {
              type: 'string',
              description: 'Detailed summary of the code changes and implementation performed.'
            },
            modifiedFiles: {
              type: 'array',
              items: { type: 'string' },
              description: 'List of files modified or created during implementation.'
            },
            testResults: {
              type: 'string',
              description: 'Optional execution logs or verification test results.'
            }
          },
          required: ['correlationId', 'summary'],
          additionalProperties: false
        }
      },
      {
        name: 'report_task_failure',
        description: 'Report that a delegated task could not be completed.',
        inputSchema: {
          type: 'object',
          properties: {
            correlationId: {
              type: 'string',
              description: 'The correlation ID of the failed task.'
            },
            error: {
              type: 'string',
              description: 'Explanation of the error or blocker encountered.'
            }
          },
          required: ['correlationId', 'error'],
          additionalProperties: false
        }
      }
    );
  }

  return { tools };
});

// ──────────────────────────────────────────────────────────────────────────
// Tool Execution Handlers
// ──────────────────────────────────────────────────────────────────────────

mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: toolArgs } = request.params;
  if (orphaned) {
    return { content: [{ type: 'text', text: 'OrcheDev is not running.' }], isError: true };
  }

  try {
    if (name === 'discover_peers') {
      const peers = await coordinatorFetch('/api/intercom/peers');
      let agents = null;
      try {
        agents = (await coordinatorFetch(`/api/agents?self=${encodeURIComponent(AGENT_ID)}`)).agents;
      } catch (e) {}
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ you: AGENT_NAME, agents, peers }, null, 2)
          }
        ]
      };
    }

    if (name === 'delegate_task' || name === 'delegate_to_gemini') {
      if (!CAN_DELEGATE) {
        throw new Error(`Agent '${AGENT_ID}' (role: ${ROLE}) is not permitted to delegate tasks`);
      }
      const { plan, instructions, expectedFiles, timeoutSeconds } = toolArgs || {};
      const toAgent = name === 'delegate_to_gemini'
        ? 'gemini'
        : String((toolArgs && toolArgs.toAgent) || '').trim().replace(/^@/, '');
      const timeoutMs = timeoutSeconds ? timeoutSeconds * 1000 : 900000;
      // delegate_to_gemini keeps its historical blocking behaviour; delegate_task queues by default
      const wait = name === 'delegate_to_gemini' ? true : (toolArgs && toolArgs.wait === true);

      if (!toAgent || !/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}$/.test(toAgent)) {
        throw new Error('toAgent is required: the name of the target terminal (see discover_peers)');
      }
      if (toAgent.toLowerCase() === AGENT_ID || toAgent.toLowerCase() === AGENT_NAME.toLowerCase()) {
        throw new Error('An agent cannot delegate a task to itself');
      }
      if (!instructions || typeof instructions !== 'string' || instructions.trim() === '') {
        throw new Error('instructions parameter is required and cannot be empty');
      }

      console.error(`[MCP Bridge ${AGENT_ID}] Delegating task to ${toAgent} in ${BRIDGE_CWD}...`);
      const created = await coordinatorFetch('/api/intercom/delegate', 'POST', {
        fromAgent: AGENT_ID,
        toAgent,
        plan: plan || instructions,
        instructions: instructions.trim(),
        expectedFiles: expectedFiles || [],
        cwd: BRIDGE_CWD,
        requiresApproval: true,
        timeoutMs,
        executionTimeoutMs: timeoutMs,
        wait,
        // Waiting callers never hold one HTTP request open for the whole task (BUG-001:
        // undici aborts any request without response headers after 300 s). The task is
        // created at once and the result is collected through short long-polls.
        inline: wait
      });

      let result = created;
      if (wait && created && created.pending) {
        const deadline = Date.now() + timeoutMs;
        result = { status: 'still_running', correlationId: created.correlationId, state: created.state };
        while (Date.now() < deadline) {
          const pollMs = Math.min(50000, Math.max(1000, deadline - Date.now()));
          const r = await coordinatorFetch('/api/intercom/delegate/wait', 'POST', {
            correlationId: created.correlationId,
            timeoutMs: pollMs
          });
          if (!r || r.status !== 'still_running') {
            result = r;
            break;
          }
          result = r;
        }
      }

      if (result && result.status === 'still_running') {
        return {
          content: [
            {
              type: 'text',
              text: `Task ${result.correlationId} for ${toAgent} has not finished yet (state: ${result.state}). It keeps running; check it with get_delegation_status and do not re-delegate it.`
            }
          ]
        };
      }

      if (result.queued) {
        const where = result.requiresApproval
          ? 'It is waiting for the user to approve it in OrcheDev, then it joins the queue.'
          : result.activeTask
            ? `${toAgent} is busy with ${result.activeTask}; this task is #${result.position} in its queue.`
            : `It is #${result.position} in ${toAgent}'s queue and will be picked up as soon as ${toAgent} is idle.`;
        return {
          content: [
            {
              type: 'text',
              text: `Task queued for ${toAgent}.\nCorrelation ID: ${result.correlationId}\n${where}\nYou don't need to wait: when ${toAgent} finishes, OrcheDev will type a report into this terminal. If ${toAgent} needs a decision you'll be asked here — reply with answer_worker. You can also check progress with get_delegation_status.`
            }
          ]
        };
      }

      if (result.rejected) {
        return {
          content: [
            {
              type: 'text',
              text: `[DELEGATION REJECTED BY USER]\nReason: ${result.rejectionReason || 'User chose to reject this plan.'}\n\nPlease formulate an alternative plan or ask the user for guidance.`
            }
          ]
        };
      }

      if (result.cancelled) {
        return {
          content: [
            {
              type: 'text',
              text: `[DELEGATION CANCELLED]\n${result.error || 'Delegation was cancelled by user.'}`
            }
          ]
        };
      }

      const testResultsText = result.testResults
        ? (typeof result.testResults === 'object' ? JSON.stringify(result.testResults, null, 2) : String(result.testResults))
        : 'None reported';
      const targetName = toAgent === 'gemini' ? 'Gemini' : toAgent;

      return {
        content: [
          {
            type: 'text',
            text: `${targetName} implementation completed successfully!\nCorrelation ID: ${result.correlationId}\nDuration: ${Math.round((result.durationMs || 0) / 1000)}s\nSummary:\n${result.summary}\n\nFiles Modified:\n${(result.modifiedFiles || []).join(', ') || 'None reported'}\n\nTest Results:\n${testResultsText}\n\nPlease review these changes, run appropriate tests in your terminal, and report your review findings to the user.`
          }
        ]
      };
    }

    if (name === 'answer_worker') {
      if (!CAN_DELEGATE) {
        throw new Error(`Agent '${AGENT_ID}' (role: ${ROLE}) does not delegate tasks`);
      }
      const { correlationId, answer } = toolArgs || {};
      const res = await coordinatorFetch('/api/intercom/advice/answer', 'POST', { agentId: AGENT_ID, correlationId, answer });
      return {
        content: [{ type: 'text', text: `Answer delivered to ${res.task?.toAgent || 'the worker'} for task ${correlationId}.` }]
      };
    }

    if (name === 'get_delegation_status') {
      const { correlationId } = toolArgs || {};
      const task = await coordinatorFetch(`/api/intercom/tasks/${correlationId}`);
      let text = JSON.stringify(task, null, 2);
      if (task.geminiApprovalBlock) {
        const b = task.geminiApprovalBlock;
        text += `\n\n[BLOCKED ON GEMINI APPROVAL] Gemini has been waiting ${b.waitingSeconds}s for a human to answer its own permission prompt (${b.command || 'unknown command/file'}, reason: ${b.reason}). This is not something you can or should approve yourself -- tell the user Gemini needs their input in its terminal, and wait for them before assuming this task has progressed.`;
      }
      text = appendHandoffPrompt(text, task, AGENT_ID);
      return {
        content: [
          {
            type: 'text',
            text
          }
        ]
      };
    }

    const WORKER_TOOLS = ['get_inbox', 'claim_task', 'report_progress', 'write_handoff', 'report_task_completion', 'report_task_failure', 'ask_parent', 'wait_for_advice'];
    if (WORKER_TOOLS.includes(name) && !CAN_WORK) {
      throw new Error(`Agent '${AGENT_ID}' (role: ${ROLE}) does not receive delegated tasks`);
    }

    if (name === 'write_handoff') {
      const { correlationId, content } = toolArgs || {};
      const res = await coordinatorFetch('/api/intercom/handoff', 'POST', {
        agentId: AGENT_ID,
        sessionId: SESSION_ID,
        correlationId,
        content
      });
      return {
        content: [
          {
            type: 'text',
            text: res.message || 'Handoff saved. Stop now; OrcheDev will restart you with it.'
          }
        ]
      };
    }

    if (name === 'ask_parent' || name === 'wait_for_advice') {
      const { correlationId, question } = toolArgs || {};
      let lastRes = null;
      if (name === 'ask_parent') {
        lastRes = await coordinatorFetch('/api/intercom/advice/request', 'POST', {
          agentId: AGENT_ID,
          sessionId: SESSION_ID,
          correlationId,
          question
        });
      }
      // Wait in one-minute long-polls for up to ~8 minutes (stays inside CLI tool timeouts)
      const deadline = Date.now() + 8 * 60 * 1000;
      while (Date.now() < deadline) {
        const r = await coordinatorFetch('/api/intercom/advice/wait', 'POST', { correlationId, timeoutMs: 60000 });
        lastRes = r;
        if (r.status === 'answered') {
          let text = `Answer from ${r.answeredBy} for task ${correlationId}:\n${r.answer}\n\nContinue the task with this guidance.`;
          text = appendHandoffPrompt(text, r);
          return {
            content: [{ type: 'text', text }]
          };
        }
        if (r.status !== 'pending') break;
      }
      let text = `No answer yet for task ${correlationId}. Call wait_for_advice to keep waiting (the question stays open; an answer that arrives meanwhile will also be typed into this terminal).`;
      text = appendHandoffPrompt(text, lastRes);
      return {
        content: [{ type: 'text', text }]
      };
    }

    if (name === 'get_inbox') {
      const inbox = await coordinatorFetch(`/api/intercom/inbox?agentId=${AGENT_ID}&cwd=${encodeURIComponent(BRIDGE_CWD)}`);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ tasks: inbox }, null, 2)
          }
        ]
      };
    }

    if (name === 'claim_task') {
      const { correlationId } = toolArgs || {};
      const task = await coordinatorFetch('/api/intercom/claim', 'POST', {
        agentId: AGENT_ID,
        sessionId: SESSION_ID,
        correlationId,
        cwd: BRIDGE_CWD
      });
      return {
        content: [
          {
            type: 'text',
            text: `Task '${correlationId}' claimed successfully!\n\nInstructions:\n${task.instructions}\n\nPlan:\n${task.plan}\n\nExpected Files: ${(task.expectedFiles || []).join(', ') || 'None specified'}\n\nFrom: ${task.fromAgent}. If you need a decision, call ask_parent. When done, call report_task_completion with a report of what you did (or report_task_failure).`
          }
        ]
      };
    }

    if (name === 'report_progress') {
      const { correlationId, step, message } = toolArgs || {};
      const res = await coordinatorFetch('/api/intercom/progress', 'POST', {
        agentId: AGENT_ID,
        sessionId: SESSION_ID,
        correlationId,
        step,
        message
      });
      let text = res.throttled
        ? `Progress reported for task '${correlationId}' (coalesced)`
        : `Progress reported for task '${correlationId}': ${step}`;
      text = appendHandoffPrompt(text, res);
      return {
        content: [
          {
            type: 'text',
            text
          }
        ]
      };
    }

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
      return {
        content: [
          {
            type: 'text',
            text
          }
        ]
      };
    }

    if (name === 'report_task_failure') {
      const { correlationId, error } = toolArgs || {};
      await coordinatorFetch('/api/intercom/fail', 'POST', {
        agentId: AGENT_ID,
        sessionId: SESSION_ID,
        correlationId,
        error
      });
      return {
        content: [
          {
            type: 'text',
            text: `Task '${correlationId}' failure reported back to Coordinator: ${error}`
          }
        ]
      };
    }

    throw new Error(`Unknown tool: ${name}`);
  } catch (err) {
    console.error(`[MCP Bridge ${AGENT_ID}] Tool execution error (${name}):`, err.message);
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: `Error executing ${name}: ${err.message}`
        }
      ]
    };
  }
});

// ──────────────────────────────────────────────────────────────────────────
// Lifecycle & Heartbeat Management
// ──────────────────────────────────────────────────────────────────────────

let heartbeatInterval = null;
let currentBackoffMs = 2000;
let isReRegistering = false;

async function registerWithCoordinator() {
  const result = await coordinatorFetch('/api/intercom/register', 'POST', {
    agentId: AGENT_ID,
    sessionId: SESSION_ID,
    pid: process.pid,
    cliVersion: process.version,
    cwd: BRIDGE_CWD,
    instanceId: process.env.ORCHEDEV_INSTANCE_ID || null,
    capabilities: [
      ...(CAN_DELEGATE ? ['planning', 'delegation', 'verification'] : []),
      ...(CAN_WORK ? ['implementation', 'refactoring', 'testing'] : [])
    ]
  });
  console.error(`[MCP Bridge ${AGENT_ID}] Successfully registered with Workbench Coordinator (session: ${SESSION_ID}).`);
  currentBackoffMs = 2000; // Reset backoff on success
  return result;
}

async function sendHeartbeat() {
  try {
    const res = await coordinatorFetch('/api/intercom/heartbeat', 'POST', {
      agentId: AGENT_ID,
      sessionId: SESSION_ID,
      status: 'ONLINE'
    });

    if (res && res.status === 'unrecognized_peer') {
      console.error(`[MCP Bridge ${AGENT_ID}] Heartbeat received 'unrecognized_peer'. Re-registering session...`);
      if (!isReRegistering) {
        isReRegistering = true;
        try {
          await registerWithCoordinator();
        } catch (regErr) {
          console.error(`[MCP Bridge ${AGENT_ID}] Re-registration error:`, regErr.message);
        } finally {
          isReRegistering = false;
        }
      }
    } else {
      currentBackoffMs = 2000; // Reset backoff on successful heartbeat
    }
  } catch (err) {
    console.error(`[MCP Bridge ${AGENT_ID}] Heartbeat failed: ${err.message}`);
    // If fatal authentication failure, stop heartbeat loop
    if (err.message.includes('401') || err.message.includes('403')) {
      console.error(`[MCP Bridge ${AGENT_ID}] Fatal authentication error. Halting heartbeats.`);
      if (heartbeatInterval) clearInterval(heartbeatInterval);
      return;
    }

    // Apply exponential backoff with jitter capped at 15s
    const jitter = Math.floor(Math.random() * 500);
    currentBackoffMs = Math.min(15000, currentBackoffMs * 1.5 + jitter);
  }
}

async function startBridge() {
  // 1. Initial registration with Workbench Coordinator
  try {
    await registerWithCoordinator();
  } catch (err) {
    if (isConnectionRefused(err)) {
      orphaned = true; // BUG-027: stale extension, OrcheDev not running
    } else {
      console.error(`[MCP Bridge ${AGENT_ID}] Initializing MCP server for ${AGENT_ID}...`);
      console.error(`[MCP Bridge ${AGENT_ID}] Initial registration warning: ${err.message}`);
    }
  }

  // 2. Start heartbeat timer (cadence: 10s)
  if (!orphaned) {
    heartbeatInterval = setInterval(sendHeartbeat, 10000);
    heartbeatInterval.unref();
  }

  // 3. Connect stdio transport
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
  if (!orphaned) console.error(`[MCP Bridge ${AGENT_ID}] MCP stdio transport connected and listening.`);
}

async function shutdownBridge() {
  if (heartbeatInterval) clearInterval(heartbeatInterval);
  try {
    await coordinatorFetch('/api/intercom/disconnect', 'POST', {
      agentId: AGENT_ID,
      sessionId: SESSION_ID
    });
    console.error(`[MCP Bridge ${AGENT_ID}] Disconnected cleanly from Coordinator.`);
  } catch (e) {}
  process.exit(0);
}

process.on('SIGINT', shutdownBridge);
process.on('SIGTERM', shutdownBridge);
process.stdin.on('close', shutdownBridge);
process.stdin.on('end', shutdownBridge);
process.on('exit', () => {
  if (heartbeatInterval) clearInterval(heartbeatInterval);
});

startBridge().catch((err) => {
  console.error(`[MCP Bridge ${AGENT_ID}] Fatal startup error:`, err);
  process.exit(1);
});
