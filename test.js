// node --test test.js — the tool budget and the history limit (PI-2416). Not copied into the image.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { selectTools, statusTable, cleanHistory, compact, RESULT_LIMIT } = require('./server.js');

const tools = (prefix, n) => Array.from({ length: n }, (_, i) => ({ name: `${prefix}_${i}`, inputSchema: { type: 'object', properties: {} } }));
const connect = () => [{ name: 'connect_service', inputSchema: { type: 'object', properties: {} } }];
const DECLARED = ['atlassian', 'linear', 'miro', 'notion', 'slack', 'github'];

test('the result does not depend on the order services answered in', () => {
  const answers = [
    { service: 'notion', list: tools('n', 77) }, { service: 'linear', list: tools('l', 76) },
    { service: 'miro', list: tools('m', 41) }, { service: 'atlassian', list: tools('a', 26) },
  ];
  const a = selectTools(answers, DECLARED, 200);
  const b = selectTools([...answers].reverse(), DECLARED, 200);
  assert.deepStrictEqual(a.tools.map((t) => t.def.name), b.tools.map((t) => t.def.name));
  assert.deepStrictEqual(a.services, b.services);
});

test('the PI-2416 case: Atlassian answering last still gets all 26 tools; the service that does not fit is named', () => {
  const answers = [
    { service: 'notion', list: tools('n', 77) }, { service: 'linear', list: tools('l', 76) },
    { service: 'miro', list: tools('m', 41) }, { service: 'atlassian', list: tools('a', 26) },
  ];
  const r = selectTools(answers, DECLARED, 200);
  const given = (s) => r.tools.filter((t) => t.service === s).length;
  assert.strictEqual(given('atlassian'), 26);
  assert.strictEqual(given('linear'), 76);
  assert.strictEqual(given('miro'), 41);
  assert.strictEqual(given('notion'), 0, 'never half a service');
  assert.ok(r.tools.length <= 200);
  assert.deepStrictEqual(r.withheld, ['notion']);
  const table = statusTable(r.services);
  assert.match(table, /- atlassian: connected \(26 tools\)/);
  assert.match(table, /- notion: connected \(77 tools, none of them given to you this turn/);
});

test('connected tools come before connect_* placeholders, and placeholders are dropped first', () => {
  const answers = [
    { service: 'slack', list: connect() }, { service: 'github', list: connect() },
    { service: 'atlassian', list: tools('a', 99) }, { service: 'linear', list: tools('l', 100) },
  ];
  const r = selectTools(answers, DECLARED, 200);
  assert.strictEqual(r.tools.length, 200);
  assert.deepStrictEqual(r.tools.slice(0, 199).map((t) => t.service), [...Array(99).fill('atlassian'), ...Array(100).fill('linear')]);
  assert.strictEqual(r.tools[199].service, 'slack', 'the first declared placeholder that fits');
  assert.deepStrictEqual(r.withheld, [], 'a dropped placeholder is not a withheld connected service');
  const slack = r.services.find((s) => s.service === 'slack');
  const github = r.services.find((s) => s.service === 'github');
  assert.strictEqual(slack.given, true);
  assert.strictEqual(github.given, false);
  assert.ok(github.link && github.link.endsWith('/mcp-connections?service=github'));
});

test('under the budget everything is given, connected first, in declared order', () => {
  const answers = [
    { service: 'miro', list: tools('m', 3) }, { service: 'slack', list: connect() },
    { service: 'atlassian', list: tools('a', 2) }, { service: 'github', list: null }, { service: 'notion', list: [] },
  ];
  const r = selectTools(answers, DECLARED, 200);
  assert.deepStrictEqual(r.tools.map((t) => t.def.name), ['atlassian__a_0', 'atlassian__a_1', 'miro__m_0', 'miro__m_1', 'miro__m_2', 'slack__connect_service']);
  assert.strictEqual(r.capped, false);
  assert.deepStrictEqual(r.services.map((s) => `${s.service}:${s.status}`),
    ['atlassian:connected', 'miro:connected', 'slack:not connected', 'notion:not available yet', 'github:unavailable']);
});

test('a tool result keeps the current turn\'s limit in history, both ways', () => {
  const long = 'x'.repeat(RESULT_LIMIT + 5000);
  const turn = [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: long, is_error: false }] }];
  const saved = compact(turn);
  assert.strictEqual(saved[0].content[0].content.length, RESULT_LIMIT);
  const back = cleanHistory(saved);
  assert.strictEqual(back[0].content[0].content.length, RESULT_LIMIT);
  const mid = 'y'.repeat(12000);
  assert.strictEqual(cleanHistory(compact([{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: mid }] }]))[0].content[0].content, mid);
});

