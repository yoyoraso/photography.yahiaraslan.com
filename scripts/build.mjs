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

// Turn a source page into the published one: partials, photos, placeholders.
function render(html, rel, photos) {
  html = html.replace(/<!--\s*include\s+([\w.-]+)\s*-->/g, (m, name) => {
    const f = path.join(SRC, '_partials', name);
    if (!existsSync(f)) throw new Error(`${rel}: missing partial _partials/${name}`);
    return readFileSync(f, 'utf8').trim();
  });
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

function seriesPage(s, i, next, photos, template) {
  for (const [name] of s.photos) if (!photos[name]) throw new Error(`series ${s.slug}: unknown photo ${name}`);
  const fill = {
    NUMBER: `No. ${String(i + 1).padStart(2, '0')}`, SLUG: s.slug, TITLE: esc(s.title), DESCRIPTION: esc(s.description), COVER: s.cover,
    META: esc(`${s.meta} · ${s.photos.length} photos`), INTRO: esc(s.intro),
    PHOTOS: layout(s.photos, photos),
    NEXT_SLUG: next.slug, NEXT_TITLE: esc(next.title), NEXT_COVER: next.cover,
    GENRE: esc(genre(s)), COVER_ALT: esc((s.photos.find(([n]) => n === s.cover) || s.photos[0])[1]),
    JSONLD: seriesJsonLd(s, photos),
  };
  return template.replace(/%([A-Z_]+)%/g, (m, k) => {
    if (!(k in fill)) throw new Error(`series template: unknown %${k}%`);
    return fill[k];
  });
}

// "Street · October 2026" -> "street"; used in titles ("street photography").
function genre(s) { return s.meta.split(' · ')[0].toLowerCase(); }

// Structured data for a series page: breadcrumbs, plus the photos as an image
// gallery with the photographer's credit on each image.
function seriesJsonLd(s, photos) {
  const url = `${SITE_URL}/series/${s.slug}/`;
  const person = { '@id': `${SITE_URL}/#person` };
  const big = (n) => photos[n].widths.at(-1);
  const data = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'Yahia Raslan Photography', item: `${SITE_URL}/` },
          { '@type': 'ListItem', position: 2, name: 'Series', item: `${SITE_URL}/#series` },
          { '@type': 'ListItem', position: 3, name: s.title, item: url },
        ],
      },
      {
        '@type': 'ImageGallery',
        '@id': `${url}#gallery`,
        url,
        name: s.title,
        description: s.description,
        genre: `${genre(s)} photography`,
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
  return list.map((s, i) => {
    const strip = s.photos.map(([name]) =>
      `<img data-photo="${name}" sizes="150px" loading="lazy" decoding="async" alt="">`).join('');
    return `<li><a href="/series/${s.slug}/">
          <span class="no">${String(i + 1).padStart(2, '0')}</span>
          <span class="t">${esc(s.title)}</span>
          <span class="m">${esc(s.meta)} · ${s.photos.length} photos</span>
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
    if (rel.endsWith('.html')) { pages.push(rel); continue; }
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
  const out = pages.map((rel) => [rel, readFileSync(path.join(SRC, rel), 'utf8').replace('<!-- series-cards -->', seriesCards(series))]);
  const template = readFileSync(path.join(SRC, '_partials', 'series-page.html'), 'utf8');
  series.forEach((s, i) => out.push([`series/${s.slug}/index.html`, seriesPage(s, i, series[(i + 1) % series.length], photos, template)]));
  for (const [rel, src] of out) {
    await mkdir(path.dirname(path.join(DIST, rel)), { recursive: true });
    await writeFile(path.join(DIST, rel), render(src, rel, photos));
  }
  pages.splice(0, pages.length, ...out.map(([rel]) => rel));

  // 5. sitemap.xml: index.html -> /, series/x/index.html -> /series/x/, with the
  //    photos on each page listed as <image:image> so they can show in image search.
  const today = new Date().toISOString().slice(0, 10);
  const pageImages = (rel) => {
    if (rel === 'index.html') return [OG_PHOTO, ...series.map((s) => s.cover), 'yahia'];
    if (rel === 'events/index.html' || rel === 'nl/evenementen/index.html') return ['dsc00498'];
    const s = series.find((x) => rel === `series/${x.slug}/index.html`);
    return s ? s.photos.map(([n]) => n) : [];
  };
  const entries = pages.filter((r) => !r.startsWith('404') && r !== 'privacy.html').sort().map((r) => {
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
