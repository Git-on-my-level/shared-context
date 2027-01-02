import { jsonBytes, LIST_BYTES } from './bounds.ts';
import { read } from './engine.ts';
import { reaches, readProbes, type Circle, type Principal, type Store } from './model.ts';
import { identifier } from './schema-refactor.ts';

export async function visibleTables(db: Store, schema: string) {
  return db.query<{ name: string; view: boolean; columns: { name: string; type: string; pk: number | null }[] }>(
    `SELECT t.relname AS name,t.relkind='v' AS view,
       json_agg(json_build_object('name',a.attname,'type',format_type(a.atttypid,a.atttypmod),
         'pk',array_position(p.conkey,a.attnum)) ORDER BY a.attnum) AS columns
     FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
     JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum>0 AND NOT a.attisdropped
       AND left(lower(a.attname),11)<>'__sc_trash_'
     LEFT JOIN pg_constraint p ON p.conrelid=t.oid AND p.contype='p'
     WHERE n.nspname=$1 AND t.relkind IN ('r','v')
       AND left(lower(t.relname),11)<>'__sc_trash_' AND t.relname NOT IN ('_commits','_changes')
     GROUP BY t.oid,t.relname ORDER BY t.relname`,
    [schema],
  );
}

// User-controlled strings land in a LIKE expression, so escape the pattern wildcards before binding.
function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, (char) => '\\' + char);
}

// Words must all match somewhere in the row. "Quoted words" match as one phrase. Quotes inside a word stay literal.
function searchTerms(query: string) {
  const terms = [...query.matchAll(/(?<!\S)"([^"]*[^"\s][^"]*)"(?!\S)|\S+/g)].map(([word, phrase]) => phrase ?? word);
  return [...new Set(terms)];
}

type Match = { circle: string; table: string; matched_column: string; snippet: string } &
  ({ row: Record<string, unknown> } | { pk: Record<string, unknown> | null });

// One deadline and one serialized budget for all selected circles, including coverage.
// MCP supplies its own renderer because it also duplicates the JSON as text.
export async function searchCircles(
  db: Store, p: Principal, circles: Circle[], q: string, limit = 25,
  fits: (value: unknown) => boolean = value => jsonBytes(value) <= LIST_BYTES, includeRow = true,
) {
  // Filter before building even the coverage metadata or probing the catalog.
  const { agent } = p;
  circles = circles.filter(c => c.role && (!agent || (agent.scopes.includes('read') && reaches(agent, c))));
  return readProbes(db.query, 'sc_search', async probe => {
    const matches: Match[] = [];
    const searched_circles: string[] = [], searched_tables: string[] = [], skipped_circles: string[] = [];
    const result = {
      ...(circles.length === 1 ? { circle: circles[0].slug } : {}),
      query: q, matches, searched_circles, searched_tables, skipped_circles,
      untrusted_content: true, truncated: false,
    };
    // false is the longer JSON representation. Keep that reservation until the last check.
    function append<T>(list: T[], item: T) {
      list.push(item);
      if (fits(result)) return true;
      list.pop();
      return false;
    }
    const terms = searchTerms(q);
    const patterns = terms.map(term => '%' + escapeLike(term) + '%');
    const needles = terms.map(term => term.toLowerCase());
    const deadline = Date.now() + 2500;
    const previewBudget = 300;
    let truncated = false;
    outer: for (const member of circles) {
      const handle = member.workspace_slug + '/' + member.slug;
      if (matches.length >= limit || Date.now() >= deadline) { truncated = true; break; }
      const tables = await probe(async () => {
        await db.query(`SET LOCAL statement_timeout = '${Math.max(1, deadline - Date.now())}ms'`);
        const rows = await visibleTables(db, member.schema_name);
        await db.query('RESET statement_timeout');
        return rows;
      }).catch(() => null);
      if (!tables) {
        truncated = true;
        if (!append(skipped_circles, handle)) break;
        continue;
      }
      const view = p.agent && tables.find(t => t.view && t.name === 'v_search');
      const before = searched_tables.length;
      // Reserve space for the circle before any of its matches fill the envelope.
      if (!append(searched_circles, handle)) { truncated = true; break; }
      let failed = false;
      for (const table of view ? [view] : tables) {
        if (matches.length >= limit || Date.now() >= deadline) { truncated = true; break; }
        const textColumns = table.columns.filter(col =>
          /^(text\b|character|varchar|citext|uuid$|name$|json)/i.test(col.type));
        if (!textColumns.length) continue;
        const remaining = limit - matches.length;
        const keys = table.columns.filter(col => col.pk !== null).sort((a, b) => a.pk! - b.pk!);
        const matchExpr = patterns.map((_, i) =>
          '(' + textColumns.map(col => identifier(col.name) + `::text ILIKE $${i + 1} ESCAPE '\\'`).join(' OR ') + ')').join(' AND ');
        try {
          const page = await probe(() =>
            read(db.query, p, [member], false,
              `SELECT * FROM ${identifier(table.name)} WHERE ${matchExpr} LIMIT ${remaining + 1}`,
              // Without rows only a snippet is returned, so wide rows must not use up the read budget first.
              patterns, includeRow ? undefined : 28672,
              { deadlineMs: deadline, ...(includeRow ? {} : { byteBudget: 1024 * 1024 }) }));
          if (!append(searched_tables, handle + '.' + table.name)) { truncated = true; break outer; }
          // Limit wildcard results to the visible catalog snapshot, including when
          // a concurrent schema change adds columns between discovery and read.
          const visible = new Set(table.columns.map(col => col.name));
          for (const r of page.rows.slice(0, remaining)) {
            const rowData = Object.fromEntries(Object.entries(r as Record<string, unknown>).filter(([key]) => visible.has(key)));
            const hits = textColumns.map(({ name }) => {
              const value = Object.hasOwn(rowData, name) ? rowData[name] ?? '' : '';
              const text = typeof value === 'string' ? value : JSON.stringify(value);
              const lower = text.toLowerCase();
              const found = needles.map(needle => lower.indexOf(needle)).filter(at => at >= 0);
              return { name, text, needle: found[0] ?? -1, count: found.length };
            });
            // Show the column that matches the most terms, or the first of equals.
            const hit = hits.reduce((best, next) => next.count > best.count ? next : best);
            const { text: rawText, needle } = hit;
            const start = Math.max(0, needle - 40);
            const snippetRaw = rawText.slice(start, start + previewBudget);
            const snippet = (start > 0 ? '…' : '') + snippetRaw + (start + previewBudget < rawText.length ? '…' : '');
            if (!append(matches, { circle: handle, table: table.name, matched_column: hit.name, snippet,
              ...(includeRow ? { row: rowData }
                : { pk: keys.length ? Object.fromEntries(keys.map(({ name }) => [name, rowData[name]])) : null }) })) {
              truncated = true;
              break outer;
            }
          }
          if (page.rows.length > remaining || page.truncated) truncated = true;
        } catch (error) {
          const code = error instanceof Error && 'code' in error ? String(error.code) : '';
          if (!/^(?:42|2B|22|57014)/.test(code)) throw error;
          truncated = failed = true;
          if (code === '57014') break;
        }
      }
      if (failed && before === searched_tables.length) {
        searched_circles.pop();
        skipped_circles.push(handle);
      }
    }
    return { ...result, truncated };
  });
}
