// Opt-in native delivery transport. No production adapter is installed by default.
// The injected transport must resolve every connection to a validated public address,
// pin that address, preserve TLS hostname verification, and reject redirects.
import * as z from 'zod';
import { hash, hmac, random } from './crypto.ts';
import { check, lockActiveCircle, Problem, reaches, type Principal, type Store, type Database } from './model.ts';
import { openSecret, sealSecret, webhookUrl, type Deliver } from './webhooks.ts';
import { encodeEvent, eventOccurrence, type EventProfile, callbackErrorCode } from './mcp-event-core.ts';

export type VerifiedEventTransport = Deliver;
const ttlMax=3600000;
const names=['circle.commit','circle.revert'] as const;
const argsSchema=z.strictObject({circle_id:z.uuid(),ignore_self:z.boolean().default(true)});
const common={name:z.enum(names),arguments:argsSchema,_meta:z.record(z.string(),z.unknown()).optional()};
const subscribeSchema=z.strictObject({...common, delivery:z.strictObject({mode:z.literal('webhook'),url:z.string().max(2048),secret:z.string().max(100)}),
  cursor:z.string().max(100).nullable().default(null), ttlMs:z.int().positive().nullable().optional(), maxAgeMs:z.int().nonnegative().optional()});
const unsubscribeSchema=z.strictObject({...common,delivery:z.strictObject({url:z.string().max(2048),mode:z.literal('webhook').optional()})});
type SubRow={id:string;circle_id:string;token_id:string;user_id:string;profile:EventProfile;event_name:typeof names[number];url:string;signing_secret:string;ignore_self:boolean;delivered_head:number|string;expires_at:Date|string;lease_id:string|null;last_error:string|null};

