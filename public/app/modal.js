// The one shared dialog, its form controls, and the signed-out gate that replaces it.
import { SLUG_PATTERN, slugify } from './state.js';
import { $, btn, h, icon, showOnly, toastEl } from './dom.js';

export const dialog = $('#modal');
let modalReturn = null;
let modalBusy = false;
let modalOnClose = null;
export function openModal({ title, body, footer, onSubmit, size = '', onClose }) {
  if (!dialog.open) modalReturn = document.activeElement;
  modalOnClose = onClose || null;
  const titleEl = h('h2', { id: 'modal-title' }, title);
  const close = h('button', { type: 'button', class: 'icon-button', 'aria-label': 'Close' }, icon('x'));
  close.onclick = () => closeModal();
  const form = h('form', { class: 'modal-form', novalidate: true });
  form.append(h('div', { class: 'modal-head' }, titleEl, close), h('div', { class: 'modal-body' }, body));
  if (footer) form.append(h('div', { class: 'modal-foot' }, footer));
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (!onSubmit || modalBusy) return;
    if (!form.checkValidity()) {
      const bad = form.querySelector(':invalid');
      bad?.focus();
      markInvalid(form);
      return;
    }
    const submitter = event.submitter || form.querySelector('button[type=submit]');
    setBusy(form, submitter, true);
    try {
      await onSubmit(new FormData(form), form);
    } catch (e) {
      showFormError(form, e);
    } finally {
      if (form.isConnected) setBusy(form, submitter, false);
    }
  };
  dialog.className = 'modal ' + size;
  dialog.replaceChildren(form);
  if (!dialog.open) dialog.showModal();
  const first = form.querySelector('[autofocus], .modal-body input:not([type=hidden]):not([readonly]), .modal-body select, .modal-body textarea');
  (first || close).focus();
  return form;
}
// A submit handler calls this when its work is done, so closeModal() or a follow-up openModal() goes through.
export function releaseModal() {
  modalBusy = false;
}
function markInvalid(form) {
  for (const input of form.querySelectorAll('input,select,textarea'))
    input.toggleAttribute('aria-invalid', !input.checkValidity());
}
function setBusy(form, submitter, busy) {
  modalBusy = busy;
  form.classList.toggle('busy', busy);
  for (const b of form.querySelectorAll('button')) b.disabled = busy;
  if (submitter) submitter.setAttribute('aria-busy', String(busy));
}
function showFormError(form, e) {
  if (e?.status === 401) return;
  let box = form.querySelector('.form-error');
  if (!box) {
    box = h('div', { class: 'form-error', role: 'alert' });
    form.querySelector('.modal-body').prepend(box);
  }
  box.replaceChildren(icon('alert'), h('span', null, e?.message || 'Something went wrong'));
}
export function closeModal() {
  if (modalBusy) return;
  dialog.close();
}
dialog.addEventListener('cancel', (e) => {
  if (modalBusy) e.preventDefault();
});
dialog.addEventListener('close', () => {
  // Rescue a toast shown from inside the dialog before clearing it, or it is discarded.
  if (toastEl.parentNode === dialog) document.body.append(toastEl);
  dialog.replaceChildren();
  const cb = modalOnClose;
  modalOnClose = null;
  cb?.();
  if (modalReturn?.isConnected) modalReturn.focus();
  modalReturn = null;
});
dialog.addEventListener('click', (e) => {
  if (e.target === dialog) closeModal(); // backdrop click
});
export function footer(cancelText, submitText, { danger = false, cancel = true } = {}) {
  return [
    cancel ? btn(cancelText, () => closeModal(), 'secondary') : null,
    h('button', { type: 'submit', class: danger ? 'danger' : '' }, submitText),
  ];
}
export function confirmModal({ title, text, action, danger = true, work }) {
  openModal({
    title,
    body: h('p', { class: 'modal-text' }, text),
    footer: footer('Cancel', action, { danger }),
    size: 'sm',
    onSubmit: async () => {
      await work();
      modalBusy = false;
      closeModal();
    },
  });
}
export function field(labelText, input, hint) {
  const id = 'f' + Math.random().toString(36).slice(2, 9);
  input.id = id;
  const wrap = h('div', { class: 'field' }, h('label', { for: id }, labelText), input);
  if (hint) {
    const hintEl = hint instanceof Node ? hint : h('small', { class: 'hint' }, hint);
    hintEl.id = id + '-hint';
    input.setAttribute('aria-describedby', hintEl.id);
    wrap.append(hintEl);
  }
  return wrap;
}
export function input(name, props = {}) {
  return h('input', { name, type: 'text', autocomplete: 'off', ...props });
}
export function selectEl(name, options, value, props = {}) {
  const node = h('select', { name, ...props });
  for (const [k, v] of Object.entries(options)) node.add(new Option(v, k));
  node.value = value;
  return node;
}
export function slugInput(value = '', required = false) {
  return input('slug', { maxlength: 63, pattern: SLUG_PATTERN, placeholder: 'auto', spellcheck: 'false', class: 'mono', value, required });
}
export function slugField(prefix, slug, hint) {
  slug.id = 'slug-input';
  slug.setAttribute('aria-describedby', 'slug-hint');
  return h('div', { class: 'field' }, h('label', { for: 'slug-input' }, 'URL'),
    h('div', { class: 'affix' }, h('span', { class: 'affix-pre', 'aria-hidden': 'true' }, prefix), slug),
    h('small', { class: 'hint', id: 'slug-hint' }, hint));
}
export function slugPair(nameLabel, namePlaceholder, slugPrefix, initialName = '') {
  const name = input('name', { required: true, maxlength: 80, placeholder: namePlaceholder, value: initialName, autofocus: true });
  const slug = slugInput();
  let touched = false;
  name.oninput = () => {
    if (!touched) slug.value = slugify(name.value);
  };
  slug.oninput = () => (touched = slug.value !== '');
  return { nameField: field(nameLabel, name), slugField: slugField(slugPrefix, slug, 'Lowercase letters, numbers and dashes.') };
}
export function showSignin() {
  if (location.pathname.startsWith('/invite/')) return;
  if (dialog.open) {
    modalBusy = false;
    dialog.close();
  }
  showOnly('signin');
  document.title = 'Sign in · Shared Context';
}
