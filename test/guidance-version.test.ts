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
  const relativeReminder = 'If your saved notes mention an older guidance_version, re-read /agents.md';
  const absoluteReminder = relativeReminder + ' (' + origin + '/agents.md)';
  const changelog = guidanceChangelog.map(({ version, date, summary }) => '- ' + version + ' (' + date + ') — ' + summary);
  const changelogEntries = (text: string) => text.match(/^Recent guidance changes\n((?:- .+(?:\n|$))+)/m)?.[1].trimEnd();

  assert.match(guidanceVersion, /^\d{4}-\d{2}-\d{2}\.\d+$/);
  assert.equal(guidanceChangelog.length, 10);
  assert.equal(guidanceChangelog[0].version, guidanceVersion);
  const dates = guidanceChangelog.map(({ date }) => date);
  assert.deepEqual(dates, dates.toSorted().reverse());
  const compact = discover.result.structuredContent.guidance_changelog as { version: string; date: string; summary: string }[];
  assert.deepEqual(compact.map(({ version, date }) => ({ version, date })),
    guidanceChangelog.slice(0, 3).map(({ version, date }) => ({ version, date })));
  const titles = compact.map(({ version, summary }) => '- ' + version + ' — ' + summary).join('\n');
  for (const response of [discover.result.structuredContent, JSON.parse(discoverJson.result.content[0].text), rest, session]) {
    assert.equal(response.guidance_version, guidanceVersion);
    assert.deepEqual(response.guidance_changelog, compact);
    assert.ok(response.guidance.endsWith(relativeReminder));
  }
  const indexText: string = discover.result.content[0].text;
  assert.deepEqual(indexText.match(/^guidance_version: .+$/gm), ['guidance_version: ' + guidanceVersion]);
  assert.ok(indexText.split('\n').includes(relativeReminder));
  assert.equal(changelogEntries(indexText), titles);
  const indexEntries = [...(changelogEntries(indexText) ?? '').matchAll(/^- (.+) — (.+)$/gm)];
  assert.deepEqual(indexEntries.map(([, version]) => version), guidanceChangelog.slice(0, 3).map(({ version }) => version));
  assert.ok(indexEntries.every(([line]) => Buffer.byteLength(line) <= 100));
  assert.match(indexText, /guidance_changelog.*structuredContent.*format "json"/);
  assert.ok(Buffer.byteLength(JSON.stringify(discover)) <= 32 * 1024);

  const docs = await Promise.all(['/agents.md', '/llms.txt'].map(async (path) => {
    const response = await f.request(path);
    assert.equal(response.status, 200, path);
    return response.text();
  }));
  assert.equal(changelogEntries(init.result.instructions), titles);
  for (const doc of docs) assert.equal(changelogEntries(doc), changelog.join('\n'));
  for (const text of [...docs, init.result.instructions as string]) {
    assert.deepEqual(text.match(/^guidance_version: .+$/gm), ['guidance_version: ' + guidanceVersion]);
    assert.ok(text.split('\n').includes(absoluteReminder));
  }
});
