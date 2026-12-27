<?php
header('Content-Type: application/json; charset=utf-8');

require_once __DIR__ . '/config.php';

$expectedToken = SCAN_TOKEN;
$providedToken = $_SERVER['HTTP_X_CHRONICLE_TOKEN'] ?? '';

if ($expectedToken === '' || !hash_equals($expectedToken, $providedToken)) {
    http_response_code(403);
    echo json_encode(['error' => 'Forbidden']);
    exit;
}

$dbPath = __DIR__ . '/chronicle.sqlite';
if (!is_file($dbPath)) {
    http_response_code(500);
    echo json_encode(['error' => 'Database not found. Run: php index_chats.php']);
    exit;
}

try {
    $pdo = new PDO('sqlite:' . $dbPath, null, null, [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
    ]);
    $pdo->exec('PRAGMA query_only = ON;');
    $pdo->exec('PRAGMA busy_timeout = 3000;');
} catch (Throwable $e) {
    http_response_code(500);
    echo json_encode(['error' => 'Failed to open database']);
    exit;
}

$action = $_GET['action'] ?? 'list';

switch ($action) {
    case 'list':
        handleList($pdo);
        break;
    case 'messages':
        handleMessages($pdo);
        break;
    case 'around':
        handleAround($pdo);
        break;
    case 'search':
        handleSearch($pdo);
        break;
    case 'media':
        handleMedia($pdo);
        break;
    default:
        http_response_code(400);
        echo json_encode(['error' => 'Unknown action']);
        break;
}

function getFoldersParam(): array {
    $raw = $_GET['folders'] ?? [];
    if (is_string($raw)) {
        $raw = [$raw];
    }
    if (!is_array($raw)) {
        return [];
    }
    $clean = [];
    foreach ($raw as $f) {
        if (is_string($f) && $f !== '') {
            $clean[] = $f;
        }
    }
    return array_values(array_unique($clean));
}

function placeholders(int $count): string {
    return implode(',', array_fill(0, $count, '?'));
}

function getThumbPath(string $folder, string $filename): ?string {
    $thumbFile = sha1($folder . "\0" . $filename) . '.jpg';
    if (is_file(__DIR__ . '/thumbs/' . $thumbFile)) {
        return 'thumbs/' . $thumbFile;
    }
    return null;
}

function getDocFileSize(string $folder, string $filename): ?int {
    $path = __DIR__ . '/' . $folder . '/' . $filename;
    if (!is_file($path)) {
        return null;
    }
    $size = @filesize($path);
    return $size === false ? null : (int)$size;
}

function formatMessageRow(array $row): array {
    return [
        'id'           => (int)$row['id'],
        'folder'       => $row['chat_id'],
        'sourceFolder' => $row['chat_id'],
        'date'         => $row['date_str'],
        'time'         => $row['time_str'],
        'timestamp'    => (int)$row['timestamp'],
        'seq'          => (int)$row['seq'],
        'sender'       => $row['sender'],
        'text'         => $row['text'],
        'cleanText'    => $row['clean_text'],
        'isMedia'      => (bool)$row['is_media'],
        'mediaType'    => $row['media_type'],
        'filename'     => $row['filename'],
        'isMissing'    => (bool)$row['is_missing'],
        'thumb'        => (in_array($row['media_type'], ['video', 'image'], true) && !$row['is_missing'] && !empty($row['filename']))
            ? getThumbPath($row['chat_id'], $row['filename'])
            : null,
        'duration'     => (isset($row['duration_sec']) && $row['duration_sec'] !== null && (float)$row['duration_sec'] > 0)
            ? (float)$row['duration_sec']
            : null,
        'fileSize'     => ($row['media_type'] === 'doc' && isset($row['file_size']) && $row['file_size'] !== null)
            ? (int)$row['file_size']
            : null,
    ];
}

