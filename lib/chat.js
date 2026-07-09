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

function buildReplayPrompt(history, newText) {
  const lines = history.map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`);
  return (
    'Earlier conversation in this session (server restarted, so this is replayed history — do not repeat it back):\n\n' +
    lines.join('\n\n') +
    '\n\nNew user message:\n' + newText
  );
}

async function runChatTurn({ store, agent, scrub, hub, session, userEmail, text, systemPrompt }) {
  const sessionId = session.id;

  await store.addMessage({ sessionId, role: 'user', content: text });
  hub.publish(sessionId, { type: 'user_message', content: text, user: userEmail });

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

module.exports = { runChatTurn, buildReplayPrompt };