function secretBytes(secret:string) {
  check(/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret),400,'Invalid webhook secret');
  const encoded=secret.slice(6);
  let decoded:Uint8Array<ArrayBuffer>;
  try { decoded=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0)); }
  catch { throw new Problem(400,'Invalid webhook secret'); }
  check(decoded.length>=24&&decoded.length<=64&&btoa(String.fromCharCode(...decoded)).replace(/=+$/,'')===encoded.replace(/=+$/,''),400,'Invalid webhook secret');
  return decoded;
}
async function eventHeaders(secret:string,id:string,messageId:string,body:string) {
  const timestamp=String(Math.floor(Date.now()/1000));
  const sig=await hmac(secretBytes(secret),messageId+'.'+timestamp+'.'+body);
  return {'Content-Type':'application/json','webhook-id':messageId,'webhook-timestamp':timestamp,'webhook-signature':'v1,'+btoa(String.fromCharCode(...sig)),'X-MCP-Subscription-Id':id};
}
async function smallJson(response:Response) {
  if(!response.body) return null;
  const reader=response.body.getReader(), chunks:Uint8Array[]=[];
  let length=0;
  try {
    while(true){const next=await reader.read(); if(next.done)break; length+=next.value.length;if(length>4096)return null;chunks.push(next.value);}
    const joined=new Uint8Array(length);let offset=0;for(const chunk of chunks){joined.set(chunk,offset);offset+=chunk.length;}
    return JSON.parse(new TextDecoder().decode(joined));
  } catch {return null;} finally {await reader.cancel().catch(()=>{});}
}
async function verify(send:VerifiedEventTransport,url:string,id:string,secret:string) {
  const challenge=random(),body=JSON.stringify({type:'verification',challenge});
  try {
    const response=await send(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),body,headers:await eventHeaders(secret,id,'msg_verification_'+random(),body)});
    if(!response.ok){await response.body?.cancel().catch(()=>{});return false;}
    const received=await smallJson(response);
    if(typeof received?.challenge!=='string'||received.challenge.length!==challenge.length)return false;
    let mismatch=0; for(let i=0;i<challenge.length;i++)mismatch|=challenge.charCodeAt(i)^received.challenge.charCodeAt(i);
    return mismatch===0;
  }catch{return false;}
}
export class EventProtocolError extends Error{readonly code:number;constructor(code:number,message:string){super(message);this.code=code;}}
export class CallbackError extends Error{readonly profile:EventProfile;constructor(profile:EventProfile){super('Callback verification failed');this.profile=profile;}get code(){return callbackErrorCode(this.profile);}}
async function authorized(db:Store,p:Principal,circleId:string) {
  const agent=p.agent;
  check(agent&&agent.scopes.includes('read'),403,'Read access required');
  const circle=(await db.memberships(p,true)).find(c=>c.id===circleId&&!c.archived_at&&reaches(agent,c));
  check(circle,403,'Event circle is not accessible');
  return {agent,circle};
}
async function subId(tokenId:string,profile:EventProfile,url:string,name:string,args:z.output<typeof argsSchema>){
  return 'sub_'+(await hash(JSON.stringify([tokenId,profile,url,name,args.circle_id,args.ignore_self]))).slice(0,32);
}
const watermark=(id:string,head:number)=>'v1.'+id+'.'+head;
function readWatermark(value:string,id:string){
  const [v,scope,n,...rest]=value.split('.');
  check(v==='v1'&&scope===id&&!rest.length&&/^\d+$/.test(n)&&Number.isSafeInteger(Number(n)),400,'Invalid event cursor');
  return Number(n);
}
export async function subscribe(db:Store,p:Principal,send:VerifiedEventTransport,sessionSecret:string,profile:EventProfile,input:unknown,previousSecret?:string) {
  if(profile==='sep-3415'&&typeof input==='object'&&input!==null&&'delivery' in input&&typeof input.delivery==='object'&&input.delivery!==null&&'mode' in input.delivery&&input.delivery.mode!=='webhook')
    throw new EventProtocolError(-32026,'Unsupported delivery mode');
  const s=subscribeSchema.parse(input);
  const {agent,circle}=await authorized(db,p,s.arguments.circle_id);
  const url=webhookUrl(s.delivery.url);
  // Do not accept URL fragments: a callback address must be canonical.
  check(!new URL(s.delivery.url).hash,400,'Callback URL must not contain a fragment');
  secretBytes(s.delivery.secret);
  const id=await subId(agent.id,profile,url,s.name,s.arguments);
  // Enforce canonical lock order: circle_archive -> per-feature advisory lock -> row locks.
  await lockActiveCircle(db.query,circle.id);
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))',['mcp_events:'+circle.id]);
  await db.query('DELETE FROM mcp_event_subscriptions WHERE circle_id=$1 AND expires_at<=now() AND id<>$2',[circle.id,id]);
  const [existing]=await db.query<SubRow>('SELECT * FROM mcp_event_subscriptions WHERE id=$1 FOR UPDATE',[id]);
  const [count]=await db.query<{n:number}>('SELECT count(*)::int AS n FROM mcp_event_subscriptions WHERE circle_id=$1',[circle.id]);
  if(!existing&&count.n>=20)throw new EventProtocolError(profile==='sep-3415'?-32025:-32602,'Event subscription limit reached');
  const [state]=await db.query<{head:string|number}>('SELECT coalesce(h.seq,0) AS head FROM circles c LEFT JOIN commits h ON h.id=c.head_commit_id WHERE c.id=$1',[circle.id]);
  check(state,403,'Event circle is not accessible');
  const head=Number(state.head);
  const live=existing&&new Date(existing.expires_at).getTime()>Date.now();
  const start=s.cursor===null?head:readWatermark(s.cursor,id);
  check(start<=head,400,'Event cursor is ahead of history');
  // Dot and final share the same authenticated challenge; only same-secret live refresh reuses verification.
  const existingSecret=live?await openSecret(sessionSecret,id,existing.signing_secret,previousSecret):null;
  // Do not replace a live key until dual-sign grace semantics are supported. Unsubscribe
  // and subscribe anew explicitly, or renew with the same secret.
  if(live&&existingSecret!==s.delivery.secret)throw new Problem(400,'Live secret rotation is unsupported; unsubscribe then subscribe with the new key');
  if(!live&&!(await verify(send,url,id,s.delivery.secret)))throw new CallbackError(profile);
  const expiresAt=new Date(Math.min(Date.now()+Math.min(s.ttlMs??ttlMax,ttlMax),agent.expires_at?Date.parse(agent.expires_at):Infinity)).toISOString();
  let position=live?Number(existing.delivered_head):start;
  let truncated=false;
  if(!live&&s.maxAgeMs!==undefined){
    const cutoff=new Date(Math.max(0,Date.now()-s.maxAgeMs)).toISOString();
    const [older]=await db.query<{head:string|number}>('SELECT coalesce(max(seq),$2::bigint) AS head FROM commits WHERE circle_id=$1 AND seq>$2 AND seq<=$3 AND created_at<$4::timestamptz',[circle.id,position,head,cutoff]);
    truncated=Number(older.head)>position;position=Number(older.head);
  }
  const sealed=existingSecret===s.delivery.secret?existing.signing_secret:await sealSecret(sessionSecret,id,s.delivery.secret);
  await db.query(`INSERT INTO mcp_event_subscriptions(id,circle_id,token_id,user_id,profile,event_name,url,signing_secret,ignore_self,delivered_head,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
    ON CONFLICT(id) DO UPDATE SET signing_secret=excluded.signing_secret,expires_at=excluded.expires_at,
      delivered_head=excluded.delivered_head,last_error=NULL,
      lease_id=CASE WHEN mcp_event_subscriptions.expires_at>now() THEN mcp_event_subscriptions.lease_id ELSE NULL END,
      lease_until=CASE WHEN mcp_event_subscriptions.expires_at>now() THEN mcp_event_subscriptions.lease_until ELSE NULL END`,
    [id,circle.id,agent.id,p.user.id,profile,s.name,url,sealed,s.arguments.ignore_self,position,expiresAt]);
  return {id,refreshBefore:expiresAt,cursor:watermark(id,position),truncated};
}
export async function unsubscribe(db:Store,p:Principal,profile:EventProfile,input:unknown){
  const s=unsubscribeSchema.parse(input);
  const {agent}=await authorized(db,p,s.arguments.circle_id);
  const id=await subId(agent.id,profile,webhookUrl(s.delivery.url),s.name,s.arguments);
  const rows=await db.query('DELETE FROM mcp_event_subscriptions WHERE id=$1 AND token_id=$2 RETURNING id',[id,agent.id]);
  if(!rows.length&&profile==='sep-3415')throw new EventProtocolError(-32023,'Event subscription not found');
  return {};
}
// Live reach is checked on every claim; the lease is only a concurrency guard, never authorization.
// A revocation cannot recall a request already in flight.
const liveQuery=`SELECT s.* FROM mcp_event_subscriptions s JOIN agent_tokens t ON t.id=s.token_id
  JOIN circles c ON c.id=s.circle_id JOIN circle_members m ON m.circle_id=s.circle_id AND m.user_id=s.user_id
  JOIN workspace_members wm ON wm.workspace_id=c.workspace_id AND wm.user_id=s.user_id
  WHERE s.expires_at>now() AND c.archived_at IS NULL AND t.revoked_at IS NULL
  AND (t.expires_at IS NULL OR t.expires_at>now()) AND 'read'=ANY(t.scopes)
  AND (s.circle_id=ANY(t.allowed_circle_ids) OR (cardinality(t.allowed_circle_ids)=0 AND c.workspace_id=t.workspace_id))`;
