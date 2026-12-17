// Sign-in with Google (Supabase Auth over plain fetch, no SDK), the free game
// and the subscription check. Everything is off until CONFIG.auth / .paywall.

import { CONFIG } from './config.js';
import { t, LANG } from './i18n.js';

const KEY = 'cms.session';
const PASS = 'cms.pass';          // the game in progress may keep going for a while
const PASS_MS = 3 * 3600 * 1000;
const $ = (id) => document.getElementById(id);
const listeners = new Set();
let session = load();
let ent = null;                    // last entitlement() answer

function load() { try { return JSON.parse(localStorage.getItem(KEY)) || null; } catch { return null; } }
function save(s) {
  session = s;
  ent = null;
  if (s) localStorage.setItem(KEY, JSON.stringify(s)); else localStorage.removeItem(KEY);
  listeners.forEach((fn) => fn(s));
}

export const enabled = () => CONFIG.auth;
export const user = () => session?.user || null;
export const onChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };

async function api(path, { method = 'GET', body, token } = {}) {
  const res = await fetch(CONFIG.supabaseUrl + path, {
    method,
    headers: {
      apikey: CONFIG.supabaseKey,
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(data?.msg || data?.message || data?.error_description || `HTTP ${res.status}`), { status: res.status });
  return data;
}

function fromTokens(tok) {
  return {
    access_token: tok.access_token,
    refresh_token: tok.refresh_token,
    expires_at: tok.expires_at ? +tok.expires_at : Math.floor(Date.now() / 1000) + (+tok.expires_in || 3600),
    user: tok.user ? { id: tok.user.id, email: tok.user.email } : session?.user || null,
  };
}

/** Pick up the tokens Supabase puts in the URL after the Google sign-in. */
async function fromRedirect() {
  if (!location.hash.includes('access_token=') && !location.hash.includes('error=')) return;
  const p = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, '', location.pathname + location.search);
  if (p.get('error')) { console.warn('[auth]', p.get('error_description') || p.get('error')); return; }
  const s = fromTokens(Object.fromEntries(p));
  try {
    const u = await api('/auth/v1/user', { token: s.access_token });
    s.user = { id: u.id, email: u.email };
    save(s);
  } catch (e) { console.warn('[auth]', e); }
}

async function token() {
  if (!session) return null;
  if (session.expires_at - 60 > Date.now() / 1000) return session.access_token;
  try {
    save(fromTokens(await api('/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: { refresh_token: session.refresh_token } })));
    return session.access_token;
  } catch (e) {
    if (e.status === 400 || e.status === 401) save(null);   // signed out elsewhere or expired
    throw e;
  }
}

const backUrl = () => location.origin + location.pathname;

export function signInGoogle() {
  location.href = `${CONFIG.supabaseUrl}/auth/v1/authorize?provider=google&redirect_to=${encodeURIComponent(backUrl())}`;
}

/** Email a one-time sign-in link that comes back to this page. */
export async function sendLink(email) {
  await api(`/auth/v1/otp?redirect_to=${encodeURIComponent(backUrl())}`, { method: 'POST', body: { email, create_user: true } });
}

export function signIn(text) {
  const dlg = $('signin-dialog');
  $('signin-text').textContent = text || t('a.signInText');
  $('signin-msg').textContent = '';
  $('signin-google').hidden = !CONFIG.google;
  if (!dlg.open) dlg.showModal();
  $('signin-email').focus();
}

export async function signOut() {
  const tok = session?.access_token;
  save(null);
  localStorage.removeItem(PASS);
  if (tok) api('/auth/v1/logout', { method: 'POST', token: tok }).catch(() => {});
}

async function rpc(name) {
  return api(`/rest/v1/rpc/${name}`, { method: 'POST', body: {}, token: await token() });
}

export async function entitlement({ fresh = false } = {}) {
  if (!session) return { signed_in: false };
  if (!ent || fresh) ent = await rpc('entitlement');
  return ent;
}

/* ---------------- the gate before a camera or photo game ---------------- */

function passValid() {
  try {
    const p = JSON.parse(localStorage.getItem(PASS));
    return p && p.uid === session?.user?.id && p.until > Date.now();
  } catch { return false; }
}

/**
 * Resolves true when a game may go on. Without an account or with the free
 * game used, shows the matching dialog and resolves false.
 */
export async function allowGame() {
  if (CONFIG.private) return allowPrivate();
  if (!CONFIG.paywall) return true;
  if (!session) { showGate('sign_in'); return false; }
  if (passValid()) return true;
  try {
    const e = await entitlement();
    if (e.paid) return true;
    const r = await rpc('start_game');
    ent = null;
    if (r.allowed) {
      localStorage.setItem(PASS, JSON.stringify({ uid: session.user.id, until: Date.now() + PASS_MS }));
      if (r.free) notify(t('a.freeStarted'));
      return true;
    }
    showGate(r.reason || 'subscribe');
  } catch (e) {
    console.error(e);
    notify(t('a.gateErr'));
  }
  return false;
}

/** Private preview: only admin accounts may use the app. */
async function allowPrivate() {
  if (!session) { signIn(t('a.privateText')); return false; }
  try {
    const e = await entitlement();
    if (e.admin) return true;
    notify(t('a.noAccess'));
  } catch (e) {
    console.error(e);
    notify(t('a.gateErr'));
  }
  return false;
}

/** The demo is free, except in the private preview. */
export const allowDemo = () => (CONFIG.private ? allowPrivate() : true);

/* ---------------- UI ---------------- */
let notify = () => {};

function checkoutUrl(plan) {
  return `checkout.html?plan=${plan}&lang=${LANG}`;
}

function showGate(reason) {
  const dlg = $('gate-dialog');
  const signIn = reason === 'sign_in';
  $('gate-title').textContent = t(signIn ? 'a.gateSignTitle' : 'a.gateSubTitle');
  $('gate-text').textContent = t(signIn ? 'a.gateSignText' : 'a.gateSubText');
  $('gate-signin').hidden = !signIn;
  $('gate-plans').hidden = signIn;
  dlg.showModal();
}

function fmtDate(iso) {
  try { return new Date(iso).toLocaleDateString(LANG, { year: 'numeric', month: 'long', day: 'numeric' }); } catch { return iso; }
}

async function showAccount() {
  const dlg = $('account-dialog');
  $('acc-email').textContent = session?.user?.email || '';
  $('acc-plan').textContent = '…';
  $('acc-renew').textContent = '';
  $('acc-plans').hidden = true;
  dlg.showModal();
  try {
    const e = await entitlement({ fresh: true });
    if (e.admin) {
      $('acc-plan').textContent = t('a.planAdmin');
    } else if (e.paid) {
      $('acc-plan').textContent = t(e.plan === 'yearly' ? 'a.planYearly' : 'a.planMonthly');
      if (e.period_end) $('acc-renew').textContent = t(e.status === 'canceled' ? 'a.endsOn' : 'a.renews', { date: fmtDate(e.period_end) });
    } else {
      $('acc-plan').textContent = t('a.planFree', { n: e.free_left ?? 0 });
      $('acc-plans').hidden = !CONFIG.paywall;
    }
  } catch { $('acc-plan').textContent = t('a.gateErr'); }
}

function renderButton() {
  const b = $('btn-account');
  if (!b) return;
  b.hidden = !CONFIG.auth;
  b.querySelector('span').textContent = session ? t('a.account') : t('a.signIn');
  b.title = session?.user?.email || '';
}

export async function initAccountUI({ toast }) {
  notify = toast;
  const before = session;
  await fromRedirect();
  if (session && session !== before) notify(t('a.signedIn'));
  renderButton();
  onChange(renderButton);
  $('btn-account')?.addEventListener('click', () => (session ? showAccount() : signIn()));
  $('gate-signin')?.addEventListener('click', () => { $('gate-dialog').close(); signIn(); });
  $('signin-google')?.addEventListener('click', signInGoogle);
  $('signin-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = $('signin-email').value.trim();
    const msg = $('signin-msg');
    if (!email) return;
    $('signin-send').disabled = true;
    msg.className = '';
    try {
      await sendLink(email);
      msg.textContent = t('a.linkSent', { email });
    } catch (err) {
      console.warn('[auth]', err);
      msg.className = 'err';
      msg.textContent = t('a.linkFail');
    } finally { $('signin-send').disabled = false; }
  });
  $('acc-signout')?.addEventListener('click', () => { signOut(); $('account-dialog').close(); notify(t('a.signedOut')); });
  for (const a of document.querySelectorAll('[data-plan]')) {
    a.addEventListener('click', (e) => {
      if (!CONFIG.paywall || !CONFIG.paddle.token) { e.preventDefault(); notify(t('a.soon')); return; }
      if (!session) { e.preventDefault(); signIn(); return; }
      a.href = checkoutUrl(a.dataset.plan);
    });
  }
  if (new URLSearchParams(location.search).get('checkout') === 'done') {
    history.replaceState(null, '', location.pathname);
    ent = null;
    notify(t('a.thanks'));
  }
}
