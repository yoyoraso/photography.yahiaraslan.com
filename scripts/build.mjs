// Builds the static site into dist/.
//
// - Copies site/ to dist/.
// - Turns each master photo in images/ into AVIF + JPEG at several widths.
// - Renders site/*.html and one page per entry in series.json.
// - Expands every <img data-photo="name" ...> into a <picture>
//   with srcset/sizes and the real width/height of the master.
// - Writes the 1200x630 share image, sitemap.xml and the legacy -lg/-md JPEGs
//   that old links and social previews still point to.
//
// Usage: node scripts/build.mjs        (CONTACT_EMAIL and SITE_URL may be set)

import { mkdir, readdir, readFile, writeFile, copyFile, stat } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'site');
const IMAGES = path.join(ROOT, 'images');
const DIST = path.join(ROOT, 'dist');
const IMG_OUT = path.join(DIST, 'img');

const SITE_URL = (process.env.SITE_URL || 'https://photography.yahiaraslan.com').replace(/\/$/, '');
const CONTACT_EMAIL = process.env.CONTACT_EMAIL || 'support@yahiaraslan.com';
const OG_PHOTO = 'dsc08812';

const WIDTHS = [480, 960, 1600, 2400];
const AVIF = { quality: 55, effort: 4 };
const JPEG = { quality: 78, mozjpeg: true, progressive: true };
// Written into every resized JPEG, so search engines and anyone who saves a photo
// see who took it. Nothing else from the camera (and no location) is kept.
const CREDIT = { IFD0: { Artist: 'Yahia Raslan', Copyright: `© Yahia Raslan. All rights reserved. ${'https://photography.yahiaraslan.com'}` } };

async function newer(out, src) {
  if (!existsSync(out)) return false;
  return (await stat(out)).mtimeMs >= (await stat(src)).mtimeMs;
}

async function buildPhoto(name) {
  const src = path.join(IMAGES, `${name}.jpg`);
  const meta = await sharp(src).metadata();
  const long = Math.max(meta.width, meta.height);
  const widths = WIDTHS.filter((w) => w <= meta.width);
  if (!widths.includes(meta.width) && meta.width < WIDTHS.at(-1)) widths.push(meta.width);

  for (const w of widths) {
    for (const [ext, opts] of [['avif', AVIF], ['jpg', JPEG]]) {
      const out = path.join(IMG_OUT, `${name}-${w}.${ext}`);
      if (await newer(out, src)) continue;
      const img = sharp(src).rotate().resize({ width: w, withoutEnlargement: true });
      await (ext === 'avif' ? img.avif(opts) : img.jpeg(opts).withExif(CREDIT)).toFile(out);
    }
  }

  // Legacy names: old pages, Instagram links and cached previews use these.
  const lg = path.join(IMG_OUT, `${name}-lg.jpg`);
  if (!(await newer(lg, src))) await copyFile(src, lg);
  const md = path.join(IMG_OUT, `${name}-md.jpg`);
  if (!(await newer(md, src))) {
    const box = long === meta.width ? { width: 1200 } : { height: 1200 };
    await sharp(src).rotate().resize({ ...box, withoutEnlargement: true }).jpeg(JPEG).withExif(CREDIT).toFile(md);
  }

  return { name, width: meta.width, height: meta.height, widths };
}

function attr(tag, name) {
  const m = tag.match(new RegExp(`\\s${name}="([^"]*)"`));
  return m ? m[1] : null;
}

function pictureFor(tag, photo) {
  const sizes = attr(tag, 'sizes') || '100vw';
  const fallbackW = photo.widths.find((w) => w >= 960) || photo.widths.at(-1);
  const srcset = (ext) => photo.widths.map((w) => `/img/${photo.name}-${w}.${ext} ${w}w`).join(', ');
  // Keep every attribute except the build-only ones, then add the real size.
  const rest = tag
    .replace(/^<img/, '')
    .replace(/\/?>$/, '')
    .replace(/\s(data-photo|sizes|src|srcset|width|height)="[^"]*"/g, '')
    .trim();
  return (
    `<picture><source type="image/avif" srcset="${srcset('avif')}" sizes="${sizes}">` +
    `<img src="/img/${photo.name}-${fallbackW}.jpg" srcset="${srcset('jpg')}" sizes="${sizes}" ` +
    `width="${photo.width}" height="${photo.height}" ${rest}></picture>`
  );
}

