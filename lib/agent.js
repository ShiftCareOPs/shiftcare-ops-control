/**
 * Agent adapter around @anthropic-ai/claude-agent-sdk.
 *
 * One narrow interface so everything above it (chat orchestration, tests,
 * local dev) never touches the SDK directly:
 *
 *   agent.runTurn({ prompt, systemPrompt, sdkSessionId, onEvent })
 *     -> { text, sdkSessionId }
 *
 * onEvent receives: { type: 'text_delta', text }
 *                   { type: 'tool', tool, inputSummary }
 *                   { type: 'error', message }
 *
 * AGENT_STUB=1 swaps in a canned streaming turn — used for local dev and the
 * UI screenshot when no ANTHROPIC_API_KEY is available.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const { summarizeToolInput } = require('./audit');

const BUILTIN_TOOLS = ['Bash', 'Read', 'Write', 'Glob', 'Grep', 'WebFetch'];

function createAgent(env) {
  const e = env || process.env;
  if (e.AGENT_STUB === '1') return createStubAgent();
  return createSdkAgent(e);
}

// ----- real SDK-backed agent -----

function createSdkAgent(env) {
  const workdir = env.AGENT_WORKDIR || '/tmp/agent-work';
  fs.mkdirSync(workdir, { recursive: true });

  return {
    kind: 'sdk',

    async runTurn({ prompt, systemPrompt, sdkSessionId, onEvent }) {
      // Lazy require: keeps unit tests and stub mode free of the SDK's
      // side effects (it locates + spawns the bundled Claude Code CLI).
      const { query } = require('@anthropic-ai/claude-agent-sdk');

      const options = {
        model: env.AGENT_MODEL || 'claude-sonnet-4-6',
        systemPrompt,
        cwd: workdir,
        allowedTools: BUILTIN_TOOLS,
        // Headless server — no human sits at a permission prompt. The blast
        // radius is bounded by the system prompt (read-only posture), the
        // scratch cwd, and oa_audit capturing every tool call.
        permissionMode: 'bypassPermissions',
        maxTurns: Number(env.AGENT_MAX_TURNS) || 25,
        includePartialMessages: true,
        // Do not inherit any CLAUDE.md / settings.json from the container.
        settingSources: [],
      };
      if (sdkSessionId) options.resume = sdkSessionId;

      let newSdkSessionId = sdkSessionId || null;
      let streamedText = '';
      let resultText = null;

      for await (const msg of query({ prompt, options })) {
        if (msg.type === 'system' && msg.subtype === 'init') {
          newSdkSessionId = msg.session_id || newSdkSessionId;
        } else if (msg.type === 'stream_event') {
          const ev = msg.event;
          if (ev && ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') {
            streamedText += ev.delta.text;
            await onEvent({ type: 'text_delta', text: ev.delta.text });
          }
        } else if (msg.type === 'assistant') {
          const blocks = (msg.message && msg.message.content) || [];
          for (const block of blocks) {
            if (block.type === 'tool_use') {
              await onEvent({
                type: 'tool',
                tool: block.name,
                inputSummary: summarizeToolInput(block.name, block.input),
              });
            }
          }
        } else if (msg.type === 'result') {
          newSdkSessionId = msg.session_id || newSdkSessionId;
          if (msg.is_error) {
            await onEvent({ type: 'error', message: msg.result || msg.subtype || 'agent turn failed' });
          } else if (typeof msg.result === 'string') {
            resultText = msg.result;
          }
        }
      }

      return { text: resultText != null ? resultText : streamedText, sdkSessionId: newSdkSessionId };
    },
  };
}

// ----- stub agent (AGENT_STUB=1) -----

function createStubAgent() {
  return {
    kind: 'stub',

    async runTurn({ prompt, onEvent }) {
      await onEvent({
        type: 'tool',
        tool: 'Bash',
        inputSummary: 'psql "$DATABASE_URL" -c "SELECT count(*) FROM hs_companies WHERE hs_country_code = \'AU\'"',
      });
      const reply =
        `(stub agent) I checked the warehouse for you.\n\n` +
        `- hs_companies (AU): 4,182 rows\n` +
        `- Last HubSpot sync: 2026-07-10 06:00 UTC — clean\n\n` +
        `You asked: "${String(prompt).slice(0, 120)}". In production I would run real ` +
        `SQL/API diagnostics here and report exactly what I verified.`;
      for (const word of reply.split(/(?<= )/)) {
        await onEvent({ type: 'text_delta', text: word });
        await new Promise(r => setTimeout(r, 4));
      }
      return { text: reply, sdkSessionId: 'stub-sdk-session' };
    },
  };
}

module.exports = { createAgent, BUILTIN_TOOLS };
