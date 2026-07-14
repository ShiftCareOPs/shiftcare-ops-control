/**
 * Read-only toolbelt v1 for the agent runtime.
 *
 *   query_warehouse — SELECT-only SQL against the warehouse (DATABASE_RO_URL)
 *   railway_status / railway_logs — Railway GraphQL API (graceful stub if unset)
 *   list_runbooks / read_runbook — read-only team runbooks in the ops DB
 *
 * Every execution flows through the audit log (fail closed: if the audit row
 * can't be written, the result is withheld from the model), and every result
 * is redacted before it reaches the model.
 */

'use strict';

const { checkReadOnlySql, stripSqlLiterals } = require('./sql-guard');

const MAX_RESULT_CHARS = 30_000;  // per tool result handed to the model
const RAILWAY_GQL_URL = 'https://backboard.railway.com/graphql/v2';

function clipForModel(text) {
  const s = String(text == null ? '' : text);
  return s.length > MAX_RESULT_CHARS
    ? s.slice(0, MAX_RESULT_CHARS) + `\n…[truncated, ${s.length} chars total]`
    : s;
}

const DEFINITIONS = [
  {
    name: 'query_warehouse',
    description:
      'Run one read-only SQL statement (SELECT / WITH / SHOW / EXPLAIN) against the ShiftCare CS data warehouse ' +
      '(Postgres: HubSpot hs_*, ChartMogul cm_*, Mixpanel mp_*, Intercom ic_* tables). ' +
      'Call this whenever the user asks about customers, churn, MRR, tickets, usage, or any warehouse data. ' +
      'Rows are capped; use aggregates and LIMIT for exploration. Writes are impossible on this connection.',
    input_schema: {
      type: 'object',
      properties: {
        sql: { type: 'string', description: 'One read-only SQL statement.' },
        row_limit: { type: 'integer', description: 'Max rows to return (default 100, hard cap applies).' },
      },
      required: ['sql'],
      additionalProperties: false,
    },
  },
  {
    name: 'railway_status',
    description:
      'Get the Railway project status: services, environments, and each service\'s latest deployments. ' +
      'Call this when the user asks whether something is deployed, healthy, or crashing.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'railway_logs',
    description:
      'Fetch recent log lines for a Railway deployment. Use railway_status first to find the deployment id ' +
      '(or omit deployment_id to get logs for the most recent deployment in the project).',
    input_schema: {
      type: 'object',
      properties: {
        deployment_id: { type: 'string', description: 'Deployment id from railway_status (optional).' },
        lines: { type: 'integer', description: 'How many recent lines (default 100, max 500).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_runbooks',
    description: 'List the team runbooks stored in the ops console (slug, title, last update). Check runbooks before answering operational how-to questions.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'read_runbook',
    description: 'Read one runbook (markdown) by slug.',
    input_schema: {
      type: 'object',
      properties: { slug: { type: 'string' } },
      required: ['slug'],
      additionalProperties: false,
    },
  },
];

function buildToolbelt({ config, store, audit, redact, warehousePool, fetchImpl }) {
  const doFetch = fetchImpl || globalThis.fetch;
  const railwayConfigured = !!(config.railwayApiToken && config.railwayProjectId);
  let railwayScopePromise = null;

  async function railwayGraphql(query, variables) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const res = await doFetch(RAILWAY_GQL_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // Railway project tokens intentionally use a different header from
          // broader account/workspace bearer tokens.
          'Project-Access-Token': config.railwayApiToken,
        },
        body: JSON.stringify({ query, variables }),
        signal: controller.signal,
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`Railway API HTTP ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
      if (body.errors && body.errors.length) {
        throw new Error(`Railway API error: ${body.errors.map(e => e.message).join('; ').slice(0, 300)}`);
      }
      return body.data;
    } finally {
      clearTimeout(timer);
    }
  }

  async function ensureRailwayScope() {
    if (!railwayScopePromise) {
      railwayScopePromise = railwayGraphql(
        'query { projectToken { projectId environmentId } }',
        {}
      ).then(data => {
        const tokenProjectId = data && data.projectToken && data.projectToken.projectId;
        if (!tokenProjectId || tokenProjectId !== config.railwayProjectId) {
          throw new Error('Railway project token does not match configured RAILWAY_PROJECT_ID');
        }
        return data.projectToken;
      }).catch(err => {
        railwayScopePromise = null;
        throw err;
      });
    }
    return railwayScopePromise;
  }

  async function railwayProjectOverview() {
    const data = await railwayGraphql(
      `query ($id: String!) {
         project(id: $id) {
           id name
           services { edges { node { id name } } }
           environments { edges { node { id name } } }
         }
       }`,
      { id: config.railwayProjectId }
    );
    if (!data || !data.project) throw new Error('Configured Railway project was not found');
    return data.project;
  }

  async function railwayLatestDeployments(project) {
    const serviceEdges = (project.services && project.services.edges) || [];
    const services = serviceEdges.slice(0, 50).map(edge => edge.node).filter(Boolean);
    return Promise.all(services.map(async service => {
      const data = await railwayGraphql(
        `query ($input: DeploymentListInput!) {
           deployments(first: 1, input: $input) {
             edges { node { id status createdAt staticUrl } }
           }
         }`,
        { input: { projectId: config.railwayProjectId, serviceId: service.id } }
      );
      const edges = (data && data.deployments && data.deployments.edges) || [];
      return edges.length ? { ...edges[0].node, service: { id: service.id, name: service.name } } : null;
    })).then(rows => rows.filter(Boolean));
  }

  const NOT_CONFIGURED =
    'Railway access is not configured on this deployment (RAILWAY_API_TOKEN / RAILWAY_PROJECT_ID unset). ' +
    'Tell the user Railway status/logs are unavailable until an admin sets those env vars.';

  const executors = {
    async query_warehouse(input) {
      const sql = String(input.sql || '');
      const verdict = checkReadOnlySql(sql);
      if (!verdict.ok) return { content: `SQL rejected: ${verdict.reason}`, isError: true };
      if (!warehousePool) {
        return {
          content:
            'The warehouse connection is not configured on this deployment (DATABASE_RO_URL unset). ' +
            'Tell the user warehouse queries are unavailable until an admin sets it.',
        };
      }

      const cap = Math.max(1, Math.min(Number(input.row_limit) || 100, config.sqlRowLimit));
      // Bound rows at the database, not after pg has buffered an unbounded
      // result. SHOW/EXPLAIN are metadata commands; data-returning statements
      // are wrapped and fetched with one sentinel row for `truncated`.
      const starter = stripSqlLiterals(sql).trim().match(/^([a-z]+)/i);
      let queryText = sql;
      if (starter && /^(select|with|table|values)$/i.test(starter[1])) {
        let inner = sql.trim();
        if (inner.endsWith(';')) inner = inner.slice(0, -1).trimEnd();
        queryText = `SELECT * FROM (${inner}) AS _oa_bounded_query LIMIT ${cap + 1}`;
      }
      const result = await warehousePool.query({ text: queryText, rowMode: undefined });
      const rows = result.rows || [];
      const out = {
        rowCount: typeof result.rowCount === 'number' ? result.rowCount : rows.length,
        returned: Math.min(rows.length, cap),
        truncated: rows.length > cap,
        rows: rows.slice(0, cap),
      };
      return { content: JSON.stringify(out, null, 1) };
    },

    async railway_status() {
      if (!railwayConfigured) return { content: NOT_CONFIGURED };
      const scope = await ensureRailwayScope();
      const project = await railwayProjectOverview();
      const latestDeployments = await railwayLatestDeployments(project);
      return { content: JSON.stringify({ project, tokenEnvironmentId: scope.environmentId, latestDeployments }, null, 1) };
    },

    async railway_logs(input) {
      if (!railwayConfigured) return { content: NOT_CONFIGURED };
      await ensureRailwayScope();
      let deploymentId = String(input.deployment_id || '').trim();
      if (!deploymentId) {
        const project = await railwayProjectOverview();
        const latest = await railwayLatestDeployments(project);
        latest.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        if (!latest.length) return { content: 'No deployments found in the project.' };
        deploymentId = latest[0].id;
      }
      const lines = Math.max(1, Math.min(Number(input.lines) || 100, 500));
      const data = await railwayGraphql(
        `query ($id: String!, $limit: Int!) {
           deploymentLogs(deploymentId: $id, limit: $limit) { timestamp severity message }
         }`,
        { id: deploymentId, limit: lines }
      );
      const logs = (data && data.deploymentLogs) || [];
      const text = logs.map(l => `${l.timestamp} [${l.severity}] ${l.message}`).join('\n');
      return { content: `deployment ${deploymentId} — ${logs.length} lines\n${text}` };
    },

    async list_runbooks() {
      const rows = await store.listRunbooks();
      if (!rows.length) return { content: 'No runbooks yet.' };
      return {
        content: rows
          .map(r => `- ${r.slug}: ${r.title} (updated ${new Date(r.updated_at).toISOString()} by ${r.updated_by}, ${r.content_length} chars)`)
          .join('\n'),
      };
    },

    async read_runbook(input) {
      const row = await store.getRunbook(String(input.slug || ''));
      if (!row) return { content: `No runbook with slug "${input.slug}". Use list_runbooks.`, isError: true };
      return { content: `# ${row.title}\n(updated ${new Date(row.updated_at).toISOString()} by ${row.updated_by})\n\n${row.content_md}` };
    },

  };

  return {
    definitions: DEFINITIONS,
    configured: { warehouse: !!warehousePool, railway: railwayConfigured },

    /**
     * Execute one tool call on behalf of ctx.actorEmail. Never throws: errors
     * come back as { content, isError } so the model can adapt. The audit row
     * is mandatory — if it cannot be written, the result is withheld.
     */
    async execute(name, input, ctx) {
      const exec = executors[name];
      const auditParams = { ...(input || {}), sessionId: ctx.sessionId };
      // Persist attribution before doing even a read-only external action. If
      // the audit DB is unavailable, the tool is not executed at all.
      try {
        await audit.record({
          actorEmail: ctx.actorEmail,
          action: `tool.${name}.requested`,
          params: auditParams,
        });
      } catch (auditErr) {
        console.error('[ops-console] audit write failed — refusing tool execution:', auditErr.message);
        return {
          content: 'Audit trail is unavailable, so this tool was not executed. Tell the user to check the ops DB.',
          isError: true,
        };
      }
      let outcome;
      if (!exec) {
        outcome = { content: `Unknown tool: ${name}`, isError: true };
      } else {
        try {
          outcome = await exec(input || {}, ctx);
        } catch (err) {
          outcome = { content: `Tool failed: ${redact(err.message || String(err))}`, isError: true };
        }
      }
      outcome.content = redact(clipForModel(outcome.content));

      try {
        await audit.record({
          actorEmail: ctx.actorEmail,
          action: `tool.${name}`,
          params: auditParams,
          result: outcome.isError ? null : outcome.content.slice(0, 2000),
          error: outcome.isError ? outcome.content.slice(0, 2000) : null,
        });
      } catch (auditErr) {
        console.error('[ops-console] audit completion write failed — withholding tool result:', auditErr.message);
        return {
          content: 'Audit trail is unavailable, so this tool result was withheld. Tell the user to check the ops DB.',
          isError: true,
        };
      }
      return outcome;
    },
  };
}

module.exports = { buildToolbelt, DEFINITIONS, MAX_RESULT_CHARS };
