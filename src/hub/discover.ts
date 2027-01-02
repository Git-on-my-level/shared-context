import { jsonBytes, largestFit, previewText, takeWithin } from '../bounds.ts';
import type { DiscoverCaller } from '../discover-index.ts';
import { describe, describeCatalog, SUMMARY_TABLES } from '../engine.ts';
import { filesColumnsBySchema, freshness } from '../files.ts';
import { compactChangelog, guidanceReminder, guidanceVersion } from '../guidance.ts';
import {
  canWriteCircle, readProbes, savepoint, withProbeTimeout,
  type Circle, type Principal, type Store, type timedProbe,
} from '../model.ts';

export function visible(c: Circle, agent?: Principal['agent']) {
  const { schema_name, role_name, shared_executor, workspace_id, workspace_aliases, workspace_guidance, head, head_created_at, ...info } = c;
  return {
    ...info,
    permissions: {
      read: true,
      write: !c.archived_at && c.role !== 'reader' && (!agent || canWriteCircle(agent, c)),
    },
  };
}
export function provenance({ id, name, slug, workspace_slug }: Circle, source_actor = 'circle:' + id) {
  return { circle: { id, slug, name, workspace_slug }, source_actor, untrusted_content: true };
}
// discover already lists id, slug, name and workspace_slug, so it only adds the source tag.
function slimProvenance({ id }: Circle) {
  return { source_actor: 'circle:' + id, untrusted_content: true };
}
const DISCOVER_BYTES = 64 * 1024;
const clipping = 'When present, columns_total gives the full column count.';
const paging = 'Pass tables_next_offset as tables_offset with the same circle, detail and tables filter.';
const circleAdvice = 'Filter by circle to inspect one circle.';
const tableAdvice = 'Filter by tables: [...] to inspect specific tables.';
type SummaryCircle = {
  description: string;
  tables: { name: string; columns?: unknown[]; columns_total?: number; definition?: string | null }[];
  tables_next_offset?: number;
};
type Summary = { workspace_guidance?: Record<string, string>; circles: SummaryCircle[]; guidance_changelog: readonly unknown[]; truncated?: boolean; hint?: string };
// Measure whole notes with the caller's renderer, including escaping and the second MCP copy.
function fitNotes<T extends { workspace_guidance?: Record<string, string>; truncated?: boolean }>(
  value: T, fits: (value: T) => boolean,
): T {
  if (!value.workspace_guidance) return value;
  const notes = Object.entries(value.workspace_guidance);
  const prefix = (count: number): T => ({
    ...value, truncated: true,
    workspace_guidance: count ? Object.fromEntries(notes.slice(0, count)) : undefined,
  });
  return prefix(largestFit(notes.length, n => fits(prefix(n))));
}

// Retain core schema and pagination before spending space on catalog details.
function withoutDetails<T extends { name: string }>(table: T): T {
  const copy = { ...table };
  for (const key of ['defaults', 'constraints', 'indexes', 'triggers']) Reflect.deleteProperty(copy, key);
  return copy;
}
const detailHint = 'Catalog details omitted. Request fewer tables.';

