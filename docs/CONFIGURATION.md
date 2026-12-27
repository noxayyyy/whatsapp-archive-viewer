# Configuration Reference

This document covers `.env` configuration, indexer flags, self-hosted fonts, Linux file permissions, PHP-FPM, and Caddy (HTTP/2 & HTTP/3) deployment.

---

## `.env` and `config.php`

All user configuration lives in a `.env` file placed in the app root alongside `config.php`.

```dotenv
MY_NAME="Your WhatsApp Name"
SCAN_TOKEN="your-generated-token"
```

| Key | Description |
|---|---|
| `MY_NAME` | Exact display name as it appears in `_chat.txt` for outgoing messages. `app.js` checks `msg.sender.includes(MY_NAME)` to align outgoing bubbles right. |
| `SCAN_TOKEN` | Shared token checked by `api.php` via the `X-Chronicle-Token` header (`hash_equals()`). Also falls back to `TOKEN` if `SCAN_TOKEN` is unset. |

If either value is missing in `.env`, `config.php` falls back to real OS environment variables via `getenv()`. If `SCAN_TOKEN` is empty, `api.php` rejects all requests with HTTP `403`.

### Token Generation

```bash
# Linux / macOS
openssl rand -hex 16
```

```powershell
# Windows (PowerShell)
$b = New-Object byte[] 16; [System.Security.Cryptography.RNGCryptoServiceProvider]::Create().GetBytes($b); [System.BitConverter]::ToString($b).Replace('-','').ToLower()
```

---

## Performance Constants (`app.js`)

| Constant | Default | Description |
|---|---|---|
| `MSG_CHUNK_SIZE` | `50` | Messages fetched per scroll page / `around` jump window. |
| `MAX_DOM_MSGS` | `200` | Maximum `.msg` nodes kept in the live DOM before pruning. |
| `MEDIA_CHUNK_SIZES.images` | `30` | Drawer image items per API page. |
| `MEDIA_CHUNK_SIZES.videos` | `12` | Drawer video items per API page. |
| `MEDIA_CHUNK_SIZES.audio` | `20` | Drawer audio items per API page. |
| `MEDIA_CHUNK_SIZES.docs` | `30` | Drawer file items per API page. |
| `MAX_CHAT_CACHE` | `20` | LRU cache limit for recent chats' latest message page. |
| `MAX_MEDIA_CACHE` | `40` | LRU cache limit for loaded `chat::tab` drawer lists. |
| `VOICE_SPEEDS` | `[1, 1.5, 2]` | Playback speed cycle for the voice message player. |

---

## Indexer Constants & Flags (`index_chats.php`)

Constants near the top of `index_chats.php`:

| Constant | Default | Description |
|---|---|---|
| `IMAGE_EXTS` | `jpg, jpeg, png, gif, webp` | Extensions classified as `image`. |
| `THUMB_IMAGE_EXTS` | `jpg, jpeg, png` | Image extensions for which `.jpg` thumbnails are generated (`.gif` & `.webp` skipped to preserve animation/transparency). |
| `VIDEO_EXTS` | `mp4, mov, avi, mkv` | Extensions classified as `video` (320px poster thumb via `ffmpeg`). |
| `AUDIO_EXTS` | `opus, ogg, m4a, mp3, aac, wav, weba` | Extensions classified as `audio` (duration probed via `ffprobe`; `.amr` stays `doc`). |
| `IMAGE_THUMB_MIN_BYTES` | `30720` (30 KB) | Images smaller than this skip thumbnail generation. |

Common runs:

```bash
php index_chats.php                  # Incremental (recommended after adding exports)
php index_chats.php --force          # Full rebuild (chats + thumbs + durations)
php index_chats.php --force-chats    # Re-parse chats only (keeps thumbs & durations)
php index_chats.php --prune          # Remove orphaned files in thumbs/
php index_chats.php --vacuum         # Run VACUUM and truncate WAL file
php index_chats.php --skip-thumbs    # Skip thumbnail generation
php index_chats.php --skip-audio     # Skip ffprobe audio duration probing
```

Always run `index_chats.php` as your **normal user** (not `sudo`) so newly generated files retain the right ownership for PHP-FPM and Caddy.

---

## Self-Hosted Fonts

To avoid external requests to Google Fonts, place Latin `.woff2` files in `fonts/`:

- **Inter:** `400`, `500`, `600`, `700`, `400 italic`, `700 italic`
- **JetBrains Mono:** `400`

Match the filenames in the `@font-face` rules at the top of `style.css`, set readable permissions (`chmod 755 fonts && chmod 644 fonts/*.woff2`), and remove any external Google Fonts `<link>` tags from `index.html`.

---

## Permissions (PHP-FPM + Caddy)

Because SQLite runs in WAL mode, the PHP-FPM user (`www-data` on Debian/Ubuntu) needs **write** access to `chronicle.sqlite*` and the directory containing it (for `-wal` / `-shm` files).

