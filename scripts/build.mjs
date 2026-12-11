// Builds the static site into dist/.
//
// - Copies site/ to dist/.
// - Turns each master photo in images/ into AVIF + JPEG at several widths.
// - Expands every <img data-photo="name" ...> in index.html into a <picture>
//   with srcset/sizes and the real width/height of the master.
// - Writes the 1200x630 share image, sitemap.xml and the legacy -lg/-md JPEGs
//   that old links and social previews still point to.
//
// Usage: node scripts/build.mjs        (CONTACT_EMAIL and SITE_URL may be set)

import { mkdir, readdir, readFile, writeFile, copyFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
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
      await (ext === 'avif' ? img.avif(opts) : img.jpeg(opts)).toFile(out);
    }
  }

  // Legacy names: old pages, Instagram links and cached previews use these.
  const lg = path.join(IMG_OUT, `${name}-lg.jpg`);
  if (!(await newer(lg, src))) await copyFile(src, lg);
  const md = path.join(IMG_OUT, `${name}-md.jpg`);
  if (!(await newer(md, src))) {
    const box = long === meta.width ? { width: 1200 } : { height: 1200 };
    await sharp(src).rotate().resize({ ...box, withoutEnlargement: true }).jpeg(JPEG).toFile(md);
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

async function main() {
  const started = Date.now();
  // dist/img is kept between local builds so unchanged photos are not re-encoded.
  await mkdir(IMG_OUT, { recursive: true });

  // 1. Static files
  for (const f of await readdir(SRC, { withFileTypes: true })) {
    if (f.isFile() && f.name !== 'index.html') await copyFile(path.join(SRC, f.name), path.join(DIST, f.name));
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

  // 4. HTML
  let html = await readFile(path.join(SRC, 'index.html'), 'utf8');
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
  if (missing.length) throw new Error(`index.html references unknown photos: ${[...new Set(missing)].join(', ')}`);
  html = html.replaceAll('{{CONTACT_EMAIL}}', CONTACT_EMAIL).replaceAll('{{SITE_URL}}', SITE_URL);
  if (/\{\{[A-Z_]+\}\}/.test(html)) throw new Error('index.html still has an unreplaced {{PLACEHOLDER}}');
  await writeFile(path.join(DIST, 'index.html'), html);

  // 5. sitemap.xml
  const today = new Date().toISOString().slice(0, 10);
  await writeFile(
    path.join(DIST, 'sitemap.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
      `  <url><loc>${SITE_URL}/</loc><lastmod>${today}</lastmod></url>\n</urlset>\n`
  );

  const files = await readdir(IMG_OUT);
  console.log(`Built ${names.length} photos -> ${files.length} image files in ${((Date.now() - started) / 1000).toFixed(1)}s`);
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });
