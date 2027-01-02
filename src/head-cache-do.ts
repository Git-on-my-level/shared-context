import { DurableObject } from 'cloudflare:workers';
import type { Env } from './auth.ts';
import { HeadCacheStorage, type CacheSql } from './head-cache.ts';

type State = {
  storage: { sql: CacheSql; transactionSync<T>(fn: () => T): T };
  blockConcurrencyWhile(fn: () => Promise<void>): Promise<void>;
};

export class HeadCacheDO extends DurableObject<Env> {
  #cache!: HeadCacheStorage;
  constructor(ctx: State, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      this.#cache = new HeadCacheStorage(ctx.storage.sql, fn => ctx.storage.transactionSync(fn), env.CACHE_EPOCH);
    });
  }

  waitForHead(since: number, seconds: number) { return this.#cache.waitForHead(since, seconds); }
  getCircleHead() { return this.#cache.getCircleHead(); }
  primeCircleHead(input: Parameters<HeadCacheStorage['primeCircleHead']>[0]) {
    return this.#cache.primeCircleHead(input);
  }
  bumpCircleHead(input: Parameters<HeadCacheStorage['bumpCircleHead']>[0]) {
    this.#cache.bumpCircleHead(input);
  }
  invalidateCircleHead() { this.#cache.invalidateCircleHead(); }
  getRateRoutes() { return this.#cache.getRateRoutes(); }
  getAuthAndRateRoutes() { return this.#cache.getAuthAndRateRoutes(); }
  setRateRoutes(routes: Parameters<HeadCacheStorage['setRateRoutes']>[0]) { this.#cache.setRateRoutes(routes); }
  takeRequest(limit: Parameters<HeadCacheStorage['takeRequest']>[0]) { return this.#cache.takeRequest(limit); }
  getAuth() { return this.#cache.getAuth(); }
  primeAuth(input: Parameters<HeadCacheStorage['primeAuth']>[0]) { return this.#cache.primeAuth(input); }
  invalidateAuth() { this.#cache.invalidateAuth(); }
  recordCachedUsage(...args: Parameters<HeadCacheStorage['recordCachedUsage']>) {
    return this.#cache.recordCachedUsage(...args);
  }
  drainPendingUsage() { return this.#cache.drainPendingUsage(); }
  requeuePendingUsage(batch: Parameters<HeadCacheStorage['requeuePendingUsage']>[0]) {
    this.#cache.requeuePendingUsage(batch);
  }
}
