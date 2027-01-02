// Just enough browser to import public/app/*.js and press the real handlers, offline.
// Import this file before any app module: modules look up their shell elements as they load.
import { readdirSync, readFileSync } from 'node:fs';
import { test } from './runner.ts';

/* ---------- the UI source as text, for rules about how it is written ---------- */

const root = new URL('../public/', import.meta.url);
export const appModules = new Map(['app.js', ...readdirSync(new URL('app/', root)).filter((f) => f.endsWith('.js')).sort().map((f) => 'app/' + f)]
  .map((file) => [file, readFileSync(new URL(file, root), 'utf8')]));
export const appSource = [...appModules.values()].join('\n');
/** The source of one top-level function. Import the function to run it; use this only to check how it is written. */
export function sourceOf(fn: string) {
  const start = appSource.search(new RegExp('^(?:export )?(?:async )?function ' + fn + '\\(', 'm'));
  if (start < 0) throw new Error(fn + ' exists');
  return appSource.slice(start, appSource.indexOf('\n}\n', start) + 2);
}

/* ---------- elements ---------- */

type Listener = (e: any) => unknown;

class FakeNode {
  parentNode: El | null = null;
  data = '';
  remove() {
    const parent = this.parentNode;
    if (!parent) return;
    parent.children = parent.children.filter((c) => c !== this);
    this.parentNode = null;
  }
  replaceWith(...more: unknown[]) {
    const parent = this.parentNode!;
    const at = parent.children.indexOf(this);
    this.remove();
    parent.insert(at, more);
  }
  after(...more: unknown[]) {
    this.parentNode!.insert(this.parentNode!.children.indexOf(this) + 1, more);
  }
  get isConnected(): boolean {
    return (this as FakeNode) === body || !!this.parentNode?.isConnected;
  }
}

export class FakeEvent {
  defaultPrevented = false;
  target: El;
  currentTarget: El;
  key?: string;
  constructor(el: El, key?: string) {
    this.target = this.currentTarget = el;
    this.key = key;
  }
  preventDefault() { this.defaultPrevented = true; }
}

