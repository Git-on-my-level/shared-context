// "Continue with email": asks for an address and has the hub send a one-time sign-in link to it.
import { $, btn, h, icon } from './dom.js';

// Same shape the server accepts: an invite, or an OAuth request waiting for a signed-in person.
export function signinReturn(search = location.search) {
  const next = new URLSearchParams(search).get('next') || '/';
  return next.startsWith('/oauth/authorize?') ? next : '/';
}

// "Switch account" on the consent page: show the sign-in page even though someone is signed in.
export const switchingAccount = (search = location.search) => new URLSearchParams(search).get('switch') === '1';

export function emailSignin({ returnTo = '/', onSent, autofocus = false } = {}) {
  const root = h('div', { class: 'email-signin' });
  const draw = () => {
    const address = h('input', { type: 'email', name: 'email', required: true, maxlength: 254, autocomplete: 'email', inputmode: 'email', placeholder: 'name@example.com', 'aria-label': 'Email address' });
    const error = h('div', { class: 'form-error', role: 'alert', hidden: true });
    const submit = h('button', { type: 'submit', class: 'secondary lg' }, icon('mail'), 'Continue with email');
    const show = (message) => {
      error.replaceChildren(icon('alert'), h('span', null, message));
      error.hidden = false;
    };
    const form = h('form', { novalidate: true }, address, error, submit);
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (submit.disabled) return;
      const email = address.value.trim();
      if (!email || !address.checkValidity()) {
        show('Enter your email address.');
        address.focus();
        return;
      }
      error.hidden = true;
      submit.disabled = true;
      submit.setAttribute('aria-busy', 'true');
      try {
        const r = await fetch('/auth/magic/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, return_to: returnTo }),
          credentials: 'same-origin',
        });
        if (!r.ok) {
          return show(r.status === 503 ? 'Email sign-in isn’t available right now. Continue with Google instead.'
            : r.status === 429 ? 'Too many links requested. Try again in 15 minutes.'
            : r.status === 400 ? 'Check the email address and try again.' : 'Could not send the link. Try again in a moment.');
        }
        onSent?.();
        sent(email);
      } catch {
        show('Network error. Check your connection.');
      } finally {
        submit.disabled = false;
        submit.removeAttribute('aria-busy');
      }
    };
    root.replaceChildren(form);
    return address;
  };
  const sent = (email) => {
    const title = h('strong', { tabindex: '-1' }, 'Check your email');
    root.replaceChildren(h('div', { class: 'email-sent', role: 'status' },
      title,
      h('p', null, 'We sent a sign-in link to ', h('span', { class: 'email-address' }, email), '. It works once, for 15 minutes.'),
      btn('Use a different email', () => draw().focus(), 'link')));
    title.focus();
  };
  const address = draw();
  if (autofocus) setTimeout(() => address.focus());
  return root;
}

// Fill in the sign-in page. Both ways in return to whatever sent the visitor here.
export function setupSignin() {
  const returnTo = signinReturn();
  if (returnTo !== '/') $('#signin-google').setAttribute('href', '/auth/google?next=' + encodeURIComponent(returnTo));
  $('#signin-email').replaceChildren(emailSignin({ returnTo }));
}