type Row={id:string;circle_id:string;head:number|string;created_at:Date|string;reverts_commit_id:string|null};
async function dispatchOne(db:Database,send:VerifiedEventTransport,sessionSecret:string,id:string,previousSecret?:string){
  const lease=crypto.randomUUID();
  const claim=await db.transaction(async s=>{
    const [sub]=await s.query<SubRow>(liveQuery+' AND s.id=$1 AND (s.lease_until IS NULL OR s.lease_until<=now()) FOR UPDATE OF s SKIP LOCKED',[id]);
    if(!sub)return null;
    const [row]=await s.query<Row>(`SELECT id,circle_id,seq AS head,created_at,reverts_commit_id FROM commits
      WHERE circle_id=$1 AND seq>$2 AND (${sub.event_name==='circle.revert'?'reverts_commit_id IS NOT NULL':'reverts_commit_id IS NULL'})
      AND (NOT $3 OR author_token_id IS DISTINCT FROM $4::uuid) ORDER BY seq LIMIT 1`,
      [sub.circle_id,sub.delivered_head,sub.ignore_self,sub.token_id]);
    if(!row)return null;
    await s.query("UPDATE mcp_event_subscriptions SET lease_id=$2,lease_until=now()+interval '20 seconds' WHERE id=$1",[id,lease]);
    return {sub,row};
  });
  if(!claim)return false;
  const {sub,row}=claim;
  let ok=false;
  for(let attempt=0;attempt<3&&!ok;attempt++){
    const [valid]=await db.transaction(s=>s.query<SubRow>(liveQuery+' AND s.id=$1 AND s.lease_id=$2',[id,lease]),true);
    if(!valid)break;
    const secret=await openSecret(sessionSecret,id,valid.signing_secret,previousSecret);
    if(!secret)break;
    const {body,messageId}=await encodeEvent(sub.profile,id,eventOccurrence(row),watermark(id,Number(sub.delivered_head)));
    try {
      const response=await send(webhookUrl(valid.url),{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),body,headers:await eventHeaders(secret,id,messageId,body)});
      await response.body?.cancel().catch(()=>{});
      ok=response.ok||response.status===410||response.status===413;
      if(!ok&&response.status>=400&&response.status<500&&![408,425,429].includes(response.status))break;
    } catch {}
    // Bounded retry cadence. No indefinite retries or hidden cursor advance.
    if(!ok&&attempt<2)await new Promise(resolve=>setTimeout(resolve,250*(2**attempt)));
  }
  await db.transaction(s=>s.query(`UPDATE mcp_event_subscriptions SET lease_id=NULL,lease_until=NULL,last_error=$3,
    delivered_head=CASE WHEN $4 THEN greatest(delivered_head,$5) ELSE delivered_head END WHERE id=$1 AND lease_id=$2`,
    [id,lease,ok?null:'delivery_failed',ok,row.head]));
  return ok;
}
export async function dispatchEvents(db:Database,send:VerifiedEventTransport,secret:string,circleIds:string[],previousSecret?:string){
  if(!circleIds.length)return;
  const subs=await db.transaction(s=>s.query<{id:string}>(liveQuery+' AND s.circle_id=ANY($1::uuid[]) ORDER BY s.id',[circleIds]),true);
  // Bound work: each subscription progresses serially; a later commit or refresh catches up.
  for(const sub of subs)for(let n=0;n<10;n++)if(!(await dispatchOne(db,send,secret,sub.id,previousSecret)))break;
}
