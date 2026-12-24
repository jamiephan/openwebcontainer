<?php
require __DIR__ . '/lib/db.php';

$db = database();
$error = null;

if ($_SERVER['REQUEST_METHOD'] === 'POST') {
    $name = trim($_POST['name'] ?? '');
    $message = trim($_POST['message'] ?? '');
    if ($name === '' || $message === '') {
        $error = 'Please fill in both fields.';
    } else {
        $db->prepare('INSERT INTO entries (name, message) VALUES (?, ?)')->execute([$name, $message]);
        // Redirect after posting, so reloading does not sign the book twice.
        header('Location: ./?signed=1', true, 303);
        exit;
    }
}

$entries = $db->query('SELECT name, message, created FROM entries ORDER BY id DESC LIMIT 20')->fetchAll();

$title = 'Guestbook';
require __DIR__ . '/partials/header.php';
?>
<h1>Guestbook</h1>
<p class="lead">PHP <?= PHP_VERSION ?> and SQLite, running in your browser.</p>

<?php if (isset($_GET['signed'])): ?>
  <p class="notice">Thanks for signing!</p>
<?php elseif ($error): ?>
  <p class="notice error"><?= e($error) ?></p>
<?php endif ?>

<form method="post" action="./">
  <input name="name" placeholder="Your name" maxlength="40" required>
  <textarea name="message" placeholder="Say something nice" rows="3" maxlength="280" required></textarea>
  <button>Sign the guestbook</button>
</form>

<?php foreach ($entries as $entry): ?>
  <article>
    <strong><?= e($entry['name']) ?></strong>
    <time><?= e($entry['created']) ?> UTC</time>
    <p><?= nl2br(e($entry['message'])) ?></p>
  </article>
<?php endforeach ?>
<?php require __DIR__ . '/partials/footer.php';
