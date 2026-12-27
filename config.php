<?php
header('Content-Type: application/javascript; charset=utf-8');
header('Cache-Control: no-store');

$myName = getenv('MY_NAME') ?: '';
$scanToken = getenv('SCAN_TOKEN') ?: getenv('TOKEN') ?: '';

echo 'export const MY_NAME = ' . json_encode($myName, JSON_UNESCAPED_UNICODE) . ";\n";
echo 'export const SCAN_TOKEN = ' . json_encode($scanToken, JSON_UNESCAPED_UNICODE) . ";\n";