// All files under dir, as forward-slash paths relative to it.
async function walk(dir, base = dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(full, base)));
    else out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

// ---- Languages ----------------------------------------------------------------
// English pages live at the root; Dutch and Arabic ones under /nl/ and /ar/ with
// the same path, except that the Dutch events page is /nl/evenementen/. Every
// page links to its other versions (hreflang) and the nav offers a switch.
let OUTPUTS = new Set();
const urlOf = (rel) => `/${rel.replace(/index\.html$/, '')}`;
const langOf = (rel) => (rel.startsWith('ar/') ? 'ar' : rel.startsWith('nl/') ? 'nl' : 'en');
const NL_EVENTS = 'nl/evenementen/index.html';

function alternates(rel) {
  if (rel.startsWith('404')) return null;
  const en = rel === NL_EVENTS ? 'events/index.html' : rel.replace(/^(ar|nl)\//, '');
  const alt = { en, nl: en === 'events/index.html' ? NL_EVENTS : `nl/${en}`, ar: `ar/${en}` };
  for (const r of Object.values(alt)) if (!OUTPUTS.has(r)) throw new Error(`${rel}: no ${r} to link to as another language`);
  return alt;
}

function hreflangTags(rel) {
  const alt = alternates(rel);
  if (!alt) return '';
  return Object.entries(alt).map(([l, r]) => `<link rel="alternate" hreflang="${l}" href="${SITE_URL}${urlOf(r)}">`).join('\n')
    + `\n<link rel="alternate" hreflang="x-default" href="${SITE_URL}${urlOf(alt.en)}">`;
}

// The nav's language switch: links to this page in the other two languages.
const LANG_LINK = { en: ['EN', 'English', 'ltr'], nl: ['NL', 'Nederlands', 'ltr'], ar: ['عربي', 'العربية', 'rtl'] };
function langSwitch(rel) {
  const alt = alternates(rel) || { en: 'index.html', nl: 'nl/index.html', ar: 'ar/index.html' };
  return Object.keys(LANG_LINK).filter((l) => l !== langOf(rel)).map((l) => {
    const [text, name, dir] = LANG_LINK[l];
    return `<a href="${urlOf(alt[l])}" lang="${l}" hreflang="${l}" dir="${dir}" title="${name}">${text}</a>`;
  }).join(' ');
}

// Turn a source page into the published one: partials, photos, placeholders.
function render(html, rel, photos) {
  html = html.replace(/<!--\s*include\s+([\w.-]+)\s*-->/g, (m, name) => {
    const f = path.join(SRC, '_partials', name);
    if (!existsSync(f)) throw new Error(`${rel}: missing partial _partials/${name}`);
    return readFileSync(f, 'utf8').trim();
  });
  html = html.replace('<!-- hreflang -->', hreflangTags(rel)).replaceAll('<!-- lang-switch -->', langSwitch(rel));
  const missing = [];
  html = html.replace(/<img\b[^>]*\sdata-photo="([^"]+)"[^>]*>/g, (tag, name) => {
    const p = photos[name];
    if (!p) { missing.push(name); return tag; }
    return pictureFor(tag, p);
  });
  // data-full="name" on lightbox triggers -> the srcset the lightbox should use
  html = html.replace(/\sdata-full="([^"]+)"/g, (m, name) => {
    const p = photos[name];
    if (!p) { missing.push(name); return m; }
    const s = (ext) => p.widths.map((w) => `/img/${name}-${w}.${ext} ${w}w`).join(', ');
    return ` data-avif="${s('avif')}" data-jpg="${s('jpg')}" data-w="${p.width}" data-h="${p.height}"`;
  });
  if (missing.length) throw new Error(`${rel} references unknown photos: ${[...new Set(missing)].join(', ')}`);
  if (/\sdata-(photo|full)="/.test(html)) throw new Error(`${rel} has a data-photo/data-full the build did not convert`);
  html = html.replaceAll('{{CONTACT_EMAIL}}', CONTACT_EMAIL).replaceAll('{{SITE_URL}}', SITE_URL);
  if (/\{\{[A-Z_]+\}\}/.test(html)) throw new Error(`${rel} still has an unreplaced {{PLACEHOLDER}}`);
  return html;
}