function dedupeMergedRows(array $rows): array {
    $result = [];
    $prev = null;
    foreach ($rows as $row) {
        if (
            $prev !== null &&
            $row['date_str'] === $prev['date_str'] &&
            $row['time_str'] === $prev['time_str'] &&
            $row['sender'] === $prev['sender'] &&
            $row['text'] === $prev['text']
        ) {
            continue;
        }
        $result[] = $row;
        $prev = $row;
    }
    return $result;
}

function makeCursor(?array $row): ?array {
    if (!$row) return null;
    return [
        'ts'  => (int)$row['timestamp'],
        'seq' => (int)$row['seq'],
        'id'  => (int)$row['id'],
    ];
}

function hasRowBefore(PDO $pdo, array $folders, array $cursor): bool {
    $in = placeholders(count($folders));
    $sql = "SELECT 1 FROM messages
            WHERE chat_id IN ($in) AND (timestamp, seq, id) < (?, ?, ?)
            LIMIT 1";
    $stmt = $pdo->prepare($sql);
    $stmt->execute(array_merge($folders, [$cursor['ts'], $cursor['seq'], $cursor['id']]));
    return $stmt->fetchColumn() !== false;
}

function hasRowAfter(PDO $pdo, array $folders, array $cursor): bool {
    $in = placeholders(count($folders));
    $sql = "SELECT 1 FROM messages
            WHERE chat_id IN ($in) AND (timestamp, seq, id) > (?, ?, ?)
            LIMIT 1";
    $stmt = $pdo->prepare($sql);
    $stmt->execute(array_merge($folders, [$cursor['ts'], $cursor['seq'], $cursor['id']]));
    return $stmt->fetchColumn() !== false;
}

