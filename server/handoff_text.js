// BUG-041 (3.2): the one place the "write a handoff" request text is written. Used by the
// MCP bridge (appended to worker tool results) and by the server (typed by the stall check).

/** The request typed or appended when a worker's context crosses the handoff threshold. */
export function formatHandoffPrompt(correlationId) {
  return `Context is getting large. Call write_handoff for task ${correlationId} with: goal, done so far (files changed), what's left, decisions, exact next step. Then stop and wait.`;
}

/**
 * Appends the request to a tool result's text when the server's reply carries
 * handoffRequested. With forAgent, only when that agent is the task's worker (a parent
 * reading get_delegation_status must not be told to write the worker's handoff).
 */
export function appendHandoffPrompt(text, res, forAgent = null) {
  const corr = res?.handoffRequested?.correlationId;
  if (!corr) return text;
  if (forAgent && res.toAgent && res.toAgent !== forAgent) return text;
  const prompt = formatHandoffPrompt(corr);
  return text ? `${text}\n\n${prompt}` : prompt;
}
