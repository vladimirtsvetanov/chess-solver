#!/usr/bin/env node
// Builds one static page per language from src/page.html and i18n/<lang>.json:
//   index.html (English, also x-default) and <lang>/index.html for the rest,
// plus sitemap.xml and robots.txt. Run it after changing the page or a dictionary:
//   node tools/build.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SITE = 'https://vladimirtsvetanov.github.io/chess-solver/';

// code, native name, Open Graph locale; English is the root page
export const LANGS = [
  ['en', 'English', 'en_US'],
  ['bg', 'Български', 'bg_BG'],
  ['de', 'Deutsch', 'de_DE'],
  ['es', 'Español', 'es_ES'],
  ['fr', 'Français', 'fr_FR'],
  ['it', 'Italiano', 'it_IT'],
  ['pt', 'Português', 'pt_BR'],
  ['ru', 'Русский', 'ru_RU'],
  ['tr', 'Türkçe', 'tr_TR'],
  ['hi', 'हिन्दी', 'hi_IN'],
  ['zh', '中文', 'zh_CN'],
];
const dir = (code) => (code === 'en' ? '' : `${code}/`);
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = (s) => esc(s).replace(/"/g, '&quot;');

const template = fs.readFileSync(path.join(ROOT, 'src/page.html'), 'utf8');
const en = JSON.parse(fs.readFileSync(path.join(ROOT, 'i18n/en.json'), 'utf8'));
let problems = 0;

function render(code, ogLocale) {
  const dict = code === 'en' ? en : JSON.parse(fs.readFileSync(path.join(ROOT, `i18n/${code}.json`), 'utf8'));
  const plural = (k) => /\.(zero|one|two|few|many)$/.test(k);   // languages use different plural forms
  const missing = Object.keys(en).filter((k) => !(k in dict) && !plural(k));
  if (missing.length) { problems++; console.warn(`${code}: ${missing.length} missing, e.g. ${missing.slice(0, 5).join(', ')}`); }
  const tr = (k) => {
    if (!(k in en)) { problems++; console.warn(`unknown key ${k}`); }
    return dict[k] ?? en[k] ?? k;
  };
  let html = template;

  // text of leaf elements
  html = html.replace(/(<(\w+)\b[^>]*\sdata-i18n="([^"]+)"[^>]*>)([^<]*)(<\/\2>)/g,
    (_, open, tag, key, _old, close) => open + esc(tr(key)) + close);
  // attributes
  for (const [marker, attr] of [['aria', 'aria-label'], ['title', 'title'], ['content', 'content']]) {
    html = html.replace(new RegExp(`<[^>]*\\sdata-i18n-${marker}="[^"]+"[^>]*>`, 'g'), (tag) => {
      const key = tag.match(new RegExp(`data-i18n-${marker}="([^"]+)"`))[1];
      const value = escAttr(tr(key));
      return new RegExp(`\\s${attr}="[^"]*"`).test(tag)
        ? tag.replace(new RegExp(`(\\s${attr}=")[^"]*"`), `$1${value}"`)
        : tag.replace(/\s*\/?>$/, ` ${attr}="${value}">`);
    });
  }

  const url = SITE + dir(code);
  const alternates = LANGS.map(([c]) => `<link rel="alternate" hreflang="${c}" href="${SITE + dir(c)}">`).join('\n  ');
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'WebApplication',
    name: 'Chess Move Scanner',
    url,
    inLanguage: code,
    applicationCategory: 'GameApplication',
    operatingSystem: 'Any (web browser)',
    description: tr('p.description'),
    offers: [
      { '@type': 'Offer', price: '0', priceCurrency: 'EUR', name: tr('p.planFreeName') },
      { '@type': 'Offer', price: '2.49', priceCurrency: 'EUR', name: tr('p.planMonthName') },
      { '@type': 'Offer', price: '12.99', priceCurrency: 'EUR', name: tr('p.planYearName') },
    ],
  };
  const faq = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: [1, 2, 3, 4, 5, 6].map((i) => ({
      '@type': 'Question', name: tr(`p.q${i}`), acceptedAnswer: { '@type': 'Answer', text: tr(`p.q${i}a`) },
    })),
  };
  const seo = [
    `<link rel="canonical" href="${url}">`,
    alternates,
    `<link rel="alternate" hreflang="x-default" href="${SITE}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="Chess Move Scanner">`,
    `<meta property="og:title" content="${escAttr(tr('p.title'))}">`,
    `<meta property="og:description" content="${escAttr(tr('p.description'))}">`,
    `<meta property="og:url" content="${url}">`,
    `<meta property="og:locale" content="${ogLocale}">`,
    `<meta property="og:image" content="${SITE}assets/og.png">`,
    `<meta name="twitter:card" content="summary_large_image">`,
    `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>`,
    `<script type="application/ld+json">${JSON.stringify(faq).replace(/</g, '\\u003c')}</script>`,
  ].join('\n  ');

  const options = LANGS.map(([c, name]) => `<option value="${c}"${c === code ? ' selected' : ''}>${c.toUpperCase()} · ${esc(name)}</option>`).join('');
  const links = LANGS.map(([c, name]) => `<a href="${dir(c) || './'}" hreflang="${c}" lang="${c}" data-lang="${c}"${c === code ? ' aria-current="page"' : ''}>${esc(name)}</a>`).join('\n        ');
  // strings the scripts need at run time
  const runtimeKeys = new Set([...Object.keys(en), ...Object.keys(dict)].filter((k) => k.startsWith('a.') || ['p.yourMove', 'p.adjust'].includes(k)));
  if (code !== 'en') for (const k of runtimeKeys) if (plural(k) && !(k in dict)) runtimeKeys.delete(k);   // keep only this language's forms
  const runtime = Object.fromEntries([...runtimeKeys].map((k) => [k, dict[k] ?? en[k]]));
  const redirect = code !== 'en' ? '' : `<script>
    // first visit: open the page in the browser's language
    (function () {
      var have = ${JSON.stringify(LANGS.map(([c]) => c))};
      var saved = null; try { saved = localStorage.getItem('cms.lang'); } catch (e) {}
      var want = saved;
      if (!want) { var l = (navigator.languages || [navigator.language || 'en']); for (var i = 0; i < l.length && !want; i++) { var c = String(l[i]).slice(0, 2).toLowerCase(); if (have.indexOf(c) >= 0) want = c; } }
      if (want && want !== 'en' && have.indexOf(want) >= 0 && !/[?&]lang=en/.test(location.search)) location.replace(want + '/' + location.search + location.hash);
    })();
  </script>`;

  html = html
    .replace('<html lang="en">', `<html lang="${code}">`)
    .replace('<!--@base-->', code === 'en' ? '' : '<base href="../">')
    .replace('<!--@seo-->', seo)
    .replace('<!--@langredirect-->', redirect)
    .replace('<!--@langoptions-->', options)
    .replace('<!--@langcode-->', code.toUpperCase())
    .replace('<!--@langlinks-->', links)
    .replace('<!--@i18n-->', `<script id="i18n" type="application/json">${JSON.stringify(runtime).replace(/</g, '\\u003c')}</script>`);
  const out = path.join(ROOT, dir(code), 'index.html');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, html.replace(/\n\s*\n(\s*<\/head>)/, '\n$1'));
}

const only = process.argv.includes('--available');
for (const [code, , og] of LANGS) {
  if (only && !fs.existsSync(path.join(ROOT, `i18n/${code}.json`))) continue;
  render(code, og);
}

const today = new Date().toISOString().slice(0, 10);
const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
${LANGS.map(([c]) => `  <url>
    <loc>${SITE + dir(c)}</loc>
    <lastmod>${today}</lastmod>
${LANGS.map(([a]) => `    <xhtml:link rel="alternate" hreflang="${a}" href="${SITE + dir(a)}"/>`).join('\n')}
  </url>`).join('\n')}
</urlset>
`;
fs.writeFileSync(path.join(ROOT, 'sitemap.xml'), sitemap);
fs.writeFileSync(path.join(ROOT, 'robots.txt'), `User-agent: *\nAllow: /\n\nSitemap: ${SITE}sitemap.xml\n`);
console.log(`built ${LANGS.length} pages${problems ? `, ${problems} problem(s)` : ''}`);
if (problems) process.exitCode = 1;
