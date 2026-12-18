import { z } from 'zod';
import { upload, type Upload } from './s3.ts';

export class Problem extends Error {
  status: 400 | 401 | 403 | 404 | 409 | 415 | 502;
  constructor(status: Problem['status'], message: string) {
    super(message);
    this.status = status;
  }
}
export function check(
  condition: unknown,
  status: Problem['status'],
  message: string,
): asserts condition {
  if (!condition) throw new Problem(status, message);
}
export function found<T>(value: T | undefined | null): T {
  check(value != null, 404, 'Not found or inaccessible');
  return value;
}
export const id = z.uuid();
const label = z.string().trim().min(1).max(80);
export const slug = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(64);
export const circleInput = z.strictObject({ slug, name: label, kind: label.default('personal') });
export const selector = { circle_id: id.optional(), circle_slug: slug.optional() };
export const scopes = z
  .array(z.enum(['read', 'write', 'publish']))
  .min(1)
  .max(3)
  .refine(
    (v) => v.includes('read') && new Set(v).size === v.length,
    'Include read and use unique scopes',
  );
export const tokenInput = z.strictObject({
  label,
  scopes,
  allowed_circle_ids: z.array(id).min(1).max(100),
  expires_at: z.iso.datetime({ offset: true }).nullable().default(null),
});
const tags = z.array(label).max(40);
const data = z.record(z.string().min(1).max(100), z.json());
const fields = z.strictObject({
  title: z.string().trim().min(1).max(240),
  body_md: z.string().max(100000),
  kind: label,
  tags: tags,
  data: data,
  pinned: z.boolean(),
  protected: z.boolean(),
  external_id: z.string().max(256).nullable(),
  source_url: z
    .url({ protocol: /^https?$/ })
    .max(2048)
    .nullable(),
});
const content = fields.extend({
  body_md: fields.shape.body_md.default(''),
  kind: label.default('note'),
  tags: tags.default([]),
  data: data.default({}),
  pinned: z.boolean().default(false),
  protected: z.boolean().default(false),
  external_id: fields.shape.external_id.default(null),
  source_url: fields.shape.source_url.default(null),
});
const key = z.string().trim().min(1).max(160).optional();
export const create = content.extend({ idempotency_key: key });
const version = z.int().positive();
export const expected = z.strictObject({ expected_version: version });
export const revert = expected.extend({ version });
export const patch = fields.partial().extend(expected.shape);
export const writes = z.strictObject({
  operations: z
    .array(
      z.discriminatedUnion('action', [
        create.extend({ action: z.literal('create'), ...selector }),
        patch.extend({ action: z.literal('patch'), id }),
        expected.extend({ action: z.literal('archive'), id }),
        z.strictObject({
          action: z.literal('copy_to_circle'),
          id,
          target_circle_id: id,
          idempotency_key: key,
          expected_version: version,
        }),
      ]),
    )
    .min(1)
    .max(25),
});
export const search = z.strictObject({
  ...selector,
  query: z.string().trim().max(200).optional(),
  kind: label.optional(),
  tags: tags.optional(),
  since: z.iso.datetime({ offset: true }).optional(),
  json_filters: data.optional(),
  include_archived: z.boolean().default(false),
  pinned: z.boolean().optional(),
  limit: z.int().min(1).max(50).default(10),
  cursor: z
    .string()
    .regex(/^\d{1,9}$/)
    .optional(),
});
export const hydrate = z.strictObject({ ids: z.array(id).min(1).max(25) });
export const finalize = z.strictObject({ item_id: id.optional() });
export const fileAction = z.discriminatedUnion('action', [
  upload.extend({ action: z.literal('request_upload'), ...selector }),
  finalize.extend({ action: z.literal('finalize_upload'), file_id: id }),
  z.strictObject({ action: z.literal('get_download_url'), file_id: id }),
]);

export type User = { id: string; email: string; display_name: string; avatar_url: string | null };
export type Circle = z.infer<typeof circleInput> & { id: string; role: 'reader' | 'owner' | 'editor' };
export type TokenInput = z.infer<typeof tokenInput>;
export type Token = TokenInput & {
  id: string;
  user_id: string;
  token_prefix: string;
  revoked_at: string | null;
  last_used_at: string | null;
  created_at: string;
};
export type Principal = { user: User; agent?: Token };
export type ClientInfo = { id: string; name: string; redirect_uris: string[] };
export type Code = {
  client_id: string;
  user_id: string;
  redirect_uri: string;
  resource: string;
  challenge: string;
  scopes: Token['scopes'];
  circle_id: string;
  expires_at: string;
};
export type Search = z.infer<typeof search>;
export type Content = z.infer<typeof content> & { archived_at: string | null };
export type Revision = Content & {
  item_id: string;
  circle_id: string;
  version: number;
  edited_by: string;
  created_at: string;
};
export type Item = Content & {
  id: string;
  circle_id: string;
  version: number;
  source_actor: string;
  source_human_id: string;
  source_agent_id: string | null;
  copied_from: string | null;
  created_at: string;
  updated_at: string;
};
export type Hit = Pick<
  Item,
  | 'id'
  | 'circle_id'
  | 'kind'
  | 'title'
  | 'version'
  | 'pinned'
  | 'protected'
  | 'source_actor'
  | 'updated_at'
  | 'archived_at'
> & { snippet: string };
export type FileRow = Upload & {
  id: string;
  circle_id: string;
  item_id: string | null;
  s3_key: string;
  status: 'pending' | 'ready';
  uploaded_by: string;
};
export type Kind = {
  kind: string;
  description: string | null;
  suggested_keys: string[];
  example: unknown;
  count: number;
};
export type Audit = {
  actor_type: string;
  actor_id: string;
  circle_id: string;
  action: string;
  target_id: string;
  meta: Record<string, unknown>;
  created_at: string;
};

export interface Store {
  login(profile: Omit<User, 'id'>): Promise<User>;
  user(id: string): Promise<User | undefined>;
  authenticate(hash: string): Promise<Token | undefined>;
  register(c: ClientInfo): Promise<void>;
  client(id: string): Promise<ClientInfo | undefined>;
  grant(hash: string, code: Code): Promise<void>;
  consume(hash: string): Promise<Code | undefined>;
  addToken(token: Token, hash: string): Promise<void>;
  tokens(user: string): Promise<Token[]>;
  revoke(user: string, id: string): Promise<void>;
  memberships(p: Principal): Promise<Circle[]>;
  createCircle(user: string, c: Circle): Promise<void>;
  kinds(circle: string): Promise<Kind[]>;
  search(circle: string, input: Search): Promise<Hit[]>;
  items(circles: string[], ids: string[], lock?: boolean): Promise<Item[]>;
  insert(item: Item, key?: string): Promise<Item | undefined>;
  update(previous: Item, next: Item, actor: string): Promise<void>;
  revisions(circle: string, item: string): Promise<Revision[]>;
  suggest(item: Item): Promise<void>;
  addFile(file: FileRow): Promise<void>;
  file(circles: string[], id: string): Promise<FileRow | undefined>;
  attached(circles: string[], items: string[]): Promise<FileRow[]>;
  finalize(file: FileRow): Promise<void>;
  audit(event: Audit): Promise<void>;
  activity(circle: string): Promise<Audit[]>;
}
export interface Database {
  transaction<T>(fn: (db: Store) => Promise<T>): Promise<T>;
}
