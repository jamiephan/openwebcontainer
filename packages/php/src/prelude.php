<?php
// Loaded before every script. Wasm has no processes of its own, so the functions that run a shell
// command are replaced (they are in disable_functions) with ones that run it in the container.
if (!function_exists('shell_exec')) {
    function owc_spawn(string $command): array
    {
        $run = vrzno_shared('owcSpawn');
        $result = json_decode($run($command), true);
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
}
