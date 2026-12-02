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