export class El extends FakeNode {
  tag: string;
  children: FakeNode[] = [];
  className = '';
  id = '';
  value = '';
  title = '';
  hidden = false;
  disabled = false;
  readOnly = false;
  required = false;
  open = false;
  #checked = false;
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  listeners: Record<string, Listener[]> = {};
  onclick?: Listener;
  onchange?: Listener;
  oninput?: Listener;
  onkeydown?: Listener;
  onsubmit?: Listener;
  constructor(tag: string) {
    super();
    this.tag = tag;
  }
  // Checking a radio clears the rest of its group, as in a browser.
  get checked() { return this.#checked; }
  set checked(on: boolean) {
    this.#checked = on;
    if (!on || this.attrs.type !== 'radio') return;
    let top: El = this;
    while (top.parentNode) top = top.parentNode;
    for (const e of top.all()) if (e !== this && e.attrs.type === 'radio' && e.attrs.name === this.attrs.name) e.#checked = false;
  }
  classList = {
    contains: (c: string) => this.has(c),
    add: (c: string) => { if (!this.has(c)) this.className = (this.className + ' ' + c).trim(); },
    remove: (c: string) => { this.className = this.className.split(/\s+/).filter((x) => x !== c).join(' '); },
    toggle: (c: string, on = !this.has(c)) => (on ? this.classList.add(c) : this.classList.remove(c)),
  };
  insert(at: number, more: unknown[]) {
    // Like the browser: null and false are not skipped here, they become text. Only the app's append() skips them.
    const nodes = more.map((c) => (c instanceof FakeNode ? c : document.createTextNode(String(c))));
    for (const n of nodes) {
      const before = n.parentNode === this && this.children.indexOf(n) < at;
      n.remove();
      if (before) at--;
      n.parentNode = this;
      this.children.splice(at++, 0, n);
    }
  }
  append(...more: unknown[]) { this.insert(this.children.length, more); }
  prepend(...more: unknown[]) { this.insert(0, more); }
  replaceChildren(...more: unknown[]) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this.append(...more);
  }
  add(option: El) { this.append(option); }
  get childElementCount() { return this.children.filter((c) => c instanceof El).length; }
  get textContent(): string { return this.children.map((c) => (c instanceof El ? c.textContent : c.data)).join(''); }
  set textContent(text: string) { this.replaceChildren(text); }
  setAttribute(k: string, v: string) {
    if (k === 'id' || k === 'title') this[k] = String(v);
    this.attrs[k] = String(v);
  }
  getAttribute(k: string) { return this.attrs[k] ?? null; }
  removeAttribute(k: string) { delete this.attrs[k]; }
  toggleAttribute(k: string, on: boolean) { if (on) this.attrs[k] = ''; else delete this.attrs[k]; }
  get ariaBusy() { return this.attrs['aria-busy'] ?? ''; }
  addEventListener(name: string, fn: Listener) { (this.listeners[name] ||= []).push(fn); }
  removeEventListener(name: string, fn: Listener) { this.listeners[name] = (this.listeners[name] || []).filter((x) => x !== fn); }
  dispatch(name: string, event: unknown = new FakeEvent(this)) { for (const fn of this.listeners[name] || []) fn(event); }
  click() { return this.onclick?.(new FakeEvent(this)); }
  press(key: string) { return this.onkeydown?.(new FakeEvent(this, key)); }
  focus() { document.activeElement = this; }
  select() {}
  scrollIntoView() {}
  checkValidity() { return true; }
  showModal() { this.open = true; }
  close() {
    this.open = false;
    this.dispatch('close');
  }
  has(cls: string) { return this.className.split(/\s+/).includes(cls); }
  contains(el: El) { return this.all().includes(el); }
  closest(selector: string): El | null { return this.matches(selector) ? this : this.parentNode?.closest(selector) ?? null; }
  all(): El[] { return [this, ...this.children.flatMap((c) => (c instanceof El ? c.all() : []))]; }
  find(check: (e: El) => boolean) { return this.all().find(check); }
  /** Everything a person can read, including what is typed in fields. */
  text(): string { return this.value + this.children.map((c) => (c instanceof El ? c.text() : c.data)).join(''); }
  // Tags, classes, ids, attributes, :checked, :not(), descendants and lists. Anything else throws.
  matches(selector: string): boolean {
    return selector.split(',').some((one) => {
      const parts = one.trim().split(/\s+/);
      if (!this.#is(parts.pop()!)) return false;
      let up = this.parentNode;
      while (parts.length) {
        while (up && !up.#is(parts.at(-1)!)) up = up.parentNode;
        if (!up) return false;
        parts.pop();
        up = up.parentNode;
      }
      return true;
    });
  }
  #is(compound: string): boolean {
    const rest = compound.replace(/^[\w-]+|#[\w-]+|\.[\w-]+|\[[\w-]+(?:="?[^\]"]*"?)?\]|:checked|:not\([^)]*\)/g, (p) => {
      const attr = /^\[([\w-]+)(?:="?([^\]"]*)"?)?\]$/.exec(p);
      const ok = p.startsWith(':not(') ? !this.#is(p.slice(5, -1))
        : p === ':checked' ? this.checked
        : p[0] === '#' ? this.id === p.slice(1)
        : p[0] === '.' ? this.has(p.slice(1))
        : attr ? this.#attr(attr[1], attr[2])
        : this.tag === p;
      return ok ? '' : '!';
    });
    if (/[^!]/.test(rest)) throw new Error('fake DOM cannot match ' + compound);
    return rest === '';
  }
  #attr(name: string, want?: string) {
    const value = name === 'value' ? this.value : name === 'readonly' ? (this.readOnly ? '' : undefined) : this.attrs[name];
    return want === undefined ? value !== undefined : value === want;
  }
  querySelectorAll(selector: string): El[] { return this.all().filter((e) => e !== this && e.matches(selector)); }
  querySelector(selector: string): El | null { return this.querySelectorAll(selector)[0] ?? null; }
}

/* ---------- document, with the ids of public/index.html as its shell ---------- */

const body = new El('body');
const document = {
  body,
  title: '',
  activeElement: body as El,
  createElement: (tag: string) => new El(tag),
  createElementNS: (_ns: string, tag: string) => new El(tag),
  createTextNode: (text: string) => Object.assign(new FakeNode(), { data: text }),
  querySelector: (selector: string) => body.querySelector(selector),
  addEventListener() {},
  removeEventListener() {},
};
const shell = [...readFileSync(new URL('index.html', root), 'utf8').matchAll(/<(\w+)[^>]*?\sid="([\w-]+)"/g)]
  .map(([, tag, id]) => Object.assign(new El(tag), { id }));
body.append(...shell);
const bodyAppend = body.append.bind(body);
body.append = (...more) => { dom.appended.push(...(more as El[])); bodyAppend(...more); };
const toastEl = body.querySelector('#toast')!;
const showToast = toastEl.replaceChildren.bind(toastEl);
toastEl.replaceChildren = (...more) => { showToast(...more); if (more.length) dom.toasts.push(toastEl.text()); };

/* ---------- the browser around it ---------- */

type Reply = { ok: boolean; status: number; json?(): Promise<unknown>; blob?(): Promise<unknown>; headers?: { get(name: string): string | null } };

