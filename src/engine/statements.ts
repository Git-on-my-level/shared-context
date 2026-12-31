import { check, Problem, type commit } from '../model.ts';
import { guardCommit } from '../sql-guard.ts';
import type { SchemaChange } from '../schema-refactor.ts';
import type { z } from 'zod';

export type Statement = {
  sql: string;
  table: string;
  instrument?: boolean;
  returning?: boolean;
  ddl?: boolean;
  params?: unknown[];
  expect_rows?: NonNullable<z.infer<typeof commit>['statements']>[number]['expect_rows'];
  revertPk?: string;
  replayMutation?: boolean;
  refactor?: SchemaChange['undo'];
  createView?: { select: string; ifNotExists: boolean };
  index?: number;
};

// sql is one batch, with params only for a single statement. statements binds params per entry, so each
// entry must hold exactly one statement to keep its placeholders unambiguous.
export function commitStatements({ sql, params, statements: entries }: z.infer<typeof commit>, dryRun: boolean): Statement[] {
  if (!entries) {
    check(sql !== undefined, 400, 'Supply sql or statements');
    const statements: Statement[] = guardCommit(sql, dryRun);
    if (params?.length) {
      check(statements.length === 1, 400, 'Commit params require a single SQL statement. Use statements to bind params per statement.');
      statements[0].params = params;
    }
    return statements;
  }
  check(sql === undefined && params === undefined, 400, 'Use sql with optional params, or statements, not both');
  const statements = entries.map((entry, index): Statement => {
    try {
      const guarded = guardCommit(entry.sql);
      check(guarded.length === 1, 400, 'Each statements entry must hold one SQL statement. Split it into separate entries.');
      check(entry.expect_rows === undefined || !guarded[0].ddl, 400, 'expect_rows requires INSERT, UPDATE or DELETE');
      return { ...guarded[0], params: entry.params, expect_rows: entry.expect_rows };
    } catch (error) {
      if (error instanceof Problem) error.details.statement = index;
      throw error;
    }
  });
  const received = statements.filter((s) => !/^COMMENT\b/i.test(s.sql)).length;
  if (received > 50)
    throw new Problem(400, `Supply up to 50 SQL statements (COMMENT ON statements do not count, up to 250 in total); received ${received}`,
      { limit: 50, received });
  return statements;
}
