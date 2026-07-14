/**
 * One chat turn, end to end: persist the user message → run the agent loop
 * (streaming events over the SSE hub) → record spend per API response →
 * persist the assistant reply. Everything is injected so tests run this with
 * a fake anthropic client, the memory store, and no network.
 */

'use strict';

const { runAgentTurn } = require('./agent');

const HISTORY_MAX_MESSAGES = 40;
const HISTORY_MAX_CHARS = 120_000;

/** Map stored rows to Anthropic messages, newest-biased, size-bounded. */
function buildHistory(rows) {
  const recent = rows.slice(-HISTORY_MAX_MESSAGES);
  let total = 0;
  const kept = [];
  for (let i = recent.length - 1; i >= 0; i--) {
    total += recent[i].content.length;
    if (total > HISTORY_MAX_CHARS && kept.length > 0) break;
    kept.unshift(recent[i]);
  }
  // The API requires the first message to be from the user.
  while (kept.length && kept[0].role !== 'user') kept.shift();
  return kept.map(m => ({ role: m.role, content: m.content }));
}

async function runChatTurn({
  store, quota, hub, anthropic, toolbelt, config, redact,
  session, userEmail, text, systemPrompt,
}) {
  const sessionId = session.id;
  const safeText = redact(text);

  await store.addChatMessage({ sessionId, role: 'user', content: safeText });
  hub.publish(sessionId, { type: 'user_message', content: safeText, user: userEmail });

  if (session.title === 'New session') {
    await store.setChatTitle(sessionId, safeText.slice(0, 80));
  }

  let finalText;
  if (!anthropic) {
    finalText = '[agent disabled: ANTHROPIC_API_KEY is not set on this deployment]';
    hub.publish(sessionId, { type: 'notice', text: finalText });
  } else {
    const history = buildHistory(await store.listChatMessages(sessionId));
    const result = await runAgentTurn({
      anthropic, config, systemPrompt, toolbelt, redact,
      messages: history,
      ctx: { actorEmail: userEmail, sessionId },
      onEvent: (ev) => hub.publish(sessionId, ev.type === 'text' ? { type: 'delta', text: ev.text } : ev),
      onUsage: async (usage, model) => {
        await quota.record({ email: userEmail, model, usage, sessionId });
        const u = await quota.usage(userEmail);
        hub.publish(sessionId, { type: 'quota', ...u });
      },
    });
    finalText = result.text || '(no reply)';
  }

  await store.addChatMessage({ sessionId, role: 'assistant', content: finalText });
  hub.publish(sessionId, { type: 'assistant_message', content: finalText });
  hub.publish(sessionId, { type: 'done' });
  return finalText;
}

module.exports = { runChatTurn, buildHistory };
