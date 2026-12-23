import assert from 'node:assert/strict';
import { guidanceChangelog, guidanceVersion } from '../src/guidance.ts';
import { json, origin, setup } from './fixture.ts';
import { test } from './runner.ts';

test('public docs, MCP initialize and MCP and REST discover publish the same current guidance', async () => {
  const f = await setup();
  const token = f.token.token;
  const init = await json(await f.rpc(token, 'initialize'));
  const discover = await json(await f.rpc(token, 'tools/call', { name: 'discover' }));
  const discoverJson = await json(await f.rpc(token, 'tools/call', { name: 'discover', arguments: { format: 'json' } }));
  const rest = await json(await f.request('/api/discover', { headers: { authorization: 'Bearer ' + token } }));
  const session = await f.a('/discover');
  const relativeReminder = 'If your saved notes mention an older guidance_version, re-read /agents.md on this hub.';
  const absoluteReminder = 'If your saved notes mention an older guidance_version, re-read ' + origin + '/agents.md.';

  assert.match(guidanceVersion, /^\d{4}-\d{2}-\d{2}\.\d+$/);
  assert.ok(guidanceChangelog.length > 1 && guidanceChangelog.length <= 10);
  assert.equal(guidanceChangelog[0].version, guidanceVersion);
  const dates = guidanceChangelog.map(({ date }) => date);
  assert.deepEqual(dates, dates.toSorted().reverse());
  for (const response of [discover.result.structuredContent, JSON.parse(discoverJson.result.content[0].text), rest, session]) {
    assert.equal(response.guidance_version, guidanceVersion);
    assert.deepEqual(response.guidance_changelog, guidanceChangelog);
    assert.ok(response.guidance.includes(relativeReminder));
  }
  const indexText: string = discover.result.content[0].text;
  assert.deepEqual(indexText.match(/^guidance_version: .+$/gm), ['guidance_version: ' + guidanceVersion]);
  assert.ok(indexText.includes(relativeReminder));
  assert.match(indexText, /guidance_changelog in structuredContent or use format "json"/);

  const docs = await Promise.all(['/agents.md', '/llms.txt'].map(async (path) => {
    const response = await f.request(path);
    assert.equal(response.status, 200, path);
    return response.text();
  }));
  const changelog = guidanceChangelog.map(({ version, date, summary }) => '- ' + version + ' (' + date + ') — ' + summary);
  for (const text of [...docs, init.result.instructions as string]) {
    assert.deepEqual(text.match(/^guidance_version: .+$/gm), ['guidance_version: ' + guidanceVersion]);
    assert.ok(text.includes(absoluteReminder));
    const entries = text.match(/^Recent guidance changes\n((?:- .+(?:\n|$))+)/m)?.[1];
    assert.equal(entries?.trimEnd(), changelog.join('\n'));
  }
});
