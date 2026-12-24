<?php

/** The guestbook's SQLite database, created on first use. */
function database(): PDO
{
    $db = new PDO('sqlite:' . __DIR__ . '/../guestbook.sqlite', options: [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
    ]);
    $db->exec(<<<SQL
        CREATE TABLE IF NOT EXISTS entries (
            id INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            message TEXT NOT NULL,
            created TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M', 'now'))
        )
        SQL);
    return $db;
}

/** Escape text for HTML. */
function e(string $text): string
{
    return htmlspecialchars($text, ENT_QUOTES);
}
