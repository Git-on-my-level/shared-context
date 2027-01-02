// Shared state, role labels, formatters and small pure helpers. No DOM access, so anything can import it.

export const STORE_WS = 'ctx.workspace';
export const STORE_JOIN = 'ctx.joining';

export const WS_ROLES = { owner: 'Owner', admin: 'Admin', member: 'Member' };
export const WS_ROLE_HINT = {
  owner: 'Full control, including ownership',
  admin: 'Manages circles, people and invites',
  member: 'Works in the circles they are added to',
};
export const CIRCLE_ROLES = { owner: 'Owner', editor: 'Editor', reader: 'Reader' };
export const CIRCLE_ROLE_HINT = {
  owner: 'Manages members and settings',
  editor: 'Reads and commits changes',
  reader: 'Reads data and history',
};
export const INVITE_STATES = { active: 'Active', expired: 'Expired', revoked: 'Revoked', used_up: 'Used up' };

export const state = {
  user: null,
  circles: [], // every circle visible to the user (from /api/me)
  workspaces: [],
  ws: null,
  wsCircles: [],
  wsCirclesFor: null,
  pendingProposals: 0, // circle proposals waiting for an owner or admin of the current workspace
  pendingProposalsMore: false,
  pendingProposalsFor: null,
};
let renderSeq = 0;
// Each render gets a number, so a slow reply for a page the user already left is dropped.
export const nextRender = () => ++renderSeq;
export const current = (seq) => seq === renderSeq;

export const isAdmin = () => state.ws && state.ws.role !== 'member';
export const isOwner = () => state.ws?.role === 'owner';
export const enc = encodeURIComponent;

/* ---------- formatting ---------- */

export const nf = new Intl.NumberFormat();
const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
export function num(n) {
  n = Number(n) || 0;
  return n >= 100000 ? compact.format(n) : nf.format(n);
}
export function bytes(n) {
  n = Number(n) || 0;
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return (i === 0 ? String(Math.round(n)) : n.toFixed(n >= 100 ? 0 : n >= 10 ? 1 : 2)) + ' ' + units[i];
}
// Plan limits are round numbers, so "2.00 GiB" reads better as "2 GiB".
export function limitBytes(n) {
  return bytes(n).replace(/\.0+ /, ' ');
}
const dateFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
export function date(value) {
  return value ? dateFmt.format(new Date(value)) : '';
}
export function relDay(day) {
  if (!day) return '—';
  const today = new Date().toISOString().slice(0, 10);
  const diff = Math.round((Date.parse(today) - Date.parse(day)) / 86400000);
  if (diff <= 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  if (diff < 30) return diff + ' days ago';
  return date(day);
}
export function relFuture(value) {
  const ms = Date.parse(value) - Date.now();
  if (ms <= 0) return 'expired';
  const days = Math.round(ms / 86400000);
  if (days >= 1) return 'in ' + days + (days === 1 ? ' day' : ' days');
  const hours = Math.max(1, Math.round(ms / 3600000));
  return 'in ' + hours + (hours === 1 ? ' hour' : ' hours');
}
export function plural(n, one, many = one + 's') {
  return nf.format(n) + ' ' + (n === 1 ? one : many);
}
export const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
export function relTime(value) {
  if (!value) return 'never';
  const s = (Date.now() - Date.parse(value)) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return Math.round(s / 60) + ' min ago';
  if (s < 86400) return Math.round(s / 3600) + ' h ago';
  const d = Math.round(s / 86400);
  if (d < 30) return d === 1 ? 'yesterday' : d + ' days ago';
  return date(value);
}

export function slugify(text) {
  return String(text)
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .replace(/^(?=[0-9])/, 'c-')
    .slice(0, 63)
    .replace(/-$/, '');
}
export const SLUG_PATTERN = '[a-z][a-z0-9]*(?:-[a-z0-9]+)*';

export function safeGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
export function safeSet(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore unavailable storage.
  }
}
