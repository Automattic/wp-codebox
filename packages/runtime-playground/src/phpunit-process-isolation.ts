// The PHP-WASM request SAPI calls itself "cli", but leaves PHP_BINARY empty.
// Adapt only PHPUnit's subprocess classes, without writing into mounted vendor trees.
export const phpunitProcessIsolationPhp = String.raw`
function pg_phpunit_proc_open($job, ?string $script, $command, array $descriptors, &$pipes, ?string $cwd, ?array $env, ?string &$staged_script) {
    // Playground CLI mounts /tmp in both workers. Its sandboxed spawn handler
    // runs scripts but does not forward stdin to PHP's CLI SAPI.
    if (is_array($command) && ($command[0] ?? null) === '') {
        $command[0] = WP_CODEBOX_PHPUNIT_BINARY;
    }
    if (!function_exists('proc_open')) {
        throw new RuntimeException('PHPUnit process isolation requires proc_open, which is disabled');
    }
    if ($script === null) {
        $code = is_string($job) ? $job : $job->code();
        $script = $staged_script = tempnam(sys_get_temp_dir(), 'phpunit-job-') ?: null;
        if ($script === null || file_put_contents($script, $code) === false) {
            throw new RuntimeException('Unable to stage the PHPUnit isolation job');
        }
        if (is_string($command)) {
            // Insert before optional script arguments or stderr redirection.
            $command = preg_replace('/(?= -- | 2>&1$|$)/', ' -f ' . escapeshellarg($script), $command, 1);
        } else {
            $arguments = array_search('--', $command, true);
            array_splice($command, $arguments === false ? count($command) : $arguments, 0, array('-f', $script));
        }
    }
    $process = @proc_open($command, $descriptors, $pipes, $cwd ?? (getcwd() ?: null), array_replace(getenv(), $env ?? array()));
    if (!is_resource($process)) {
        throw new RuntimeException('Playground could not open the PHPUnit isolation worker');
    }
    return $process;
}

function pg_set_phpunit_composer_install(): void {
    if (defined('PHPUNIT_COMPOSER_INSTALL')) {
        return;
    }
    foreach (spl_autoload_functions() as $loader) {
        if (is_array($loader) && $loader[0] instanceof Composer\Autoload\ClassLoader && $loader[0]->findFile(PHPUnit\Runner\Version::class)) {
            foreach (Composer\Autoload\ClassLoader::getRegisteredLoaders() as $vendor => $registered) {
                if ($registered === $loader[0]) {
                    define('PHPUNIT_COMPOSER_INSTALL', $vendor . '/autoload.php');
                    return;
                }
            }
        }
    }
}

function pg_register_phpunit_process_adapter(): void {
    if (PHP_BINARY !== '' || PHP_SAPI !== 'cli') {
        return;
    }
    if (!defined('WP_CODEBOX_PHPUNIT_BINARY')) {
        define('WP_CODEBOX_PHPUNIT_BINARY', '/internal/shared/bin/php');
    }
    static $adapter = null;
    if ($adapter !== null) {
        // Composer prepends new loaders; restore our priority without duplicates.
        spl_autoload_unregister($adapter);
    }
    $adapter ??= static function (string $class): void {
        if (!in_array($class, array(
            'PHPUnit\Framework\TestCase',
            'PHPUnit\Util\PHP\DefaultPhpProcess',
            'PHPUnit\Util\PHP\JobRunner',
            'SebastianBergmann\Environment\Runtime',
            'PHPUnit\Util\PHP\ExtensionSettings',
        ), true)) {
            return;
        }
        foreach (spl_autoload_functions() as $loader) {
            if (!is_array($loader) || !$loader[0] instanceof Composer\Autoload\ClassLoader) {
                continue;
            }
            $file = $loader[0]->findFile($class);
            if (!$file || !is_readable($file)) {
                continue;
            }
            $source = file_get_contents($file);
            if ($source === false || !str_starts_with($source, '<?php')) {
                continue;
            }
            // PHPUnit 9 snapshots WordPress globals before opening a subprocess.
            // A live database connection cannot be serialized: report the error on
            // this test rather than disabling preservation or aborting the suite.
            if ($class === 'PHPUnit\Framework\TestCase') {
                $snapshot = '$globals       = GlobalState::getGlobalsAsString();';
                if (!str_contains($source, $snapshot)) {
                    return;
                }
                $source = str_replace('__DIR__', var_export(dirname($file), true), $source);
                $source = str_replace($snapshot, <<<'SNAPSHOT'
try {
    $globals = GlobalState::getGlobalsAsString();
} catch (\Throwable $e) {
    $result->startTest($this);
    $result->addError($this, new \RuntimeException('Unable to preserve PHPUnit isolation globals: ' . $e->getMessage(), 0, $e), 0.0);
    $result->endTest($this, 0.0);
    return $result;
}
SNAPSHOT
                , $source);
            }
            // Newer sebastian/environment also uses PHP_BINARY to probe CLI INI defaults.
            $source = str_replace('use const PHP_BINARY;', 'use const WP_CODEBOX_PHPUNIT_BINARY as PHP_BINARY;', $source);
            $modern = $class === 'PHPUnit\Util\PHP\JobRunner';
            if ($modern || $class === 'PHPUnit\Util\PHP\DefaultPhpProcess') {
                $script = $modern ? '$temporaryFile' : '$this->tempFile';
                $error = $modern ? "new Result('', \$e->getMessage())" : "['stdout' => '', 'stderr' => \$e->getMessage()]";
                // Feed spawn errors into PHPUnit's existing child-result processor,
                // which reports stderr as a test error rather than aborting the suite.
                $source = preg_replace_callback('/\$process = proc_open\((.*?)\n        \);/s',
                    static function (array $match) use ($script, $error): string {
                        return '$pg_staged_script = null; try { $process = \pg_phpunit_proc_open($job, ' . $script . ','
                            . rtrim($match[1], " \r\n,") . ', $pg_staged_script); } catch (\Throwable $e) {'
                            . ' if ($pg_staged_script !== null) { @unlink($pg_staged_script); } return ' . $error . '; }';
                    }, $source, 1, $adapted);
                if ($adapted) {
                    $source = str_replace('proc_close($process);', 'proc_close($process); if ($pg_staged_script !== null) { @unlink($pg_staged_script); }', $source);
                }
            }
            eval(substr($source, 5));
            return;
        }
    };
    spl_autoload_register($adapter, true, true);
}
`
