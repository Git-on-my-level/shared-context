// The JSON API client and the fetchers that refresh shared state.
import { enc, state } from './state.js';
import { showSignin } from './modal.js';

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const FRIENDLY = {
  'Keep at least one signed-in owner': 'Make someone else a signed-in owner first.',
  'Only owners can grant ownership': 'Only owners can make someone an owner.',
  'Only owners can manage ownership': 'Only owners can change an owner.',
  'Workspace owner or admin required': 'Owners and admins only.',
  'Circle owner or workspace admin required': 'Circle owners and workspace admins only.',
  'Already exists': 'That name or URL is taken.',
  'Invite is for a different account': 'This invite is for a different Google account.',
};
export async function api(path, method = 'GET', data, { quiet401 = false } = {}) {
  let r;
  try {
    r = await fetch('/api/' + path, {
      method,
      headers: data === undefined ? {} : { 'Content-Type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
      credentials: 'same-origin',
    });
  } catch {
    throw new ApiError(0, 'Network error. Check your connection.');
  }
  let body = {};
  try {
    body = await r.json();
  } catch {
    // Non-JSON error bodies fall through to the generic message.
  }
  if (r.status === 401 && !quiet401) {
    showSignin();
    throw new ApiError(401, 'Sign in to continue');
  }
  if (!r.ok) {
    let message = body.error || 'Something went wrong (' + r.status + ')';
    if (message === 'Invalid input' && body.fields?.length) message = 'Check ' + body.fields.join(', ');
    throw new ApiError(r.status, FRIENDLY[message] || message);
  }
  return body;
}

export async function loadWorkspaces() {
  const { workspaces } = await api('workspaces');
  state.workspaces = workspaces;
}
export async function fetchWsCircles(force = false) {
  const ws = state.ws;
  if (!force && state.wsCirclesFor === ws.id) return state.wsCircles;
  const { circles } = await api('workspaces/' + enc(ws.slug) + '/circles');
  if (state.ws?.id === ws.id) {
    state.wsCircles = circles;
    state.wsCirclesFor = ws.id;
  }
  return circles;
}
export async function refreshMe() {
  const me = await api('me');
  state.circles = me.circles;
  state.wsCirclesFor = null;
}
