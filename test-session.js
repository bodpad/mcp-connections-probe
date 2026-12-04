// node --test test-session.js — the MCP handshake made once per person and service, also for a server that gives no
// session id (PI-2479), and made again when the server says it does not know the session.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const counts = { init: 0, notified: 0, call: 0 };
let initialized = new Set(); // the people the stateless server knows; emptied to play a server that forgot them
let withSession = false; let next = 0; const known = new Set();
let answerLost = 'jsonrpc'; // how the stateless server says it does not know the caller: 'jsonrpc' or 'http'

const gateway = http.createServer((req, res) => {
  let d = ''; req.on('data', (c) => { d += c; }); req.on('end', () => {
    const b = JSON.parse(d || '{}'); const who = req.headers['x-insygna-user'];
    res.setHeader('content-type', 'application/json');
    if (b.method === 'initialize') {
      counts.init++; initialized.add(who);
      if (withSession) { const sid = `s${++next}`; known.add(sid); res.setHeader('mcp-session-id', sid); }
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: { protocolVersion: '2025-06-18', capabilities: {} } }));
    }
    if (b.method === 'notifications/initialized') { counts.notified++; res.statusCode = 202; return res.end(); }
    if (withSession) {
      const sid = req.headers['mcp-session-id'];
      if (!sid || !known.has(sid)) { res.statusCode = 404; return res.end('{"error":"session not found"}'); }
    } else assert.strictEqual(req.headers['mcp-session-id'], undefined, 'no session id is sent to a server that gave none');
    if (!withSession && !initialized.has(who)) {
      if (answerLost === 'http') { res.statusCode = 400; return res.end('{"error":"Bad Request: Server not initialized"}'); }
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: b.id, error: { code: -32002, message: 'Server not initialized' } }));
    }
    counts.call++;
    return res.end(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: { content: [{ type: 'text', text: 'ok' }] } }));
  });
});

test('a sessionless server is initialized once per person and service, and again only when it says it does not know the caller', async () => {
  await new Promise((r) => gateway.listen(0, r));
  process.env.CONNECTIONS_URL = `http://127.0.0.1:${gateway.address().port}`;
  const { sessionRequest } = require('./server.js');
  const call = (user, service = 'gmail') => sessionRequest(service, user, 'tools/call', { name: 'search', arguments: {} });
  try {
    const first = await call('person-a');
    assert.strictEqual(first.reused, false);
    assert.strictEqual(counts.init, 1); assert.strictEqual(counts.notified, 1);
    for (let i = 0; i < 5; i++) assert.strictEqual((await call('person-a')).reused, true);
    assert.strictEqual(counts.init, 1, 'five more calls, no more initialize');
    assert.strictEqual(counts.notified, 1, 'no more notifications/initialized');
    assert.strictEqual(counts.call, 6);

    await Promise.all([call('person-b'), call('person-b'), call('person-b')]);
    assert.strictEqual(counts.init, 2, 'three parallel first calls of another person share one handshake');
    await call('person-a', 'google-calendar');
    assert.strictEqual(counts.init, 3, 'another service of the same person has its own handshake');

    initialized = new Set(); // the server restarted: it no longer knows anybody
    const callsBefore = counts.call;
    const again = await call('person-a');
    assert.strictEqual(again.reused, false, 'a JSON-RPC "not initialized" answer makes a new handshake');
    assert.strictEqual(again.steps['tools/call'].body.result.content[0].text, 'ok');
    assert.strictEqual(counts.init, 4); assert.strictEqual(counts.call, callsBefore + 1, 'the call ran once');
    assert.strictEqual((await call('person-a')).reused, true, 'and the new handshake is reused');

    answerLost = 'http'; initialized = new Set();
    const viaHttp = await call('person-a');
    assert.strictEqual(viaHttp.reused, false, 'an HTTP 400 "not initialized" answer makes a new handshake');
    assert.strictEqual(viaHttp.steps['tools/call'].status, 200);
    assert.strictEqual(counts.init, 5);

    withSession = true; // a server that gives a session id keeps it, as before
    await call('person-c'); await call('person-c');
    assert.strictEqual(counts.init, 6, 'a session-id server is initialized once too');
    known.clear();
    const reopened = await call('person-c');
    assert.strictEqual(reopened.reused, false); assert.strictEqual(counts.init, 7, 'a forgotten session is reopened');
  } finally { gateway.close(); }
});
