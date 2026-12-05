import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { buildWordPressPhpunitRecipe } from "../packages/runtime-core/src/recipe-builders.js"

// End-to-end proof for runtime.hostProcess (issue #2635): with `shell`, PHP's
// exec() reaches the host /bin/sh -c and shares PHP's temp dir; without it,
// Playground's sandboxed spawn handler keeps host processes unavailable.
const execFileAsync = promisify(execFile)
const root = await mkdtemp(join(tmpdir(), "wp-codebox-host-process-"))
const plugin = join(root, "plugin")
const harness = join(root, "harness")
const pipeline = '{ echo hi; false; echo "exit:$?"; } | tail -c 100'
const nativePipeline = await execFileAsync("/bin/sh", ["-c", pipeline])

try {
  await cp("tests/fixtures/phpunit-playground-harness", harness, { recursive: true })
  await execFileAsync("composer", ["install", "--no-interaction", "--prefer-dist"], { cwd: harness, timeout: 300_000, maxBuffer: 2 * 1024 * 1024 })
  await mkdir(join(plugin, "tests"), { recursive: true })
  await writeFile(join(plugin, "host-process-fixture.php"), "<?php\n/**\n * Plugin Name: Host Process Fixture\n */\n")
  await writeFile(join(plugin, "phpunit.xml.dist"), "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<phpunit><testsuites><testsuite name=\"host-process\"><directory>tests</directory></testsuite></testsuites></phpunit>\n")

  // Enabled: both acceptance commands return the native-shell result.
  await writeFile(join(plugin, "tests", "HostProcessTest.php"), `<?php
class HostProcessTest extends WP_UnitTestCase {
  public function test_pipeline_matches_native_shell(): void {
    $output = array();
    $code = null;
    $last = exec(${phpString(pipeline)}, $output, $code);
    $this->assertSame(${phpString(nativePipeline.stdout)}, implode("\\n", $output) . "\\n");
    $this->assertSame('exit:1', $last);
    // php-wasm's popen() path (exec/system/shell_exec) drops exit codes for
    // every spawn handler; proc_open() carries the host status end to end.
    $process = proc_open(${phpString(pipeline)}, array(array('pipe', 'r'), array('pipe', 'w'), array('pipe', 'w')), $pipes);
    fclose($pipes[0]);
    $this->assertSame(${phpString(nativePipeline.stdout)}, stream_get_contents($pipes[1]));
    $this->assertSame(0, proc_close($process));
  }
  public function test_proc_open_streams_stdin_stdout_stderr_and_status(): void {
    $process = proc_open('cat; echo to-stderr >&2; exit 7', array(array('pipe', 'r'), array('pipe', 'w'), array('pipe', 'w')), $pipes);
    fwrite($pipes[0], 'from-stdin');
    fclose($pipes[0]);
    $this->assertSame('from-stdin', stream_get_contents($pipes[1]));
    $this->assertSame("to-stderr\\n", stream_get_contents($pipes[2]));
    $this->assertSame(7, proc_close($process));
  }
  public function test_host_command_reads_file_php_wrote_to_temp_dir(): void {
    $path = tempnam(sys_get_temp_dir(), 'wpcb');
    $payload = 'written-by-php-' . bin2hex(random_bytes(8));
    file_put_contents($path, $payload);
    $this->assertSame($payload, exec('cat ' . escapeshellarg($path)));
    $this->assertSame(sys_get_temp_dir(), exec('printf %s "$TMPDIR"'));
    unlink($path);
  }
}
`)
  const enabled = await runRecipe("enabled", "shell")
  assert.equal(enabled.output.success, true, enabled.stdout)
  assert.equal(enabled.evidence.status, "passed", enabled.diagnostic)
  assert.equal(enabled.evidence.summary.passed, 3, enabled.diagnostic)
  const metadata = JSON.parse(await readFile(join(enabled.runtimeDirectory, "metadata.json"), "utf8")) as { hostProcessExecution?: { enabled?: boolean, mode?: string, sharedPaths?: { tempDirectory?: string } } }
  assert.equal(metadata.hostProcessExecution?.enabled, true, "run evidence must record host process execution")
  assert.equal(metadata.hostProcessExecution?.mode, "shell")
  const review = JSON.parse(await readFile(join(enabled.runtimeDirectory, "files/review.json"), "utf8")) as { riskFlags?: string[] }
  assert.ok(review.riskFlags?.includes("host-process-execution"), "review receipt must flag host process execution")
  const tempDirectory = metadata.hostProcessExecution?.sharedPaths?.tempDirectory
  assert.ok(tempDirectory, "evidence must name the shared temp directory")
  await assert.rejects(stat(tempDirectory), /ENOENT/, "the per-run host temp directory is removed with the run")

  // Disabled (default): the same pipeline stays inside the sandbox and fails.
  await writeFile(join(plugin, "tests", "HostProcessTest.php"), `<?php
class HostProcessTest extends WP_UnitTestCase {
  public function test_host_processes_stay_unavailable(): void {
    $output = array();
    $code = null;
    exec(${phpString(pipeline)}, $output, $code);
    $this->assertNotSame(array('hi', 'exit:1'), $output);
    $process = proc_open(${phpString(pipeline)}, array(array('pipe', 'r'), array('pipe', 'w'), array('pipe', 'w')), $pipes);
    fclose($pipes[0]);
    $this->assertSame('', stream_get_contents($pipes[1]));
    $this->assertSame(127, proc_close($process));
  }
}
`)
  const disabled = await runRecipe("disabled")
  assert.equal(disabled.output.success, true, disabled.stdout)
  assert.equal(disabled.evidence.status, "passed", disabled.diagnostic)
  const disabledMetadata = JSON.parse(await readFile(join(disabled.runtimeDirectory, "metadata.json"), "utf8")) as Record<string, unknown>
  assert.equal(disabledMetadata.hostProcessExecution, undefined)
} finally {
  await rm(root, { recursive: true, force: true })
}