// ---- Series pages, generated from series.json -------------------------------
const SIZES = {
  full: '(min-width: 1148px) 1100px, calc(100vw - 48px)',
  narrow: '(min-width: 608px) 560px, calc(100vw - 48px)',
  pair: '(min-width: 1148px) 530px, (min-width: 761px) calc(50vw - 44px), calc(100vw - 48px)',
};
const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Lay photos out as: one alone, then two side by side, and so on. A pair is only
// made of two photos with the same orientation; a lone portrait gets a narrow column.
function layout(list, photos) {
  const tall = (n) => photos[n].height > photos[n].width;
  const fig = (i, size, first) => {
    const [name, alt, cap] = list[i];
    const load = first ? 'fetchpriority="high"' : 'loading="lazy"';
    return `<figure><img data-photo="${name}" sizes="${SIZES[size]}" ${load} decoding="async" alt="${esc(alt)}"><figcaption><span class="n">${String(i + 1).padStart(2, '0')}</span>${esc(cap)}</figcaption></figure>`;
  };
  const out = [];
  let i = 0, wantPair = false;
  while (i < list.length) {
    const a = list[i][0], b = list[i + 1]?.[0];
    if (wantPair && b && tall(a) === tall(b)) {
      out.push(`    <div class="pair">\n      ${fig(i, 'pair')}\n      ${fig(i + 1, 'pair')}\n    </div>`);
      i += 2;
    } else {
      const size = tall(a) ? 'narrow' : 'full';
      out.push(`    <div class="${size}">${fig(i, size, i === 0)}</div>`);
      i += 1;
    }
    wantPair = !wantPair;
  }
  return out.join('\n');
}

// Words the generated series pages and cards need, per language.
const WORDS = {
  en: { prefix: '', no: 'No. ', photos: 'photos', home: 'Yahia Raslan Photography', series: 'Series' },
  nl: { prefix: '/nl', no: 'Nr. ', photos: "foto's", home: 'Yahia Raslan Fotografie', series: 'Series' },
  ar: { prefix: '/ar', no: 'رقم ', photos: 'صور', home: 'يحيى رسلان', series: 'المجموعات' },
};

// A translated series: its text from series.<lang>.json, its photos from series.json.
function localize(s, text, lang) {
  const a = text[s.slug], file = `series.${lang}.json`;
  if (!a) throw new Error(`${file}: no text for series "${s.slug}"`);
  for (const k of ['title', 'meta', 'genre', 'intro', 'description'])
    if (!a[k]) throw new Error(`${file}: "${s.slug}" has no ${k}`);
  return {
    ...s, lang, title: a.title, meta: a.meta, genre: a.genre, intro: a.intro, description: a.description,
    photos: s.photos.map(([n]) => {
      if (!a.photos?.[n]) throw new Error(`${file}: "${s.slug}" has no text for photo ${n}`);
      return [n, ...a.photos[n]];
    }),
  };
}

