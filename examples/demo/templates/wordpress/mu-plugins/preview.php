<?php
/**
 * The preview serves the site under a path prefix that PHP cannot see, so links to
 * http://localhost:8000 are made relative to the page being shown.
 */
ob_start(function (string $html): string {
    $path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/';
    $up = str_repeat('../', max(0, substr_count($path, '/') - 1)) ?: './';
    return str_replace(
        [WP_HOME . '/', 'http:\/\/localhost:8000\/', WP_HOME . '"', WP_HOME . "'"],
        [$up, str_replace('/', '\/', $up), "$up\"", "$up'"],
        $html,
    );
});