async function runRecipe(name: string, hostProcess?: "shell") {
  const recipePath = join(root, `${name}-recipe.json`)
  const artifactsPath = join(root, `${name}-artifacts`)
  const recipe = buildWordPressPhpunitRecipe({
    pluginSlug: "host-process-fixture",
    ...(hostProcess ? { hostProcess } : {}),
    extra_plugins: [{ source: plugin, slug: "host-process-fixture", activate: false }],
    dependencyMounts: ["/wordpress/wp-content/plugins/host-process-fixture"],
    mounts: [{ source: join(harness, "vendor"), target: "/wp-codebox-vendor", mode: "readonly" }],
  })
  assert.equal(recipe.runtime?.hostProcess, hostProcess)
  await writeFile(recipePath, `${JSON.stringify(recipe)}\n`)
  let stdout: string
  try {
    stdout = (await execFileAsync(process.execPath, ["packages/cli/dist/index.js", "recipe-run", "--recipe", recipePath, "--artifacts", artifactsPath, "--json"], {
      cwd: process.cwd(), timeout: 300_000, maxBuffer: 2 * 1024 * 1024,
    })).stdout
  } catch (error) {
    assert(error && typeof error === "object" && "stdout" in error && typeof error.stdout === "string", String(error))
    stdout = error.stdout
  }
  const runtime = JSON.parse(await readFile(join(artifactsPath, "latest-runtime.json"), "utf8")) as { paths?: { runtimeDirectory?: string } }
  assert.ok(runtime.paths?.runtimeDirectory, stdout)
  const runtimeDirectory = join(artifactsPath, runtime.paths.runtimeDirectory)
  const diagnostic = await readFile(join(runtimeDirectory, "files/phpunit/.pg-test-result.txt"), "utf8").catch((error) => String(error))
  const evidence = JSON.parse(await readFile(join(runtimeDirectory, "files/test-results.json"), "utf8").catch(() => "{}")) as { status?: string, summary: { passed?: number } }
  return { output: JSON.parse(stdout) as { success?: boolean }, stdout, runtimeDirectory, diagnostic: `${stdout}\n${diagnostic}`, evidence: { summary: {}, ...evidence } }
}

function phpString(value: string): string {
  return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`
}

console.log("playground host process execution integration ok")
