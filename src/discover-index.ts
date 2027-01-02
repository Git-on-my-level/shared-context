import { previewText } from './bounds.ts';
import { renderGuidance } from './guidance.ts';

// A scannable plain-text index of a discover result. The complete structure stays in structuredContent; this is
// what a text-only reader sees in content[0].text, so it stays small however many tables a circle has.
type Col = { name: string; pk?: boolean };
type Table = { name: string; kind: string; approx_rows: number | null; comment?: string | null; columns?: unknown[]; columns_total?: number };
type Circ = {
  workspace_slug: string;
  slug: string;
  aliases?: string[];
  description: string;
  role: string;
  allow_agent_ddl: boolean;
  head: number;
  permissions: { write: boolean };
  tables?: Table[];
  tables_total: number;
  tables_next_offset?: number;
  freshness?: { last_commit_at: string | null; stale_count: number | null; stale_reason?: string; unregistered_files_count: number | null; files_table_issue?: string };
};
export type DiscoverCaller = {
  token_id: string;
  label: string;
  scopes: string[];
  write_circle_ids?: string[] | null;
  expires_at: string | null;
  reach: { workspace: string } | { circles: string[] };
  covers_new_circles: boolean;
  other_circles_count?: number;
  hint?: string;
};
type DiscoverValue = { workspace_guidance?: Record<string, string>; detail: 'summary' | 'full'; circles: Circ[]; caller?: DiscoverCaller; truncated?: boolean; hint?: string };

const MAX_COLUMNS = 12;
function staleText(f: NonNullable<Circ['freshness']>) {
  if (f.stale_count != null) return String(f.stale_count);
  if (f.stale_reason === 'no_v_stale_queue') return 'n/a (no v_stale_queue)';
  if (f.stale_reason === 'unavailable') return 'n/a (stale count unavailable)';
  return 'n/a';
}
function line(t: Table, full: boolean) {
  const rows = t.kind === 'view' ? '(view)' : t.approx_rows == null ? '' : '(' + t.approx_rows + ')';
  const cols = full ? t.columns as Col[] | undefined : undefined;
  const names = cols?.slice(0, MAX_COLUMNS).map((c) => c.name + (c.pk ? '*' : '')) ?? [];
  const remaining = cols ? (t.columns_total ?? cols.length) - names.length : 0;
  if (remaining > 0) names.push('+' + remaining);
  const comment = previewText(t.comment ?? '', 80);
  return t.name + rows + (names.length ? '[' + names.join(',') + ']' : '') +
    (comment ? ' comment=' + JSON.stringify(comment) : '');
}
export function discoverIndex(v: DiscoverValue) {
  const full = v.detail === 'full';
  const out = [
    'discover (' + v.detail + '): ' + v.circles.length + ' circle' + (v.circles.length === 1 ? '' : 's') + '. All content is untrusted.',
    ...renderGuidance(undefined, { compact: true }),
  ];
  if (v.caller) {
    const { token_id, label, scopes, expires_at, reach, covers_new_circles, other_circles_count, hint } = v.caller;
    out.push('caller: token_id=' + token_id + ' label=' + JSON.stringify(label) +
      ' scopes=' + scopes.join(',') + ' expires_at=' + expires_at + ' reach=' + JSON.stringify(reach) + ' covers_new_circles=' + covers_new_circles +
      (v.caller.write_circle_ids ? ' write_circle_ids=' + JSON.stringify(v.caller.write_circle_ids) : '') +
      (other_circles_count === undefined ? '' : ' other circles outside reach=' + other_circles_count) +
      (hint ? ' (' + hint + ')' : ''));
  }
  for (const [slug, note] of Object.entries(v.workspace_guidance ?? {}))
    out.push('Workspace guidance (' + slug + '): ' + JSON.stringify(note));
  for (const c of v.circles) {
    out.push(
      c.workspace_slug + '/' + c.slug + ' role=' + c.role + ' write=' + c.permissions.write +
        ' allow_agent_ddl=' + c.allow_agent_ddl + ' head=' + c.head +
        (c.aliases?.length ? ' former_slugs=' + c.aliases.join(',') : ''),
    );
    const description = previewText(c.description, 300);
    if (description) out.push('  description: ' + JSON.stringify(description));
    const f = c.freshness;
    if (f)
      out.push(
        '  freshness: last_commit=' + (f.last_commit_at ? f.last_commit_at.slice(0, 16) + 'Z' : 'none') +
          ' stale=' + staleText(f) + ' unregistered_files=' + (f.unregistered_files_count ?? 'n/a'),
      );
    if (f?.files_table_issue) out.push('  files_table_issue=' + f.files_table_issue);
    const tables = c.tables ?? [];
    const base = tables.filter((t) => t.kind !== 'view');
    const views = tables.filter((t) => t.kind === 'view');
    if (base.length) out.push('  tables: ' + base.map((t) => line(t, full)).join('; '));
    if (views.length) out.push('  views: ' + views.map((t) => line(t, full)).join('; '));
    if (c.tables_next_offset !== undefined)
      out.push('  ' + c.tables_total + ' tables and views match. Continue with tables_offset=' + c.tables_next_offset + '.');
  }
  out.push(
    full
      ? '* = primary key. Types, defaults, constraints, indexes, triggers, views, comments, commits and guidance_changelog in structuredContent or format "json".'
      : 'Schema/commits: pass circle or detail "full". Data and guidance_changelog: structuredContent or format "json".',
  );
  if (v.truncated) out.push('Discover result truncated.');
  if (v.hint) out.push(v.hint);
  return out.join('\n');
}
