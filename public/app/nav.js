// Hash links: parsing, building and following them.
import { enc, state } from './state.js';

export function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const qIndex = raw.indexOf('?');
  const path = qIndex >= 0 ? raw.slice(0, qIndex) : raw;
  const query = qIndex >= 0 ? raw.slice(qIndex + 1) : '';
  const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
  return { ws: parts[0] || null, view: parts[1] || 'circles', sub: parts[2] || null, params: new URLSearchParams(query) };
}
export const findWorkspace = (slug) => state.workspaces.find((w) => w.slug === slug || (w.aliases || []).includes(slug));
// The workspace a link names. A former slug in the hash becomes the current one, keeping the rest of the link.
export function linkedWorkspace(slug) {
  const ws = findWorkspace(slug);
  if (ws && ws.slug !== slug) history.replaceState(null, '', location.hash.replace(/^#\/*[^/?]+/, '#/' + enc(ws.slug)));
  return ws;
}
// The circle a link names. Like workspaces, a former slug in the hash becomes the current one.
export function linkedCircle(circles, slug) {
  const circle = circles.find((c) => c.slug === slug) || circles.find((c) => (c.aliases || []).includes(slug));
  if (circle && circle.slug !== slug)
    history.replaceState(null, '', location.hash.replace(/^(#\/*[^/]+\/+circle\/+)[^/?]+/, '$1' + enc(circle.slug)));
  return circle;
}
// Rewrite the query-string portion of the hash in place without triggering hashchange or
// re-routing. Keys set to null, undefined or '' are removed; every other value is URL-encoded.
export function updateHashParams(patch) {
  const r = parseHash();
  for (const [k, v] of Object.entries(patch)) {
    if (v == null || v === '') r.params.delete(k);
    else r.params.set(k, String(v));
  }
  const pathPart = '#/' + enc(r.ws || '') + '/' + r.view + (r.sub ? '/' + enc(r.sub) : '');
  const queryPart = r.params.toString();
  const target = pathPart + (queryPart ? '?' + queryPart : '');
  if (location.hash === target) return;
  history.replaceState(null, '', target);
}
export function href(view, sub) {
  return '#/' + enc(state.ws?.slug || '') + '/' + view + (sub ? '/' + enc(sub) : '');
}
export function go(view, sub) {
  const target = href(view, sub);
  if (location.hash === target) route();
  else location.hash = target;
}
// The router registers itself here, so views can re-render the page without importing it back in a cycle.
let render = async () => {};
export const setRoute = (fn) => (render = fn);
export const route = () => render();
