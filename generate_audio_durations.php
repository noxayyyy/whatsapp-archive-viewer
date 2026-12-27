<?php
// CLI-only audio duration indexer using ffprobe -> messages.duration_sec
if (PHP_SAPI !== 'cli') {
    http_response_code(403);
    exit("Run this script from the command line: php generate_audio_durations.php\n");
}

$baseDir = __DIR__;
$dbPath  = $baseDir . '/chronicle.sqlite';
$force   = in_array('--force', $argv, true);

if (!is_file($dbPath)) {
    fwrite(STDERR, "Error: chronicle.sqlite not found. Run php index_chats.php first.\n");
    exit(1);
}

exec('command -v ffprobe 2>/dev/null', $out, $code);
if ($code !== 0 || empty($out)) {
    fwrite(STDERR, "Error: ffprobe is not installed or not in PATH.\n");
    exit(1);
}
$ffprobe = trim($out[0]);

$pdo = new PDO('sqlite:' . $dbPath, null, null, [
    PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
    PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
]);
$pdo->exec('PRAGMA journal_mode = WAL;');
$pdo->exec('PRAGMA synchronous = NORMAL;');
$pdo->exec('PRAGMA busy_timeout = 5000;');

// Safe schema migration: add duration_sec column if missing
$cols = $pdo->query('PRAGMA table_info(messages)')->fetchAll();
$hasCol = false;
foreach ($cols as $col) {
    if ($col['name'] === 'duration_sec') {
        $hasCol = true;
        break;
    }
}
if (!$hasCol) {
    $pdo->exec('ALTER TABLE messages ADD COLUMN duration_sec REAL;');
    echo "Added column messages.duration_sec\n";
}

$sql = $force
    ? "SELECT DISTINCT chat_id, filename FROM messages
       WHERE is_media = 1 AND is_missing = 0 AND media_type = 'audio' AND filename IS NOT NULL"
    : "SELECT DISTINCT chat_id, filename FROM messages
       WHERE is_media = 1 AND is_missing = 0 AND media_type = 'audio' AND filename IS NOT NULL
         AND duration_sec IS NULL";

$audioFiles = $pdo->query($sql)->fetchAll();
if (empty($audioFiles)) {
    echo "No audio files need duration indexing.\n";
    exit(0);
}

$updateStmt = $pdo->prepare("
    UPDATE messages
    SET duration_sec = ?
    WHERE chat_id = ? AND filename = ? AND media_type = 'audio'
");

$updated  = 0;
$failed   = 0;
$startAll = microtime(true);

$pdo->beginTransaction();
try {
    foreach ($audioFiles as $a) {
        $folder   = $a['chat_id'];
        $filename = $a['filename'];
        $srcPath  = $baseDir . '/' . $folder . '/' . $filename;

        if (!is_file($srcPath)) {
            $failed++;
            continue;
        }

        $dur = probeDuration($ffprobe, $srcPath);
        if ($dur !== null) {
            $updateStmt->execute([$dur, $folder, $filename]);
            $updated++;
        } else {
            $failed++;
            fwrite(STDERR, "FAIL: {$folder}/{$filename}\n");
        }
    }
    $pdo->commit();
} catch (Throwable $e) {
    $pdo->rollBack();
    fwrite(STDERR, "Error: {$e->getMessage()}\n");
    exit(1);
}

$dt = number_format(microtime(true) - $startAll, 2);
echo sprintf("\nDone in %ss — Updated: %d, Failed: %d\n", $dt, $updated, $failed);

function probeDuration(string $ffprobe, string $srcPath): ?float {
    // 1. Try container format duration (fastest)
    $cmd = sprintf(
        '%s -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 %s 2>/dev/null',
        escapeshellarg($ffprobe),
        escapeshellarg($srcPath)
    );
    $out = [];
    exec($cmd, $out, $code);
    if ($code === 0 && isset($out[0]) && is_numeric(trim($out[0]))) {
        $val = (float)trim($out[0]);
        if ($val > 0) return $val;
    }

    // 2. Fallback to first audio stream duration
    $cmd2 = sprintf(
        '%s -v error -select_streams a:0 -show_entries stream=duration -of default=noprint_wrappers=1:nokey=1 %s 2>/dev/null',
        escapeshellarg($ffprobe),
        escapeshellarg($srcPath)
    );
    $out2 = [];
    exec($cmd2, $out2, $code2);
    if ($code2 === 0 && isset($out2[0]) && is_numeric(trim($out2[0]))) {
        $val = (float)trim($out2[0]);
        if ($val > 0) return $val;
    }

    return null;
}
