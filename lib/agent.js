/**
 * Agent runtime: a manual streaming tool-use loop over the Anthropic Messages
 * API (@anthropic-ai/sdk). One company key, server-side only — the browser
 * receives redacted text/events, never a credential.
 *
 * The anthropic client is injected so tests run the loop against a fake.
 * Contract used from the SDK surface:
 *   stream = anthropic.messages.stream(params)
 *   stream.on('text', cb)              — text deltas
 *   await stream.finalMessage()        — full message with content/usage/stop_reason
 */

'use strict';

const { createStreamingRedactor } = require('./redact');

function summarizeToolInput(name, input, redact = (s) => s) {
  let s;
  if (input && typeof input.sql === 'string') s = input.sql;
  else if (input && typeof input.slug === 'string') s = input.slug;
  else {
    try { s = JSON.stringify(input); } catch { s = String(input); }
  }
  // Redact before truncating: truncation can split an exact configured secret
  // and otherwise leave a fragment that no longer matches the scrubber.
  s = String(redact(String(s || '')) || '').replace(/\s+/g, ' ').trim();
  return s.length > 300 ? s.slice(0, 297) + '...' : s;
}

function redactValue(value, redact) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(v => redactValue(v, redact));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactValue(v, redact)]));
  }
  return value;
}

function sanitizedAssistantContent(content, redact) {
  return (content || []).map(block => {
    // Extended-thinking blocks carry signatures and must be passed back
    // byte-for-byte. Text and tool inputs have no such constraint and are
    // scrubbed before the next API request or any tool execution.
    if (block.type === 'thinking' || block.type === 'redacted_thinking') return block;
    if (block.type === 'text') return { ...block, text: redact(block.text) };
    if (block.type === 'tool_use') return { ...block, input: redactValue(block.input, redact) };
    return block;
  });
}

/**
 * Run one agent turn. Returns { text, stopReason, rounds }.
 *
 *   onEvent({type:'text'|'tool'|'tool_result'|'notice', ...})  — UI stream
 *   onUsage(usage, model)                                      — per API response
 */
async function runAgentTurn({
  anthropic, config, systemPrompt, messages, toolbelt, ctx, redact, onEvent, onUsage,
}) {
  const convo = messages.map(m => ({ role: m.role, content: m.content }));
  const maxRounds = Math.max(1, config.maxToolRounds);
  let allText = '';

  for (let round = 1; round <= maxRounds; round++) {
    const params = {
      model: config.agentModel,
      max_tokens: config.agentMaxTokens,
      system: systemPrompt,
      messages: convo,
      tools: toolbelt.definitions,
    };
    if (config.agentThinking === 'adaptive') params.thinking = { type: 'adaptive' };

    const stream = anthropic.messages.stream(params);
    const sr = createStreamingRedactor(redact);
    stream.on('text', (delta) => {
      const safe = sr.push(delta);
      if (safe) onEvent({ type: 'text', text: safe });
    });

    const msg = await stream.finalMessage();
    const tail = sr.flush();
    if (tail) onEvent({ type: 'text', text: tail });

    await onUsage(msg.usage || {}, msg.model || config.agentModel);

    const roundText = redact(
      (msg.content || []).filter(b => b.type === 'text').map(b => b.text).join('')
    );
    if (roundText) allText += (allText ? '\n\n' : '') + roundText;

    if (msg.stop_reason === 'tool_use') {
      const toolUses = (msg.content || []).filter(b => b.type === 'tool_use');
      const safeContent = sanitizedAssistantContent(msg.content, redact);
      // Thinking/signature blocks remain unchanged; browser/tool-bound strings
      // and the next API round receive the redacted text/tool inputs.
      convo.push({ role: 'assistant', content: safeContent });
      const safeToolUses = safeContent.filter(b => b.type === 'tool_use');
      const results = [];
      for (const tu of safeToolUses) {
        onEvent({ type: 'tool', name: tu.name, summary: summarizeToolInput(tu.name, tu.input, redact) });
        const r = await toolbelt.execute(tu.name, tu.input, ctx);
        onEvent({ type: 'tool_result', name: tu.name, ok: !r.isError });
        results.push({
          type: 'tool_result',
          tool_use_id: tu.id,
          content: r.content,
          ...(r.isError ? { is_error: true } : {}),
        });
      }
      convo.push({ role: 'user', content: results });
      continue;
    }

    if (msg.stop_reason === 'refusal') {
      const note = 'The model declined this request (safety refusal).';
      onEvent({ type: 'notice', text: note });
      return { text: allText || note, stopReason: 'refusal', rounds: round };
    }
    if (msg.stop_reason === 'max_tokens') {
      onEvent({ type: 'notice', text: 'Response hit the output-token cap and may be truncated.' });
    }
    return { text: allText, stopReason: msg.stop_reason, rounds: round };
  }

  const capNote = `Stopped after ${maxRounds} tool rounds without a final answer — ask a narrower question.`;
  onEvent({ type: 'notice', text: capNote });
  return { text: allText ? `${allText}\n\n${capNote}` : capNote, stopReason: 'tool_rounds_exceeded', rounds: maxRounds };
}

module.exports = { runAgentTurn, summarizeToolInput, redactValue, sanitizedAssistantContent };
