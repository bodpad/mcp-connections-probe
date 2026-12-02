// node --test test-chat.js — one chat turn end to end against a fake gateway and a fake model (PI-2418).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const LIST_MS = 300; const CALL_MS = 800;
const counts = { list: 0, call: 0, model: 0 };
const bodies = [];
const gateway = http.createServer((req, res) => {
  let d = ''; req.on('data', (c) => { d += c; }); req.on('end', () => {
    const service = req.url.split('/')[1]; const b = JSON.parse(d || '{}');
    res.setHeader('content-type', 'application/json');
    if (b.method === 'initialize') return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }));
    if (!b.id) { res.statusCode = 202; return res.end(); }
    if (b.method === 'tools/list') {
      counts.list++;
      const tools = ['gmail', 'google-calendar', 'atlassian'].includes(service) ? [{ name: 'search', inputSchema: { type: 'object', properties: {} } }] : [{ name: `connect_${service}` }];
      return setTimeout(() => res.end(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools } })), LIST_MS);
    }
    counts.call++;
    return setTimeout(() => res.end(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: `${service} result` }] } })), CALL_MS);
  });
});
const model = http.createServer((req, res) => {
  let d = ''; req.on('data', (c) => { d += c; }); req.on('end', () => {
    const b = JSON.parse(d); bodies.push(b); counts.model++;
    const last = b.messages[b.messages.length - 1];
    const answered = Array.isArray(last.content) && last.content.some((c) => c.type === 'tool_result');
    const content = answered ? [{ type: 'text', text: 'done' }] : [
      { type: 'tool_use', id: 't1', name: 'gmail__search', input: {} },
      { type: 'tool_use', id: 't2', name: 'google-calendar__search', input: {} },
      { type: 'tool_use', id: 't3', name: 'atlassian__search', input: {} },
    ];
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ content, usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }));
  });
});

test('a turn: tool calls of one round run together, and the next turn reuses the service list', async () => {
  await new Promise((r) => gateway.listen(0, r)); await new Promise((r) => model.listen(0, r));
  process.env.CONNECTIONS_URL = `http://127.0.0.1:${gateway.address().port}`;
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${model.address().port}`;
  process.env.ANTHROPIC_API_KEY = 'test';
  const { chat } = require('./server.js');
  try {
    const first = await chat([{ role: 'user', content: 'q1' }], 'person-a');
    assert.strictEqual(first.text, 'done');
    assert.strictEqual(counts.call, 3);
    assert.ok(first.timings.toolsMs[0] < CALL_MS * 3 * 0.8, `three ${CALL_MS} ms calls took ${first.timings.toolsMs[0]} ms, not run together`);
    assert.deepStrictEqual(first.calls.map((c) => c.service), ['gmail', 'google-calendar', 'atlassian'], 'results keep the model\'s order');
    const listsAfterFirst = counts.list;
    const second = await chat([...first.messages, { role: 'user', content: 'q2' }], 'person-a');
    assert.strictEqual(counts.list, listsAfterFirst, 'no tools/list on the second turn');
    assert.ok(second.timings.servicesMs < 50, `services took ${second.timings.servicesMs} ms on a warm turn`);
    assert.deepStrictEqual(bodies[0].tools[bodies[0].tools.length - 1].cache_control, { type: 'ephemeral' });
    assert.deepStrictEqual(bodies[0].system[0].cache_control, { type: 'ephemeral' });
    console.log(`first turn ${first.timings.totalMs} ms (services ${first.timings.servicesMs}, tools ${first.timings.toolsMs}), second turn ${second.timings.totalMs} ms (services ${second.timings.servicesMs}, tools ${second.timings.toolsMs})`);
  } finally { gateway.close(); model.close(); }
});
