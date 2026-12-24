# @openwebcontainer/php

PHP 8.5 and Composer for [OpenWebContainer](https://github.com/jamiephan/openwebcontainer), compiled
to WebAssembly and working directly on the container's files.

```sh
npm install @openwebcontainer/nodejs @openwebcontainer/php
```

```js
import { WebContainer } from '@openwebcontainer/nodejs';
import { php } from '@openwebcontainer/php';

const container = await WebContainer.boot({ languages: [php()] });
```

Nothing is downloaded until `php` or `composer` runs. The first run fetches about 10 MB (`php -S`
about 5 MB more, `composer` about 4 MB more). If your bundler does not copy the files in `dist/`, serve them yourself
and pass their URLs to `php({ launcherUrl, cliScriptUrl, cliWasmUrl, cgiScriptUrl, cgiWasmUrl,
extensionsUrl, composerUrl })`.

## What works

- `php script.php args`, `-r`, `-l`, `-v`, `-m`, `-i`, `-d`, `-c`, `-a` (interactive shell), scripts on
  stdin, `STDIN`/`STDOUT`/`STDERR`, `readline()`, exit codes.
- `php -S host:port [-t docroot] [router.php]`: static files, front controllers (`PATH_INFO`), router
  scripts, GET/POST/uploads/cookies, sessions (in `/tmp`), redirects and status codes. Each request
  starts from a clean state, and a fatal error or crash does not stop the server.
- `composer`: `create-project`, `install`, `require`, `update`, `dump-autoload`, scripts, ... Packages are
  downloaded through the container's network, so archives from hosts without CORS (GitHub) need the
  OpenWebContainer proxy. `install` from a lockfile downloads them in parallel.
- Laravel (`php artisan serve`), Symfony, Slim, WordPress (with its SQLite plugin) and PHPUnit.
- `http://` and `https://` URLs in `file_get_contents()` and `fopen()` (with `stream_context_create()`
  options). `localhost` URLs reach servers inside the container.
- `proc_open()`, `popen()`, `exec()`, `shell_exec()`, `system()`, `passthru()` and backticks run
  commands in the container. `sleep()` and `usleep()` wait without spinning.
- Extensions: bcmath, calendar, ctype, date, dom, exif, filter, hash, json, libxml, mbstring,
  OPcache, openssl, pcre, PDO, pdo_sqlite, Phar, random, Reflection, session, SimpleXML, SPL, sqlite3,
  standard, tokenizer, uri, xml, xmlreader, xmlwriter, zip, zlib.

## Limits

- No curl, iconv, intl, gd, fileinfo (`finfo`, `mime_content_type()`) or pdo_mysql/pdo_pgsql.
- No raw sockets (`fsockopen`, database servers over TCP).
- `php -S` handles one request at a time, like PHP's. A script that requests its own server times out.
  `php_sapi_name()` is `cgi-fcgi`, not `cli-server`.
- Each `php` process loads its own runtime, which takes about half a second.
- Runaway recursion is only stopped when memory runs out, which takes several seconds.
- `proc_open()` supports pipes, files and inherited descriptors, not PTYs.
- Zend's memory manager is off for `composer` (`USE_ZEND_ALLOC=0`), as it cannot handle large
  downloads here. Set the same for other scripts that run out of memory well below `memory_limit`.

## Licences

This package's code is MIT. `dist/` also contains, with their licence texts in `dist/licenses/`:

- [php-wasm](https://github.com/seanmorris/php-wasm) by Sean Morris (used under Apache-2.0)
- PHP (PHP License 3.01)
- Composer (MIT)
- libxml2 (MIT), SQLite (public domain), OpenSSL (Apache-2.0), Oniguruma (BSD-2-Clause), libzip
  (BSD-3-Clause), zlib (zlib)
