<?php
// Unified CLI-only indexer for WhatsApp exports:
//   1. Parses new/modified _chat.txt files into chronicle.sqlite (+ FTS5 + file_size)
//   2. Backfills missing file_size values for already-indexed media rows
//   3. Generates missing video (320px) & image (400px) thumbnails -> thumbs/<sha1>.jpg
//   4. Probes missing audio durations via ffprobe -> messages.duration_sec
//   5. Runs SQLite PRAGMA optimize (plus optional checkpoint / VACUUM)
//
// Flags:
//   --force        Force rebuild of chats, thumbnails, and audio durations
//   --force-chats  Force re-parse of all chats (keeps existing thumbs & durations)
//   --prune        Remove orphaned thumbnails in thumbs/ not referenced in DB
//   --vacuum       Run VACUUM and truncate WAL file after indexing
//   --skip-thumbs  Skip image & video thumbnail generation
//   --skip-audio   Skip ffprobe audio duration probing

if (PHP_SAPI !== 'cli') {
    http_response_code(403);
    exit("Run this script from the command line: php index_chats.php\n");
}

date_default_timezone_set('UTC');

$baseDir  = __DIR__;
$dbPath   = $baseDir . '/chronicle.sqlite';
$thumbDir = $baseDir . '/thumbs';

$force       = in_array('--force', $argv, true);
$forceChats  = $force || in_array('--force-chats', $argv, true);
$forceThumbs = $force;
$forceAudio  = $force;
$skipThumbs  = in_array('--skip-thumbs', $argv, true);
$skipAudio   = in_array('--skip-audio', $argv, true);
$pruneThumbs = in_array('--prune', $argv, true);
$doVacuum    = in_array('--vacuum', $argv, true);

const DATE_REGEX = '/^(\d{1,2}\/\d{1,2}\/\d{2,4}),\s*(\d{1,2}:\d{1,2}(?::\d{1,2})?(?:\s*[aApP][mM])?)\s*-\s*(.*?):\s*(.*)$/u';
const ATTACHMENT_REGEX = '/<attached:\s*([^>]+)>|([^\n\r\t]+?)\s*\(file attached\)/iu';

const IMAGE_EXTS       = ['jpg', 'jpeg', 'png', 'gif', 'webp'];
const THUMB_IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'webp']; // Skip .gif to preserve animation
const VIDEO_EXTS       = ['mp4', 'mov', 'avi', 'mkv'];
const AUDIO_EXTS       = ['opus', 'ogg', 'm4a', 'mp3', 'aac', 'wav', 'weba'];

const IMAGE_THUMB_MIN_BYTES = 30720; // Skip images smaller than 30 KB

if (!extension_loaded('pdo_sqlite')) {
    fwrite(STDERR, "Error: PHP extension 'pdo_sqlite' is not enabled.\n");
    exit(1);
}

$startAll = microtime(true);

$pdo = new PDO('sqlite:' . $dbPath, null, null, [
    PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
    PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
]);

$pdo->exec('PRAGMA journal_mode = WAL;');
$pdo->exec('PRAGMA synchronous = NORMAL;');
$pdo->exec('PRAGMA temp_store = MEMORY;');
$pdo->exec('PRAGMA busy_timeout = 5000;');

// Detect FTS5 support
$ftsEnabled = false;
try {
    $opt = $pdo->query("SELECT sqlite_compileoption_used('ENABLE_FTS5')")->fetchColumn();
    if ((int)$opt === 1) {
        $ftsEnabled = true;
    } else {
        $pdo->exec('CREATE VIRTUAL TABLE IF NOT EXISTS _fts_probe USING fts5(x); DROP TABLE _fts_probe;');
        $ftsEnabled = true;
    }
} catch (Throwable $e) {
    $ftsEnabled = false;
}

