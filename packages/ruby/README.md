# @openwebcontainer/ruby

Ruby in the browser for [OpenWebContainer](https://github.com/jamiephan/openwebcontainer): CRuby 4.0
compiled to WASI ([ruby.wasm](https://github.com/ruby/ruby.wasm)), with RubyGems and Bundler, working
directly on the container's file system.

```sh
npm install @openwebcontainer/nodejs @openwebcontainer/ruby
```

```js
import { WebContainer } from '@openwebcontainer/nodejs';
import { ruby } from '@openwebcontainer/ruby';

const wc = await WebContainer.boot({ languages: [ruby()] });
const proc = await wc.spawn('ruby', ['-e', 'puts "Hello from #{RUBY_PLATFORM}"']);
```

Nothing is downloaded until a Ruby command runs; the first one fetches the runtime (about 10 MiB).
`ruby({ launcherUrl, wasmUrl, gemHome })` overrides where the files come from and where gems go.

## What works

- `ruby`: scripts, `-e`, stdin, `-r -I -C -c -n -p -a -l -F -s -v -w -W`, `RUBYOPT`, `RUBYLIB`,
  arguments, exit codes, Ruby's own error reports, `DATA`, `at_exit` (so Minitest autorun works).
- The standard library, including JSON, YAML, Zlib, Digest, OpenSSL's cryptography, Fibers.
- `gem install/list/uninstall` of pure Ruby gems from rubygems.org, `bundle install`, `bundle exec`,
  `rake`, `erb`, and the executables of installed gems.
- `system`, backticks, `exec`, `IO.popen` (read), `Open3.capture*`: they run the command to the end
  through the container, and set `$?`.
- `require 'socket'`: `TCPServer`, `TCPSocket`, `IO.select` and nonblocking I/O between processes of
  the container. Servers show up in the preview.
- WEBrick, Rack and Sinatra (`gem install sinatra rackup webrick`, or a `Gemfile`).
- `Net::HTTP` and `open-uri`, for `http` and `https`. Requests to other hosts go through `fetch`:
  directly when the server allows CORS, otherwise through the configured proxy.

## Limits

- No threads (`Thread.new` raises `NotImplementedError`) and no `fork`, `spawn` or `Process.wait`.
  Puma and other threaded or forking servers do not run.
- WEBrick is adapted to serve one request at a time, without keep-alive. A handler that requests its
  own server will not get an answer.
- `Timeout.timeout` runs its block without a time limit.
- Gems with C extensions cannot be installed (there is no compiler). No `bigdecimal`, `io/console`,
  `readline`, `fiddle`, so not the real IRB: `irb` here is a small REPL of its own, without history
  or completion.
- Frameworks that need a C extension to start cannot run: Rails (`bigdecimal`, `nokogiri`), Grape
  and Hanami (`bigdecimal`), Jekyll (`ffi`, `eventmachine`). Sinatra, Roda and plain Rack do.
- No TCP or TLS sockets to the outside world, and no UDP or UNIX sockets. Redirects are followed by
  `fetch` before Ruby sees them.
- `/usr` belongs to the standard library embedded in the runtime: files the container has under
  `/usr` (such as `/usr/local/bin`) are invisible to Ruby code.
- `Signal.trap` handlers never run; Ctrl+C ends the process without running `ensure` or `at_exit`.
- `gem install` skips documentation unless asked (`--document`).
- Each command starts its own VM, which takes about a second.

## Licences

This package is MIT. `dist/ruby.wasm.gz` is the `ruby+stdlib.wasm` build from
`@ruby/4.0-wasm-wasi`: ruby.wasm is MIT (`dist/LICENSE.ruby-wasm`), and CRuby (Ruby Licence or
2-clause BSD) and the libraries compiled into it are listed in `dist/NOTICE.ruby-wasm`. The launcher
bundles the JavaScript bindings of `@ruby/wasm-wasi` (MIT). Gems you install have their own licences.