function seriesPage(s, i, next, photos, template) {
  for (const [name] of s.photos) if (!photos[name]) throw new Error(`series ${s.slug}: unknown photo ${name}`);
  const fill = {
    NUMBER: `${WORDS[s.lang].no}${String(i + 1).padStart(2, '0')}`, SLUG: s.slug, TITLE: esc(s.title), DESCRIPTION: esc(s.description), COVER: s.cover,
    META: esc(`${s.meta} · ${s.photos.length} ${WORDS[s.lang].photos}`), INTRO: esc(s.intro),
    PHOTOS: layout(s.photos, photos),
    NEXT_SLUG: next.slug, NEXT_TITLE: esc(next.title), NEXT_COVER: next.cover,
    GENRE: esc(s.genre), COVER_ALT: esc((s.photos.find(([n]) => n === s.cover) || s.photos[0])[1]),
    JSONLD: seriesJsonLd(s, photos),
  };
  return template.replace(/%([A-Z_]+)%/g, (m, k) => {
    if (!(k in fill)) throw new Error(`series template: unknown %${k}%`);
    return fill[k];
  });
}

// "Street · October 2026" -> "street"; used in titles ("street photography").
// (Translated series carry their own, e.g. "straatfotografie", "تصوير شارع".)
function genre(s) { return s.meta.split(' · ')[0].toLowerCase(); }

// Structured data for a series page: breadcrumbs, plus the photos as an image
// gallery with the photographer's credit on each image.
function seriesJsonLd(s, photos) {
  const W = WORDS[s.lang];
  const url = `${SITE_URL}${W.prefix}/series/${s.slug}/`;
  const person = { '@id': `${SITE_URL}/#person` };
  const big = (n) => photos[n].widths.at(-1);
  const data = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: W.home, item: `${SITE_URL}${W.prefix}/` },
          { '@type': 'ListItem', position: 2, name: W.series, item: `${SITE_URL}${W.prefix}/#series` },
          { '@type': 'ListItem', position: 3, name: s.title, item: url },
        ],
      },
      {
        '@type': 'ImageGallery',
        '@id': `${url}#gallery`,
        url,
        name: s.title,
        description: s.description,
        genre: s.lang === 'en' ? `${s.genre} photography` : s.genre,
        inLanguage: s.lang,
        author: { '@type': 'Person', '@id': person['@id'], name: 'Yahia Raslan', url: `${SITE_URL}/` },
        primaryImageOfPage: { '@id': `${url}#${s.cover}` },
        associatedMedia: s.photos.map(([n, alt, caption]) => ({
          '@type': 'ImageObject',
          '@id': `${url}#${n}`,
          contentUrl: `${SITE_URL}/img/${n}-${big(n)}.jpg`,
          thumbnailUrl: `${SITE_URL}/img/${n}-480.jpg`,
          width: photos[n].width, height: photos[n].height,
          name: caption || s.title,
          description: alt,
          creator: person,
          creditText: 'Yahia Raslan',
          copyrightNotice: '© Yahia Raslan',
          copyrightHolder: person,
        })),
      },
    ],
  };
  // "</" can't appear inside a <script> element.
  return JSON.stringify(data).replace(/</g, '\\u003c');
}

// The series index on the homepage (<!-- series-cards -->): one row per series,
// with its frames as a small contact-sheet strip.
function seriesCards(list) {
  const W = WORDS[list[0]?.lang || 'en'];
  return list.map((s, i) => {
    const strip = s.photos.map(([name]) =>
      `<img data-photo="${name}" sizes="150px" loading="lazy" decoding="async" alt="">`).join('');
    return `<li><a href="${W.prefix}/series/${s.slug}/">
          <span class="no">${String(i + 1).padStart(2, '0')}</span>
          <span class="t">${esc(s.title)}</span>
          <span class="m">${esc(s.meta)} · ${s.photos.length} ${W.photos}</span>
          <span class="strip" aria-hidden="true">${strip}</span>
        </a></li>`;
  }).join('\n        ');
}

