# WhatsApp Archive Viewer

![PHP](https://img.shields.io/badge/PHP-8.0+-777BB4?style=for-the-badge&logo=php&logoColor=white)
![SQLite](https://img.shields.io/badge/SQLite-WAL%20%2B%20FTS5-003B57?style=for-the-badge&logo=sqlite&logoColor=white)
![JavaScript](https://img.shields.io/badge/JavaScript-ES2020+-F7DF1E?style=for-the-badge&logo=javascript&logoColor=black)
![Caddy](https://img.shields.io/badge/Caddy-HTTP%2F2%20%26%20HTTP%2F3-1F88C0?style=for-the-badge&logo=caddy&logoColor=white)
![Licence](https://img.shields.io/badge/Licence-MIT-0078D4?style=for-the-badge)

A fully local, self-hosted WhatsApp archive viewer with a zero-build vanilla frontend and a lightweight PHP + SQLite (WAL + FTS5) backend. Indexes `_chat.txt` export folders once via CLI and serves them as a fast, searchable, dark-mode chat interface—even for archives exceeding 500,000 messages—with no uploads, no third-party APIs, and no external font/CDN requests.

---

## What It Does

WhatsApp's "Export Chat" feature produces a folder containing `_chat.txt` and any attached media files. This application indexes those folders into a local SQLite database and renders them as a faithful, responsive WhatsApp-style interface.

**Core capabilities:**

- **Local & private.** Runs entirely on your machine or private home server (e.g., over Tailscale). Self-hosted fonts and local SVG favicon mean zero external network calls.
- **SQLite-backed speed.** An incremental CLI script (`index_chats.php`) parses new/changed `_chat.txt` files into SQLite with WAL mode and FTS5 full-text search. Only sidebar metadata loads at boot, and chats paginate 50 messages at a time using keyset cursors.
- **Handles massive archives.** A virtual DOM window keeps at most 200 message nodes live at any time, paired with `AbortController` request cancellation, `requestAnimationFrame` scroll throttling, and LRU in-memory caches.
- **Multi-chat & merge engine.** Auto-discovers all export folders sorted by last-message timestamp. Sibling exports with suffix patterns (`Alice`, `Alice_01`, `Alice_02` or `Alice(1)`, `Alice(2)`) can be toggled into a single chronological, deduplicated conversation stream with source-boundary dividers.
- **Fast hybrid search.** Uses SQLite FTS5 with a cardinality probe for rare/specific terms and automatically falls back to an index-ordered backward `LIKE` scan for short (`< 3` char) queries, emojis, punctuation, or high-frequency words. Results highlight safely inside text nodes and jump directly into surrounding context.
- **WhatsApp Markdown.** Renders `*bold*`, `_italic_`, `~strikethrough~`, `` `inline code` ``, ```` ```code blocks``` ````, and clickable `http(s)://` links without mangling URLs, filenames, or code.
- **Custom voice message player.** Plays `.opus`, `.ogg`, `.m4a`, `.mp3`, `.aac`, `.wav`, and `.weba` audio inline and in the drawer using a single shared `Audio` instance. Includes play/pause, interactive scrubbing, `-5s`/`+5s` skip, `1x / 1.5x / 2x` speed toggle, and precomputed durations via `ffprobe`.
- **Pre-generated thumbnails & image lightbox.** Generates static `.jpg` poster thumbnails for videos (`ffmpeg`) and large `.jpg`/`.png` images (ImageMagick or `ffmpeg`), skipping `.gif` and `.webp` stickers to preserve animation and transparency. Clicking any image opens a full-resolution gallery lightbox with keyboard (`Esc`, `←`, `→`) and touch swipe navigation.
- **Four-tab media drawer.** Retractable on desktop (persisted in `localStorage`) and lazy-loaded on mobile. Tabs for **Media**, **Video**, **Audio**, and **Files**, sorted newest-first, with sender name, `DD/MM/YYYY` date, file sizes (stored in SQLite), and one-click **Go to message** across every tab.
- **Token authentication.** `config.php` parses `.env` and shares `SCAN_TOKEN` between `api.php` and the browser. Every API request requires a matching `X-Chronicle-Token` header (`hash_equals()`), and Caddy blocks direct HTTP access to `.env`, `chronicle.sqlite*`, `_chat.txt`, and `index_chats.php`.

---

## Architecture

```mermaid
flowchart TB
    subgraph CLI ["One-Time / Incremental CLI"]
        indexer["index_chats.php\nParser · ffmpeg/ImageMagick Thumbs\nffprobe Durations · file_size · PRAGMA optimize"]
        exports["WhatsApp Export Folders\n/Contact Name/_chat.txt\n/Contact Name/media files"]
        db[("chronicle.sqlite\nWAL · FTS5")]
        thumbs["thumbs/\n<sha1>.jpg"]
        exports --> indexer
        indexer --> db
        indexer --> thumbs
    end

    subgraph Server ["Caddy v2 (HTTP/2 & HTTP/3) + PHP-FPM"]
        caddy["Caddyfile\nCompression · Cache-Control · MIME\nDotfile / DB / _chat.txt Blocking"]
        env[(".env\nMY_NAME · SCAN_TOKEN")]
        config["config.php\n.env Parser · JS Module Endpoint"]
        api["api.php\nRead-Only JSON API\nX-Chronicle-Token Guard"]
        env --> config
        config -->|"require_once"| api
        db -->|"PRAGMA query_only = ON"| api
        thumbs --> caddy
        exports -->|"Media (Range / 206)"| caddy
        caddy --> api
        caddy --> config
    end

    subgraph Browser ["Browser — Vanilla JavaScript"]
        app["app.js\nLRU Caches · Virtual DOM Window\nMarkdown · Voice Player · Lightbox"]
        ui["index.html + style.css + fonts/\nThree-Panel Layout · Dark Theme"]
    end

    Browser -->|"GET config.php"| config
    Browser -->|"GET api.php?action=... · X-Chronicle-Token"| api
    Browser -->|"GET media, thumbs, fonts"| caddy
```

Full architecture reference: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)

---

## Requirements

| Component | Minimum / Notes |
|---|---|
| PHP | 8.0+ with `pdo_sqlite` enabled (`php-fpm` strongly recommended over `php -S`) |
| Web Server | Caddy v2 (recommended for automatic HTTP/2, HTTP/3, compression, Range/206, and blocking rules) |
| Media Tools | `ffmpeg` & `ffprobe` (for video thumbnails and audio durations). ImageMagick (`magick`/`convert`) optional for EXIF auto-orient & PNG transparency flattening on image thumbnails. |
| Browser | Modern Chrome, Firefox, Edge, or Safari (18.4+ for native Ogg/Opus voice playback) |
| WhatsApp Export | iOS (`<attached: file>`) or Android (`file (file attached)`) `_chat.txt` format |

No npm, no bundler, no frontend frameworks.

---

## Quick Start

**1. Clone the repository.**

```bash
git clone <your-repo-url>
cd whatsapp-archive-viewer
```

**2. Add WhatsApp exports.**

Place each exported chat folder directly inside the project root. Each folder must contain a file named `_chat.txt`.

```
whatsapp-archive-viewer/
├── api.php
├── app.js
├── config.php
├── favicon.svg
├── index.html
├── index_chats.php
├── robots.txt
├── style.css
├── .env                   ← local secrets (blocked by Caddy)
├── fonts/                 ← self-hosted Inter & JetBrains Mono .woff2
├── thumbs/                ← generated by index_chats.php
├── chronicle.sqlite       ← generated by index_chats.php
│
├── Alice Export/
│   ├── _chat.txt
│   ├── IMG-20231225-WA0001.jpg
│   ├── VID-20231226-WA0002.mp4
│   └── PTT-20231227-WA0003.opus
│
└── Family Group/
    ├── _chat.txt
    └── DOC-20240101-WA0004.pdf
```

**3. Create `.env` and generate a token.**

```bash
openssl rand -hex 16
```

Create `.env` in the project root:

```dotenv
MY_NAME="Your WhatsApp Name"
SCAN_TOKEN="your-generated-token"
```

`MY_NAME` must match the sender name that appears in `_chat.txt` for your outgoing messages. (`TOKEN` is also accepted as a fallback key name for `SCAN_TOKEN`.)

**4. Add self-hosted fonts (optional if already present).**

Download Latin `.woff2` files for **Inter** (`400`, `500`, `600`, `700`, `400 italic`, `700 italic`) and **JetBrains Mono** (`400`) into `fonts/` and match filenames to the `@font-face` blocks at the top of `style.css`.

**5. Run the unified indexer.**

Run as your normal user (not `sudo`):

```bash
php index_chats.php
```

This indexes all chats into `chronicle.sqlite`, populates `file_size`, generates video and image thumbnails into `thumbs/`, probes audio durations via `ffprobe`, and runs `PRAGMA optimize;`. Future runs skip unchanged folders and files automatically.

**6. Configure permissions, PHP-FPM, and Caddy.**

See [docs/CONFIGURATION.md](docs/CONFIGURATION.md) for the exact `www-data` permissions and Caddyfile block (supporting HTTP/2, HTTP/3, compression, MIME overrides for `.opus`/`.ogg`/`.m4a`, caching, and file blocking).

> **Note:** Avoid `php -S` for regular use—it is single-threaded (a slow query blocks all requests) and does not handle HTTP `206 Partial Content` Range requests reliably for audio/video scrubbing.

---

## Directory Layout

```
whatsapp-archive-viewer/
│
├── api.php            # Read-only SQLite JSON API (list, messages, around, search, media)
├── app.js             # Frontend: LRU caches, virtual DOM, Markdown, voice player, lightbox
├── config.php         # Parses .env; exports constants to PHP and ES module JS to browser
├── favicon.svg        # Local SVG favicon
├── index.html         # SPA shell: three-panel layout + lightbox modal
├── index_chats.php    # Unified CLI indexer: chats, thumbnails, audio durations, housekeeping
├── robots.txt         # Disallows all crawling
├── style.css          # Dark theme, self-hosted @font-face, responsive & panel styles
├── .env               # MY_NAME and SCAN_TOKEN (not committed; blocked over HTTP)
├── fonts/             # Self-hosted Inter & JetBrains Mono .woff2 files
├── thumbs/            # Pre-generated video & image thumbnails (gitignored)
├── chronicle.sqlite   # SQLite database in WAL mode (gitignored)
│
├── docs/
│   ├── ARCHITECTURE.md   # Technical reference: schema, API, caching, search, media pipeline
│   └── CONFIGURATION.md  # .env, CLI flags, permissions, fonts, Caddy & HTTP/3 setup
│
└── LICENSE
```

---

## Indexer CLI Flags

| Flag | Effect |
|---|---|
| *(none)* | Incremental update: new/changed chats, missing `file_size`, missing thumbs, missing audio durations, `PRAGMA optimize`. |
| `--force` | Full rebuild of all chats, thumbnails, and audio durations, plus WAL truncate checkpoint. |
| `--force-chats` | Re-parse all `_chat.txt` files while keeping existing thumbnails and audio durations. |
| `--prune` | Delete orphaned `.jpg` files in `thumbs/` not referenced in the database (also runs automatically when chats are removed). |
| `--vacuum` | Run `VACUUM;` and truncate the WAL file after indexing. |
| `--skip-thumbs` | Skip Stage 2 (image/video thumbnail generation). |
| `--skip-audio` | Skip Stage 3 (`ffprobe` audio duration probing). |

---

## Security

- Direct HTTP access to dotfiles (`.env`, `.git`, etc., excluding `/.well-known/*`), `_chat.txt`, `chronicle.sqlite*`, `index_chats.php`, and legacy `scan.php` is blocked with HTTP `403` in Caddy.
- `index_chats.php` refuses non-CLI execution (`PHP_SAPI !== 'cli'`).
- `api.php` opens SQLite with `PRAGMA query_only = ON`, binds all query parameters via prepared statements, and validates `X-Chronicle-Token` using `hash_equals()`.
- `robots.txt` sets `Disallow: /`, and Caddy sends `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: no-referrer`.
- Because `config.php` sends `SCAN_TOKEN` to the browser, it is intended as a lightweight guard on a private network (such as Tailscale). If exposing publicly, place real server-side authentication (e.g., Caddy `basic_auth` or identity proxy auth) in front.

---

<div align="center">
<br>

**_Original project architected by Nauman Shahid_**

<br>

[![Portfolio](https://img.shields.io/badge/Portfolio-nauman.cc-000000?style=for-the-badge&logo=googlechrome&logoColor=white)](https://www.nauman.cc)
[![GitHub](https://img.shields.io/badge/GitHub-nshah1d-181717?style=for-the-badge&logo=github&logoColor=white)](https://github.com/nshah1d)
[![LinkedIn](https://img.shields.io/badge/LinkedIn-Connect-0A66C2?style=for-the-badge&logo=linkedin&logoColor=white)](https://www.linkedin.com/in/nshah1d/)

</div>
<br>

Licensed under the [MIT Licence](LICENSE).

