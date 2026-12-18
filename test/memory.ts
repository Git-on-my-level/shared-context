import {
  check,
  type Audit,
  type Circle,
  type ClientInfo,
  type Code,
  type Database,
  type FileRow,
  type Item,
  type Revision,
  type Store,
  type Token,
  type User,
} from '../src/model.ts';

type State = {
  users: User[];
  circles: Circle[];
  members: Map<string, Circle['role']>;
  tokens: Map<string, Token>;
  clients: ClientInfo[];
  codes: Map<string, Code>;
  items: Item[];
  replays: Map<string, string>;
  revisions: Revision[];
  keys: Map<string, string[]>;
  files: FileRow[];
  events: Audit[];
};
function contains(a: unknown, b: unknown): boolean {
  if (Array.isArray(b)) return Array.isArray(a) && b.every((x) => a.some((y) => contains(y, x)));
  if (b && typeof b === 'object')
    return (
      !!a &&
      typeof a === 'object' &&
      Object.entries(b).every(([k, v]) => contains((a as Record<string, unknown>)[k], v))
    );
  return a === b;
}
function memory(s: State): Store {
  return {
    async login(profile) {
      let user = s.users.find((u) => u.email === profile.email);
      if (!user) {
        user = { ...profile, id: crypto.randomUUID() };
        s.users.push(user);
      }
      return user;
    },
    async user(id) {
      return s.users.find((u) => u.id === id);
    },
    async authenticate(hash) {
      const t = s.tokens.get(hash);
      if (t) t.last_used_at = new Date().toISOString();
      return t;
    },
    async register(c) {
      s.clients.push(c);
    },
    async client(id) {
      return s.clients.find((c) => c.id === id);
    },
    async grant(hash, code) {
      s.codes.set(hash, code);
    },
    async consume(hash) {
      const c = s.codes.get(hash);
      s.codes.delete(hash);
      return c;
    },
    async addToken(t, hash) {
      s.tokens.set(hash, t);
    },
    async tokens(user) {
      return [...s.tokens.values()].filter((t) => t.user_id === user);
    },
    async revoke(user, id) {
      const t = [...s.tokens.values()].find((t) => t.user_id === user && t.id === id);
      if (t) t.revoked_at = new Date().toISOString();
    },
    async memberships(p) {
      return s.circles.flatMap((c) => {
        const role = s.members.get(p.user.id + c.id);
        return role ? [{ ...c, role }] : [];
      });
    },
    async createCircle(user, c) {
      check(!s.circles.some((v) => v.slug === c.slug), 409, 'Already exists');
      s.circles.push(c);
      s.members.set(user + c.id, 'owner');
    },
    async kinds(circle) {
      return [...s.keys]
        .filter(([k]) => k.startsWith(circle))
        .map(([k, suggested_keys]) => {
          const kind = k.slice(circle.length);
          return {
            kind,
            suggested_keys,
            count: s.items.filter((i) => i.circle_id === circle && i.kind === kind && !i.archived_at)
              .length,
            description: null,
            example: null,
          };
        });
    },
    async search(circle, input) {
      const q = input.query?.toLowerCase() || '';
      function score(i: Item) {
        const title = i.title.toLowerCase();
        return title === q || i.external_id?.toLowerCase() === q
          ? 10
          : title.includes(q)
            ? 4
            : i.tags.some((t) => t.toLowerCase().includes(q))
              ? 2
              : i.body_md.toLowerCase().includes(q)
                ? 1
                : 0;
      }
      const offset = Number(input.cursor ?? 0);
      return s.items
        .filter(
          (i) =>
            i.circle_id === circle &&
            (input.include_archived || !i.archived_at) &&
            (!input.since || i.updated_at >= input.since) &&
            (input.pinned === undefined || input.pinned === i.pinned) &&
            (!input.kind || input.kind === i.kind) &&
            (!input.tags || input.tags.every((t) => i.tags.includes(t))) &&
            (!input.json_filters || contains(i.data, input.json_filters)) &&
            score(i),
        )
        .sort((a, b) => score(b) - score(a) || b.updated_at.localeCompare(a.updated_at))
        .slice(offset, offset + input.limit + 1)
        .map(
          ({
            id,
            circle_id,
            kind,
            title,
            body_md,
            version,
            pinned,
            protected: protection,
            source_actor,
            updated_at,
            archived_at,
          }) => ({
            id,
            circle_id,
            kind,
            title,
            version,
            pinned,
            protected: protection,
            source_actor,
            updated_at,
            archived_at,
            snippet: Array.from(body_md).slice(0, 300).join(''),
          }),
        );
    },
    async items(circles, ids) {
      return s.items.filter((i) => circles.includes(i.circle_id) && ids.includes(i.id));
    },
    async insert(i, key) {
      if (key) {
        const k = i.circle_id + key;
        if (s.replays.has(k)) return s.items.find((x) => x.id === s.replays.get(k));
        s.replays.set(k, i.id);
      }
      s.items.push(i);
    },
    async update(old, i, actor) {
      const {
        id,
        version,
        circle_id,
        title,
        body_md,
        data,
        tags,
        protected: protection,
        kind,
        pinned,
        archived_at,
        source_url,
        external_id,
      } = old;
      s.revisions.unshift({
        item_id: id,
        circle_id,
        version,
        title,
        body_md,
        data,
        tags,
        protected: protection,
        kind,
        pinned,
        archived_at,
        source_url,
        external_id,
        edited_by: actor,
        created_at: i.updated_at,
      });
      s.revisions = s.revisions.filter((r) => r.item_id !== id || r.version > version - 10);
      s.items[s.items.indexOf(old)] = i;
    },
    async revisions(circle, id) {
      return s.revisions.filter((r) => r.circle_id === circle && r.item_id === id);
    },
    async suggest(i) {
      const key = i.circle_id + i.kind;
      s.keys.set(
        key,
        [...new Set([...(s.keys.get(key) ?? []), ...Object.keys(i.data)])].sort().slice(0, 100),
      );
    },
    async addFile(f) {
      s.files.push(f);
    },
    async file(circles, id) {
      return s.files.find((f) => circles.includes(f.circle_id) && f.id === id);
    },
    async attached(circles, ids) {
      return s.files.filter(
        (f) =>
          circles.includes(f.circle_id) && f.item_id && ids.includes(f.item_id) && f.status === 'ready',
      );
    },
    async finalize(f) {
      s.files[s.files.findIndex((v) => v.id === f.id)] = f;
    },
    async audit(e) {
      s.events.unshift(e);
    },
    async activity(circle) {
      return s.events.filter((e) => e.circle_id === circle);
    },
  };
}
export class Memory implements Database {
  state: State = {
    users: [],
    circles: [],
    members: new Map(),
    tokens: new Map(),
    clients: [],
    codes: new Map(),
    items: [],
    replays: new Map(),
    revisions: [],
    keys: new Map(),
    files: [],
    events: [],
  };
  private tail = Promise.resolve();
  async transaction<T>(fn: (db: Store) => Promise<T>) {
    const before = this.tail;
    let release!: () => void;
    this.tail = new Promise((resolve) => {
      release = resolve;
    });
    await before;
    try {
      const copy = structuredClone(this.state);
      const output = await fn(memory(copy));
      this.state = copy;
      return output;
    } finally {
      release();
    }
  }
}
