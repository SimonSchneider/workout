// Signing in with a passkey, and the account page. These are pages of the
// server's own, next to the app: they need a connection, and the app doesn't.
import { h } from '/src/dom.js';

const page = document.getElementById('page');
const supported = 'PublicKeyCredential' in window;

// ---- talking to the server ---------------------------------------------

async function call(method, path, body) {
  let res;
  try {
    res = await fetch(`/auth/${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body && JSON.stringify(body),
    });
  } catch {
    throw new Error('Can’t reach the server. Check your connection.');
  }
  const out = await res.json().catch(() => null);
  if (!res.ok || !out) throw Object.assign(new Error(out?.error ?? 'Something went wrong. Try again.'), { status: res.status });
  return out;
}

const encode = (data) =>
  btoa(String.fromCharCode(...new Uint8Array(data)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
const decode = (text) => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));

/** Creates a passkey. `by` says what gives them the right to: { signUp, name }, { link, name } or nothing. */
async function createPasskey(by) {
  const { challenge, site, user, known } = await call('POST', 'passkeys/challenge', by);
  const made = await navigator.credentials.create({
    publicKey: {
      challenge: decode(challenge),
      rp: { id: site, name: 'Workout' },
      user: { id: new TextEncoder().encode(user.id), name: user.name || 'Workout', displayName: user.name || 'Workout' },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 }, // ES256
        { type: 'public-key', alg: -257 }, // RS256, for Windows
      ],
      excludeCredentials: known.map((id) => ({ type: 'public-key', id: decode(id) })),
      // The passkey is all it takes to sign in: it knows the user, and the
      // device makes sure that it is them.
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
      attestation: 'none',
    },
  });
  await call('POST', 'passkeys', {
    id: made.id,
    clientData: encode(made.response.clientDataJSON),
    authenticatorData: encode(made.response.getAuthenticatorData()),
    publicKey: encode(made.response.getPublicKey()),
    name: navigator.userAgent.match(/iPhone|iPad|Android|CrOS|Macintosh|Windows|Linux/)?.[0].replace('Macintosh', 'Mac') ?? '',
  });
}

async function signIn() {
  const { challenge, site } = await call('POST', 'signin/challenge', {});
  const used = await navigator.credentials.get({
    publicKey: { challenge: decode(challenge), rpId: site, userVerification: 'required' },
  });
  await call('POST', 'signin', {
    id: used.id,
    clientData: encode(used.response.clientDataJSON),
    authenticatorData: encode(used.response.authenticatorData),
    signature: encode(used.response.signature),
    user: used.response.userHandle ? encode(used.response.userHandle) : '',
  });
}

function explain(err) {
  if (!(err instanceof DOMException)) return err.message;
  if (err.name === 'NotAllowedError') return 'That was cancelled, or took too long. Try again.';
  if (err.name === 'InvalidStateError') return 'This device already has a passkey for your account.';
  if (err.name === 'NotSupportedError' || err.name === 'ConstraintError')
    return 'This device can’t make passkeys. Set up a screen lock first, or use your phone.';
  return 'This browser couldn’t use a passkey. Try another one.';
}

// ---- pieces ------------------------------------------------------------

const show = (title, ...content) => {
  page.replaceChildren();
  page.append(h('h1', {}, title), ...content.flat(Infinity).filter(Boolean));
};
const toApp = () => location.replace('/');
const back = () => h('a', { class: 'link', href: '/' }, 'Back to the app');
const provider = () => h('a', { class: 'btn', href: '/auth/provider' }, 'Sign in another way');

/** Disables the button while `run` works, and shows below it why it failed. */
async function attempt(button, run) {
  button.disabled = true;
  if (button.nextElementSibling?.matches('.error')) button.nextElementSibling.remove();
  try {
    await run();
  } catch (err) {
    // Such as after removing the passkey that this device signed in with.
    if (err.status === 401) return location.replace('/auth/login');
    button.after(h('p', { class: 'error', role: 'alert' }, explain(err)));
  } finally {
    button.disabled = false;
  }
}

const action = (label, kind, run) => h('button', { class: `btn ${kind}`, onclick: (e) => attempt(e.currentTarget, run) }, label);

/** Asks for a name, and creates an account. `by` is { signUp: true } or { link }. */
function newAccount(by) {
  const name = h('input', { required: true, maxlength: 100, autocomplete: 'name' });
  const button = h('button', { class: 'btn primary' }, 'Create account');
  const submit = (e) => {
    e.preventDefault();
    attempt(button, async () => {
      await createPasskey({ ...by, name: name.value });
      toApp();
    });
  };
  return h(
    'form',
    { onsubmit: submit },
    h('label', {}, 'Your name', name),
    button,
    h('p', {}, 'There’s no password. You sign in with your face, finger or screen lock.'),
  );
}

// ---- pages -------------------------------------------------------------

async function signInPage() {
  const options = await call('GET', 'options');
  if (!supported) {
    show('Sign in', h('p', {}, 'This browser can’t use passkeys. Try another one, or update this one.'), options.provider && provider(), back());
  } else {
    const go = async () => {
      await signIn();
      toApp();
    };
    show(
      'Sign in',
      h('p', {}, 'Your workouts then stay in step between your devices.'),
      action('Sign in with a passkey', 'primary', go),
      options.provider && provider(),
      options.signUp
        ? [h('h2', {}, 'New here?'), newAccount({ signUp: true })]
        : !options.provider && h('p', {}, 'New here? Ask whoever runs this for an invitation.'),
      back(),
    );
  }
}

async function linkPage() {
  const link = location.hash.slice(1);
  const { invitation, name } = await call('POST', 'links/check', { link });
  if (!supported) return show('Workout', h('p', {}, 'This browser can’t use passkeys. Open the link in another one.'));
  if (invitation) return show('Workout', h('p', {}, 'You’re invited to keep your workouts here.'), newAccount({ link }), back());
  const add = async () => {
    await createPasskey({ link });
    toApp();
  };
  show(
    'Sign in',
    h('p', {}, `Sign in to ${name || 'your'}${name ? '’s' : ''} account on this device. It gets a passkey, so next time your face, finger or screen lock is enough.`),
    action('Add passkey', 'primary', add),
    back(),
  );
}

async function accountPage() {
  const account = await call('GET', 'account.json');
  const date = (seconds) => new Date(seconds * 1000).toLocaleDateString();
  const signOut = async () => {
    await fetch('/auth/logout', { method: 'POST' }).catch(() => {
      throw new Error('Signing out needs a connection.');
    });
    toApp();
  };
  const linkSpot = h('div', {});
  const makeLink = (invite) => async () => {
    const { link } = await call('POST', 'links', { invite });
    const field = h('input', { readonly: true, value: link, 'aria-label': 'Link', onfocus: (e) => e.target.select() });
    const share = async () => {
      if (navigator.share) await navigator.share({ url: link }).catch(() => {});
      else {
        await navigator.clipboard.writeText(link);
        button.textContent = 'Copied';
      }
    };
    const button = action(navigator.share ? 'Share link' : 'Copy link', '', share);
    linkSpot.replaceChildren(
      h('div', { class: 'card link-card' }, h('p', {}, invite
        ? 'Send this to one person. It creates an account of their own, works once, and lasts a week.'
        : 'Open this on your other device within 10 minutes. It works once. Whoever opens it gets into your account, so don’t send it to anyone else.'),
      field, button),
    );
  };
  const remove = (p) => async () => {
    if (!confirm(`Remove the passkey “${p.name}”? Every device that signed in with it is signed out, which may include this one.`)) return;
    await call('DELETE', `passkeys/${encodeURIComponent(p.id)}`);
    await accountPage();
  };
  const tokenSpot = h('div', {});
  const removeToken = (t) => async () => {
    if (!confirm('Remove this backup token? Whatever uses it can’t download your workouts anymore. Backups it already made stay.')) return;
    await call('DELETE', `backup-tokens/${encodeURIComponent(t.id)}`);
    await accountPage();
  };
  const makeToken = async () => {
    const { token, address } = await call('POST', 'backup-tokens');
    const field = (label, value) =>
      h('label', {}, label, h('input', { readonly: true, value, onfocus: (e) => e.target.select() }));
    const copy = action('Copy token', '', async () => {
      await navigator.clipboard.writeText(token);
      copy.textContent = 'Copied';
    });
    make.remove();
    tokenSpot.replaceChildren(
      h('div', { class: 'card link-card' },
        h('p', {}, 'Copy the token now, as it’s only shown once. Whoever has it can download your workouts, but not change anything.'),
        field('Token', token), copy, field('Address', address)),
    );
  };
  const make = action('Create a backup token', '', makeToken);
  const add = async () => {
    await createPasskey({});
    await accountPage();
  };
  show(
    account.name || 'Account',
    account.canUsePasskeys && [
      h('h2', {}, 'Passkeys'),
      h('p', {}, 'Apple, Google and password managers usually copy a passkey to your other devices.'),
      account.passkeys.map((p) =>
        h('div', { class: 'card' },
          h('div', { class: 'row' },
            h('span', {}, p.name, h('small', {}, `Added ${date(p.createdAt)}, last used ${date(p.usedAt)}`)),
            h('button', { class: 'link', 'aria-label': `Remove ${p.name}`, onclick: (e) => attempt(e.currentTarget, remove(p)) }, 'Remove'),
          ),
        ),
      ),
      supported && action('Add a passkey on this device', '', add),
      action('Sign in on another device', '', makeLink(false)),
      account.canInvite && action('Invite someone', '', makeLink(true)),
      linkSpot,
    ],
    h('h2', {}, 'Automatic backups'),
    h('p', {}, 'With a backup token, a program such as your home server can download all your workouts. “Import backup” in the app reads the file.'),
    account.backupTokens.map((t) =>
      h('div', { class: 'card' },
        h('div', { class: 'row' },
          h('span', {}, 'Backup token', h('small', {}, `Added ${date(t.createdAt)}, ${t.usedAt ? `last used ${date(t.usedAt)}` : 'never used'}`)),
          h('button', { class: 'link', 'aria-label': `Remove the backup token from ${date(t.createdAt)}`, onclick: (e) => attempt(e.currentTarget, removeToken(t)) }, 'Remove'),
        ),
      ),
    ),
    make,
    tokenSpot,
    action('Sign out', 'ghost', signOut),
    back(),
  );
}

const pages = { '/auth/login': signInPage, '/auth/link': linkPage, '/auth/account': accountPage };
pages[location.pathname]().catch((err) => {
  if (err.status === 401) location.replace('/auth/login');
  else show('Workout', h('p', { class: 'error', role: 'alert' }, explain(err)), back());
});
