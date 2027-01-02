// Hash router and boot.
import { STORE_JOIN, STORE_WS, current, nextRender, safeGet, safeSet, state } from './state.js';
import { $, avatar, btn, emptyState, errorState, fail, h, showOnly, toast, view } from './dom.js';
import { dialog, showSignin } from './modal.js';
import { api, fetchWsCircles, loadWorkspaces } from './api.js';
import { findWorkspace, href, linkedWorkspace, parseHash, route, setRoute } from './nav.js';
import { closeMenu, loadPendingProposals, newWorkspace, renderChrome, renderSideCircles, setWorkspace } from './chrome.js';
import { viewOverview } from './radar.js';
import { viewCircle, viewCircles } from './circles.js';
import { viewMembers } from './members.js';
import { viewUsage } from './billing.js';
import { viewAgents } from './agents.js';
import { renderInvite } from './invite.js';
import { setupSignin, signinReturn, switchingAccount } from './signin.js';

export async function boot() {
  const invite = location.pathname.match(/^\/invite\/([^/]+)\/?$/);
  if (invite) return renderInvite(decodeURIComponent(invite[1]));
  setupSignin();
  if (location.pathname === '/signin' && switchingAccount()) return showSignin();
  try {
    const me = await api('me', 'GET', undefined, { quiet401: true });
    state.user = me.user;
    state.circles = me.circles;
    await loadWorkspaces();
  } catch (e) {
    if (e.status === 401) return showSignin();
    showOnly('signin');
    fail(e);
    return;
  }
  // Already signed in, and only here on the way to connecting an app.
  if (location.pathname === '/signin' && signinReturn() !== '/') return location.replace(signinReturn());
  showOnly('app');
  $('#me-email').textContent = state.user.email;
  $('#me-email').title = state.user.email;
  $('#me-avatar').replaceWith(avatar(state.user.email, 'sm'));
  pickInitialWorkspace();
  window.addEventListener('hashchange', () => {
    route();
    window.scrollTo(0, 0);
    view.focus({ preventScroll: true });
  });
  route();
}

export function pickInitialWorkspace() {
  const linked = linkedWorkspace(parseHash().ws);
  let joining = null;
  try {
    joining = JSON.parse(localStorage.getItem(STORE_JOIN) || 'null');
    localStorage.removeItem(STORE_JOIN);
  } catch {
    // Storage may be unavailable in private browsing.
  }
  const fresh = joining && Date.now() - joining.at < 30 * 60000;
  const joined = fresh && joining.slug && findWorkspace(joining.slug);
  const stored = safeGet(STORE_WS);
  const pick =
    linked ||
    joined ||
    findWorkspace(stored) ||
    state.workspaces[0] ||
    null;
  setWorkspace(pick, false);
  if (joined) setTimeout(() => toast('Welcome to ' + joined.name), 300);
  if (pick && (linked !== pick || location.pathname !== '/')) history.replaceState(null, '', '/' + href('circles'));
}

export const views = { overview: viewOverview, circles: viewCircles, circle: viewCircle, members: viewMembers, invites: viewMembers, audit: viewMembers, usage: viewUsage, agents: viewAgents };
export async function renderRoute() {
  if (!state.user) return;
  closeMenu(false);
  const r = parseHash();
  if (r.ws && r.ws !== state.ws?.slug) {
    const w = linkedWorkspace(r.ws);
    if (w) {
      if (w.id !== state.ws?.id) {
        state.wsCircles = [];
        state.wsCirclesFor = null;
      }
      state.ws = w;
      safeSet(STORE_WS, w.slug);
    } else if (state.ws) {
      toast('Workspace not found or no access', 'error');
      history.replaceState(null, '', href('circles'));
      r.view = 'circles';
    }
  }
  renderChrome();
  const seq = nextRender();
  if (!state.ws) return renderNoWorkspace();
  loadPendingProposals();
  const fn = views[r.view] || viewCircles;
  try {
    await fn(seq, r);
  } catch (e) {
    if (!current(seq) || e.status === 401) return;
    view.replaceChildren(errorState(e, () => route()));
  }
  if (current(seq) && state.wsCirclesFor !== state.ws.id) await fetchWsCircles().catch(() => {});
  if (current(seq)) renderSideCircles();
}
setRoute(renderRoute);

function renderNoWorkspace() {
  view.replaceChildren(
    h('div', { class: 'onboard' }, emptyState('grid', 'Create your first workspace', 'Workspaces hold your circles, people and agents.', btn('New workspace', newWorkspace))),
  );
}

document.addEventListener('keydown', (e) => {
  // "/" focuses the member filter when present, like most dashboards.
  if (e.key === '/' && !dialog.open && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) {
    const search = view.querySelector('input[type=search]');
    if (search) {
      e.preventDefault();
      search.focus();
    }
  }
});