```bash
APP_DIR="/path/to/your/app"

# Keep your user as owner; set group to www-data for SQLite WAL writes
sudo chown -R "$USER":www-data "$APP_DIR"

# Directories readable/browsable; files readable
sudo find "$APP_DIR" -type d -exec chmod 755 {} +
sudo find "$APP_DIR" -type f -exec chmod 644 {} +

# Allow PHP-FPM group write for SQLite WAL/SHM management
sudo chmod 775 "$APP_DIR"
sudo chmod g+s "$APP_DIR"
sudo chmod 664 "$APP_DIR"/chronicle.sqlite*

# Optional: restrict .env from unrelated local users
sudo chmod 640 "$APP_DIR/.env"
```

If `$APP_DIR` lives inside a home directory with `700` permissions, allow traverse-only access on the parent (`sudo chmod o+x /home/"$USER"`).

---

## Production Deployment: Caddy v2 + PHP-FPM

### 1. Install and enable PHP-FPM

```bash
# Debian / Ubuntu example
sudo apt update && sudo apt install php-fpm php-sqlite3 ffmpeg
ls /run/php/   # note the exact .sock filename (e.g., php8.4-fpm.sock)
sudo systemctl enable --now php8.4-fpm
```

### 2. Caddyfile

Example site block (replace domain, port, TLS vars, `root *`, and socket path):

```caddyfile
your-domain.example:8000 {
    # Optional: bind to a private interface such as Tailscale
    bind {$TS_IP}
    tls {$TS_CERT} {$TS_KEY}

    root * /path/to/your/app

    # Compress text responses (HTML, JS, CSS, JSON from api.php)
    # Caddy automatically skips binary media and HTTP Range requests.
    encode zstd gzip

    # Baseline security headers
    header {
        -Server
        -X-Powered-By
        X-Content-Type-Options "nosniff"
        X-Frame-Options "DENY"
        Referrer-Policy "no-referrer"
    }

    # Correct audio MIME types for browser playback & scrubbing
    # Caddy's file_server supports Accept-Ranges: bytes & HTTP 206 natively.
    @opus path_regexp opus (?i)\.opus$
    header @opus >Content-Type "audio/ogg"

    @ogg path_regexp ogg (?i)\.ogg$
    header @ogg >Content-Type "audio/ogg"

    @m4a path_regexp m4a (?i)\.m4a$
    header @m4a >Content-Type "audio/mp4"

    # Caching rules
    @media path_regexp media (?i)\.(jpe?g|png|gif|webp|mp4|mov|avi|mkv|opus|ogg|m4a|mp3|aac|wav|pdf|woff2)$
    header @media Cache-Control "private, max-age=2592000, immutable"

    @app_assets path / /index.html /app.js /style.css
    header @app_assets Cache-Control "private, no-cache"

    @api path /api.php /config.php
    header @api Cache-Control "no-store"

    # Block dotfiles (.env, etc.), _chat.txt, SQLite DB files, and CLI scripts
    @blocked {
        not path /.well-known/*
        path_regexp sensitive (?i)(^|/)(\.|_chat\.txt$|chronicle\.sqlite|index_chats\.php$|scan\.php$)
    }
    handle @blocked {
        respond "Forbidden" 403
    }

    handle {
        php_fastcgi unix//run/php/php8.4-fpm.sock
        file_server
    }
}
```

Validate and reload:

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

### 3. HTTP/3 Verification

Caddy v2.6+ enables HTTP/3 automatically on the same port over **UDP**. Ensure your host firewall permits UDP on that port for your private interface (e.g., on UFW: `sudo ufw allow in on tailscale0 to any port 8000 proto udp`; not needed if `tailscale0` already allows `Anywhere`).

```bash
# Confirm Caddy bound UDP and advertises h3
ss -ulnp | grep 8000
curl -skI https://your-domain.example:8000/ | grep -i alt-svc
```

In browser DevTools → **Network** → enable the **Protocol** column; the first load negotiates `h2` and reads `Alt-Svc`, and subsequent reloads upgrade to `h3`.

---

## Verification Checks

```bash
# Sensitive files must return 403
curl -skI https://your-domain.example:8000/.env | head -n 1
curl -skI https://your-domain.example:8000/chronicle.sqlite | head -n 1
curl -skI https://your-domain.example:8000/index_chats.php | head -n 1

# Range (206) + MIME on a voice note
curl -skI -H "Range: bytes=0-99" "https://your-domain.example:8000/<folder>/<voice>.opus" | grep -iE 'HTTP/|content-type|accept-ranges'

# Compression on app.js
curl -skI -H "Accept-Encoding: gzip, zstd" https://your-domain.example:8000/app.js | grep -iE 'content-encoding|cache-control'
```

---

## `.gitignore` Recommendations

In addition to OS metadata files (`*.DS_Store`, `Thumbs.db`, `desktop.ini`), ignore secrets, generated runtime artifacts, and personal chat folders:

```gitignore
# Secrets & generated runtime data
.env
chronicle.sqlite
chronicle.sqlite-wal
chronicle.sqlite-shm
thumbs/

# Personal chat data — list each export folder
Alice Export/
Family Group/
```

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