function handleList(PDO $pdo): void {
    $rows = $pdo->query("
        SELECT id, last_ts, last_msg, last_date, msg_count
        FROM chats
        ORDER BY last_ts DESC, id ASC
    ")->fetchAll();

    $out = array_map(function ($r) {
        return [
            'id'        => $r['id'],
            'timestamp' => (int)$r['last_ts'],
            'lastMsg'   => $r['last_msg'],
            'lastDate'  => $r['last_date'],
            'msgCount'  => (int)$r['msg_count'],
        ];
    }, $rows);

    echo json_encode($out, JSON_UNESCAPED_UNICODE);
}

function handleMessages(PDO $pdo): void {
    $folders = getFoldersParam();
    if (empty($folders)) {
        http_response_code(400);
        echo json_encode(['error' => 'Missing folders parameter']);
        return;
    }

    $dir   = $_GET['dir'] ?? 'latest';
    $limit = max(1, min(200, (int)($_GET['limit'] ?? 50)));
    $fetch = $limit + 1;
    $in    = placeholders(count($folders));

    $hasMoreBefore = false;
    $hasMoreAfter  = false;

    if ($dir === 'before') {
        $cts  = (int)($_GET['cursor_ts'] ?? 0);
        $cseq = (int)($_GET['cursor_seq'] ?? 0);
        $cid  = (int)($_GET['cursor_id'] ?? 0);

        $sql = "SELECT * FROM messages
                WHERE chat_id IN ($in) AND (timestamp, seq, id) < (?, ?, ?)
                ORDER BY timestamp DESC, seq DESC, id DESC
                LIMIT ?";
        $stmt = $pdo->prepare($sql);
        $stmt->execute(array_merge($folders, [$cts, $cseq, $cid, $fetch]));
        $rows = $stmt->fetchAll();

        if (count($rows) > $limit) {
            array_pop($rows);
            $hasMoreBefore = true;
        }
        $rows = array_reverse($rows);
        $hasMoreAfter = true;
    } elseif ($dir === 'after') {
        $cts  = (int)($_GET['cursor_ts'] ?? 0);
        $cseq = (int)($_GET['cursor_seq'] ?? 0);
        $cid  = (int)($_GET['cursor_id'] ?? 0);

        $sql = "SELECT * FROM messages
                WHERE chat_id IN ($in) AND (timestamp, seq, id) > (?, ?, ?)
                ORDER BY timestamp ASC, seq ASC, id ASC
                LIMIT ?";
        $stmt = $pdo->prepare($sql);
        $stmt->execute(array_merge($folders, [$cts, $cseq, $cid, $fetch]));
        $rows = $stmt->fetchAll();

        if (count($rows) > $limit) {
            array_pop($rows);
            $hasMoreAfter = true;
        }
        $hasMoreBefore = true;
    } else {
        // 'latest'
        $sql = "SELECT * FROM messages
                WHERE chat_id IN ($in)
                ORDER BY timestamp DESC, seq DESC, id DESC
                LIMIT ?";
        $stmt = $pdo->prepare($sql);
        $stmt->execute(array_merge($folders, [$fetch]));
        $rows = $stmt->fetchAll();

        if (count($rows) > $limit) {
            array_pop($rows);
            $hasMoreBefore = true;
        }
        $rows = array_reverse($rows);
        $hasMoreAfter = false;
    }

    // Track cursors from raw rows BEFORE merged deduplication
    $firstCursor = !empty($rows) ? makeCursor($rows[0]) : null;
    $lastCursor  = !empty($rows) ? makeCursor($rows[count($rows) - 1]) : null;

    if (count($folders) > 1 && count($rows) > 1) {
        $rows = dedupeMergedRows($rows);
    }

    echo json_encode([
        'messages'        => array_map('formatMessageRow', $rows),
        'has_more_before' => $hasMoreBefore,
        'has_more_after'  => $hasMoreAfter,
        'first_cursor'    => $firstCursor,
        'last_cursor'     => $lastCursor,
    ], JSON_UNESCAPED_UNICODE);
}

function handleAround(PDO $pdo): void {
    $folders = getFoldersParam();
    $msgId   = (int)($_GET['msg_id'] ?? 0);
    $limit   = max(10, min(200, (int)($_GET['limit'] ?? 50)));

    if (empty($folders) || $msgId <= 0) {
        http_response_code(400);
        echo json_encode(['error' => 'Missing folders or msg_id parameter']);
        return;
    }

    $in = placeholders(count($folders));
    $targetStmt = $pdo->prepare("SELECT * FROM messages WHERE id = ? AND chat_id IN ($in) LIMIT 1");
    $targetStmt->execute(array_merge([$msgId], $folders));
    $target = $targetStmt->fetch();

    if (!$target) {
        http_response_code(404);
        echo json_encode(['error' => 'Message not found']);
        return;
    }

    $half = intdiv($limit, 2);
    $tts  = (int)$target['timestamp'];
    $tseq = (int)$target['seq'];
    $tid  = (int)$target['id'];

    $beforeStmt = $pdo->prepare("
        SELECT * FROM messages
        WHERE chat_id IN ($in) AND (timestamp, seq, id) < (?, ?, ?)
        ORDER BY timestamp DESC, seq DESC, id DESC
        LIMIT ?
    ");
    $beforeStmt->execute(array_merge($folders, [$tts, $tseq, $tid, $half]));
    $before = array_reverse($beforeStmt->fetchAll());

    $afterLimit = max(1, $limit - count($before) - 1);
    $afterStmt = $pdo->prepare("
        SELECT * FROM messages
        WHERE chat_id IN ($in) AND (timestamp, seq, id) > (?, ?, ?)
        ORDER BY timestamp ASC, seq ASC, id ASC
        LIMIT ?
    ");
    $afterStmt->execute(array_merge($folders, [$tts, $tseq, $tid, $afterLimit]));
    $after = $afterStmt->fetchAll();

    // If near the end of chat, backfill more messages before target
    $missing = $limit - (count($before) + 1 + count($after));
    if ($missing > 0 && !empty($before)) {
        $bc = makeCursor($before[0]);
        $extraStmt = $pdo->prepare("
            SELECT * FROM messages
            WHERE chat_id IN ($in) AND (timestamp, seq, id) < (?, ?, ?)
            ORDER BY timestamp DESC, seq DESC, id DESC
            LIMIT ?
        ");
        $extraStmt->execute(array_merge($folders, [$bc['ts'], $bc['seq'], $bc['id'], $missing]));
        $extra = array_reverse($extraStmt->fetchAll());
        $before = array_merge($extra, $before);
    }

    $rows = array_merge($before, [$target], $after);
    $firstCursor = makeCursor($rows[0]);
    $lastCursor  = makeCursor($rows[count($rows) - 1]);

    $hasMoreBefore = hasRowBefore($pdo, $folders, $firstCursor);
    $hasMoreAfter  = hasRowAfter($pdo, $folders, $lastCursor);

    if (count($folders) > 1 && count($rows) > 1) {
        $rows = dedupeMergedRows($rows);
    }

    echo json_encode([
        'messages'        => array_map('formatMessageRow', $rows),
        'has_more_before' => $hasMoreBefore,
        'has_more_after'  => $hasMoreAfter,
        'first_cursor'    => $firstCursor,
        'last_cursor'     => $lastCursor,
    ], JSON_UNESCAPED_UNICODE);
}

function handleSearch(PDO $pdo): void {
    $folders = getFoldersParam();
    $query   = trim((string)($_GET['q'] ?? ''));
    $limit   = max(1, min(250, (int)($_GET['limit'] ?? 250)));

    if (empty($folders) || $query === '') {
        echo json_encode(['matches' => [], 'capped' => false], JSON_UNESCAPED_UNICODE);
        return;
    }

    $in = placeholders(count($folders));
    $fetchLimit = count($folders) > 1 ? $limit + 50 : $limit + 1;

    $ftsRow = $pdo->query("SELECT value FROM meta WHERE key = 'fts_enabled'")->fetchColumn();
    $ftsEnabled = ($ftsRow === '1');

    // Only use FTS5 for word queries where every token is >= 3 chars
    $tokens = preg_split('/\s+/u', $query, -1, PREG_SPLIT_NO_EMPTY) ?: [];
    $allTokensLongEnough = !empty($tokens);
    foreach ($tokens as $t) {
        $len = function_exists('mb_strlen') ? mb_strlen($t, 'UTF-8') : strlen($t);
        if ($len < 3) {
            $allTokensLongEnough = false;
            break;
        }
    }

    $useFts = $ftsEnabled
        && $allTokensLongEnough
        && preg_match('/^[\p{L}\p{N}\s]+$/u', $query) === 1;

    $rows = [];

    if ($useFts) {
        // Exact match for 3-char tokens; prefix match only for 4+ char tokens
        $ftsQuery = implode(' ', array_map(function ($t) {
            $len = function_exists('mb_strlen') ? mb_strlen($t, 'UTF-8') : strlen($t);
            $safe = '"' . str_replace('"', '""', $t) . '"';
            return $len >= 4 ? $safe . '*' : $safe;
        }, $tokens));

        try {
            // Fast cardinality probe: avoid sorting huge match sets via FTS5 JOIN
            $probeStmt = $pdo->prepare("
                SELECT COUNT(*) FROM (
                    SELECT 1 FROM messages_fts WHERE messages_fts MATCH ? LIMIT 5001
                )
            ");
            $probeStmt->execute([$ftsQuery]);
            $hitCount = (int)$probeStmt->fetchColumn();

            if ($hitCount > 5000) {
                $useFts = false; // Fall back to backward newest-first LIKE scan
            } else {
                $sql = "SELECT m.*
                        FROM messages_fts f
                        JOIN messages m ON m.id = f.rowid
                        WHERE f.messages_fts MATCH ? AND m.chat_id IN ($in)
                        ORDER BY m.timestamp DESC, m.seq DESC, m.id DESC
                        LIMIT ?";
                $stmt = $pdo->prepare($sql);
                $stmt->execute(array_merge([$ftsQuery], $folders, [$fetchLimit]));
                $rows = $stmt->fetchAll();
            }
        } catch (Throwable $e) {
            $useFts = false;
        }
    }

    if (!$useFts) {
        $escaped = str_replace(['\\', '%', '_'], ['\\\\', '\\%', '\\_'], $query);
        $like = '%' . $escaped . '%';
        $sql = "SELECT * FROM messages
                WHERE chat_id IN ($in)
                  AND (text LIKE ? ESCAPE '\\' OR sender LIKE ? ESCAPE '\\')
                ORDER BY timestamp DESC, seq DESC, id DESC
                LIMIT ?";
        $stmt = $pdo->prepare($sql);
        $stmt->execute(array_merge($folders, [$like, $like, $fetchLimit]));
        $rows = $stmt->fetchAll();
    }

    if (count($folders) > 1 && count($rows) > 1) {
        $rows = dedupeMergedRows($rows);
    }

    $capped = count($rows) > $limit;
    if ($capped) {
        $rows = array_slice($rows, 0, $limit);
    }

    echo json_encode([
        'matches' => array_map('formatMessageRow', $rows),
        'capped'  => $capped,
    ], JSON_UNESCAPED_UNICODE);
}

function handleMedia(PDO $pdo): void {
    $folders = getFoldersParam();
    $tab     = $_GET['type'] ?? 'images';
    $limit   = max(1, min(100, (int)($_GET['limit'] ?? 30)));
    $offset  = max(0, (int)($_GET['offset'] ?? 0));

    if (empty($folders)) {
        http_response_code(400);
        echo json_encode(['error' => 'Missing folders parameter']);
        return;
    }

    $mediaType = 'doc';
    if ($tab === 'images') $mediaType = 'image';
    elseif ($tab === 'videos') $mediaType = 'video';
    elseif ($tab === 'audio') $mediaType = 'audio';

    $in = placeholders(count($folders));
    $fetch = $limit + 1;

    $sql = "SELECT id, chat_id, filename, sender, date_str, duration_sec, file_size, timestamp, seq
            FROM messages
            WHERE chat_id IN ($in)
              AND is_media = 1
              AND is_missing = 0
              AND media_type = ?
            ORDER BY timestamp DESC, seq DESC, id DESC
            LIMIT ? OFFSET ?";
    $stmt = $pdo->prepare($sql);
    $stmt->execute(array_merge($folders, [$mediaType, $fetch, $offset]));
    $rows = $stmt->fetchAll();

    $hasMore = count($rows) > $limit;
    if ($hasMore) {
        array_pop($rows);
    }

    $items = array_map(function ($r) use ($mediaType) {
        $folder = $r['chat_id'];
        $filename = $r['filename'];
        return [
            'id'       => (int)$r['id'],
            'folder'   => $folder,
            'filename' => $filename,
            'sender'   => $r['sender'],
            'date'     => $r['date_str'],
            'ext'      => strtolower(pathinfo($filename, PATHINFO_EXTENSION)),
            'path'     => rawurlencode($folder) . '/' . rawurlencode($filename),
            'thumb'    => ($mediaType === 'video' || $mediaType === 'image') ? getThumbPath($folder, $filename) : null,
            'duration' => ($r['duration_sec'] !== null && (float)$r['duration_sec'] > 0)
                ? (float)$r['duration_sec']
                : null,
            'fileSize' => ($mediaType === 'doc' && $r['file_size'] !== null) ? (int)$r['file_size'] : null,
        ];
    }, $rows);

    echo json_encode([
        'items'    => $items,
        'has_more' => $hasMore,
    ], JSON_UNESCAPED_UNICODE);
}
