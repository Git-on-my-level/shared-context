import type { Hono } from 'hono';
import type { Bindings } from './auth.ts';
import { activityRoutes } from './api/activity.ts';
import { dataRoutes } from './api/data.ts';
import { schemaRoutes } from './api/schema.ts';
import { searchAndExportRoutes } from './api/export.ts';
import { workspaceRoutes } from './api/workspaces.ts';
import { circleRoutes } from './api/circles.ts';
import { projectionRoutes } from './api/projections.ts';
import { circleMemberRoutes } from './api/members.ts';
import { tokenRoutes } from './api/tokens.ts';

export function api(app: Hono<Bindings>, send: typeof fetch) {
  activityRoutes(app);
  dataRoutes(app);
  schemaRoutes(app);
  searchAndExportRoutes(app);
  workspaceRoutes(app, send);
  circleRoutes(app);
  projectionRoutes(app);
  circleMemberRoutes(app);
  tokenRoutes(app);
}
