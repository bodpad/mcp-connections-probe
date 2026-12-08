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
  assert.deepStrictEqual(declared.slice(0, 3), ['gmail', 'google-calendar', 'microsoft-365']);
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
const { servicesFor, markServicesStale, personKey, requestBody, REFRESH_AFTER_MS, RETRY_UNAVAILABLE_MS } = require('./server.js');

const listing = (status = 'connected', tag = '') => ({ services: [{ service: 'gmail', status }], tools: [], capped: false, withheld: [], tag });
const never = () => new Promise(() => {});
/** Resolves with the promise's value, or rejects when it makes the caller wait longer than `ms`. */
const quick = (p, ms = 100) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`the turn waited over ${ms} ms`)), ms))]);
const tick = () => new Promise((r) => setImmediate(r));

test('the first listing is waited for; later turns are served from the list, per person, and fresh lists at once', async () => {
  let t = 1000; let lists = 0;
  const opts = (extra = {}) => ({ now: () => t, list: async () => { lists++; return listing(); }, ...extra });
  await servicesFor('u-cache-1', opts());
  await servicesFor('u-cache-1', opts());
  assert.strictEqual(lists, 1, 'second turn reuses the list');
  await servicesFor('u-cache-1', opts({ fresh: true }));
  assert.strictEqual(lists, 2, 'fresh lists at once');
  await servicesFor('u-cache-2', opts());
  assert.strictEqual(lists, 3, 'another person has their own list');
});

test('the v1.3.4 miss: a list with one unlisted service is still served on a turn 20 s later; the retry runs in the background', async () => {
  let t = 0;
  await servicesFor('u-partial', { now: () => t, list: async () => listing('unavailable', 'first') });
  t += 20000; // what a person takes between two questions
  const second = await quick(servicesFor('u-partial', { now: () => t, list: never }));
  assert.strictEqual(second.tag, 'first');
  t = RETRY_UNAVAILABLE_MS + 1;
  let retried = 0;
  const third = await quick(servicesFor('u-partial', { now: () => t, list: async () => { retried++; return listing('connected', 'retried'); } }));
  assert.strictEqual(third.tag, 'first', 'the turn does not wait for the retry');
  await tick(); await tick();
  assert.strictEqual(retried, 1, 'the unlisted service is retried in the background');
  assert.strictEqual((await servicesFor('u-partial', { now: () => t, list: never })).tag, 'retried', 'the next turn gets the new list');
});

test('a failed call marks the list stale: the next turn is served at once and the list is refreshed behind it', async () => {
  let t = 0;
  await servicesFor('u-stale', { now: () => t, list: async () => listing('connected', 'old') });
  markServicesStale('u-stale');
  let lists = 0;
  const next = await quick(servicesFor('u-stale', { now: () => t, list: async () => { lists++; return listing('connected', 'new'); } }));
  assert.strictEqual(next.tag, 'old');
  await tick(); await tick();
  assert.strictEqual(lists, 1);
  assert.strictEqual((await servicesFor('u-stale', { now: () => t, list: never })).tag, 'new');
});

test('an old list is refreshed in the background; one listing in flight; a failed refresh keeps the list; a failed first listing is not kept', async () => {
  let t = 0; let lists = 0; let release;
  const slow = () => new Promise((r) => { lists++; release = () => r(listing('connected', 'a')); });
  const a = servicesFor('u-cache-3', { now: () => t, list: slow });
  const b = servicesFor('u-cache-3', { now: () => t, list: slow });
  await tick(); release();
  await Promise.all([a, b]);
  assert.strictEqual(lists, 1, 'the page load and the first question share one listing');
  t += REFRESH_AFTER_MS;
  const kept = await quick(servicesFor('u-cache-3', { now: () => t, list: async () => { lists++; throw new Error('gateway down'); } }));
  assert.strictEqual(kept.tag, 'a');
  await tick(); await tick();
  assert.strictEqual(lists, 2);
  assert.strictEqual((await quick(servicesFor('u-cache-3', { now: () => t, list: never }))).tag, 'a', 'a failed refresh keeps the list');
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

// ---- PI-2418: the Atlassian cloudId in the system prompt ----
const { sitesFrom, sitesFor, sitesHint } = require('./server.js');
const SITES = JSON.stringify([{ id: '66ca8973-5e57-465c-ab4f-56682d32d4e1', url: 'https://analyticscom.atlassian.net', name: 'analyticscom', scopes: ['read:jira-work'] }]);

test('the cloudId is read from a getAccessibleAtlassianResources answer', () => {
  assert.deepStrictEqual(sitesFrom(SITES), [{ id: '66ca8973-5e57-465c-ab4f-56682d32d4e1', name: 'analyticscom', url: 'https://analyticscom.atlassian.net' }]);
  assert.deepStrictEqual(sitesFrom('not json'), []);
  // the shape Atlassian's MCP server really answers with (develop, 2026-12-02): cloudId, url, products — no id, no name
  const real = JSON.stringify({ data: { resources: [{ cloudId: '66ca8973-5e57-465c-ab4f-56682d32d4e1', url: 'https://analyticscom.atlassian.net', products: [{ id: 'jira', access: 'read-write' }] }] } });
  assert.deepStrictEqual(sitesFrom(real), [{ id: '66ca8973-5e57-465c-ab4f-56682d32d4e1', name: '', url: 'https://analyticscom.atlassian.net' }]);
  assert.match(sitesHint(sitesFrom(real)), /https:\/\/analyticscom\.atlassian\.net — cloudId 66ca8973/);
});

test('a site found earlier in the conversation is put in the prompt, and remembered for the person\'s next chat', () => {
  const history = [
    { role: 'user', content: 'my jira tasks' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: 'atlassian__getAccessibleAtlassianResources', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r1', content: SITES, is_error: false }] },
  ];
  const hint = sitesHint(sitesFor('u-sites', history));
  assert.match(hint, /cloudId 66ca8973-5e57-465c-ab4f-56682d32d4e1/);
  assert.match(hint, /analyticscom/);
  assert.match(sitesHint(sitesFor('u-sites', [])), /66ca8973/, 'a new chat of the same person');
  assert.strictEqual(sitesHint(sitesFor('u-nobody', [])), '');
});

test('a service named in the message takes tools first, never over the limit', () => {
  const answers = [
    { service: 'notion', list: tools('n', 77) }, { service: 'linear', list: tools('l', 76) },
    { service: 'miro', list: tools('m', 41) }, { service: 'atlassian', list: tools('a', 26) },
  ];
  const plain = selectTools(answers, DECLARED, 200);
  assert.deepStrictEqual(plain.withheld, ['notion']);
  const { namedIn, lastUserText } = require('./server.js');
  const named = namedIn(lastUserText([{ role: 'user', content: 'Using Notion only: list my pages.' }]), plain.withheld);
  assert.deepStrictEqual(named, ['notion']);
  const r = selectTools(answers, DECLARED, 200, named);
  assert.strictEqual(r.tools.filter((t) => t.service === 'notion').length, 77);
  assert.ok(!r.withheld.includes('notion'));
  assert.ok(r.tools.length <= 200);
  assert.deepStrictEqual(namedIn('my google calendar', ['google-calendar']), ['google-calendar']);
  assert.deepStrictEqual(namedIn('notional figures', ['notion']), []);
});