// Create schema
$pdo->exec("
    CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chats (
        id TEXT PRIMARY KEY,
        last_ts INTEGER NOT NULL DEFAULT 0,
        last_msg TEXT NOT NULL DEFAULT '',
        last_date TEXT NOT NULL DEFAULT '',
        msg_count INTEGER NOT NULL DEFAULT 0,
        chat_mtime INTEGER NOT NULL DEFAULT 0,
        chat_size INTEGER NOT NULL DEFAULT 0,
        files_hash TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        timestamp INTEGER NOT NULL,
        date_str TEXT NOT NULL,
        time_str TEXT NOT NULL,
        sender TEXT NOT NULL,
        text TEXT NOT NULL,
        clean_text TEXT NOT NULL DEFAULT '',
        is_media INTEGER NOT NULL DEFAULT 0,
        media_type TEXT,
        filename TEXT,
        is_missing INTEGER NOT NULL DEFAULT 0,
        duration_sec REAL,
        file_size INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_messages_chat_order
        ON messages(chat_id, timestamp, seq, id);

    CREATE INDEX IF NOT EXISTS idx_messages_order
        ON messages(timestamp, seq, id);

    CREATE INDEX IF NOT EXISTS idx_messages_media
        ON messages(chat_id, is_media, is_missing, media_type, timestamp, seq, id);
");

// Safe migrations for older DBs
$existingCols = [];
foreach ($pdo->query('PRAGMA table_info(messages)')->fetchAll() as $col) {
    $existingCols[$col['name']] = true;
}
if (!isset($existingCols['duration_sec'])) {
    $pdo->exec('ALTER TABLE messages ADD COLUMN duration_sec REAL;');
    echo "Added column messages.duration_sec\n";
}
if (!isset($existingCols['file_size'])) {
    $pdo->exec('ALTER TABLE messages ADD COLUMN file_size INTEGER;');
    echo "Added column messages.file_size\n";
}

if ($ftsEnabled) {
    $pdo->exec("
        CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
            sender,
            text,
            content='messages',
            content_rowid='id',
            tokenize='unicode61'
        );

        CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
            INSERT INTO messages_fts(rowid, sender, text) VALUES (new.id, new.sender, new.text);
        END;

        CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
            INSERT INTO messages_fts(messages_fts, rowid, sender, text) VALUES ('delete', old.id, old.sender, old.text);
        END;
    ");
}

$metaStmt = $pdo->prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
$metaStmt->execute(['fts_enabled', $ftsEnabled ? '1' : '0']);

// ============================================================
// STAGE 1: INDEX CHATS
// ============================================================
echo "=== Stage 1: Indexing chats ===\n";

$existing = [];
foreach ($pdo->query('SELECT id, chat_mtime, chat_size, files_hash FROM chats') as $row) {
    $existing[$row['id']] = $row;
}

$foundFolders = [];
foreach (scandir($baseDir) as $folder) {
    if ($folder === '.' || $folder === '..' || $folder[0] === '.') {
        continue;
    }
    $fullFolder = $baseDir . '/' . $folder;
    if (!is_dir($fullFolder)) {
        continue;
    }
    if (is_file($fullFolder . '/_chat.txt')) {
        $foundFolders[] = $folder;
    }
}
$foundSet = array_flip($foundFolders);

$loadDurStmt    = $pdo->prepare("SELECT filename, duration_sec FROM messages WHERE chat_id = ? AND media_type = 'audio' AND duration_sec IS NOT NULL");
$deleteMsgsStmt = $pdo->prepare('DELETE FROM messages WHERE chat_id = ?');
$deleteChatStmt = $pdo->prepare('DELETE FROM chats WHERE id = ?');
$upsertChatStmt = $pdo->prepare("
    INSERT OR REPLACE INTO chats (id, last_ts, last_msg, last_date, msg_count, chat_mtime, chat_size, files_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
");
$insertMsgStmt = $pdo->prepare("
    INSERT INTO messages (chat_id, seq, timestamp, date_str, time_str, sender, text, clean_text, is_media, media_type, filename, is_missing, duration_sec, file_size)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
");

$removedCount = 0;
foreach ($existing as $chatId => $_) {
    if (!isset($foundSet[$chatId])) {
        $pdo->beginTransaction();
        $deleteMsgsStmt->execute([$chatId]); // Explicit delete fires FTS5 trigger
        $deleteChatStmt->execute([$chatId]);
        $pdo->commit();
        echo "Removed missing chat: {$chatId}\n";
        $removedCount++;
    }
}

$indexedCount = 0;
$skippedChats = 0;

foreach ($foundFolders as $folder) {
    $fullFolder = $baseDir . '/' . $folder;
    $chatFile   = $fullFolder . '/_chat.txt';

    clearstatcache(true, $chatFile);
    $mtime = filemtime($chatFile);
    $size  = filesize($chatFile);

    $cleanFiles = [];
    foreach (scandir($fullFolder) as $f) {
        if ($f !== '.' && $f !== '..') {
            $cleanFiles[] = $f;
        }
    }
    sort($cleanFiles);
    $filesHash = sha1(implode("\0", $cleanFiles));

    if (
        !$forceChats &&
        isset($existing[$folder]) &&
        (int)$existing[$folder]['chat_mtime'] === $mtime &&
        (int)$existing[$folder]['chat_size'] === $size &&
        $existing[$folder]['files_hash'] === $filesHash
    ) {
        $skippedChats++;
        continue;
    }

    // Build O(1) lookup tables for attachment matching
    $exactMap = [];
    $lowerMap = [];
    foreach ($cleanFiles as $f) {
        $exactMap[$f] = true;
        $lowerMap[strtolower($f)] = $f;
    }

    $t0 = microtime(true);
    echo "Indexing: {$folder} ... ";

    $fh = fopen($chatFile, 'rb');
    if ($fh === false) {
        echo "SKIP (could not open _chat.txt)\n";
        continue;
    }

    // Preserve previously probed audio durations unless --force was passed
    $savedDurations = [];
    if (!$forceAudio) {
        $loadDurStmt->execute([$folder]);
        foreach ($loadDurStmt->fetchAll() as $dr) {
            if ($dr['filename'] !== null) {
                $savedDurations[$dr['filename']] = (float)$dr['duration_sec'];
            }
        }
    }

    $pdo->beginTransaction();
    try {
        $deleteMsgsStmt->execute([$folder]);

        $currentMsg = null;
        $seq        = 0;
        $lastTs     = 0;
        $lastMsg    = '';
        $lastDate   = '';

        $flushMsg = function (&$msg) use (
            $folder, $fullFolder, &$seq, &$lastTs, &$lastMsg, &$lastDate,
            $exactMap, $lowerMap, $savedDurations, $insertMsgStmt
        ) {
            if ($msg === null) return;

            $ts          = parseDateString($msg['date'], $msg['time']);
            $text        = $msg['text'];
            $cleanText   = '';
            $isMedia     = 0;
            $mediaType   = null;
            $filename    = null;
            $isMissing   = 0;
            $durationSec = null;
            $fileSize    = null;

            if (preg_match(ATTACHMENT_REGEX, $text, $am)) {
                $isMedia = 1;
                $rawName = ($am[1] !== '' ? $am[1] : ($am[2] ?? ''));
                $filename = stripInvisible($rawName);
                $cleanText = trim(str_replace($am[0], '', $text));

                if (isset($exactMap[$filename])) {
                    $isMissing = 0;
                } else {
                    $lowerKey = strtolower($filename);
                    if (isset($lowerMap[$lowerKey])) {
                        $filename = $lowerMap[$lowerKey];
                        $isMissing = 0;
                    } else {
                        $isMissing = 1;
                    }
                }

                if (!$isMissing) {
                    $fullMediaPath = $fullFolder . '/' . $filename;
                    $fs = @filesize($fullMediaPath);
                    if ($fs !== false) {
                        $fileSize = (int)$fs;
                    }

                    $ext = strtolower(pathinfo($filename, PATHINFO_EXTENSION));
                    if (in_array($ext, IMAGE_EXTS, true)) {
                        $mediaType = 'image';
                    } elseif (in_array($ext, VIDEO_EXTS, true)) {
                        $mediaType = 'video';
                    } elseif (in_array($ext, AUDIO_EXTS, true)) {
                        $mediaType = 'audio';
                        if (isset($savedDurations[$filename])) {
                            $durationSec = $savedDurations[$filename];
                        }
                    } else {
                        $mediaType = 'doc';
                    }
                }
            }

            $insertMsgStmt->execute([
                $folder,
                $seq,
                $ts,
                $msg['date'],
                $msg['time'],
                $msg['sender'],
                $text,
                $cleanText,
                $isMedia,
                $mediaType,
                $filename,
                $isMissing,
                $durationSec,
                $fileSize,
            ]);

            $lastTs   = $ts;
            $lastMsg  = $text;
            $lastDate = $msg['date'];
            $seq++;
            $msg = null;
        };

        while (($line = fgets($fh)) !== false) {
            $line = rtrim($line, "\r\n");
            $cleanLine = ltrimInvisible($line);

            if (preg_match(DATE_REGEX, $cleanLine, $m)) {
                $flushMsg($currentMsg);
                $currentMsg = [
                    'date'   => $m[1],
                    'time'   => $m[2],
                    'sender' => trim($m[3]),
                    'text'   => trim($m[4]),
                ];
            } elseif ($currentMsg !== null) {
                $currentMsg['text'] .= "\n" . trim($line);
            }
        }
        $flushMsg($currentMsg);
        fclose($fh);

        $upsertChatStmt->execute([
            $folder,
            $lastTs,
            $lastMsg,
            $lastDate,
            $seq,
            $mtime,
            $size,
            $filesHash,
        ]);

        $pdo->commit();
        $dt = number_format(microtime(true) - $t0, 2);
        echo "{$seq} messages ({$dt}s)\n";
        $indexedCount++;
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        if (is_resource($fh)) fclose($fh);
        fwrite(STDERR, "FAILED ({$e->getMessage()})\n");
    }
}

// Backfill file_size for any previously indexed media rows missing it
$missingSizes = $pdo->query("
    SELECT DISTINCT chat_id, filename
    FROM messages
    WHERE is_media = 1
      AND is_missing = 0
      AND filename IS NOT NULL
      AND file_size IS NULL
")->fetchAll();

if (!empty($missingSizes)) {
    $updateSizeStmt = $pdo->prepare('UPDATE messages SET file_size = ? WHERE chat_id = ? AND filename = ?');
    $sizeBackfilled = 0;
    $pdo->beginTransaction();
    try {
        foreach ($missingSizes as $ms) {
            $path = $baseDir . '/' . $ms['chat_id'] . '/' . $ms['filename'];
            $fs = @filesize($path);
            if ($fs !== false) {
                $updateSizeStmt->execute([(int)$fs, $ms['chat_id'], $ms['filename']]);
                $sizeBackfilled++;
            }
        }
        $pdo->commit();
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        fwrite(STDERR, "file_size backfill error: {$e->getMessage()}\n");
    }
    echo "Backfilled file_size for {$sizeBackfilled} media files.\n";
}

echo sprintf(
    "Chats summary — Indexed: %d, Skipped: %d, Removed: %d, FTS5: %s\n\n",
    $indexedCount,
    $skippedChats,
    $removedCount,
    $ftsEnabled ? 'ON' : 'OFF (LIKE fallback)'
);

// ============================================================
// STAGE 2: VIDEO & IMAGE THUMBNAILS
// ============================================================
$vidThumbGen = 0;
$imgThumbGen = 0;
$thumbSkip   = 0;
$thumbFail   = 0;
$thumbPruned = 0;

if ($skipThumbs) {
    echo "=== Stage 2: Thumbnails (skipped via --skip-thumbs) ===\n\n";
} else {
    echo "=== Stage 2: Video & image thumbnails ===\n";
    $ffmpeg = findBinary('ffmpeg');
    $magick = findImageMagick();

    if ($ffmpeg === null && $magick === null) {
        fwrite(STDERR, "Warning: Neither ffmpeg nor ImageMagick found — skipping thumbnails.\n\n");
    } elseif (!is_dir($thumbDir) && !mkdir($thumbDir, 0755, true) && !is_dir($thumbDir)) {
        fwrite(STDERR, "Warning: Could not create {$thumbDir} — skipping thumbnails.\n\n");
    } else {
        $mediaRows = $pdo->query("
            SELECT DISTINCT chat_id, filename, media_type, file_size
            FROM messages
            WHERE is_media = 1
              AND is_missing = 0
              AND media_type IN ('video', 'image')
              AND filename IS NOT NULL
        ")->fetchAll();

        $validSet = [];
        foreach ($mediaRows as $row) {
            $folder    = $row['chat_id'];
            $filename  = $row['filename'];
            $type      = $row['media_type'];
            $srcPath   = $baseDir . '/' . $folder . '/' . $filename;
            $thumbName = sha1($folder . "\0" . $filename) . '.jpg';
            $dstPath   = $thumbDir . '/' . $thumbName;

            if ($type === 'video') {
                $validSet[$thumbName] = true;

                if (!$forceThumbs && is_file($dstPath) && filesize($dstPath) > 0) {
                    $thumbSkip++;
                    continue;
                }
                if ($ffmpeg === null || !is_file($srcPath)) {
                    $thumbFail++;
                    continue;
                }

                $ok = extractVideoFrame($ffmpeg, $srcPath, $dstPath, '0.1');
                if (!$ok) {
                    $ok = extractVideoFrame($ffmpeg, $srcPath, $dstPath, '0');
                }

                if ($ok) {
                    @chmod($dstPath, 0644);
                    $vidThumbGen++;
                    echo "Video thumb OK: {$folder}/{$filename}\n";
                } else {
                    if (is_file($dstPath)) @unlink($dstPath);
                    $thumbFail++;
                    fwrite(STDERR, "Video thumb FAIL: {$folder}/{$filename}\n");
                }
            } else {
                // Image thumbnail (skip animated GIFs and tiny files)
                $ext = strtolower(pathinfo($filename, PATHINFO_EXTENSION));
                if (!in_array($ext, THUMB_IMAGE_EXTS, true)) {
                    $thumbSkip++;
                    continue;
                }

                $srcSize = $row['file_size'] !== null ? (int)$row['file_size'] : (@filesize($srcPath) ?: 0);
                if ($srcSize > 0 && $srcSize < IMAGE_THUMB_MIN_BYTES) {
                    $thumbSkip++;
                    continue;
                }

                $validSet[$thumbName] = true;

                if (!$forceThumbs && is_file($dstPath) && filesize($dstPath) > 0) {
                    $thumbSkip++;
                    continue;
                }
                if (!is_file($srcPath)) {
                    $thumbFail++;
                    continue;
                }

                $ok = extractImageThumb($magick, $ffmpeg, $srcPath, $dstPath);
                if ($ok && $srcSize > 0 && filesize($dstPath) >= $srcSize) {
                    // Don't keep a thumbnail larger than the original image
                    @unlink($dstPath);
                    $thumbSkip++;
                } elseif ($ok) {
                    @chmod($dstPath, 0644);
                    $imgThumbGen++;
                } else {
                    if (is_file($dstPath)) @unlink($dstPath);
                    $thumbFail++;
                    fwrite(STDERR, "Image thumb FAIL: {$folder}/{$filename}\n");
                }
            }
        }

        if ($pruneThumbs || $removedCount > 0) {
            foreach (scandir($thumbDir) as $f) {
                if ($f === '.' || $f === '..' || !str_ends_with($f, '.jpg')) continue;
                if (!isset($validSet[$f])) {
                    @unlink($thumbDir . '/' . $f);
                    $thumbPruned++;
                }
            }
        }

        echo sprintf(
            "Thumbs summary — Video: %d, Image: %d, Skipped: %d, Failed: %d, Pruned: %d\n\n",
            $vidThumbGen,
            $imgThumbGen,
            $thumbSkip,
            $thumbFail,
            $thumbPruned
        );
    }
}

// ============================================================
// STAGE 3: AUDIO DURATIONS (ffprobe)
// ============================================================
$audioUpdated = 0;
$audioFailed  = 0;

if ($skipAudio) {
    echo "=== Stage 3: Audio durations (skipped via --skip-audio) ===\n\n";
} else {
    echo "=== Stage 3: Audio durations ===\n";
    $ffprobe = findBinary('ffprobe');
    if ($ffprobe === null) {
        fwrite(STDERR, "Warning: ffprobe not found in PATH — skipping audio durations.\n\n");
    } else {
        $audioSql = $forceAudio
            ? "SELECT DISTINCT chat_id, filename FROM messages
               WHERE is_media = 1 AND is_missing = 0 AND media_type = 'audio' AND filename IS NOT NULL"
            : "SELECT DISTINCT chat_id, filename FROM messages
               WHERE is_media = 1 AND is_missing = 0 AND media_type = 'audio' AND filename IS NOT NULL
                 AND duration_sec IS NULL";

        $audioFiles = $pdo->query($audioSql)->fetchAll();

        if (empty($audioFiles)) {
            echo "Audio summary — All durations already indexed.\n\n";
        } else {
            $updateDurStmt = $pdo->prepare("
                UPDATE messages
                SET duration_sec = ?
                WHERE chat_id = ? AND filename = ? AND media_type = 'audio'
            ");

            $pdo->beginTransaction();
            try {
                foreach ($audioFiles as $a) {
                    $folder   = $a['chat_id'];
                    $filename = $a['filename'];
                    $srcPath  = $baseDir . '/' . $folder . '/' . $filename;

                    if (!is_file($srcPath)) {
                        $audioFailed++;
                        continue;
                    }

                    $dur = probeDuration($ffprobe, $srcPath);
                    if ($dur !== null) {
                        $updateDurStmt->execute([$dur, $folder, $filename]);
                        $audioUpdated++;
                    } else {
                        $audioFailed++;
                        fwrite(STDERR, "Duration FAIL: {$folder}/{$filename}\n");
                    }
                }
                $pdo->commit();
            } catch (Throwable $e) {
                if ($pdo->inTransaction()) $pdo->rollBack();
                fwrite(STDERR, "Duration stage error: {$e->getMessage()}\n");
            }

            echo sprintf(
                "Audio summary — Updated: %d, Failed: %d\n\n",
                $audioUpdated,
                $audioFailed
            );
        }
    }
}

// ============================================================
// STAGE 4: SQLITE HOUSEKEEPING
// ============================================================
echo "=== Stage 4: SQLite optimize ===\n";
if ($doVacuum) {
    echo "Running VACUUM ...\n";
    $pdo->exec('VACUUM;');
}
$pdo->exec('PRAGMA optimize;');
if ($doVacuum || $removedCount > 0 || $force) {
    $pdo->exec('PRAGMA wal_checkpoint(TRUNCATE);');
}

$totalTime = number_format(microtime(true) - $startAll, 2);
echo "All done in {$totalTime}s.\n";

// ============================================================
// HELPERS
// ============================================================
function findBinary(string $name): ?string {
    $out = [];
    $code = 0;
    exec('command -v ' . escapeshellarg($name) . ' 2>/dev/null', $out, $code);
    if ($code === 0 && !empty($out)) {
        return trim($out[0]);
    }
    return null;
}

function findImageMagick(): ?string {
    $magick = findBinary('magick');
    if ($magick !== null) {
        return $magick;
    }
    $convert = findBinary('convert');
    if ($convert !== null) {
        $out = [];
        $code = 0;
        exec(escapeshellarg($convert) . ' -version 2>/dev/null', $out, $code);
        if ($code === 0 && stripos(implode("\n", $out), 'ImageMagick') !== false) {
            return $convert;
        }
    }
    return null;
}

function extractVideoFrame(string $ffmpeg, string $srcPath, string $dstPath, string $seek): bool {
    $cmd = sprintf(
        '%s -loglevel error -y -ss %s -i %s -frames:v 1 -vf %s -q:v 6 %s 2>&1',
        escapeshellarg($ffmpeg),
        escapeshellarg($seek),
        escapeshellarg($srcPath),
        escapeshellarg("scale='min(320,iw)':-2"),
        escapeshellarg($dstPath)
    );
    $out = [];
    $code = 0;
    exec($cmd, $out, $code);
    return $code === 0 && is_file($dstPath) && filesize($dstPath) > 0;
}

function extractImageThumb(?string $magick, ?string $ffmpeg, string $srcPath, string $dstPath): bool {
    if ($magick !== null) {
        // [0] avoids multi-frame output on animated WebP; -auto-orient fixes phone EXIF rotation
        $cmd = sprintf(
            '%s %s -auto-orient -background %s -flatten -thumbnail %s -strip -quality 82 %s 2>&1',
            escapeshellarg($magick),
            escapeshellarg($srcPath . '[0]'),
            escapeshellarg('#202c33'),
            escapeshellarg('400x400>'),
            escapeshellarg($dstPath)
        );
        $out = [];
        $code = 0;
        exec($cmd, $out, $code);
        if ($code === 0 && is_file($dstPath) && filesize($dstPath) > 0) {
            return true;
        }
    }

    if ($ffmpeg !== null) {
        $cmd = sprintf(
            '%s -loglevel error -y -i %s -frames:v 1 -vf %s -q:v 5 %s 2>&1',
            escapeshellarg($ffmpeg),
            escapeshellarg($srcPath),
            escapeshellarg("scale='min(400,iw)':-2"),
            escapeshellarg($dstPath)
        );
        $out = [];
        $code = 0;
        exec($cmd, $out, $code);
        return $code === 0 && is_file($dstPath) && filesize($dstPath) > 0;
    }

    return false;
}

function probeDuration(string $ffprobe, string $srcPath): ?float {
    $cmd = sprintf(
        '%s -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 %s 2>/dev/null',
        escapeshellarg($ffprobe),
        escapeshellarg($srcPath)
    );
    $out = [];
    $code = 0;
    exec($cmd, $out, $code);
    if ($code === 0 && isset($out[0]) && is_numeric(trim($out[0]))) {
        $val = (float)trim($out[0]);
        if ($val > 0) return $val;
    }

    $cmd2 = sprintf(
        '%s -v error -select_streams a:0 -show_entries stream=duration -of default=noprint_wrappers=1:nokey=1 %s 2>/dev/null',
        escapeshellarg($ffprobe),
        escapeshellarg($srcPath)
    );
    $out2 = [];
    $code2 = 0;
    exec($cmd2, $out2, $code2);
    if ($code2 === 0 && isset($out2[0]) && is_numeric(trim($out2[0]))) {
        $val = (float)trim($out2[0]);
        if ($val > 0) return $val;
    }

    return null;
}

function ltrimInvisible(string $str): string {
    return preg_replace('/^[\x{200B}-\x{200F}\x{202A}-\x{202E}\x{2060}\x{FEFF}\s]+/u', '', $str) ?? $str;
}

function stripInvisible(string $str): string {
    return trim(preg_replace('/[\x{200B}-\x{200F}\x{202A}-\x{202E}\x{2060}\x{FEFF}]/u', '', $str) ?? $str);
}

function parseDateString(string $dateStr, string $timeStr): int {
    $parts = explode('/', $dateStr);
    if (count($parts) < 3) return 0;

    $day   = (int)$parts[0];
    $month = (int)$parts[1];
    $year  = (int)$parts[2];
    if ($year < 100) $year += 2000;

    $cleanTime = preg_replace('/[^\d:]/', '', $timeStr) ?? '';
    $timeParts = explode(':', $cleanTime);
    $hour = (int)($timeParts[0] ?? 0);
    $min  = (int)($timeParts[1] ?? 0);
    $sec  = (int)($timeParts[2] ?? 0);

    $isPM = preg_match('/pm/i', $timeStr) === 1;
    $isAM = preg_match('/am/i', $timeStr) === 1;
    if ($isPM && $hour < 12) {
        $hour += 12;
    } elseif ($isAM && $hour === 12) {
        $hour = 0;
    }

    $ts = mktime($hour, $min, $sec, $month, $day, $year);
    return $ts === false ? 0 : $ts;
}