async function main() {
  const started = Date.now();
  // dist/img is kept between local builds so unchanged photos are not re-encoded.
  await mkdir(IMG_OUT, { recursive: true });

  // 1. Walk site/: pages (*.html) are rendered below, everything else is copied.
  //    Files in site/_partials/ are only used through <!-- include name -->.
  const pages = [];
  for (const rel of await walk(SRC)) {
    if (rel.startsWith('_partials/')) continue;
    // Search engine verification files (e.g. google<id>.html) are copied as they are.
    if (rel.endsWith('.html') && !/^google[0-9a-f]+\.html$/.test(rel)) { pages.push(rel); continue; }
    await mkdir(path.dirname(path.join(DIST, rel)), { recursive: true });
    await copyFile(path.join(SRC, rel), path.join(DIST, rel));
  }

  // 2. Photos
  const names = (await readdir(IMAGES)).filter((f) => f.endsWith('.jpg')).map((f) => f.slice(0, -4)).sort();
  const photos = {};
  for (const n of names) photos[n] = await buildPhoto(n);

  // 3. Share image (1200x630)
  await sharp(path.join(IMAGES, `${OG_PHOTO}.jpg`))
    .resize(1200, 630, { fit: 'cover', position: 'attention' })
    .jpeg({ ...JPEG, quality: 82 })
    .toFile(path.join(IMG_OUT, 'og.jpg'));

  // 4. Pages: the ones in site/, then one per series in series.json
  const { series } = JSON.parse(await readFile(path.join(ROOT, 'series.json'), 'utf8'));
  const seriesBy = { en: series.map((s) => ({ ...s, lang: 'en', genre: genre(s) })) };
  for (const lang of ['nl', 'ar']) {
    const { series: text } = JSON.parse(await readFile(path.join(ROOT, `series.${lang}.json`), 'utf8'));
    seriesBy[lang] = series.map((s) => localize(s, text, lang));
  }
  const out = pages.map((rel) => [rel, readFileSync(path.join(SRC, rel), 'utf8')
    .replace('<!-- series-cards -->', () => seriesCards(seriesBy[langOf(rel)]))]);
  for (const [lang, file] of [['en', 'series-page.html'], ['nl', 'series-page.nl.html'], ['ar', 'series-page.ar.html']]) {
    const template = readFileSync(path.join(SRC, '_partials', file), 'utf8');
    const list = seriesBy[lang];
    list.forEach((s, i) => out.push([`${lang === 'en' ? '' : `${lang}/`}series/${s.slug}/index.html`,
      seriesPage(s, i, list[(i + 1) % list.length], photos, template)]));
  }
  OUTPUTS = new Set(out.map(([rel]) => rel));
  for (const [rel, src] of out) {
    await mkdir(path.dirname(path.join(DIST, rel)), { recursive: true });
    await writeFile(path.join(DIST, rel), render(src, rel, photos));
  }
  pages.splice(0, pages.length, ...out.map(([rel]) => rel));

  // 5. sitemap.xml: index.html -> /, series/x/index.html -> /series/x/, with the
  //    photos on each page listed as <image:image> so they can show in image search.
  const today = new Date().toISOString().slice(0, 10);
  const pageImages = (page) => {
    const rel = page === NL_EVENTS ? 'events/index.html' : page.replace(/^(ar|nl)\//, '');
    if (rel === 'index.html') return [OG_PHOTO, ...series.map((s) => s.cover), 'yahia'];
    if (rel === 'events/index.html') return ['dsc00498'];
    const s = series.find((x) => rel === `series/${x.slug}/index.html`);
    return s ? s.photos.map(([n]) => n) : [];
  };
  const entries = pages.filter((r) => !r.startsWith('404') && !/(^|\/)privacy\.html$/.test(r)).sort().map((r) => {
    const imgs = [...new Set(pageImages(r))].filter((n) => photos[n])
      .map((n) => `    <image:image><image:loc>${SITE_URL}/img/${n}-${photos[n].widths.at(-1)}.jpg</image:loc></image:image>\n`).join('');
    return `  <url>\n    <loc>${SITE_URL}/${r.replace(/index\.html$/, '')}</loc>\n    <lastmod>${today}</lastmod>\n${imgs}  </url>\n`;
  });
  await writeFile(
    path.join(DIST, 'sitemap.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n` +
      entries.join('') + `</urlset>\n`
  );

  const files = await readdir(IMG_OUT);
  console.log(`Built ${pages.length} pages, ${names.length} photos -> ${files.length} image files in ${((Date.now() - started) / 1000).toFixed(1)}s`);
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });
