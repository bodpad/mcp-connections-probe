// MCP Connections Probe — calls the platform's connections gateway for the calling person and returns raw answers.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT || 8080);
const BASE = (process.env.CONNECTIONS_URL || '').replace(/\/+$/, '');
const PROTOCOL = '2025-06-18';
const TIMEOUT_MS = 25000;
const MODEL = process.env.LLM_MODEL || 'claude-sonnet-5-5';
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY || '';
const MAX_ROUNDS = 6;
const PAGE = fs.readFileSync(path.join(__dirname, 'chat.html'), 'utf8');
const SYSTEM = 'You check which outside services (MCP connections) you can reach for the person you are talking to, through the tools given to you. '
  + 'Each tool name starts with its service, like miro__board_list. Answer briefly in plain words. When asked, call a tool of each service to show it works, '
  + 'and say which services you could reach with their data and which not. For a service that is not connected, give the person its link to connect. '
  + 'When asked to list the person\'s items (boards, pages, issues, projects…), first call the service\'s list or search tools with a broad query, such as the item type '
  + '(for example "board", "page", "issue", "project"). If a search returns nothing, retry once with a broader or different query before concluding there is nothing. '
  + 'A forbidden or 403 answer from one tool is not "no data": try another tool of the same service. Report what you found, with names and links.';

// The services this agent declares: the `- service:` lines of insygna.yaml, the one place they are listed.
const DECLARED = (() => {
  try {
    const text = fs.readFileSync(path.join(__dirname, 'insygna.yaml'), 'utf8');
    return [...text.matchAll(/^\s*-\s*service:\s*([a-z0-9-]+)\s*$/gm)].map((m) => m[1]);
  } catch { return []; }
})();

/** One JSON-RPC POST to the gateway; the answer is parsed whether it comes as JSON or as an event stream. */
async function rpc(service, body, user, sessionId, timeoutMs = TIMEOUT_MS) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': PROTOCOL,
  };
  if (user) headers['x-insygna-user'] = user;
  if (sessionId) headers['mcp-session-id'] = sessionId;
  const url = `${BASE}/${service}/mcp`;
  const started = Date.now();
  try {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    let parsed = null;
    const type = res.headers.get('content-type') || '';
    if (type.includes('text/event-stream')) {
      const datas = text.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
      parsed = datas.map((d) => { try { return JSON.parse(d); } catch { return d; } });
      if (parsed.length === 1) parsed = parsed[0];
    } else if (text) {
      try { parsed = JSON.parse(text); } catch { parsed = text; }
    }
    return {
      url, status: res.status, ms: Date.now() - started, contentType: type,
      sessionId: res.headers.get('mcp-session-id'), body: parsed,
    };
  } catch (e) {
    return { url, status: null, ms: Date.now() - started, error: String(e && e.cause ? `${e.message}: ${e.cause.message || e.cause}` : e) };
  }
}

/** initialize → notifications/initialized → the asked method. */
async function probe(service, user, method, params, timeoutMs = TIMEOUT_MS) {
  const steps = {};
  steps.initialize = await rpc(service, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'mcp-connections-probe', version: '1.3.0' } },
  }, user, null, timeoutMs);
  const sid = steps.initialize.sessionId;
  if (steps.initialize.status && steps.initialize.status < 300) {
    await rpc(service, { jsonrpc: '2.0', method: 'notifications/initialized' }, user, sid, timeoutMs);
    steps[method] = await rpc(service, { jsonrpc: '2.0', id: 2, method, params: params || {} }, user, sid, timeoutMs);
  }
  return steps;
}

function summary(steps, method) {
  const r = steps[method] || steps.initialize;
  const b = r.body;
  if (r.error) return { ok: false, error: r.error };
  if (b && b.result && Array.isArray(b.result.tools)) return { ok: true, status: r.status, tools: b.result.tools.length, names: b.result.tools.map((t) => t.name) };
  if (b && b.result && b.result.isError) return { ok: false, status: r.status, isError: true, text: (b.result.content || []).map((c) => c.text).join(' ') };
  if (b && b.error) return { ok: false, status: r.status, error: b.error };
  return { ok: r.status >= 200 && r.status < 300, status: r.status, body: b };
}

const PLATFORM = BASE.replace(/\/connect$/, '');
const MAX_TOOLS = 200;
// How much of one tool result the model sees — in the turn it was called and in every later turn alike.
const RESULT_LIMIT = 20000;

