/**
 * One agent turn, end to end:
 *   persist user message -> run agent (native resume when we have an SDK
 *   session id; replay stored history if resume fails, e.g. after a container
 *   restart wiped the SDK's on-disk session) -> stream scrubbed events over
 *   the hub -> persist assistant reply + audit rows.
 *
 * Everything is injected (store, agent, scrub, hub) so tests run this with
 * fakes and no network/DB.
 */

'use strict';

const { classifyWithReason } = require('./command-policy');
const { fullCommandText } = require('./audit');

/**
 * Phase-2 permission gate, one closure per turn. Classifies every tool call;
 * 'approve' persists an oa_approvals row, notifies the UI over SSE with the
 * FULL command text, and parks the agent on the human's decision. Both the
 * request and the decision land in oa_audit.
 */
function buildPermissionGate({ store, approvals, scrub, hub, sessionId }) {
  return async function onPermission(toolName, input) {
    const { decision, reason } = classifyWithReason(toolName, input);

    if (decision === 'allow') {
      return { behavior: 'allow', updatedInput: input };
    }

    const commandText = scrub(fullCommandText(toolName, input));

    if (decision === 'deny') {
      await store.addAudit({ sessionId, tool: toolName, inputSummary: `[policy-deny] ${reason}: ${commandText.slice(0, 300)}` });
      hub.publish(sessionId, { type: 'policy_deny', tool: toolName, reason, commandText });
      return { behavior: 'deny', message: `Blocked by policy: ${reason}. This action is never permitted; do not retry or rephrase it.` };
    }

    // decision === 'approve' — park the turn on a human.
    const { row, promise } = await approvals.request({
      sessionId, tool: toolName, input, commandText, requestedBy: 'agent',
    });
    await store.addAudit({ sessionId, tool: toolName, inputSummary: `[approval-requested ${row.id}] ${reason}: ${commandText.slice(0, 300)}` });
    hub.publish(sessionId, {
      type: 'approval_required',
      approval: {
        id: row.id, tool: toolName, commandText, reason,
        requestedBy: row.requested_by, status: 'pending', createdAt: row.created_at,
      },
    });

    const outcome = await promise; // { status, decidedBy }
    await store.addAudit({
      sessionId, tool: toolName,
      inputSummary: `[approval-${outcome.status} ${row.id}] by ${outcome.decidedBy || 'timeout'}: ${commandText.slice(0, 300)}`,
    });
    hub.publish(sessionId, {
      type: 'approval_decided',
      approval: { id: row.id, status: outcome.status, decidedBy: outcome.decidedBy },
    });

    if (outcome.status === 'approved') {
      return { behavior: 'allow', updatedInput: input };
    }
    if (outcome.status === 'expired') {
      return { behavior: 'deny', message: 'Approval timed out — no human decided in time. The command did NOT run. Ask the user whether to try again.' };
    }
    return { behavior: 'deny', message: `Denied by ${outcome.decidedBy || 'a human reviewer'}. The command did NOT run.` };
  };
}

function buildReplayPrompt(history, newText) {
  const lines = history.map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`);
  return (
    'Earlier conversation in this session (server restarted, so this is replayed history — do not repeat it back):\n\n' +
    lines.join('\n\n') +
    '\n\nNew user message:\n' + newText
  );
}

async function runChatTurn({ store, agent, scrub, hub, session, userEmail, text, systemPrompt, approvals }) {
  const sessionId = session.id;

  await store.addMessage({ sessionId, role: 'user', content: text });
  hub.publish(sessionId, { type: 'user_message', content: text, user: userEmail });

  // Without an approval manager the gate fails closed inside the agent
  // adapter (policy-allowed reads only) — never open.
  const onPermission = approvals
    ? buildPermissionGate({ store, approvals, scrub, hub, sessionId })
    : undefined;

  const onEvent = async (ev) => {
    if (ev.type === 'text_delta') {
      hub.publish(sessionId, { type: 'delta', text: scrub(ev.text) });
    } else if (ev.type === 'tool') {
      const summary = scrub(ev.inputSummary || '');
      await store.addAudit({ sessionId, tool: ev.tool, inputSummary: summary });
      hub.publish(sessionId, { type: 'tool', tool: ev.tool, summary });
    } else if (ev.type === 'error') {
      hub.publish(sessionId, { type: 'error', message: scrub(ev.message || '') });
    }
  };

  let result;
  try {
    result = await agent.runTurn({
      prompt: text,
      systemPrompt,
      sdkSessionId: session.sdk_session_id || null,
      onEvent,
      onPermission,
    });
  } catch (err) {
    if (!session.sdk_session_id) throw err;
    // Native resume failed — fall back to replaying stored history as context.
    const history = await store.listMessages(sessionId);
    const prior = history.slice(0, -1); // drop the user message we just added
    result = await agent.runTurn({
      prompt: buildReplayPrompt(prior, text),
      systemPrompt,
      sdkSessionId: null,
      onEvent,
      onPermission,
    });
  }

  const finalText = scrub(result.text || '');
  await store.addMessage({ sessionId, role: 'assistant', content: finalText });
  if (result.sdkSessionId && result.sdkSessionId !== session.sdk_session_id) {
    await store.setSdkSessionId(sessionId, result.sdkSessionId);
  }
  hub.publish(sessionId, { type: 'assistant_message', content: finalText });
  hub.publish(sessionId, { type: 'done' });

  return finalText;
}

module.exports = { runChatTurn, buildReplayPrompt, buildPermissionGate };
