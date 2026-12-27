# Architecture Reference

This document describes the technical architecture of the WhatsApp Archive Viewer: the unified CLI indexing pipeline, SQLite schema and FTS5 hybrid search, HTTP API, frontend caching and virtual DOM windowing, merge engine, WhatsApp Markdown formatter, shared voice player, and image lightbox.

---

## System Overview

```mermaid
flowchart LR
    subgraph Index ["CLI Indexing (index_chats.php)"]
        FS["Export Folders\n(_chat.txt + media)"] --> S1["Stage 1: Stream Parser\n+ O(1) File Lookup + file_size"]
        S1 --> DB[("chronicle.sqlite\nWAL · FTS5")]
        DB --> S2["Stage 2: Thumbnails\nffmpeg (video) · IM/ffmpeg (image)"]
        S2 --> TH["thumbs/<sha1>.jpg"]
        DB --> S3["Stage 3: ffprobe\nduration_sec"]
        S3 --> DB
        DB --> S4["Stage 4: PRAGMA optimize\n(+ optional VACUUM / checkpoint)"]
    end

    subgraph Runtime ["Request Path (Caddy + PHP-FPM + app.js)"]
        Boot["initApp()"] -->|"GET api.php?action=list"| API["api.php\n(query_only = ON)"]
        API --> Sidebar["renderSidebar()\n+ pre-indexed filter"]
        Sidebar --> Select["openChatSession()"]
        Select -->|"LRU hit or GET messages"| Win["Virtual DOM Window\n(max 200 .msg nodes)"]
        Select -->|"Lazy if drawer visible"| Drawer["Media Drawer\nMedia / Video / Audio / Files"]
    end
```

All heavy parsing, thumbnail extraction, and audio probing run once offline via CLI. At runtime, the browser receives only lightweight JSON pages and static cached assets.

---

## The Unified Indexer: `index_chats.php`

`index_chats.php` is strictly CLI-only (`PHP_SAPI === 'cli'`) and runs four incremental stages:

### Stage 1: Chat Parsing & Fingerprinting
- Discovers subdirectories containing `_chat.txt` (skipping dotfiles/dotdirs).
- Computes a fingerprint per folder from `_chat.txt` `mtime`, `filesize`, and a SHA-1 hash of the sorted directory file listing. Unchanged folders are skipped unless `--force` or `--force-chats` is passed.
- Removes deleted folders from SQLite using an explicit `DELETE FROM messages WHERE chat_id = ?` before deleting from `chats`, ensuring FTS5 `AFTER DELETE` triggers stay synchronized.
- Streams `_chat.txt` line-by-line via `fopen()` / `fgets()` inside a per-chat transaction (constant memory even on huge transcripts).
- Strips leading invisible Unicode directional/BOM marks (`\x{200B}-\x{200F}`, `\x{202A}-\x{202E}`, `\x{2060}`, `\x{FEFF}`).
- Uses anchored header matching and dual attachment matching:
  ```php
  const DATE_REGEX = '/^(\d{1,2}\/\d{1,2}\/\d{2,4}),\s*(\d{1,2}:\d{1,2}(?::\d{1,2})?(?:\s*[aApP][mM])?)\s*-\s*(.*?):\s*(.*)$/u';
  const ATTACHMENT_REGEX = '/<attached:\s*([^>]+)>|([^\n\r\t]+?)\s*\(file attached\)/iu';
  ```
- Resolves attachments in **O(1)** via `$exactMap` (case-sensitive) with `$lowerMap` (case-insensitive) fallback.
- Classifies extensions:
  - `image`: `jpg`, `jpeg`, `png`, `gif`, `webp`
  - `video`: `mp4`, `mov`, `avi`, `mkv`
  - `audio`: `opus`, `ogg`, `m4a`, `mp3`, `aac`, `wav`, `weba` (`.amr` stays `doc` because browsers lack native decoding)
  - `doc`: all other attachments
