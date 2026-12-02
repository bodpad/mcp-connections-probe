// node --test test-chat.js — chat turns end to end against a fake gateway and a fake model (PI-2418).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const LIST_MS = 300; const CALL_MS = 800;
const counts = { list: 0, call: 0, model: 0, init: 0, lost: 0 };
const bodies = [];
const SITES = JSON.stringify({ data: { resources: [{ cloudId: '66ca8973-5e57-465c-ab4f-56682d32d4e1', url: 'https://analyticscom.atlassian.net', products: [{ id: 'jira', access: 'read-write' }] }] } });
// Sessions the fake gateway knows; `forget` drops them all, like a restart.
let known = new Set(); let next = 0;
const forget = () => { known = new Set(); };
const CONNECTED = ['gmail', 'google-calendar', 'atlassian'];

const gateway = http.createServer((req, res) => {
  let d = ''; req.on('data', (c) => { d += c; }); req.on('end', () => {
    const service = req.url.split('/')[1]; const b = JSON.parse(d || '{}');
    res.setHeader('content-type', 'application/json');
    if (service === 'gitlab') { res.statusCode = 403; return res.end('{"error":"not enabled"}'); } // never listable, like develop's GitLab
    if (b.method === 'initialize') {
      counts.init++;
      const sid = `s${++next}`; known.add(sid);
      res.setHeader('mcp-session-id', sid);
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }));
    }
    const sid = req.headers['mcp-session-id'];
    if (!sid || !known.has(sid)) { counts.lost++; res.statusCode = 404; return res.end('{"error":"session not found"}'); }
    if (!b.id) { res.statusCode = 202; return res.end(); }
    if (b.method === 'tools/list') {
      counts.list++;
      const tools = CONNECTED.includes(service) ? [{ name: 'search', inputSchema: { type: 'object', properties: {} } }] : [{ name: `connect_${service}` }];
      if (service === 'atlassian') tools.push({ name: 'getAccessibleAtlassianResources', inputSchema: { type: 'object', properties: {} } });
      return setTimeout(() => res.end(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: { tools } })), LIST_MS);
    }
    const text = b.params && b.params.name === 'getAccessibleAtlassianResources' ? SITES : `${service} result`;
    if (!(b.params && b.params.name === 'getAccessibleAtlassianResources')) counts.call++;
    return setTimeout(() => res.end(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: { content: [{ type: 'text', text }] } })), CALL_MS);
  });
});
const model = http.createServer((req, res) => {
  let d = ''; req.on('data', (c) => { d += c; }); req.on('end', () => {
    const b = JSON.parse(d); bodies.push(b); counts.model++;
    const last = b.messages[b.messages.length - 1];
    const answered = Array.isArray(last.content) && last.content.some((c) => c.type === 'tool_result');
    const content = answered ? [{ type: 'text', text: 'done' }] : [
      { type: 'tool_use', id: `t1-${counts.model}`, name: 'gmail__search', input: {} },
      { type: 'tool_use', id: `t2-${counts.model}`, name: 'google-calendar__search', input: {} },
      { type: 'tool_use', id: `t3-${counts.model}`, name: 'atlassian__search', input: {} },
    ];
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ content, usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }));
  });
});

test('turns: one round runs its calls together; later turns list nothing and open no MCP session; a lost session is reopened; the cloudId reaches the prompt', async () => {
  await new Promise((r) => gateway.listen(0, r)); await new Promise((r) => model.listen(0, r));
  process.env.CONNECTIONS_URL = `http://127.0.0.1:${gateway.address().port}`;
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${model.address().port}`;
  process.env.ANTHROPIC_API_KEY = 'test';
  const { chat } = require('./server.js');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    const first = await chat([{ role: 'user', content: 'q1' }], 'person-a');
    assert.strictEqual(first.text, 'done');
    assert.strictEqual(counts.call, 3);
    assert.ok(first.timings.toolsMs[0] < CALL_MS * 3 * 0.8, `three ${CALL_MS} ms calls took ${first.timings.toolsMs[0]} ms, not run together`);
    assert.deepStrictEqual(first.calls.map((c) => c.service), ['gmail', 'google-calendar', 'atlassian'], 'results keep the model\'s order');
    await wait(CALL_MS + 200); // the cloudId lookup listing started in the background

    const listsAfterFirst = counts.list; const initsAfterFirst = counts.init;
    const second = await chat([...first.messages, { role: 'user', content: 'q2' }], 'person-a');
    assert.strictEqual(counts.list, listsAfterFirst, 'no tools/list on the second turn, though GitLab could not be listed');
    assert.ok(second.timings.servicesMs < 50, `services took ${second.timings.servicesMs} ms on a warm turn`);
    assert.strictEqual(counts.init, initsAfterFirst, 'the second turn\'s calls reuse the MCP sessions: no initialize');
    const system = bodies[bodies.length - 1].system.map((s) => s.text).join('\n');
    assert.match(system, /cloudId 66ca8973-5e57-465c-ab4f-56682d32d4e1/, 'the Atlassian cloudId is in the prompt');
    assert.deepStrictEqual(bodies[0].tools[bodies[0].tools.length - 1].cache_control, { type: 'ephemeral' });
    assert.deepStrictEqual(bodies[0].system[0].cache_control, { type: 'ephemeral' });

    forget(); // the gateway restarted
    const lostBefore = counts.lost; const callsBefore = counts.call;
    const third = await chat([...second.messages, { role: 'user', content: 'q3' }], 'person-a');
    assert.strictEqual(third.text, 'done');
    assert.ok(third.calls.every((c) => c.ok), 'every call succeeded on a reopened session');
    assert.strictEqual(counts.call - callsBefore, 3, 'each call ran once');
    assert.ok(counts.lost > lostBefore, 'the old sessions were refused');
    console.log(`first turn ${first.timings.totalMs} ms (services ${first.timings.servicesMs}, tools ${first.timings.toolsMs}), second ${second.timings.totalMs} ms (services ${second.timings.servicesMs}, tools ${second.timings.toolsMs}), third ${third.timings.totalMs} ms`);
  } finally { gateway.close(); model.close(); }
});