export const dom = {
  body,
  modal: body.querySelector('#modal')!,
  location: { origin: 'https://hub.test', pathname: '/', hash: '', get href(): string { return this.origin + this.pathname + this.hash; } },
  /** Every URL given to history.replaceState. */
  replaced: [] as string[],
  storage: {} as Record<string, string>,
  /** Answers the app's API calls with a JSON body. Throw an error with a status to fail the call. */
  api: (async () => ({})) as (path: string, method: string, body: any) => unknown,
  /** Replaces fetch itself, for calls that need more than a JSON body. */
  fetch: null as ((url: string, init: RequestInit) => Promise<Reply>) | null,
  clipboardWorks: true,
  copied: [] as string[],
  finePointer: false,
  /** Callbacks waiting in setTimeout. They run only when a test calls them. */
  timers: [] as (() => void)[],
  toasts: [] as string[],
  /** Everything appended to the body since the test started. */
  appended: [] as El[],
  cleanup: [] as (() => void)[],
  get active() { return document.activeElement; },
  /** Submits the open dialog the way its submit button does. */
  submit: () => dom.modal.querySelector('form')!.onsubmit!(new FakeEvent(dom.modal)) as Promise<void>,
};

async function fakeFetch(url: string, init: RequestInit = {}): Promise<Reply> {
  if (dom.fetch) return dom.fetch(url, init);
  const reply = (status: number, value: unknown) => ({ ok: status < 400, status, json: async () => value });
  try {
    return reply(200, await dom.api(url.replace('/api/', ''), init.method ?? 'GET', init.body && JSON.parse(String(init.body))));
  } catch (e) {
    const { status, message } = e as Error & { status?: number };
    if (!status) throw e;
    return reply(status, { error: message });
  }
}

class FakeFormData extends FormData {
  constructor(form?: El) {
    super();
    for (const e of form?.querySelectorAll('input,select,textarea') ?? []) {
      const choice = ['radio', 'checkbox'].includes(e.attrs.type);
      if (e.attrs.name && !e.disabled && (!choice || e.checked)) this.append(e.attrs.name, e.value);
    }
  }
}

const browser: Record<string, unknown> = {
  document,
  Node: FakeNode,
  Option: function (text: string, value: string) {
    const option = Object.assign(new El('option'), { value });
    option.append(text);
    return option;
  },
  FormData: FakeFormData,
  window: {},
  location: dom.location,
  history: {
    replaceState(_state: unknown, _title: string, url: string) {
      dom.replaced.push(url);
      const at = url.indexOf('#');
      if (at > 0) dom.location.pathname = url.slice(0, at);
      dom.location.hash = at < 0 ? '' : url.slice(at);
    },
  },
  localStorage: {
    getItem: (k: string) => dom.storage[k] ?? null,
    setItem: (k: string, v: string) => { dom.storage[k] = v; },
    removeItem: (k: string) => { delete dom.storage[k]; },
  },
  navigator: {
    clipboard: {
      writeText: async (text: string) => {
        if (!dom.clipboardWorks) throw new Error('Clipboard blocked');
        dom.copied.push(text);
      },
    },
  },
  matchMedia: () => ({ matches: dom.finePointer }),
  getSelection: () => ({ isCollapsed: true }),
  fetch: fakeFetch,
  setTimeout: (fn: () => void) => dom.timers.push(fn),
  clearTimeout: () => {},
};

// App modules read the document as they load, so it stays. The rest exists only while a UI test runs,
// because every suite shares one process.
Object.assign(globalThis, { document });

const realSetTimeout = setTimeout;
/** Lets every pending promise callback run. */
export const settle = () => new Promise<void>((resolve) => { realSetTimeout(resolve, 0); });

function reset() {
  for (const e of shell) {
    Object.assign(e, { hidden: false, open: false, className: '' });
    e.replaceChildren();
    e.remove();
  }
  body.replaceChildren();
  bodyAppend(...shell);
  document.activeElement = body;
  Object.assign(dom.location, { origin: 'https://hub.test', pathname: '/', hash: '' });
  Object.assign(dom, {
    replaced: [], storage: {}, api: async () => ({}), fetch: null, clipboardWorks: true, copied: [], finePointer: false,
    timers: [], toasts: [], appended: [], cleanup: [],
  });
}

/** A test that runs inside the fake browser, starting from an empty page. */
export function uiTest(name: string, fn: () => Promise<void>) {
  test(name, async () => {
    reset();
    const before = Object.keys(browser).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
    const { createObjectURL, revokeObjectURL } = URL;
    for (const [k, value] of Object.entries(browser)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
    Object.assign(URL, { createObjectURL: () => 'blob:1', revokeObjectURL: () => {} });
    try {
      await fn();
    } finally {
      for (const undo of dom.cleanup) undo();
      for (const [k, was] of before) {
        if (was) Object.defineProperty(globalThis, k, was);
        else delete (globalThis as Record<string, unknown>)[k];
      }
      Object.assign(URL, { createObjectURL, revokeObjectURL });
    }
  });
}