- Stores UTC Unix `timestamp` and original file order `seq` alongside `file_size` (via `filesize()`). On incremental updates, previously probed `duration_sec` values are preserved in memory before replacing a chat's rows so unchanged voice notes aren't re-probed.
- Backfills `file_size` for any existing media rows where `file_size IS NULL`.

### Stage 2: Video & Image Thumbnails
- Output path: `thumbs/<sha1(chat_id + "\0" + filename)>.jpg` (permissions `0644`).
- **Videos:** Extracted via `ffmpeg` at `-ss 0.1` (falling back to `-ss 0` for very short clips), scaled to `scale='min(320,iw)':-2` (`-q:v 6`).
- **Images:** Only `jpg`, `jpeg`, and `png` are thumbnailed (`THUMB_IMAGE_EXTS`). `.gif` and `.webp` are intentionally skipped to preserve animations and sticker transparency (WhatsApp `.webp` stickers frequently use `ANIM`/`ANMF` chunks and alpha channels). Files smaller than 30 KB (`IMAGE_THUMB_MIN_BYTES`) are skipped, and any generated thumbnail not smaller than the original is discarded. Prefers ImageMagick (`magick`/`convert` with `-auto-orient -background "#202c33" -flatten -thumbnail "400x400>" -strip -quality 82`) and falls back to `ffmpeg`.
- Automatically prunes orphaned thumbnails when chats are deleted or when `--prune` is passed.

### Stage 3: Audio Durations
- Probes audio rows where `duration_sec IS NULL` (or all rows with `--force`) using `ffprobe`.
- Reads container `format=duration` first; falls back to `select_streams a:0 stream=duration`.
- Updates rows inside a single SQLite transaction.

### Stage 4: SQLite Housekeeping
- Runs `PRAGMA optimize;` on every run.
- Runs `VACUUM;` when `--vacuum` is passed, and `PRAGMA wal_checkpoint(TRUNCATE);` on `--vacuum`, `--force`, or after deleting chats.

---

## SQLite Schema

Database: `chronicle.sqlite` (`journal_mode = WAL`, `synchronous = NORMAL`, `temp_store = MEMORY`).

| Table / Virtual Table | Purpose |
|---|---|
| `meta` | Key/value metadata (`fts_enabled`). |
| `chats` | One row per folder: `id`, `last_ts`, `last_msg`, `last_date`, `msg_count`, `chat_mtime`, `chat_size`, `files_hash`. |
| `messages` | One row per message: `id` (PK), `chat_id`, `seq`, `timestamp`, `date_str`, `time_str`, `sender`, `text`, `clean_text`, `is_media`, `media_type`, `filename`, `is_missing`, `duration_sec`, `file_size`. |
| `messages_fts` | External-content FTS5 virtual table over `(sender, text)` with `unicode61` tokenizer, kept in sync by `messages_ai` (`AFTER INSERT`) and `messages_ad` (`AFTER DELETE`) triggers. |

Key composite indexes:
- `idx_messages_chat_order` on `(chat_id, timestamp, seq, id)` — fast cursor pagination and backward `LIKE` scans.
- `idx_messages_order` on `(timestamp, seq, id)` — merged multi-folder ordering.
- `idx_messages_media` on `(chat_id, is_media, is_missing, media_type, timestamp, seq, id)` — newest-first media drawer queries.

---

## Configuration & Auth Bridge: `config.php`

`config.php` replaces both the old `config.js` and inline PHP token constants:

- Parses `.env` in the app root (supporting quotes, escaped characters in double quotes, `export ` prefixes, comments, and `getenv()` fallback).
- Defines PHP constants `MY_NAME` and `SCAN_TOKEN` (also checking `TOKEN` as a fallback env key).
- When `require_once`'d by `api.php`, produces no output.
- When requested directly by the browser (`realpath($_SERVER['SCRIPT_FILENAME']) === realpath(__FILE__)`), responds with `Content-Type: application/javascript`, `Cache-Control: no-store`, and exports `MY_NAME` and `SCAN_TOKEN` as an ES module.

