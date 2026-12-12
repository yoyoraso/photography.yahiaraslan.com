# photography.yahiaraslan.com

Portfolio site for my street, travel, night and concert photography. It's a static site that is built, deployed and rolled back by GitHub Actions to a hardened Ubuntu server.

**Live:** https://photography.yahiaraslan.com

## How it works

```
images/*.jpg ─┐                          ┌─ AVIF + JPEG at 480/960/1600/2400 px
site/         ├─ npm run build ─ dist/ ──┤─ <picture> with srcset, sizes, real width/height
series.json ──┘                          ├─ one page per series, 1200×630 share image, sitemap.xml
                                         └─ legacy -lg/-md names for old links

npm run deploy ─ build ─ tar over SSH ─ deploy user (forced command)
                                        ├─ releases/<time>-<sha>/
                                        ├─ atomic symlink switch
                                        └─ smoke test, auto-rollback
```

- **Images:** `scripts/build.mjs` uses [sharp](https://sharp.pixelplumbing.com/) to turn each 2560 px master into responsive AVIF and JPEG files. On a phone this cut the first screen from 1.1 MB to 0.2 MB, and the whole page from 4.1 MB to 1.1 MB.
- **Deploys:** `scripts/deploy.sh` only deploys committed work. The deploy key can run one command and nothing else: `command=` together with `restrict` in `authorized_keys` gives no shell, no forwarding and no pty. Each release unpacks into its own folder. The site switches over by renaming a symlink, so visitors never see a half-uploaded site. Every page in the sitemap is checked after the switch, and a failed check rolls back. The last five releases are kept.
- **CI:** GitHub Actions only checks that each push and pull request builds; it does not deploy.
- **Server:** key-only SSH, fail2ban, UFW (22/80/443), nginx with HSTS, a strict CSP and Let's Encrypt.

## Working on it

```bash
npm ci
npm run build        # writes dist/
npm run serve        # http://localhost:4173
```

Add a photo by putting a 2560 px JPEG in `images/` and referencing it in `site/index.html`:

```html
<img data-photo="dsc01234" sizes="100vw" alt="What is in the photo">
```

The build fails if a referenced photo is missing.

Series pages (`/series/<slug>/`) are generated from `series.json`: title, intro and photos in shooting order. The homepage cards come from the same file. Add an entry there to add a series.

### Languages

English pages are at the root; Dutch and Arabic (Egyptian) versions live under `/nl/` and `/ar/` with the same path, except the Dutch events page, which is `/nl/evenementen/`. The build adds the `hreflang` links and the language switch in the nav.

- Dutch and Arabic series pages come from `series.nl.json` and `series.ar.json` (keyed by slug, with an alt text and caption per photo). **A new series needs an entry in both, or the build fails.**
- Hand-written pages per language: `site/<nl|ar>/index.html`, `privacy.html` and the events page (`site/nl/evenementen/`, `site/ar/events/`); they use `_partials/nav.<nl|ar>.html` and `footer.<nl|ar>.html`, and Arabic pages also `ar.css`.
- The Dutch inquiry form keeps English option values, so the email it writes is in English apart from the visitor's own message.
- `site/fonts/noto-naskh-arabic-400.woff2` is Noto Naskh Arabic (OFL, see `OFL.txt`) from @fontsource 5.3.1, cut to the Arabic block with `pyftsubset --unicodes="U+0600-06FF,U+200C-200F,U+061C,U+FD3E-FD3F" --layout-features='*' --flavor=woff2` (about 25 KB). Only Arabic pages load it.

## Operations

Put the server and key in `.deploy.env` (git-ignored):

```bash
DEPLOY_HOST=<server>
DEPLOY_KEY=<path to the deploy private key>
```

| Task | Command |
|---|---|
| Deploy | `npm run deploy` |
| Roll back | `bash scripts/deploy.sh rollback` |
| See releases | `bash scripts/deploy.sh status` |
| First-time server setup | `sudo bash deploy/server/bootstrap.sh "<deploy public key>"` |

The nginx site config lives in `deploy/nginx/photography.conf`.

© Yahia Raslan. The code is free to reuse, but the photos are not: please ask before using them.
