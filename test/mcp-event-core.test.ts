import assert from 'node:assert/strict';
import { test } from './runner.ts';
import { PGlite } from '@electric-sql/pglite';
import { callbackErrorCode, encodeEvent, eventCapabilities, eventCatalog, eventOccurrence, pollEvents } from '../src/mcp-event-core.ts';
import type { Principal, Store } from '../src/model.ts';

const circleId = '10000000-0000-4000-8000-000000000001';
const tokenId = '20000000-0000-4000-8000-000000000001';
const principal = { user: { id: 'u' }, agent: { id: tokenId, scopes: ['read'], allowed_circle_ids: [circleId] } } as Principal;
const row = (head: number) => ({ id: '30000000-0000-4000-8000-' + String(head).padStart(12,'0'), circle_id: circleId, head, created_at: '2026-01-01T00:00:00Z', reverts_commit_id: null, message: 'PRIVATE', sql_text: 'PRIVATE' });

test('draft and final profiles do not share capability or message identity', async () => {
  assert.deepEqual(eventCapabilities('dot-draft'), {});
  assert.deepEqual(eventCapabilities('dot-draft', true), { events: {} });
  assert.deepEqual(eventCapabilities('sep-3415'), { extensions: { 'io.modelcontextprotocol/events': {} } });
  assert.deepEqual(eventCatalog('dot-draft'), []);
  assert.deepEqual(eventCatalog('sep-3415')[0].delivery, ['poll']);
  const e = eventOccurrence(row(1));
  assert.equal(JSON.stringify(e).includes('PRIVATE'), false);
  const dot = await encodeEvent('dot-draft','sub_a',e,null);
  assert.equal(dot.messageId,e.eventId);
  const fin = await encodeEvent('sep-3415','sub_a',e,'cursor');
  assert.notEqual(fin.messageId,e.eventId);
  assert.equal((await encodeEvent('sep-3415','sub_a',e,'cursor')).messageId, fin.messageId);
  assert.notEqual((await encodeEvent('sep-3415','sub_b',e,'cursor')).messageId, fin.messageId);
  assert.equal(JSON.parse(fin.body).cursor,'cursor');
  assert.equal(callbackErrorCode('dot-draft'),-32015);
  assert.equal(callbackErrorCode('sep-3415'),-32027);
});

test('poll starts from now, drains bounded pages, and rechecks live access', async () => {
  let head = 0, accessible = true;
  let lastSql = '';
  const db = {
    memberships: async () => accessible ? [{ id: circleId, archived_at: null }] : [],
    query: async (sql: string, b: unknown[]) => {
      lastSql=sql;
      if(sql.includes('coalesce(h.seq')) return [{head}];
      if(sql.includes('SELECT EXISTS')) return [{skipped:false}];
      return [1,2,3].map(row).filter(r=>r.head>Number(b[1])&&r.head<=Number(b[2])).slice(0,Number(b[3]));
    },
  } as unknown as Store;
  const args = { name: 'circle.commit', arguments: {circle_id:circleId}, maxEvents: 2 };
  const initial = await pollEvents(db,principal,args);
  assert.deepEqual(initial.events,[]);
  head=3;
  const page = await pollEvents(db,principal,{...args,cursor:initial.cursor});
  assert.equal(page.events.length,2);
  assert.equal(page.hasMore,true);
  assert.equal(lastSql.includes('author_token_id IS DISTINCT FROM'),true);
  const last = await pollEvents(db,principal,{...args,cursor:page.cursor});
  assert.equal(last.events.length,1);
  assert.equal(last.hasMore,false);
  await assert.rejects(pollEvents(db,principal,{...args,name:'circle.revert',cursor:initial.cursor}),/Invalid event cursor/);
  accessible=false;
  await assert.rejects(pollEvents(db,principal,{...args,cursor:last.cursor}),/not accessible/);
});

test('poll uses a pinned commit-history SQL range with real Postgres semantics', async () => {
  const pg = await PGlite.create();
  try {
    await pg.exec(`CREATE TABLE circles (id uuid PRIMARY KEY, head_commit_id uuid);
      CREATE TABLE commits (id uuid PRIMARY KEY, circle_id uuid NOT NULL, seq bigint, created_at timestamptz,
        reverts_commit_id uuid, author_token_id uuid, message text);
      INSERT INTO circles VALUES ('${circleId}',NULL);`);
    const db = { memberships: async () => [{id:circleId,archived_at:null}],
      query: async (sql:string,params:unknown[]) => (await pg.query(sql,params)).rows } as unknown as Store;
    const args = {name:'circle.commit', arguments:{circle_id:circleId}, maxEvents:1};
    const first = await pollEvents(db,principal,args);
    for(const n of [1,2,3,4]) {
      const r=row(n);
      await pg.query('INSERT INTO commits VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [r.id,circleId,n,new Date(Date.now()-1000).toISOString(),n===4?row(2).id:null,n===1?tokenId:null,'private']);
    }
    await pg.query('UPDATE circles SET head_commit_id=$1 WHERE id=$2',[row(4).id,circleId]);
    const second=await pollEvents(db,principal,{...args,cursor:first.cursor});
    assert.equal(second.events[0].data.head,2);
    assert.equal(second.hasMore,true);
    const third=await pollEvents(db,principal,{...args,cursor:second.cursor});
    assert.equal(third.events[0].data.head,3);
    assert.equal(third.hasMore,false);
    const old=await pollEvents(db,principal,{...args,cursor:first.cursor,maxAgeMs:0});
    assert.equal(old.truncated,true);
    assert.deepEqual(old.events,[]);
  } finally {await pg.close();}
});