test('the declared list puts Google first: Gmail, Calendar and Atlassian are given with Notion, Linear and Miro connected', () => {
  const declared = [...require('node:fs').readFileSync(require('node:path').join(__dirname, 'insygna.yaml'), 'utf8')
    .matchAll(/^\s*-\s*service:\s*([a-z0-9-]+)\s*$/gm)].map((m) => m[1]);
  assert.deepStrictEqual(declared.slice(0, 3), ['gmail', 'google-calendar', 'airtable']);
  const answers = [
    { service: 'notion', list: tools('n', 77) }, { service: 'linear', list: tools('l', 76) },
    { service: 'miro', list: tools('m', 41) }, { service: 'atlassian', list: tools('a', 26) },
    { service: 'google-calendar', list: tools('c', 12) }, { service: 'gmail', list: tools('g', 10) },
  ];
  const r = selectTools(answers, declared, 200);
  const given = (s) => r.tools.filter((t) => t.service === s).length;
  assert.strictEqual(given('gmail'), 10);
  assert.strictEqual(given('google-calendar'), 12);
  assert.strictEqual(given('atlassian'), 26);
  assert.deepStrictEqual(r.tools.slice(0, 22).map((t) => t.service), [...Array(10).fill('gmail'), ...Array(12).fill('google-calendar')]);
  assert.ok(r.tools.length <= 200);
  assert.deepStrictEqual(r.withheld, ['notion']);
});

// ---- PI-2418: the per-person service cache and prompt caching ----
const { servicesFor, personKey, requestBody, SERVICES_TTL_MS, PARTIAL_TTL_MS } = require('./server.js');

const listing = (status = 'connected') => ({ services: [{ service: 'gmail', status }], tools: [], capped: false, withheld: [] });

test('the service list is kept per person for a minute, listed again after it, or at once when fresh', async () => {
  let t = 1000; let lists = 0;
  const opts = (extra = {}) => ({ now: () => t, list: async () => { lists++; return listing(); }, ...extra });
  await servicesFor('u-cache-1', opts());
  await servicesFor('u-cache-1', opts());
  assert.strictEqual(lists, 1, 'second turn within the minute reuses the list');
  t += SERVICES_TTL_MS - 1; await servicesFor('u-cache-1', opts());
  assert.strictEqual(lists, 1);
  t += 2; await servicesFor('u-cache-1', opts());
  assert.strictEqual(lists, 2, 'listed again after the minute');
  await servicesFor('u-cache-1', opts({ fresh: true }));
  assert.strictEqual(lists, 3, 'fresh lists at once');
  await servicesFor('u-cache-2', opts());
  assert.strictEqual(lists, 4, 'another person has their own list');
});

test('one listing in flight per person; an answer with an unavailable service is kept only briefly; a failure is not kept', async () => {
  let t = 0; let lists = 0; let release;
  const slow = () => new Promise((r) => { lists++; release = () => r(listing('unavailable')); });
  const a = servicesFor('u-cache-3', { now: () => t, list: slow });
  const b = servicesFor('u-cache-3', { now: () => t, list: slow });
  release();
  await Promise.all([a, b]);
  assert.strictEqual(lists, 1, 'the page load and the first question share one listing');
  t += PARTIAL_TTL_MS + 1;
  await servicesFor('u-cache-3', { now: () => t, list: async () => { lists++; return listing(); } });
  assert.strictEqual(lists, 2, 'an unavailable service is retried after the short wait');
  let fails = 0;
  await assert.rejects(servicesFor('u-cache-4', { list: async () => { fails++; throw new Error('down'); } }));
  await servicesFor('u-cache-4', { list: async () => { fails++; return listing(); } });
  assert.strictEqual(fails, 2);
});

test('the cache key is the token\'s subject, so a new token per request is the same person', () => {
  const jwt = (sub, n) => ['h', Buffer.from(JSON.stringify({ sub, nonce: n })).toString('base64url'), 's'].join('.');
  assert.strictEqual(personKey(jwt('auth0|ali', 1)), personKey(jwt('auth0|ali', 2)));
  assert.notStrictEqual(personKey(jwt('auth0|ali', 1)), personKey(jwt('auth0|bob', 1)));
  assert.strictEqual(personKey('plain-value'), 'raw:plain-value');
  assert.strictEqual(personKey(null), '');
});

test('the request caches the tools and the fixed system prompt, and the conversation so far, without changing it', () => {
  const tools = [{ name: 'a' }, { name: 'b' }];
  const messages = [{ role: 'user', content: 'hi' }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'r' }] }];
  const before = JSON.stringify({ tools, messages });
  const body = requestBody('fixed', 'per person', messages, tools);
  assert.strictEqual(body.tools[0].cache_control, undefined);
  assert.deepStrictEqual(body.tools[1].cache_control, { type: 'ephemeral' });
  assert.deepStrictEqual(body.system, [{ type: 'text', text: 'fixed', cache_control: { type: 'ephemeral' } }, { type: 'text', text: 'per person' }]);
  assert.strictEqual(body.messages[0], messages[0]);
  assert.deepStrictEqual(body.messages[1].content[0].cache_control, { type: 'ephemeral' });
  assert.strictEqual(JSON.stringify({ tools, messages }), before, 'inputs are not mutated');
  const last = requestBody('fixed', '', [{ role: 'user', content: 'q' }], []);
  assert.strictEqual(last.tools, undefined);
  assert.deepStrictEqual(last.messages[0].content, [{ type: 'text', text: 'q', cache_control: { type: 'ephemeral' } }]);
});
