// PHPUnit 10+ owns suite construction, filtering, execution and result collection.
export function phpunitModernRunnerPhp(prefix: "pg" | "core_pg"): string {
  return `function ${prefix}_uses_modern_phpunit(): bool {
    return method_exists('PHPUnit\\Runner\\Version', 'id') && (int) PHPUnit\\Runner\\Version::id() >= 10;
}

function ${prefix}_run_modern_phpunit(array $files, array $args, string $config, bool $implicit_config, string $child_bootstrap = ''): void {
    if (empty($files)) {
        // An empty changed-file scope must not fall back to the full XML suite.
        ${prefix}_log('ALL TESTS PASSED');
        ${prefix}_log('TESTS: 0 ASSERTIONS: 0 FAILURES: 0 ERRORS: 0');
        ${prefix}_stage_ok('run_tests');
        exit(0);
    }

    if ($implicit_config && !is_readable($config) && basename($config) === 'phpunit.xml.dist') {
        $config = dirname($config) . '/phpunit.xml';
    }
    $argv = array('phpunit', '--colors=never', '--do-not-cache-result', '--no-extensions', '--no-logging');
    if (is_readable($config)) {
        array_push($argv, '--configuration', $config);
    } else {
        $argv[] = '--no-configuration';
    }
    // Give fresh isolation workers the project bootstrap without re-running it
    // in the parent. Set the Composer entry point here, after Application's
    // preload phase, so it does not bypass the subprocess adapter.
    $scratch = '/tmp/wp-codebox-phpunit-app-' . bin2hex(random_bytes(16));
    if (!mkdir($scratch, 0700)) {
        throw new RuntimeException('Unable to allocate PHPUnit Application scratch directory');
    }
    $listing = !empty($args['listTests']);
    $bootstrap_file = $scratch . '/bootstrap.php';
    $list_file = $scratch . '/list.xml';
    $staging_dir = $scratch . '/tests';
    $application_running = false;
    register_shutdown_function(static function () use (&$application_running, $listing, $scratch, $bootstrap_file, $list_file, $staging_dir): void {
        $list = $listing && is_file($list_file) ? @simplexml_load_file($list_file) : false;
        @unlink($bootstrap_file);
        @unlink($list_file);
        if (is_dir($staging_dir)) {
            foreach (glob($staging_dir . '/*', GLOB_ONLYDIR) ?: array() as $dir) {
                foreach (glob($dir . '/*.php') ?: array() as $link) {
                    unlink($link);
                }
                rmdir($dir);
            }
            rmdir($staging_dir);
        }
        rmdir($scratch);
        if (!$application_running) {
            return;
        }
        // Application calls exit() itself for --list-tests-xml and startup errors.
        if ($list !== false && !PHPUnit\\TestRunner\\TestResult\\Facade::result()->hasTestTriggeredPhpunitErrorEvents()) {
            $methods = $list->xpath('//*[local-name()="testMethod" or local-name()="testCaseMethod"]');
            foreach ($methods as $method) {
                // Early PHPUnit 10 XML has the name but no id attribute.
                echo (isset($method['id']) ? (string) $method['id'] : (string) $method->xpath('..')[0]['name'] . '::' . (string) $method['name']) . PHP_EOL;
            }
            ${prefix}_log('ALL TESTS PASSED');
            ${prefix}_log('TESTS: ' . count($methods) . ' ASSERTIONS: 0 FAILURES: 0 ERRORS: 0');
            ${prefix}_stage_ok('run_tests');
            return;
        }
        ${prefix}_stage_fail('run_tests', new RuntimeException('PHPUnit Application exited before reporting a result; see PHPUnit output'));
        exit(1);
    });
    $bootstrap_code = '<?php';
    ${prefix === "pg" ? `if ($child_bootstrap !== '') {
        // PHPUnit can start a child without preserved globals. Seed the same
        // project test environment before that child loads the WP test library.
        $bootstrap_code .= ' if (!function_exists("pg_skip_project_bootstrap_shell_install")) {';
        foreach (array('WP_TESTS_DIR', 'WP_TESTS_CONFIG_FILE_PATH', 'WP_PHPUNIT__TESTS_CONFIG', 'WP_TESTS_SKIP_INSTALL', 'WP_MULTISITE') as $name) {
            $value = getenv($name);
            if ($value !== false) {
                $key = var_export($name, true);
                $bootstrap_code .= ' $_SERVER[' . $key . '] = $_ENV[' . $key . '] = ' . var_export($value, true) . ';'
                    . ' putenv(' . var_export($name . '=' . $value, true) . ');';
            }
        }
        $bootstrap_code .= ' } require_once ' . var_export($child_bootstrap, true) . ';';
    }
    $bootstrap_code .= ' if (function_exists("pg_set_phpunit_composer_install")) { pg_set_phpunit_composer_install(); }';` : ""}
    if (file_put_contents($bootstrap_file, $bootstrap_code) === false) {
        throw new RuntimeException('Unable to write PHPUnit Application bootstrap override');
    }
    array_push($argv, '--bootstrap', $bootstrap_file);
    if (!$listing && isset($args['filter'])) {
        $argv[] = '--filter=' . $args['filter'];
    }
    if (!empty($args['testdox'])) {
        $argv[] = '--testdox';
    }
    if (!empty($args['verbose'])) {
        array_push($argv, '--display-incomplete', '--display-skipped');
    }
    if ($listing) {
        array_push($argv, '--list-tests-xml', $list_file);
    } elseif (!empty($args['junitLogfile'])) {
        array_push($argv, '--log-junit', $args['junitLogfile']);
    }
    // Discovery already honored --testsuite, excludes and file scoping. Pass
    // its exact files, not the original XML suite or an unscoped directory.
    if (count($files) > 1 && version_compare(PHPUnit\\Runner\\Version::id(), '10.4.0', '<')) {
        // PHPUnit 10.0–10.3 accept only one positional path. Symlinks keep the
        // original __DIR__ and basename when PHPUnit resolves each test file.
        if (!mkdir($staging_dir, 0700)) {
            throw new RuntimeException('Unable to create PHPUnit test selection directory');
        }
        foreach ($files as $index => $file) {
            $dir = $staging_dir . '/' . $index;
            if (!mkdir($dir, 0700) || !symlink($file, $dir . '/' . basename($file))) {
                throw new RuntimeException('Unable to stage PHPUnit test file: ' . $file);
            }
        }
        array_push($argv, '--test-suffix', '.php', $staging_dir);
    } else {
        $argv = array_merge($argv, $files);
    }
    $GLOBALS['argv'] = $_SERVER['argv'] = $argv;
    $GLOBALS['argc'] = $_SERVER['argc'] = count($argv);
    $application_running = true;
    try {
        (new PHPUnit\\TextUI\\Application())->run($argv);
    } finally {
        $application_running = false;
    }
    $result = PHPUnit\\TestRunner\\TestResult\\Facade::result();
    ${prefix === "pg" ? "pg_log_mdi_native_diagnostic();" : ""}
    ${prefix}_log($result->wasSuccessful() ? 'ALL TESTS PASSED' : 'SOME TESTS FAILED');
    ${prefix}_log('TESTS: ' . $result->numberOfTestsRun() . ' ASSERTIONS: ' . $result->numberOfAssertions() . ' FAILURES: ' . $result->numberOfTestFailedEvents() . ' ERRORS: ' . $result->numberOfTestErroredEvents());
    ${prefix}_stage_ok('run_tests');
    exit($result->wasSuccessful() ? 0 : 1);
}`
}
