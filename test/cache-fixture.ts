import { DatabaseSync } from 'node:sqlite';
import { HeadCacheStorage, type CacheSql, type HeadCacheNamespace, type HeadCacheStub } from '../src/head-cache.ts';

export function storage(db = new DatabaseSync(':memory:'), epoch = '0') {
  const sql: CacheSql = {
    exec<T>(statement: string, ...params: (string | number | null)[]) {
      const rows = db.prepare(statement).all(...params);
      return { toArray: () => rows as T[] };
    },
  };
  return new HeadCacheStorage(sql, fn => {
    db.exec('BEGIN');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }, epoch);
}

export function namespace(): HeadCacheNamespace {
  const objects = new Map<string, HeadCacheStub>();
  return {
    getByName(name) {
      if (!objects.has(name)) {
        const cache = storage();
        const stub = {} as HeadCacheStub;
        for (const key of Object.getOwnPropertyNames(HeadCacheStorage.prototype)) {
          if (key === 'constructor') continue;
          Object.defineProperty(stub, key, {
            writable: true,
            value: async (...args: unknown[]) => structuredClone(await Reflect.apply(
              cache[key as keyof HeadCacheStorage], cache, structuredClone(args))),
          });
        }
        objects.set(name, stub);
      }
      return objects.get(name)!;
    },
  };
}
