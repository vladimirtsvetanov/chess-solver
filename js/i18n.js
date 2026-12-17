// Strings for the current language. Each page carries its own dictionary in a
// <script id="i18n" type="application/json"> tag (written by tools/build.mjs),
// so nothing has to be fetched before the app starts.

const doc = typeof document !== 'undefined' ? document : null;
const data = (() => {
  try { return JSON.parse(doc?.getElementById('i18n')?.textContent || '{}'); } catch { return {}; }
})();

export const LANG = doc?.documentElement.lang || 'en';
const rules = new Intl.PluralRules(LANG);

/** t('a.seen', { moves }) → the string with {placeholders} filled in. */
export function t(key, vars) {
  let s = data[key] ?? key;
  if (vars) s = s.replace(/\{(\w+)\}/g, (_, k) => (vars[k] ?? ''));
  return s;
}

/** Plural form: looks up key.one / key.few / key.many / key.other. */
export function tn(key, n, vars = {}) {
  const form = rules.select(n);
  const k = data[`${key}.${form}`] !== undefined ? `${key}.${form}` : `${key}.other`;
  return t(k, { n, ...vars });
}

/** The decimal separator of the current language (',' in most of Europe). */
export const DECIMAL = (1.5).toLocaleString(LANG).replace(/\d/g, '') || '.';