---

## Read-Only API: `api.php`

Opens `chronicle.sqlite` with `PRAGMA query_only = ON` and validates `X-Chronicle-Token` using `hash_equals()`. Multi-folder merged chats pass repeated `folders[]` query parameters (avoiding delimiter collisions with folder names containing commas or spaces).

| Action | Behavior |
|---|---|
| `action=list` | Returns sidebar metadata from `chats` ordered by `last_ts DESC, id ASC`. |
| `action=messages` | Keyset cursor pagination (`dir=latest\|before\|after`) using `(timestamp, seq, id)` row-value comparisons. Fetches `limit + 1` rows to compute `has_more_before` / `has_more_after`. For merged chats, deduplicates consecutive identical `(date_str, time_str, sender, text)` rows **after** capturing raw `first_cursor` / `last_cursor` so pagination never drifts. |
| `action=around` | Fetches half before + target + half after around `msg_id` (backfilling the opposite side near chat boundaries) for `jumpToMessage()`. |
| `action=search` | Hybrid FTS5 / `LIKE` search capped at 250 matches (see below). |
| `action=media` | Returns `images`, `videos`, `audio`, or `docs` ordered newest-first (`ORDER BY timestamp DESC, seq DESC, id DESC`), including `thumb`, `sender`, `date`, `duration`, and `fileSize`. |

### Hybrid Search Strategy

Pure FTS5 prefix queries like `"a"*` or `"the"*` expand huge posting lists across all chats, forcing SQLite to join and sort hundreds of thousands of rows before applying `LIMIT 250`. To prevent slow queries and timeouts:

1. **Short tokens (`< 3` chars) or non-word queries (punctuation/emojis):** Skip FTS5 and run a backward `LIKE` scan ordered by `(timestamp DESC, seq DESC, id DESC)` — stops as soon as the newest 250 hits are found.
2. **3-character tokens:** Exact FTS5 match (no wildcard expansion). **4+ character tokens:** Prefix match (`"term"*`).
3. **Cardinality probe:** Before joining FTS5 hits to `messages`, runs:
   ```sql
   SELECT COUNT(*) FROM (SELECT 1 FROM messages_fts WHERE messages_fts MATCH ? LIMIT 5001)
   ```
   If the query has `<= 5000` hits across the database, the FTS5 `JOIN` runs in milliseconds. If it exceeds `5000`, it switches immediately to the backward newest-first `LIKE` scan.

On the frontend, live search skips 1-character input (unless pressing `Enter`) and debounces by `350ms`.

---

## Frontend Architecture: `app.js`

### Caching, Cancellation & Scroll Performance
- **LRU caches:** `chatLatestCache` (max 20 chats) and `mediaCache` (max 40 `chatKey::tab` entries) make switching back to recent chats, clearing search, and flipping drawer tabs instantaneous.
- **`audioDurationCache`:** Maps audio URLs to resolved durations so switching playback between voice notes never resets an already-known ending timestamp back to `--:--`.
- **`AbortController`:** Separate controllers for chat pagination, search, and media drawer cancel superseded in-flight HTTP requests immediately.
- **Scroll throttling:** Both `#messageContainer` and `#drawerContent` scroll listeners are gated by `requestAnimationFrame` with `{ passive: true }`.
- **Pre-indexed sidebar filter:** `renderSidebar()` builds `sidebarIndex[]` with pre-lowercased names and DOM references so `filterContacts()` never queries the DOM or reads `innerText` while typing.
- **Event delegation:** Single listeners on `#messageContainer` and `#drawerContent` replace inline `onclick` string builders (preventing quoting errors on filenames with apostrophes).

