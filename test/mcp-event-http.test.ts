import assert from 'node:assert/strict';
import { test } from './runner.ts';
import { openPglite } from '../dev/pglite.ts';
import { seed } from '../dev/seed.ts';
import { createApp } from '../src/app.ts';
import { issue, type Env } from '../src/auth.ts';
import { tokenInput, type User } from '../src/model.ts';
import type { Storage } from '../src/s3.ts';

test('modern HTTP discovery, events, headers and legacy fallbacks on actual Hono endpoint', async () => {
  const {pg,database}=await openPglite();
  try {
    await seed(database,'https://sc.example.com');
    const {circle,other,writer,reader}=await database.transaction(async s=>{
      const [u]=await s.query<User>("SELECT id,email,display_name,avatar_url FROM users WHERE email='owner@dev.local'");
      const [family]=await s.query<{id:string}>("SELECT id FROM circles WHERE slug='family'");
      const [japan]=await s.query<{id:string}>("SELECT id FROM circles WHERE slug='japan-trip'");
      const mint=(scopes:string[])=>issue(s,{user:u},tokenInput.parse({label:'test',scopes,allowed_circle_ids:[family.id]}));
      return {circle:family.id,other:japan.id,writer:await mint(['read','write']),reader:await mint(['read'])};
    });
    const app=createApp(()=>database,()=>({} as Storage),async()=>{throw Error('external network disabled')},async()=>{throw Error('external callback disabled')});
    const env={APP_ORIGIN:'https://sc.example.com',SESSION_SECRET:'x'.repeat(40),GOOGLE_CLIENT_ID:'test',GOOGLE_CLIENT_SECRET:'test',
      DATABASE_URL:'',S3_ENDPOINT:'',S3_REGION:'local',S3_BUCKET:'test',S3_ACCESS_KEY_ID:'',S3_SECRET_ACCESS_KEY:'',
      ASSETS:{fetch:async()=>new Response(null,{status:404})}} as Env;
    const req=async(method:string,params:Record<string,unknown>={},token=reader.token,modern=true,headers:Record<string,string>={})=>{
      const version='2026-07-28';
      const body={jsonrpc:'2.0',id:1,method,params:{...params,...(modern?{_meta:{'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientCapabilities':{}}}:{})}};
      const response=await app.request('https://sc.example.com/mcp',{method:'POST',headers:{
        'Content-Type':'application/json','Authorization':'Bearer '+token,
        ...(modern?{'MCP-Protocol-Version':version,'Mcp-Method':method,...(params.name?{'Mcp-Name':String(params.name)}:{})}:{}),...headers},body:JSON.stringify(body)},env);
      return {status:response.status,body:await response.json() as any};
    };
    const legacy=await req('initialize',{protocolVersion:'2025-11-25'},reader.token,false);
    assert.equal(legacy.body.result.protocolVersion,'2025-11-25');
    assert.equal('events' in legacy.body.result.capabilities,false);
    assert.equal('resultType' in legacy.body.result,false);
    const legacyTools=await req('tools/list',{},reader.token,false);
    const modern=await req('server/discover');
    assert.equal(modern.body.result.resultType,'complete');
    assert.deepEqual(modern.body.result.supportedVersions,['2026-07-28']);
    assert.ok('io.modelcontextprotocol/events' in modern.body.result.capabilities.extensions);
    assert.equal('events' in modern.body.result.capabilities,false);
    const modernTools=await req('tools/list');
    assert.deepEqual(modernTools.body.result.tools,legacyTools.body.result.tools);
    assert.equal(modernTools.body.result.cacheScope,'private');
    const catalog=await req('events/list');
    assert.deepEqual(catalog.body.result.events[0].delivery,['poll']);
    assert.equal((await req('events/list',{},reader.token,false)).body.error.code,-32601);
    assert.equal((await req('events/list',{},'invalid')).status,401);
    const args={name:'circle.commit',arguments:{circle_id:circle}};
    const initial=await req('events/poll',args);
    assert.deepEqual(initial.body.result.events,[]);
    const mismatch=await req('events/poll',args,reader.token,true,{'Mcp-Name':'circle.revert'});
    assert.equal(mismatch.status,400);
    assert.equal(mismatch.body.error.code,-32020);
    const foreign=await req('events/poll',{...args,arguments:{circle_id:other}});
    assert.equal(foreign.body.error.code,-32024);
    const commit=await req('tools/call',{name:'commit',arguments:{circle,sql:'CREATE TABLE tools_test(id int PRIMARY KEY)',message:'private body'}},writer.token);
    assert.equal(commit.body.result.isError,false,JSON.stringify(commit));
    const poll=await req('events/poll',{...args,cursor:initial.body.result.cursor});
    assert.equal(poll.body.result.events.length,1);
    assert.equal(JSON.stringify(poll).includes('private body'),false);
    const blocked=await req('events/subscribe',{...args,delivery:{mode:'webhook',url:'https://callback.example.com',secret:'ignored'}});
    assert.equal(blocked.status,404);
    assert.equal(blocked.body.error.code,-32601);
    await database.transaction(s=>s.query('UPDATE agent_tokens SET revoked_at=now() WHERE id=$1',[reader.id]));
    assert.equal((await req('events/poll',args)).status,401);
  } finally {await pg.close();}
});
