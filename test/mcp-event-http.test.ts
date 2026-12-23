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
      const [member]=await s.query<User>("SELECT id,email,display_name,avatar_url FROM users WHERE email='member@dev.local'");
      const mint=(scopes:string[])=>issue(s,{user:scopes.includes('write')?u:member},tokenInput.parse({label:'test',scopes,allowed_circle_ids:[family.id]}));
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
    await database.transaction(s=>s.query('DELETE FROM circle_members WHERE circle_id=$1 AND user_id=$2',[circle,reader.user_id]));
    assert.equal((await req('events/poll',args)).body.error.code,-32024);
    await database.transaction(s=>s.query("INSERT INTO circle_members(circle_id,email,user_id,role,invited_by) SELECT $1,email,id,'editor',$2 FROM users WHERE id=$3",[circle,writer.user_id,reader.user_id]));
    assert.equal((await req('events/poll',args)).status,200);
    await database.transaction(s=>s.query('UPDATE agent_tokens SET revoked_at=now() WHERE id=$1',[reader.id]));
    assert.equal((await req('events/poll',args)).status,401);
  } finally {await pg.close();}
});

test('opt-in HTTP callbacks verify, deliver both profiles, retry with stable identity, and stop on revoke', async () => {
  const {pg,database}=await openPglite();
  const pending:Promise<unknown>[]=[];
  const execution={props:{},waitUntil(p:Promise<unknown>){pending.push(p);},passThroughOnException(){}};
  async function drain(){while(pending.length)await Promise.all(pending.splice(0));}
  try {
    await seed(database,'https://sc.example.com');
    const {circle,writer,reader}=await database.transaction(async s=>{
      const [u]=await s.query<User>("SELECT id,email,display_name,avatar_url FROM users WHERE email='owner@dev.local'");
      const [family]=await s.query<{id:string}>("SELECT id FROM circles WHERE slug='family'");
      const [member]=await s.query<User>("SELECT id,email,display_name,avatar_url FROM users WHERE email='member@dev.local'");
      const mint=(scopes:string[])=>issue(s,{user:scopes.includes('write')?u:member},tokenInput.parse({label:'test',scopes,allowed_circle_ids:[family.id]}));
      return {circle:family.id,writer:await mint(['read','write']),reader:await mint(['read'])};
    });
    const secret='whsec_'+btoa('x'.repeat(32));
    const seen:{url:string;headers:Headers;body:any}[]=[];
    let failOnce=true;
    const injected=async(url:string,init:RequestInit)=>{
      const headers=new Headers(init.headers),body=JSON.parse(String(init.body));
      seen.push({url,headers,body});
      assert.equal(init.redirect,'error');
      const {createHmac}=await import('node:crypto');
      const sig=createHmac('sha256',Buffer.from(secret.slice(6),'base64')).update(headers.get('webhook-id')+'.'+headers.get('webhook-timestamp')+'.'+init.body).digest('base64');
      assert.equal(headers.get('webhook-signature'),'v1,'+sig);
      if(body.type==='verification')return Response.json({challenge:url.includes('bad')?'wrong':body.challenge});
      if(failOnce){failOnce=false;return new Response(null,{status:503});}
      return new Response(null,{status:204});
    };
    const app=createApp(()=>database,()=>({} as Storage),async()=>{throw Error('external network disabled')},async()=>{throw Error('external callback disabled')},injected);
    const env={APP_ORIGIN:'https://sc.example.com',SESSION_SECRET:'x'.repeat(40),GOOGLE_CLIENT_ID:'test',GOOGLE_CLIENT_SECRET:'test',
      DATABASE_URL:'',S3_ENDPOINT:'',S3_REGION:'local',S3_BUCKET:'test',S3_ACCESS_KEY_ID:'',S3_SECRET_ACCESS_KEY:'',
      ASSETS:{fetch:async()=>new Response(null,{status:404})}} as Env;
    const req=async(method:string,params:Record<string,unknown>={},token=reader.token,modern=true,finalProfile=true)=>{
      const version='2026-07-28';
      const body={jsonrpc:'2.0',id:1,method,params:{...params,...(modern?{_meta:{'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientCapabilities':finalProfile?{extensions:{'io.modelcontextprotocol/events':{}}}:{}}}:{})}};
      const response=await app.request('https://sc.example.com/mcp',{method:'POST',headers:{
        'Content-Type':'application/json','Authorization':'Bearer '+token,
        ...(modern?{'MCP-Protocol-Version':version,'Mcp-Method':method,...(params.name?{'Mcp-Name':String(params.name)}:{})}:{})},body:JSON.stringify(body)},env,execution);
      const result={status:response.status,body:await response.json() as any};
      await drain(); return result;
    };
    const draftDiscovery=await req('initialize',{protocolVersion:'2025-11-25'},reader.token,false);
    assert.ok('events' in draftDiscovery.body.result.capabilities);
    const finalList=await req('events/list');
    assert.deepEqual(finalList.body.result.events[0].delivery,['poll','webhook']);
    const draftList=await req('events/list',{},reader.token,false);
    const modernDraft=await req('events/list',{},reader.token,true,false);
    assert.deepEqual(modernDraft.body.result.events[0].delivery,['webhook']);
    const modernDraftDiscovery=await req('server/discover',{},reader.token,true,false);
    assert.ok('events' in modernDraftDiscovery.body.result.capabilities);
    assert.equal((await req('events/poll',{name:'circle.commit',arguments:{circle_id:circle}},reader.token,true,false)).body.result.resultType,'complete');
    assert.deepEqual(draftList.body.result.events[0].delivery,['webhook']);
    const args={name:'circle.commit',arguments:{circle_id:circle}};
    const delivery=(url:string)=>({mode:'webhook',url,secret});
    assert.equal((await req('events/subscribe',{...args,delivery:{mode:'poll'}})).body.error.code,-32026);
    assert.equal((await req('events/unsubscribe',{...args,delivery:{url:'https://missing.example.com/callback'}})).body.error.code,-32023);
    const bad=await req('events/subscribe',{...args,delivery:delivery('https://bad.example.com/callback')});
    assert.equal(bad.body.error.code,-32027);
    const badDot=await req('events/subscribe',{...args,delivery:delivery('https://bad.example.com/callback')},reader.token,true,false);
    assert.equal(badDot.body.error.code,-32015);
    const final=await req('events/subscribe',{...args,delivery:delivery('https://final.example.com/callback')});
    assert.ok(final.body.result.id,JSON.stringify(final));
    const dot=await req('events/subscribe',{...args,delivery:delivery('https://dot.example.com/callback')},reader.token,false);
    assert.ok(dot.body.result.id,JSON.stringify(dot));
    assert.notEqual(dot.body.result.id,final.body.result.id);
    const checks=seen.length;
    const refresh=await req('events/subscribe',{...args,delivery:delivery('https://final.example.com/callback'),cursor:final.body.result.cursor});
    assert.equal(refresh.body.result.id,final.body.result.id);
    assert.equal(seen.length,checks,'live same-secret refresh must not repeat challenge');
    const rotate=await req('events/subscribe',{...args,delivery:{...delivery('https://final.example.com/callback'),secret:'whsec_'+btoa('y'.repeat(32))}});
    assert.equal(rotate.body.error.code,-32602);
    assert.match(rotate.body.error.message,/rotation is unsupported/);
    assert.equal(seen.length,checks,'unsupported rotation must not contact the receiver');
    const leaseId=crypto.randomUUID();
    await database.transaction(s=>s.query("UPDATE mcp_event_subscriptions SET lease_id=$2,lease_until=now()+interval '10 seconds' WHERE id=$1",[final.body.result.id,leaseId]));
    await req('events/subscribe',{...args,delivery:delivery('https://final.example.com/callback'),cursor:final.body.result.cursor});
    const [held]=await database.transaction(s=>s.query<{lease_id:string}>('SELECT lease_id FROM mcp_event_subscriptions WHERE id=$1',[final.body.result.id]),true);
    assert.equal(held.lease_id,leaseId,'refresh must preserve live lease');
    await database.transaction(s=>s.query('UPDATE mcp_event_subscriptions SET lease_id=NULL,lease_until=NULL WHERE id=$1',[final.body.result.id]));
    const commit=await req('tools/call',{name:'commit',arguments:{circle,sql:'CREATE TABLE event_test(id int PRIMARY KEY)',message:'private body'}},writer.token);
    assert.equal(commit.body.result.isError,false,JSON.stringify(commit));
    const events=seen.filter(d=>d.body.eventId);
    assert.equal(events.length,3,JSON.stringify(seen.map(x=>x.body)));
    for(const e of events)assert.equal(JSON.stringify(e.body).includes('private body'),false);
    const dots=events.filter(e=>e.url.includes('dot.'));
    assert.equal(dots[0].headers.get('webhook-id'),dots[0].body.eventId);
    const finals=events.filter(e=>e.url.includes('final.'));
    assert.notEqual(finals[0].headers.get('webhook-id'),finals[0].body.eventId);
    const repeated=events.filter(e=>e.url===events[0].url);
    assert.equal(repeated[0].headers.get('webhook-id'),repeated[1].headers.get('webhook-id'));
    // Fill the cap with synthetic same-circle records without sending any additional callbacks.
    await database.transaction(async s=>{
      for(let n=0;n<18;n++)await s.query(`INSERT INTO mcp_event_subscriptions(id,circle_id,token_id,user_id,profile,event_name,url,signing_secret,ignore_self,delivered_head,expires_at)
        SELECT $1,circle_id,token_id,user_id,profile,event_name,url,signing_secret,ignore_self,delivered_head,expires_at FROM mcp_event_subscriptions WHERE id=$2`,['test_cap_'+n,final.body.result.id]);
    });
    assert.equal((await req('events/subscribe',{...args,delivery:delivery('https://cap.example.com/callback')})).body.error.code,-32025);
    await database.transaction(s=>s.query("DELETE FROM mcp_event_subscriptions WHERE id LIKE 'test_cap_%'"));
    const del=await req('events/unsubscribe',{...args,delivery:{url:'https://dot.example.com/callback'}},reader.token,false);
    assert.deepEqual(del.body.result,{});
    assert.deepEqual((await req('events/unsubscribe',{...args,delivery:{url:'https://dot.example.com/callback'}},reader.token,false)).body.result,{});
    const hidden=await req('tools/call',{name:'query',arguments:{circle,sql:'SELECT * FROM public.mcp_event_subscriptions'}});
    assert.equal(hidden.body.result.isError,true,'agent SQL must not expose the subscription store');
    await database.transaction(s=>s.query('DELETE FROM circle_members WHERE circle_id=$1 AND user_id=$2',[circle,reader.user_id]));
    const [removed]=await database.transaction(s=>s.query<{n:number}>('SELECT count(*)::int AS n FROM mcp_event_subscriptions WHERE token_id=$1',[reader.id]),true);
    assert.equal(removed.n,0);
    await database.transaction(s=>s.query("INSERT INTO circle_members(circle_id,email,user_id,role,invited_by) SELECT $1,email,id,'editor',$2 FROM users WHERE id=$3",[circle,writer.user_id,reader.user_id]));
    const beforeRegrant=seen.length;
    await req('tools/call',{name:'commit',arguments:{circle,sql:'INSERT INTO event_test VALUES(2)',message:'private'}},writer.token);
    assert.equal(seen.length,beforeRegrant,'membership regrant must not resurrect callback');
    const renewed=await req('events/subscribe',{...args,delivery:delivery('https://final.example.com/callback')});
    assert.ok(renewed.body.result.id);
    await database.transaction(s=>s.query('UPDATE agent_tokens SET revoked_at=now() WHERE id=$1',[reader.id]));
    const prior=seen.length;
    await req('tools/call',{name:'commit',arguments:{circle,sql:'INSERT INTO event_test VALUES(1)',message:'private'}},writer.token);
    assert.equal(seen.length,prior);
  } finally {await drain();await pg.close();}
});