### Virtual DOM Windowing (Cursor-Based)
- Constants: `MSG_CHUNK_SIZE = 50`, `MAX_DOM_MSGS = 200`, `MEDIA_CHUNK_SIZES = { images: 30, videos: 12, audio: 20, docs: 30 }`.
- Each `.msg` bubble carries `data-id`, `data-ts`, `data-seq`, and `data-date`.
- Prepending older messages restores scroll position via `scrollHeight` delta; duplicate adjacent `.date-divider` nodes are collapsed after insertion.
- When `pruneDOM()` trims nodes past `MAX_DOM_MSGS`, `firstCursor` / `lastCursor` are re-read directly from the remaining boundary `.msg` elements so cursor state stays exact. If the active voice-note bubble is pruned out of the DOM, `resetVoicePlayer()` stops playback cleanly to avoid ghost audio.

### Chat Merge Engine
- Groups folders matching `/^(.+?)_(\d{2})$/` or `/^(.+?)\((\d+)\)$/` when numbered suffixes form a gapless sequence of length ≥ 2 (base unsuffixed folder is optional).
- Per-group merge toggle is persisted in `localStorage` (`chronicle_merge_<baseName>`).
- Merged requests send `folders[]` to `api.php`; SQLite orders across folders by `(timestamp, seq, id)`, deduplicates boundary copies, and inserts `.source-boundary` dividers when `sourceFolder` changes while scrolling forward.

### WhatsApp Markdown & Safe Search Highlighting
- `formatWhatsAppText()` splits out triple-backtick code blocks, inline code, and `http(s)://` URLs before applying boundary-aware `*bold*`, `_italic_`, and `~strikethrough~` regexes (preventing accidental formatting inside URLs, code, or `snake_case` filenames).
- `\n` → `<br>` runs on both plain messages and media captions.
- `highlightHTMLTextNodes()` splits rendered HTML on tags (`/<[^>]+>/`) and only wraps matches inside text nodes while skipping HTML entities (`&amp;`, `&#039;`, etc.).

### Media Drawer, Retractable Panels & Lazy Loading
- Desktop (`> 768px`): Both sidebar and media drawer are independently retractable via header toggles, persisted in `localStorage` (`chronicle_sidebar_collapsed`, `chronicle_drawer_collapsed`). Collapsed drawers are treated as hidden by `isDrawerVisible()`, deferring API fetches until reopened.
- Mobile (`≤ 768px`): Drawer stays deferred (`drawerDirty = true`) until tapped open; jumping to a message from the drawer or lightbox automatically closes the overlay.
- Videos with pre-generated `poster` thumbnails set `preload="none"` and are excluded from `IntersectionObserver`, downloading zero video bytes until Play is clicked. Videos without thumbnails fall back to `IntersectionObserver` (`rootMargin: '150px 0px'`) to attach `data-src` on approach.
- Video `⋮` context menus anchor to the clicked button, flip upward near the bottom edge, and compensate for transformed ancestors on mobile.
- All four tabs expose a **Go to message** action (`↗` button on images/audio/files, lightbox header button on images, and top menu item on videos).

### Shared Voice Player
- One global `new Audio()` instance (`preload = 'none'`) serves every voice note across chat bubbles, search results, and the Audio drawer tab.
- Supports play/pause, scrubbing, `-5s` / `+5s` skip, and global speed cycling (`1x → 1.5x → 2x`).
- Reads precomputed `duration` from SQLite immediately and updates `audioDurationCache` on `loadedmetadata` / `durationchange`. Starting a video preview pauses active audio and vice versa.

### Image Lightbox
- Renders full-resolution originals (`data-full-src`) while chat bubbles and drawer tiles display compact thumbnails.
- Supports Previous/Next gallery cycling across images in the active context (drawer or chat stream), keyboard shortcuts (`Esc`, `ArrowLeft`, `ArrowRight`), mobile touch swipe, Open Original, Download, and Go to message (from drawer/search).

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