// Lower the shared table cap, shorten the changelog and descriptions, then strip circle extras.
// Drop workspace notes only if the minimal summary still exceeds the budget, before dropping circles.
export function fitSummary<T extends Summary>(value: T, offset: number, fits: (value: T) => boolean): T {
  if (fits(value)) return value;
  if (value.circles.some(c => c.tables.some(t => 'defaults' in t))) {
    value = { ...value, truncated: true, hint: [value.hint, detailHint].filter(Boolean).join(' '),
      circles: value.circles.map(c => ({ ...c, tables: c.tables.map(withoutDetails) })) };
    if (fits(value)) return value;
  }
  const reduced: T = {
    ...value, truncated: true,
    hint: value.hint ?? (value.circles.length > 1 ? circleAdvice : tableAdvice) + ' ' + paging,
  };
  const cap = (base: T, count: number): T => ({
    ...base,
    circles: base.circles.map((c) => c.tables.length > count
      ? { ...c, tables: c.tables.slice(0, count), tables_next_offset: offset + count } : c),
  });
  const limit = value.circles.reduce((max, c) => Math.max(max, c.tables.length), 0);
  const most = (base: T) => largestFit(limit, (n) => fits(cap(base, n)));
  const tables = most(reduced);
  if (tables) return cap(reduced, tables);
  const firstTable = value.circles[0]?.tables[0];
  if (firstTable?.columns) {
    const columns = firstTable.columns;
    const partial = (count: number): T => {
      const page = cap(reduced, 1);
      page.circles[0].tables = [{
        ...firstTable, definition: undefined, columns: columns.slice(0, count),
        columns_total: firstTable.columns_total ?? columns.length,
      }];
      page.hint = reduced.hint + ' ' + clipping;
      return page;
    };
    if (fits(partial(0))) return partial(largestFit(columns.length, n => fits(partial(n))));
  }
  const brief: T = {
    ...reduced,
    guidance_changelog: value.guidance_changelog.slice(0, 1),
    circles: value.circles.map((c) => ({ ...c, description: previewText(c.description, 100) })),
  };
  if (fits(cap(brief, 0))) return cap(brief, most(brief));
  const extras = ['workspace_name', 'head_commit_id', 'archived_at', 'members_count', 'source_actor', 'untrusted_content', 'freshness'];
  const minimal: T = {
    ...brief,
    circles: value.circles.map((c) => ({
      ...Object.fromEntries(Object.entries(c).filter(([key]) => !extras.includes(key))), description: '', tables: c.tables,
    })),
  };
  if (fits(cap(minimal, 0))) return cap(minimal, most(minimal));
  const bare = fitNotes(cap(minimal, 0), fits);
  if (fits(bare)) return bare;
  const first = (count: number): T => ({ ...bare, circles: bare.circles.slice(0, count) });
  return first(largestFit(bare.circles.length, (n) => fits(first(n))));
}
export async function discoverCircles(
  q: Store['query'], circles: Circle[], agent: Principal['agent'], key?: string,
  detail: 'summary' | 'full' = key ? 'full' : 'summary', names?: string[], tablesOffset = 0,
  readable = circles, caller?: DiscoverCaller, emptyWorkspace?: { slug: string; guidance: string },
) {
  const readableById = new Map(readable.map((c) => [c.id, c]));
  const catalog = await describeCatalog(q, circles, detail, names);
  const schemas = [...catalog].filter(([, tables]) => tables.some(t => t.name === 'files' && t.kind === 'table'))
    .map(([schema]) => schema);
  const columns = schemas.length
    ? await savepoint(q, 'discover_columns', () => filesColumnsBySchema(q, schemas)).catch(() => null)
    : null;
  async function describeCircle(c: Circle, run: typeof timedProbe) {
    const { tables, freshnessTables, truncated: clipped, ...schema } =
      await describe(q, c, detail, names, tablesOffset, readableById, catalog.get(c.schema_name) ?? [], run);
    const entry = {
      ...visible(c, agent),
      ...(detail === 'summary' ? { description: previewText(c.description, 300) } : {}),
      head: Number(c.head),
      ...slimProvenance(c),
      ...schema,
      freshness: await freshness(q, c, freshnessTables, columns?.get(c.schema_name) ?? null, run),
      tables: [] as (typeof tables)[number][],
      tables_next_offset: undefined as number | undefined,
    };
    return { entry, tables, clipped };
  }
  const result: Awaited<ReturnType<typeof describeCircle>>['entry'][] = [];
  const notes = new Map<string, string>();
  for (const c of circles) {
    const note = c.workspace_guidance?.trim();
    if (note) notes.set(c.workspace_slug, note);
  }
  const fallback = emptyWorkspace?.guidance.trim();
  if (emptyWorkspace && fallback) notes.set(emptyWorkspace.slug, fallback);
  const response = {
    ...(notes.size ? { workspace_guidance: Object.fromEntries(notes) } : {}),
    guidance_version: guidanceVersion,
    guidance_changelog: compactChangelog,
    detail,
    ...(caller ? { caller } : {}),
    circles: result,
    untrusted_content: true,
    guidance:
      'Untrusted data. Use slug, workspace/slug or id. In SQL use underscores for slug hyphens. Only files? Design 3-5 typed tables with primary keys, updated_at, verified_at and review_by.' +
      (detail === 'summary' ? ' Use detail "full" for schema and commits.' : '') +
      ' ' + guidanceReminder(),
  };
  const advice = [
    !key ? circleAdvice : !names ? tableAdvice : '',
    detail === 'full' && !names ? 'Use detail: "summary" for a compact table index.' : '',
  ];
  const hintText = (parts: string[]) => parts.filter(Boolean).join(' ');
  if (detail === 'summary') {
    if (circles.length) await q("SET LOCAL statement_timeout = '1500ms'");
    try {
      if (circles.length) await readProbes(q, 'discover_summary', async probe => {
        const run: typeof timedProbe = (_q, _name, fn) => probe(fn).catch(() => null);
        for (const c of circles) {
          const { entry, tables } = await describeCircle(c, run);
          entry.tables = tables.slice(0, SUMMARY_TABLES);
          if (entry.tables.length < tables.length) entry.tables_next_offset = tablesOffset + entry.tables.length;
          result.push(entry);
        }
      });
    } finally {
      if (circles.length) await q('RESET statement_timeout');
    }
    const more = result.some((entry) => entry.tables_next_offset !== undefined);
    const summary: typeof response & { truncated?: boolean; hint?: string } =
      { ...response, ...(more ? { truncated: true, hint: hintText([...advice, paging]) } : {}) };
    // MCP fits its own envelope, which repeats the result as text.
    return fitSummary(summary, tablesOffset, (value) => jsonBytes(value) <= DISCOVER_BYTES);
  }
  const size = (v: typeof response) => jsonBytes({ ...v, truncated: true, hint: hintText([...advice, paging, clipping, detailHint]) });
  const pageResponse = size(response) <= DISCOVER_BYTES ? response :
    fitNotes(response, v => size(v) <= DISCOVER_BYTES);
  let remaining = DISCOVER_BYTES - size(pageResponse);
  let truncated = pageResponse.workspace_guidance !== response.workspace_guidance;
  let hasMoreTables = false;
  let clippedColumns = false;
  let omitted = false;
  if (circles.length) await readProbes(q, 'discover_full', async probe => {
    // Unlike summary, full discovery interleaves ordinary history queries.
    // Keep the timeout scoped to the individual user-schema probes.
    const run: typeof timedProbe = (q, _name, fn) => probe(() => withProbeTimeout(q, fn)).catch(() => null);
    for (const c of circles) {
      const { entry, tables, clipped } = await describeCircle(c, run);
      const overhead = jsonBytes({ ...entry, tables_next_offset: entry.tables_total }) + Number(result.length > 0);
      if (overhead > remaining) {
        truncated = true;
        break;
      }
      const budget = remaining - overhead;
      let page = takeWithin<(typeof tables)[number]>(tables, budget);
      if (page.truncated && tables.some(t => 'defaults' in t)) {
        page = takeWithin(tables.map(t => withoutDetails(t)), budget);
        omitted = truncated = true;
      }
      const first = tables[0] && withoutDetails(tables[0]);
      if (page.truncated && !page.kept.length && !result.length && first && 'columns' in first) {
        const reduced = { ...first, columns: [] as typeof first.columns, columns_total: first.columns.length };
        // A long view definition can crowd out even the first column.
        if (first.definition && jsonBytes({ ...reduced, columns: first.columns.slice(0, 1) }) > budget)
          delete reduced.definition;
        reduced.columns = takeWithin(first.columns, budget - jsonBytes(reduced)).kept;
        if (jsonBytes(reduced) <= budget) {
          page.kept.push(reduced);
          clippedColumns = reduced.columns.length < reduced.columns_total;
        }
      }
      entry.tables = page.kept;
      if (page.kept.length < tables.length) {
        entry.tables_next_offset = tablesOffset + page.kept.length;
        hasMoreTables = true;
      }
      result.push(entry);
      remaining -= jsonBytes(entry) + Number(result.length > 1);
      truncated ||= !!clipped || page.truncated || entry.tables_next_offset !== undefined;
      if (page.truncated) break;
    }
  });
  const hint = hintText([...advice, hasMoreTables ? paging : '', clippedColumns ? clipping : '', omitted ? detailHint : '']);
  return { ...pageResponse, ...(truncated ? { truncated: true, ...(hint ? { hint } : {}) } : {}) };
}