function toolDef(service, t) {
  const schema = t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} };
  return { service, tool: t.name, def: {
    name: `${service}__${t.name}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64),
    description: String(t.description || t.name).slice(0, 1000),
    input_schema: { type: 'object', ...schema },
  } };
}

function statusOf(list) {
  if (!list) return 'unavailable';
  if (list.length && list.every((t) => /^connect_/.test(t.name))) return 'not connected';
  if (!list.length) return 'not available yet';
  return 'connected';
}

/**
 * Which tools the model gets, from each declared service's tools/list answer ({ service, list }, list null when
 * unavailable). Deterministic: services in the order they are declared, whatever order they answered in.
 * Every tool of the connected services first, a service whole or not at all; then the connect_* placeholders of the
 * services not connected, dropped first when over the budget. A service whose tools were left out is marked
 * `given: false`, so the status line says so rather than counting tools the model never saw.
 */
function selectTools(answers, declared = DECLARED, max = MAX_TOOLS) {
  const rank = (name) => { const i = declared.indexOf(name); return i < 0 ? declared.length : i; };
  const ordered = [...answers].sort((a, b) => rank(a.service) - rank(b.service) || a.service.localeCompare(b.service));
  const entries = ordered.map(({ service, list }) => {
    const status = statusOf(list);
    return {
      service, status, defs: (list || []).map((t) => toolDef(service, t)),
      link: status === 'not connected' ? `${PLATFORM}/mcp-connections?service=${service}` : null,
    };
  });
  const tools = [];
  const take = (e) => {
    if (!e.defs.length) return true;
    if (tools.length + e.defs.length > max) return false;
    tools.push(...e.defs);
    return true;
  };
  const given = new Map();
  for (const e of entries) if (e.status === 'connected') given.set(e.service, take(e));
  for (const e of entries) if (e.status !== 'connected') given.set(e.service, take(e));
  const services = entries.map((e) => ({
    service: e.service, status: e.status, tools: e.status === 'connected' ? e.defs.length : 0,
    given: given.get(e.service), link: e.link,
  }));
  const order = { connected: 0, 'not connected': 1, 'not available yet': 2, unavailable: 3 };
  services.sort((a, b) => order[a.status] - order[b.status] || rank(a.service) - rank(b.service) || a.service.localeCompare(b.service));
  const withheld = services.filter((s) => s.status === 'connected' && !s.given).map((s) => s.service);
  return { services, tools, capped: withheld.length > 0, withheld };
}

// tools/list per service: long enough for a cold first call (token exchange at the gateway), which is why it was
// "unavailable" at 5 s; the answer is kept for a minute, so the wait is paid once, not on every turn.
const LIST_TIMEOUT_MS = 12000;
const SERVICES_TTL_MS = 60000;
// An answer with a service that could not be listed is kept briefly, so a blip does not hide it for a minute.
const PARTIAL_TTL_MS = 10000;
const ANTHROPIC_URL = (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '');

/** Every declared service for this person: its status and its tools (named <service>__<tool>). */
async function listServices(user) {
  const answers = await Promise.all(DECLARED.map(async (service) => {
    const steps = await probe(service, user, 'tools/list', {}, LIST_TIMEOUT_MS);
    const r = steps['tools/list'] || steps.initialize;
    const b = r && r.body;
    return { service, list: b && b.result && Array.isArray(b.result.tools) ? b.result.tools : null };
  }));
  return selectTools(answers);
}

/**
 * The person a request is for, as a cache key: the subject of the X-Insygna-User token when it reads as a JWT (a new
 * token per request must not mean a new cache entry), else the header itself. Only a cache key: the gateway verifies
 * the token on every call, so nothing is granted by it.
 */
function personKey(user) {
  if (!user) return '';
  const parts = String(user).split('.');
  if (parts.length === 3) {
    try {
      const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      if (claims && claims.sub) return `sub:${claims.sub}`;
    } catch { /* not a JWT: fall through */ }
  }
  return `raw:${user}`;
}

const servicesCache = new Map();

/**
 * servicesFor with a per-person cache: kept SERVICES_TTL_MS (PARTIAL_TTL_MS when a service could not be listed), one
 * listing in flight per person, `fresh` to list again (the page does on load, so a Connect or Disconnect shows at once).
 */
function servicesFor(user, { fresh = false, now = Date.now, list = listServices } = {}) {
  const key = personKey(user);
  const hit = servicesCache.get(key);
  if (!fresh && hit && (hit.pending || now() - hit.at < hit.ttl)) return hit.promise;
  const entry = { at: now(), ttl: SERVICES_TTL_MS, pending: true };
  entry.promise = list(user).then((value) => {
    entry.pending = false;
    entry.at = now();
    entry.ttl = value.services.some((s) => s.status === 'unavailable') ? PARTIAL_TTL_MS : SERVICES_TTL_MS;
    return value;
  }, (e) => { servicesCache.delete(key); throw e; });
  servicesCache.set(key, entry);
  return entry.promise;
}

function forgetServices(user) { servicesCache.delete(personKey(user)); }

function statusTable(services) {
  return services.map((s) => {
    let line = `- ${s.service}: ${s.status}`;
    if (s.status === 'connected') {
      line += s.given ? ` (${s.tools} tools)` : ` (${s.tools} tools, none of them given to you this turn: over the ${MAX_TOOLS}-tool limit)`;
    }
    if (s.link) line += ` — connect at ${s.link}`;
    return line;
  }).join('\n');
}

/**
 * The request body, with prompt caching: the tools and the fixed system prompt are the same on every round of every
 * turn, so each carries a cache breakpoint; the person's service list follows uncached. A third breakpoint on the last
 * message lets a later round reuse the conversation so far. The caller's messages are not changed.
 */
function requestBody(staticSystem, dynamicSystem, messages, tools) {
  const cachedTools = tools.map((t, i) => (i === tools.length - 1 ? { ...t, cache_control: { type: 'ephemeral' } } : t));
  const system = [{ type: 'text', text: staticSystem, cache_control: { type: 'ephemeral' } }];
  if (dynamicSystem) system.push({ type: 'text', text: dynamicSystem });
  const sent = messages.map((m, i) => {
    if (i !== messages.length - 1) return m;
    const content = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
    if (!content.length) return m;
    return { role: m.role, content: content.map((c, j) => (j === content.length - 1 ? { ...c, cache_control: { type: 'ephemeral' } } : c)) };
  });
  return { model: MODEL, max_tokens: 1500, system, messages: sent, tools: cachedTools.length ? cachedTools : undefined };
}

async function anthropic(body) {
  const res = await fetch(`${ANTHROPIC_URL}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': ANTHROPIC_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90000),
  });
  const reply = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`The model answered ${res.status}: ${reply && reply.error ? reply.error.message : 'no details'}`);
  return reply;
}

