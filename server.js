// MCP Connections Probe — calls the platform's connections gateway for the calling person and returns raw answers.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT || 8080);
const BASE = (process.env.CONNECTIONS_URL || '').replace(/\/+$/, '');
const PROTOCOL = '2025-06-18';
const TIMEOUT_MS = 25000;

// The services this agent declares: the `- service:` lines of insygna.yaml, the one place they are listed.
const DECLARED = (() => {
  try {
    const text = fs.readFileSync(path.join(__dirname, 'insygna.yaml'), 'utf8');
    return [...text.matchAll(/^\s*-\s*service:\s*([a-z0-9-]+)\s*$/gm)].map((m) => m[1]);
  } catch { return []; }
})();

/** One JSON-RPC POST to the gateway; the answer is parsed whether it comes as JSON or as an event stream. */
async function rpc(service, body, user, sessionId) {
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
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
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
async function probe(service, user, method, params) {
  const steps = {};
  steps.initialize = await rpc(service, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'mcp-connections-probe', version: '1.0.0' } },
  }, user);
  const sid = steps.initialize.sessionId;
  if (steps.initialize.status && steps.initialize.status < 300) {
    await rpc(service, { jsonrpc: '2.0', method: 'notifications/initialized' }, user, sid);
    steps[method] = await rpc(service, { jsonrpc: '2.0', id: 2, method, params: params || {} }, user, sid);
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

function send(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj, null, 2));
}

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://local');
  const user = req.headers['x-insygna-user'] || null;
  try {
    if (u.pathname === '/healthz') return send(res, 200, { ok: true });
    if (u.pathname === '/' ) {
      return send(res, 200, {
        connectionsUrl: BASE || null, declared: DECLARED, personHeaderPresent: Boolean(user),
        use: ['/probe?service=miro', '/probe?service=miro&method=tools/call&tool=<name>&args=<json>', '/probe/all'],
      });
    }
    if (!BASE) return send(res, 500, { error: 'CONNECTIONS_URL is not set' });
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
}).listen(PORT, () => console.log(`mcp-connections-probe on :${PORT}, gateway ${BASE || '(unset)'}, ${DECLARED.length} services`));
