<?php
// CLI-only indexer for WhatsApp exports -> chronicle.sqlite
if (PHP_SAPI !== 'cli') {
    http_response_code(403);
    exit("Run this script from the command line: php index_chats.php\n");
}

date_default_timezone_set('UTC');

$baseDir = __DIR__;
$dbPath  = $baseDir . '/chronicle.sqlite';
$force   = in_array('--force', $argv, true);

const DATE_REGEX = '/^(\d{1,2}\/\d{1,2}\/\d{2,4}),\s*(\d{1,2}:\d{1,2}(?::\d{1,2})?(?:\s*[aApP][mM])?)\s*-\s*(.*?):\s*(.*)$/u';
const ATTACHMENT_REGEX = '/<attached:\s*([^>]+)>|([^\n\r\t]+?)\s*\(file attached\)/iu';

const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'gif', 'webp'];
const VIDEO_EXTS = ['mp4', 'mov', 'avi', 'mkv'];
const AUDIO_EXTS = ['opus', 'ogg', 'm4a', 'mp3', 'aac', 'wav', 'weba'];

// Ensure PHP has PDO SQLite enabled
if (!extension_loaded('pdo_sqlite')) {
    fwrite(STDERR, "Error: PHP extension 'pdo_sqlite' is not enabled.\n");
    exit(1);
}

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
        // Fallback probe in case compile option isn't reported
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
        is_missing INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_messages_chat_order
        ON messages(chat_id, timestamp, seq, id);

    CREATE INDEX IF NOT EXISTS idx_messages_order
        ON messages(timestamp, seq, id);

    CREATE INDEX IF NOT EXISTS idx_messages_media
        ON messages(chat_id, is_media, is_missing, media_type, timestamp, seq, id);
");

// Ensure duration_sec column exists on older DBs
$hasDurCol = false;
foreach ($pdo->query('PRAGMA table_info(messages)')->fetchAll() as $col) {
    if ($col['name'] === 'duration_sec') {
        $hasDurCol = true;
        break;
    }
}
if (!$hasDurCol) {
    $pdo->exec('ALTER TABLE messages ADD COLUMN duration_sec REAL;');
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

// Load existing chat fingerprints
$existing = [];
foreach ($pdo->query('SELECT id, chat_mtime, chat_size, files_hash FROM chats') as $row) {
    $existing[$row['id']] = $row;
}

// Discover folders with _chat.txt
$foundFolders = [];
$items = scandir($baseDir);
foreach ($items as $folder) {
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

// Prepare statements
$deleteMsgsStmt = $pdo->prepare('DELETE FROM messages WHERE chat_id = ?');
$deleteChatStmt = $pdo->prepare('DELETE FROM chats WHERE id = ?');
$upsertChatStmt = $pdo->prepare("
    INSERT OR REPLACE INTO chats (id, last_ts, last_msg, last_date, msg_count, chat_mtime, chat_size, files_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
");
$insertMsgStmt = $pdo->prepare("
    INSERT INTO messages (chat_id, seq, timestamp, date_str, time_str, sender, text, clean_text, is_media, media_type, filename, is_missing)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
");

// Remove deleted folders from DB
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

// Index new or modified folders
$indexedCount = 0;
$skippedCount = 0;
$startAll = microtime(true);

foreach ($foundFolders as $folder) {
    $fullFolder = $baseDir . '/' . $folder;
    $chatFile   = $fullFolder . '/_chat.txt';

    clearstatcache(true, $chatFile);
    $mtime = filemtime($chatFile);
    $size  = filesize($chatFile);

    $rawFiles = scandir($fullFolder);
    $cleanFiles = [];
    foreach ($rawFiles as $f) {
        if ($f !== '.' && $f !== '..') {
            $cleanFiles[] = $f;
        }
    }
    sort($cleanFiles);
    $filesHash = sha1(implode("\0", $cleanFiles));

    if (
        !$force &&
        isset($existing[$folder]) &&
        (int)$existing[$folder]['chat_mtime'] === $mtime &&
        (int)$existing[$folder]['chat_size'] === $size &&
        $existing[$folder]['files_hash'] === $filesHash
    ) {
        $skippedCount++;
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

    $pdo->beginTransaction();
    try {
        // Clear old rows first so FTS5 stays in sync
        $deleteMsgsStmt->execute([$folder]);

        $currentMsg = null;
        $seq = 0;
        $lastTs = 0;
        $lastMsg = '';
        $lastDate = '';

        $flushMsg = function (&$msg) use (
            $folder, &$seq, &$lastTs, &$lastMsg, &$lastDate,
            $exactMap, $lowerMap, $insertMsgStmt
        ) {
            if ($msg === null) return;

            $ts = parseDateString($msg['date'], $msg['time']);
            $text = $msg['text'];
            $cleanText = '';
            $isMedia = 0;
            $mediaType = null;
            $filename = null;
            $isMissing = 0;

            if (preg_match(ATTACHMENT_REGEX, $text, $am)) {
                $isMedia = 1;
                $rawName = ($am[1] !== '' ? $am[1] : ($am[2] ?? ''));
                $rawName = stripInvisible($rawName);
                $filename = $rawName;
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
                    $ext = strtolower(pathinfo($filename, PATHINFO_EXTENSION));
                    if (in_array($ext, IMAGE_EXTS, true)) {
                        $mediaType = 'image';
                    } elseif (in_array($ext, VIDEO_EXTS, true)) {
                        $mediaType = 'video';
                    } elseif (in_array($ext, AUDIO_EXTS, true)) {
                        $mediaType = 'audio';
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
            ]);

            $lastTs = $ts;
            $lastMsg = $text;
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
        $pdo->rollBack();
        if (is_resource($fh)) fclose($fh);
        fwrite(STDERR, "FAILED ({$e->getMessage()})\n");
    }
}

$totalTime = number_format(microtime(true) - $startAll, 2);
echo sprintf(
    "\nDone in %ss — Indexed: %d, Skipped (unchanged): %d, Removed: %d, FTS5: %s\n",
    $totalTime,
    $indexedCount,
    $skippedCount,
    $removedCount,
    $ftsEnabled ? 'ON' : 'OFF (LIKE fallback)'
);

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