/** One tool call through the gateway: the text the model gets, and whether it succeeded. */
async function callTool(a, u, user) {
  if (!a) return { text: `Unknown tool ${u.name}`, ok: false };
  const steps = await probe(a.service, user, 'tools/call', { name: a.tool, arguments: u.input || {} });
  const r = steps['tools/call'] || steps.initialize;
  const b = r.body;
  if (b && b.result) return { text: (b.result.content || []).map((c) => c.text || '').join('\n') || JSON.stringify(b.result), ok: !b.result.isError };
  if (b && b.error) return { text: `Error: ${b.error.message || JSON.stringify(b.error)}`, ok: false };
  return { text: r.error ? `Error: ${r.error}` : `HTTP ${r.status}`, ok: false };
}

/** One chat turn: the model, with this person's MCP tools, until it answers in words. */
async function chat(history, user) {
  if (!ANTHROPIC_KEY) return { text: 'No Anthropic key is set for this agent. Grant ANTHROPIC_API_KEY in Keys & Secrets.', calls: [] };
  const started = Date.now();
  const timings = { servicesMs: 0, modelMs: [], toolsMs: [], cache: [] };
  const { services, tools: available, withheld } = await servicesFor(user);
  timings.servicesMs = Date.now() - started;
  const dynamicSystem = `The person's services (checked within the last minute; answer questions about what you can reach from this list, in the person's language):\n${statusTable(services)}${withheld.length ? `\nThe tools of ${withheld.join(', ')} are not given to you this turn (over the ${MAX_TOOLS}-tool limit); say so if asked about them.` : ''}`;
  const byName = new Map(available.map((a) => [a.def.name, a]));
  const defs = available.map((a) => a.def);
  // The whole conversation, tool calls and their results included, so a later turn knows what earlier turns really did.
  const messages = cleanHistory(history);
  const calls = [];
  const done = (text) => {
    timings.totalMs = Date.now() - started;
    console.log(`turn ${JSON.stringify(timings)}`);
    return { text, calls, messages: compact(messages), timings };
  };
  for (let round = 0; round <= MAX_ROUNDS; round++) {
    const t0 = Date.now();
    const reply = await anthropic(requestBody(SYSTEM, dynamicSystem, messages, round === MAX_ROUNDS ? [] : defs));
    timings.modelMs.push(Date.now() - t0);
    const u0 = reply.usage || {};
    timings.cache.push({ read: u0.cache_read_input_tokens || 0, written: u0.cache_creation_input_tokens || 0, input: u0.input_tokens || 0 });
    const uses = (reply.content || []).filter((c) => c.type === 'tool_use');
    if (!uses.length) {
      messages.push({ role: 'assistant', content: reply.content || [] });
      return done((reply.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim());
    }
    messages.push({ role: 'assistant', content: reply.content });
    // A round's tool calls run together; results keep the order the model asked for them in.
    const t1 = Date.now();
    const outcomes = await Promise.all(uses.map((u) => callTool(byName.get(u.name), u, user)));
    timings.toolsMs.push(Date.now() - t1);
    const results = uses.map((u, i) => {
      const a = byName.get(u.name);
      const { text, ok } = outcomes[i];
      calls.push({ service: a ? a.service : '?', tool: a ? a.tool : u.name, ok });
      return { type: 'tool_result', tool_use_id: u.id, content: String(text).slice(0, RESULT_LIMIT), is_error: !ok };
    });
    // A failed call may mean a connection changed (disconnected, expired): list the services again next turn.
    if (outcomes.some((o) => !o.ok)) forgetServices(user);
    messages.push({ role: 'user', content: results });
  }
  return done('Stopped after too many tool calls.');
}

const BLOCKS = new Set(['text', 'tool_use', 'tool_result']);

/** The history the page sent back: user/assistant turns whose content is text or text/tool_use/tool_result blocks. */
function cleanHistory(history) {
  const out = [];
  for (const m of Array.isArray(history) ? history : []) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    if (typeof m.content === 'string') { out.push({ role: m.role, content: m.content }); continue; }
    if (!Array.isArray(m.content)) continue;
    const content = m.content.filter((b) => b && BLOCKS.has(b.type)).map((b) => {
      if (b.type === 'text') return { type: 'text', text: String(b.text || '') };
      if (b.type === 'tool_use') return { type: 'tool_use', id: String(b.id), name: String(b.name), input: b.input || {} };
      return { type: 'tool_result', tool_use_id: String(b.tool_use_id), content: String(b.content || '').slice(0, RESULT_LIMIT), is_error: Boolean(b.is_error) };
    });
    if (content.length) out.push({ role: m.role, content });
  }
  return out;
}

