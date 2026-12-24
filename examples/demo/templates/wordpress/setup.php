<?php
// Runs after `composer install`: puts the SQLite drop-in in place and installs the site.

$content = __DIR__ . '/wordpress/wp-content';
$plugin = "$content/plugins/sqlite-database-integration";

file_put_contents("$content/db.php", str_replace(
    ['{SQLITE_IMPLEMENTATION_FOLDER_PATH}', '{SQLITE_PLUGIN}'],
    [$plugin, 'sqlite-database-integration/load.php'],
    file_get_contents("$plugin/db.copy"),
));

if (!is_dir("$content/mu-plugins")) {
    mkdir("$content/mu-plugins");
}
copy(__DIR__ . '/mu-plugins/preview.php', "$content/mu-plugins/preview.php");

if (!file_exists(__DIR__ . '/salts.php')) {
    $salts = "<?php\n";
    foreach (['AUTH', 'SECURE_AUTH', 'LOGGED_IN', 'NONCE'] as $name) {
        foreach (['KEY', 'SALT'] as $kind) {
            $salts .= "define('{$name}_{$kind}', '" . bin2hex(random_bytes(32)) . "');\n";
        }
    }
    file_put_contents(__DIR__ . '/salts.php', $salts);
}

define('WP_INSTALLING', true);
require __DIR__ . '/wp-config.php';
require ABSPATH . 'wp-admin/includes/upgrade.php';

if (!is_blog_installed()) {
    // Demo credentials, for this in-browser site only.
    add_filter('pre_wp_mail', '__return_true');
    wp_install('WordPress in the browser', 'admin', 'admin@example.com', true, '', 'password');
    update_option('blogdescription', 'PHP and SQLite, no server. Log in as admin / password.');
    echo "Installed. Log in at /wp-login.php as admin / password.\n";
}
