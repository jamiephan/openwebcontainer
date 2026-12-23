<?php
$title = 'About';
require __DIR__ . '/partials/header.php';
?>
<h1>About</h1>
<p class="lead">This page is served by <code>php -S</code>, PHP's built-in web server.</p>
<table>
  <tr><th>PHP</th><td><?= PHP_VERSION ?></td></tr>
  <tr><th>Server</th><td><?= e($_SERVER['SERVER_SOFTWARE']) ?></td></tr>
  <tr><th>SQLite</th><td><?= SQLite3::version()['versionString'] ?></td></tr>
  <tr><th>Extensions</th><td><?= e(implode(', ', get_loaded_extensions())) ?></td></tr>
</table>
<?php require __DIR__ . '/partials/footer.php';
