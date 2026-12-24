<?php
// WordPress on SQLite, through the official SQLite Database Integration plugin. The database is
// wordpress/wp-content/database/.ht.sqlite.

$table_prefix = 'wp_';

// Written by setup.php on first install.
require __DIR__ . '/salts.php';

define('DB_NAME', 'wordpress');
define('DB_USER', '');
define('DB_PASSWORD', '');
define('DB_HOST', 'localhost');

define('WP_HOME', 'http://localhost:8000');
define('WP_SITEURL', 'http://localhost:8000');

define('WP_DEBUG', false);
// Updates and scheduled tasks would contact wordpress.org while you browse.
define('AUTOMATIC_UPDATER_DISABLED', true);
define('WP_HTTP_BLOCK_EXTERNAL', true);
define('DISABLE_WP_CRON', true);

if (!defined('ABSPATH')) {
    define('ABSPATH', __DIR__ . '/wordpress/');
}
require_once ABSPATH . 'wp-settings.php';
