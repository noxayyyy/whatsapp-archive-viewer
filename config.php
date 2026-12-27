<?php
// Parse .env in the same folder
$env = [];
$envFile = __DIR__ . '/.env';

if (is_file($envFile) && is_readable($envFile)) {
    $lines = file($envFile, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES);
    if ($lines !== false) {
        foreach ($lines as $line) {
            $line = trim($line);
            if ($line === '' || $line[0] === '#') {
                continue;
            }
            if (strpos($line, 'export ') === 0) {
                $line = trim(substr($line, 7));
            }
            $eqPos = strpos($line, '=');
            if ($eqPos === false) {
                continue;
            }

            $key = trim(substr($line, 0, $eqPos));
            $val = trim(substr($line, $eqPos + 1));

            if ($val !== '' && ($val[0] === '"' || $val[0] === "'")) {
                $quote = $val[0];
                $endPos = strlen($val) - 1;
                if ($endPos >= 1 && $val[$endPos] === $quote) {
                    $val = substr($val, 1, -1);
                    if ($quote === '"') {
                        $val = str_replace(['\\n', '\\r', '\\"', '\\\\'], ["\n", "\r", '"', '\\'], $val);
                    }
                }
            } else {
                // Strip inline comments only when preceded by whitespace
                $val = preg_replace('/\s+#.*$/', '', $val) ?? $val;
            }

            $env[$key] = $val;
        }
    }
}

function chronicle_env(array $env, string ...$keys): string {
    foreach ($keys as $key) {
        if (isset($env[$key]) && $env[$key] !== '') {
            return $env[$key];
        }
        $sys = getenv($key);
        if ($sys !== false && $sys !== '') {
            return $sys;
        }
    }
    return '';
}

if (!defined('MY_NAME')) {
    define('MY_NAME', chronicle_env($env, 'MY_NAME'));
}
if (!defined('SCAN_TOKEN')) {
    define('SCAN_TOKEN', chronicle_env($env, 'SCAN_TOKEN', 'TOKEN'));
}

// Only output JavaScript when config.php is requested directly by the browser
if (realpath($_SERVER['SCRIPT_FILENAME'] ?? '') === realpath(__FILE__)) {
    header('Content-Type: application/javascript; charset=utf-8');
    header('Cache-Control: no-store');

    echo 'export const MY_NAME = ' . json_encode(MY_NAME, JSON_UNESCAPED_UNICODE) . ";\n";
    echo 'export const SCAN_TOKEN = ' . json_encode(SCAN_TOKEN, JSON_UNESCAPED_UNICODE) . ";\n";
}
