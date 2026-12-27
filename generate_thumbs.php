<?php
// CLI-only video thumbnail generator -> thumbs/<sha1>.jpg
if (PHP_SAPI !== 'cli') {
    http_response_code(403);
    exit("Run this script from the command line: php generate_thumbs.php\n");
}

$baseDir   = __DIR__;
$dbPath    = $baseDir . '/chronicle.sqlite';
$thumbDir  = $baseDir . '/thumbs';
$force     = in_array('--force', $argv, true);
$prune     = in_array('--prune', $argv, true);

if (!is_file($dbPath)) {
    fwrite(STDERR, "Error: chronicle.sqlite not found. Run php index_chats.php first.\n");
    exit(1);
}

exec('command -v ffmpeg 2>/dev/null', $out, $code);
if ($code !== 0 || empty($out)) {
    fwrite(STDERR, "Error: ffmpeg is not installed or not in PATH.\n");
    exit(1);
}
$ffmpeg = trim($out[0]);

if (!is_dir($thumbDir) && !mkdir($thumbDir, 0755, true) && !is_dir($thumbDir)) {
    fwrite(STDERR, "Error: Could not create {$thumbDir}\n");
    exit(1);
}

$pdo = new PDO('sqlite:' . $dbPath, null, null, [
    PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
    PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
]);
$pdo->exec('PRAGMA query_only = ON;');

$stmt = $pdo->query("
    SELECT DISTINCT chat_id, filename
    FROM messages
    WHERE is_media = 1
      AND is_missing = 0
      AND media_type = 'video'
      AND filename IS NOT NULL
");
$videos = $stmt->fetchAll();

$generated = 0;
$skipped   = 0;
$failed    = 0;
$validSet  = [];
$startAll  = microtime(true);

foreach ($videos as $v) {
    $folder   = $v['chat_id'];
    $filename = $v['filename'];
    $srcPath  = $baseDir . '/' . $folder . '/' . $filename;
    $hash     = sha1($folder . "\0" . $filename);
    $thumbName = $hash . '.jpg';
    $dstPath  = $thumbDir . '/' . $thumbName;
    $validSet[$thumbName] = true;

    if (!$force && is_file($dstPath) && filesize($dstPath) > 0) {
        $skipped++;
        continue;
    }

    if (!is_file($srcPath)) {
        $failed++;
        continue;
    }

    $ok = extractFrame($ffmpeg, $srcPath, $dstPath, '0.1');
    if (!$ok) {
        // Fallback for very short (<0.1s) clips
        $ok = extractFrame($ffmpeg, $srcPath, $dstPath, '0');
    }

    if ($ok) {
        chmod($dstPath, 0644);
        $generated++;
        echo "OK: {$folder}/{$filename}\n";
    } else {
        if (is_file($dstPath)) @unlink($dstPath);
        $failed++;
        fwrite(STDERR, "FAIL: {$folder}/{$filename}\n");
    }
}

$pruned = 0;
if ($prune) {
    foreach (scandir($thumbDir) as $f) {
        if ($f === '.' || $f === '..' || !str_ends_with($f, '.jpg')) continue;
        if (!isset($validSet[$f])) {
            @unlink($thumbDir . '/' . $f);
            $pruned++;
        }
    }
}

$dt = number_format(microtime(true) - $startAll, 2);
echo sprintf(
    "\nDone in %ss — Generated: %d, Skipped: %d, Failed: %d, Pruned: %d\n",
    $dt, $generated, $skipped, $failed, $pruned
);

function extractFrame(string $ffmpeg, string $srcPath, string $dstPath, string $seek): bool {
    $cmd = sprintf(
        '%s -loglevel error -y -ss %s -i %s -frames:v 1 -vf %s -q:v 6 %s 2>&1',
        escapeshellarg($ffmpeg),
        escapeshellarg($seek),
        escapeshellarg($srcPath),
        escapeshellarg("scale='min(320,iw)':-2"),
        escapeshellarg($dstPath)
    );
    exec($cmd, $_, $code);
    return $code === 0 && is_file($dstPath) && filesize($dstPath) > 0;
}
