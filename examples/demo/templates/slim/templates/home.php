<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Slim</title>
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <main>
    <h1>Hello, <?= htmlspecialchars($name) ?>!</h1>
    <p>A <a href="https://www.slimframework.com/">Slim 4</a> app, installed by Composer and served by <code>php -S</code>.</p>
    <form action="./">
      <input name="name" placeholder="Your name">
      <button>Greet me</button>
    </form>
    <p>Try the JSON route: <a href="api/hello/slim">api/hello/slim</a></p>
  </main>
</body>
</html>
