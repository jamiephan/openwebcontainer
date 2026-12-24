<?php
// Loaded before every script. Wasm has no processes of its own and cannot wait without blocking, so
// the functions that do either are replaced (they are in disable_functions) with ones that use the
// container's child processes and event loop.
if (!function_exists('shell_exec')) {
    function sleep(int $seconds): int
    {
        vrzno_await(vrzno_shared('owcPause')($seconds * 1000));
        return 0;
    }

    function usleep(int $microseconds): void
    {
        vrzno_await(vrzno_shared('owcPause')($microseconds / 1000));
    }

    function http_get_last_response_headers(): ?array
    {
        return json_decode(vrzno_shared('owcLastHeaders')());
    }

    function http_clear_last_response_headers(): void
    {
        vrzno_shared('owcClearHeaders')();
    }

    // This build of PHP was compiled without fnmatch(). (Symfony needs it.)
    define('FNM_PATHNAME', 1);
    define('FNM_NOESCAPE', 2);
    define('FNM_PERIOD', 4);
    define('FNM_CASEFOLD', 16);

    function fnmatch(string $pattern, string $filename, int $flags = 0): bool
    {
        $any = $flags & FNM_PATHNAME ? '[^/]' : '.';
        $regex = '';
        preg_match_all('/\\\\.|\[[!^]?\]?(?:\\\\.|[^\]])*\]|./s', $pattern, $tokens);
        foreach ($tokens[0] as $token) {
            $regex .= match (true) {
                $token === '*' => "$any*",
                $token === '?' => $any,
                strlen($token) > 2 && $token[0] === '[' => '[' . preg_replace('/^[!^]/', '^', str_replace('#', '\\#', substr($token, 1, -1))) . ']',
                $token[0] === '\\' && strlen($token) === 2 && !($flags & FNM_NOESCAPE) => preg_quote($token[1], '#'),
                default => preg_quote($token, '#'),
            };
        }
        if ($flags & FNM_PERIOD && str_starts_with($filename, '.') && !str_starts_with($pattern, '.')) {
            return false;
        }
        return preg_match('#\A' . $regex . '\z#s' . ($flags & FNM_CASEFOLD ? 'i' : ''), $filename) === 1;
    }

    function owc_spawn(string $command): array
    {
        $json = json_encode(['command' => $command, 'cwd' => getcwd(), 'env' => (object) getenv()], JSON_INVALID_UTF8_SUBSTITUTE);
        $result = json_decode(vrzno_shared('owcSpawn')($json), true);
        return [base64_decode($result['stdout']), $result['status']];
    }

    function shell_exec(string $command): string|false|null
    {
        [$out] = owc_spawn($command);
        return $out === '' ? null : $out;
    }

    function exec(string $command, &$output = null, &$result_code = null): string|false
    {
        [$out, $result_code] = owc_spawn($command);
        $lines = $out === '' ? [] : array_map('rtrim', explode("\n", preg_replace('/\n\z/', '', $out)));
        $output = array_merge(is_array($output) ? $output : [], $lines);
        return $lines ? end($lines) : '';
    }

    function passthru(string $command, &$result_code = null): ?bool
    {
        [$out, $result_code] = owc_spawn($command);
        echo $out;
        return null;
    }

    function system(string $command, &$result_code = null): string|false
    {
        [$out, $result_code] = owc_spawn($command);
        echo $out;
        $lines = explode("\n", rtrim($out, "\n"));
        return rtrim(end($lines));
    }

    /** One end of a pipe to a child process, as a stream. */
    final class OwcPipe
    {
        public $context;
        public int $id;
        private int $fd;
        private bool $blocking = true;
        private bool $eof = false;
        private $selectable;

        public function stream_open(string $path): bool
        {
            $this->id = (int) parse_url($path, PHP_URL_HOST);
            $this->fd = (int) ltrim(parse_url($path, PHP_URL_PATH), '/');
            return true;
        }

        public function stream_read(int $count): string
        {
            while (true) {
                [$data, $this->eof] = json_decode(vrzno_shared('owcProcRead')($this->id, $this->fd, $count), true);
                if ($data !== '' || $this->eof || !$this->blocking) {
                    return base64_decode($data);
                }
                vrzno_await(vrzno_shared('owcSleep')(100));
            }
        }

        public function stream_write(string $data): int
        {
            vrzno_shared('owcProcWrite')($this->id, base64_encode($data));
            return strlen($data);
        }

        public function stream_eof(): bool
        {
            return $this->eof;
        }

        public function stream_close(): void
        {
            if ($this->fd === 0) {
                vrzno_shared('owcProcEnd')($this->id);
            }
        }

        public function stream_flush(): bool
        {
            return true;
        }

        public function stream_stat(): array
        {
            return [];
        }

        public function stream_set_option(int $option, int $value): bool
        {
            if ($option !== STREAM_OPTION_BLOCKING) {
                return false;
            }
            $this->blocking = (bool) $value;
            return true;
        }

        // For stream_select(): a file is always ready, so callers go on to read and find what is there.
        public function stream_cast(int $as)
        {
            return $this->selectable ??= tmpfile();
        }
    }
    stream_wrapper_register('owcpipe', OwcPipe::class);

    /** @internal Process handles (real resources, as callers check) → ids of the JavaScript side. */
    function owc_process($process, bool $forget = false): int
    {
        static $ids = [];
        if (is_array($process)) {
            $ids[(int) $process[0]] = $process[1];
            return $process[1];
        }
        $id = $ids[(int) $process] ?? throw new TypeError('supplied resource is not a valid process resource');
        if ($forget) {
            unset($ids[(int) $process]);
        }
        return $id;
    }

    function proc_open(array|string $command, array $descriptor_spec, &$pipes, ?string $cwd = null, ?array $env_vars = null, ?array $options = null)
    {
        $fds = ['inherit', 'inherit', 'inherit'];
        foreach ($descriptor_spec as $fd => $spec) {
            if ($fd > 2) {
                continue;
            }
            if (is_resource($spec)) {
                $uri = stream_get_meta_data($spec)['uri'] ?? '';
                $fds[$fd] = str_starts_with($uri, 'php://') || $uri === '' ? 'inherit' : ['file' => realpath($uri), 'append' => true];
            } elseif ($spec[0] === 'pipe') {
                $fds[$fd] = 'pipe';
            } elseif ($spec[0] === 'redirect') {
                $fds[$fd] = ['to' => $spec[1]];
            } elseif ($spec[0] === 'file') {
                $file = str_starts_with($spec[1], '/') ? $spec[1] : getcwd() . '/' . $spec[1];
                if ($file !== '/dev/tty' && $file !== '/dev/null') {
                    $fds[$fd] = ['file' => $file, 'append' => str_starts_with($spec[2] ?? '', 'a')];
                } else {
                    $fds[$fd] = $file === '/dev/null' ? 'pipe' : 'inherit';
                }
            }
        }
        if (is_array($command)) {
            $command = array_values(array_map('strval', $command));
        }
        // The environment may be given as name => value or, as Symfony does, as "name=value" strings.
        $env = [];
        foreach ($env_vars ?? getenv() as $name => $value) {
            if (is_int($name)) {
                [$name, $value] = explode('=', $value, 2) + [1 => ''];
            }
            $env[$name] = (string) $value;
        }
        $id = vrzno_shared('owcProcStart')(json_encode([
            'command' => $command,
            'cwd' => $cwd ?? getcwd(),
            'env' => (object) $env,
            'fds' => $fds,
        ], JSON_INVALID_UTF8_SUBSTITUTE));
        $pipes = [];
        foreach ($descriptor_spec as $fd => $spec) {
            if (is_array($spec) && $spec[0] === 'pipe' && $fd <= 2) {
                $pipes[$fd] = fopen("owcpipe://$id/$fd", $fd === 0 ? 'w' : 'r');
            }
        }
        $process = fopen('php://memory', 'r');
        owc_process([$process, $id]);
        return $process;
    }

    function proc_get_status($process): array
    {
        $id = owc_process($process);
        // Callers poll this; give the child's output and exit a chance to arrive.
        vrzno_await(vrzno_shared('owcSleep')(5));
        [$running, $code, $signal, $pid] = json_decode(vrzno_shared('owcProcStatus')($id), true);
        return [
            'command' => '', 'pid' => $pid, 'cached' => false, 'running' => $running, 'signaled' => $signal > 0,
            'stopped' => false, 'exitcode' => $code, 'termsig' => $signal, 'stopsig' => 0,
        ];
    }

    function proc_terminate($process, int $signal = 15): bool
    {
        return (bool) vrzno_shared('owcProcKill')(owc_process($process), $signal);
    }

    function proc_close($process): int
    {
        $id = owc_process($process, true);
        vrzno_shared('owcProcEnd')($id);
        while (([$running, $code] = json_decode(vrzno_shared('owcProcStatus')($id), true)) && $running) {
            vrzno_await(vrzno_shared('owcSleep')(100));
        }
        fclose($process);
        return $code;
    }

    function popen(string $command, string $mode)
    {
        $fd = str_starts_with($mode, 'w') ? 0 : 1;
        $process = proc_open($command, [$fd => ['pipe', $mode]], $pipes);
        owc_popened((int) $pipes[$fd], $process);
        return $pipes[$fd];
    }

    function pclose($handle): int
    {
        $process = owc_popened((int) $handle);
        fclose($handle);
        return proc_close($process);
    }

    /** @internal */
    function owc_popened(int $pipe, $process = null)
    {
        static $processes = [];
        if ($process !== null) {
            $processes[$pipe] = $process;
        }
        return $processes[$pipe];
    }
}