/** The transcript handed back to the page: tool results kept to the limit the model saw them at, so a later turn sees the same. */
function compact(messages) {
  return messages.map((m) => (Array.isArray(m.content)
    ? { role: m.role, content: m.content.map((b) => (b.type === 'tool_result' ? { ...b, content: String(b.content || '').slice(0, RESULT_LIMIT) } : b)) }
    : m));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 2000000) reject(new Error('too large')); });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function send(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj, null, 2));
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://local');
  const user = req.headers['x-insygna-user'] || null;
  try {
    if (u.pathname === '/healthz') return send(res, 200, { ok: true });
    if (u.pathname === '/' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(PAGE);
    }
    if (u.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (u.pathname === '/info') {
      return send(res, 200, {
        connectionsUrl: BASE || null, declared: DECLARED, personHeaderPresent: Boolean(user),
        use: ['/probe?service=miro', '/probe?service=miro&method=tools/call&tool=<name>&args=<json>', '/probe/all'],
      });
    }
    if (!BASE) return send(res, 500, { error: 'CONNECTIONS_URL is not set' });
    if (u.pathname === '/services') {
      const { services, capped, withheld } = await servicesFor(user, { fresh: true });
      return send(res, 200, { personHeaderPresent: Boolean(user), services, capped, withheld });
    }
    if (u.pathname === '/chat' && req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: 'body is not JSON' }); }
      try { return send(res, 200, await chat(Array.isArray(body.messages) ? body.messages : [], user)); }
      catch (e) { return send(res, 200, { text: String(e.message || e), calls: [] }); }
    }
    if (u.pathname === '/probe') {
      const service = u.searchParams.get('service');
      if (!service || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(service)) return send(res, 400, { error: 'service=<catalog id> is required' });
      const method = u.searchParams.get('method') || 'tools/list';
      let params = {};
      if (method === 'tools/call') {
        let args = {};
        try { args = JSON.parse(u.searchParams.get('args') || '{}'); } catch { return send(res, 400, { error: 'args is not JSON' }); }
        params = { name: u.searchParams.get('tool'), arguments: args };
      } else if (u.searchParams.get('params')) {
        try { params = JSON.parse(u.searchParams.get('params')); } catch { return send(res, 400, { error: 'params is not JSON' }); }
      }
      const steps = await probe(service, user, method, params);
      return send(res, 200, { service, method, declared: DECLARED.includes(service), personHeaderPresent: Boolean(user), summary: summary(steps, method), steps });
    }
    if (u.pathname === '/probe/all') {
      const out = {};
      const queue = [...DECLARED];
      await Promise.all(Array.from({ length: 6 }, async () => {
        while (queue.length) {
          const s = queue.shift();
          out[s] = summary(await probe(s, user, 'tools/list', {}), 'tools/list');
        }
      }));
      return send(res, 200, { personHeaderPresent: Boolean(user), services: Object.fromEntries(DECLARED.map((s) => [s, out[s]])) });
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    return send(res, 500, { error: String(e) });
  }
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`mcp-connections-probe on :${PORT}, gateway ${BASE || '(unset)'}, ${DECLARED.length} services`));
}

module.exports = { selectTools, statusTable, cleanHistory, compact, RESULT_LIMIT, MAX_TOOLS, servicesFor, personKey, requestBody, chat, SERVICES_TTL_MS, PARTIAL_TTL_MS };
