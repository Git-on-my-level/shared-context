import assert from 'node:assert/strict';
import { isWrite } from '../bin/sc-mcp.mjs';
import { commands } from '../bin/cli/help.ts';
import { toolDescriptions } from '../src/discovery.ts';
import * as model from '../src/model.ts';
import { proposalInput } from '../src/proposals.ts';
import { callContract, destructiveActions, toolManifest, type ToolContract } from '../src/tool-manifest.ts';
import * as z from 'zod';
import { fixture, json, setupAgent } from './fixture.ts';
import { test } from './runner.ts';

const manifest: Record<string, ToolContract> = toolManifest;
const schemas: Record<string, z.ZodType> = {
  discover: model.discover, query: model.query, search: model.search, commit: model.commit, history: model.history,
  proposals: proposalInput, files: model.fileAction, projections: model.projectionAction, changes: model.changesInput,
  webhooks: model.webhookAction, admin: model.adminInput,
};
type Schema = { properties?: Record<string, { enum?: string[] }> };
const actionsOf = (schema: Schema) => schema.properties?.action?.enum?.toSorted();

test('the manifest classifies exactly the published tools and their actions', async () => {
  const f = await setupAgent(fixture());
  const { tools } = (await json(await f.rpc(f.token.token, 'tools/list'))).result as
    { tools: { name: string; inputSchema: Schema }[] };
  const names = Object.keys(manifest).toSorted();
  assert.equal(names.length, 11);
  assert.deepEqual(tools.map(tool => tool.name).toSorted(), names);
  assert.deepEqual(Object.keys(schemas).toSorted(), names);
  assert.deepEqual(Object.keys(toolDescriptions).toSorted(), names);
  for (const { name, inputSchema } of tools) {
    const declared = manifest[name].actions && Object.keys(manifest[name].actions).toSorted();
    assert.deepEqual(actionsOf(inputSchema), declared, name);
    assert.deepEqual(actionsOf(z.toJSONSchema(schemas[name], { io: 'input' }) as Schema), declared, name);
  }
});

test('the stdio bridge agrees with the manifest on every tool and action', async () => {
  let pairs = 0;
  for (const [tool, { actions }] of Object.entries(manifest))
    for (const action of actions ? Object.keys(actions) : [undefined]) {
      const contract = callContract(tool, action);
      assert.ok(contract, tool + '.' + action);
      assert.equal(isWrite(tool, { action }), !contract.readOnly, tool + '.' + action);
      assert.ok(!(contract.readOnly && (contract.destructive || contract.lockToken)), tool + '.' + action);
      pairs++;
    }
  assert.equal(pairs, 37);
  assert.equal(isWrite('files', { action: 'list' }), true);
  assert.equal(isWrite('admin', { action: 'list_tokens' }), false);
  // Anything unclassified counts as a write, including names the hub never had.
  for (const tool of ['wait', 'export', 'constructor']) assert.equal(isWrite(tool, {}), true, tool);
  for (const [tool, action] of [['wait'], ['history'], ['history', 'unknown'], ['admin', 'constructor'], ['toString']])
    assert.equal(callContract(tool, action), undefined);
});

test('the CLI confirms every destructive action and lists every tool behind ctx call', async () => {
  assert.deepEqual([...destructiveActions].toSorted(), ['archive_circle', 'decide_proposal', 'delete', 'purge_trash',
    'redact', 'revert', 'revoke', 'revoke_token']);
  for (const tool of Object.keys(manifest))
    assert.ok(tool in commands || commands.call.summary.includes(tool), tool);
});
