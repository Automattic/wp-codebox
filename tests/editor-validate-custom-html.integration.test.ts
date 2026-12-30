import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import type { EditorValidateBlocksResult } from "../packages/runtime-playground/src/editor-command-runners.js"
import { createWordPressRuntime } from "../packages/runtime-playground/src/public.js"

test("editor validation reports the parser's verdict for Custom HTML and nested blocks", { timeout: 180_000 }, async () => {
  const artifactsDirectory = await mkdtemp(join(tmpdir(), "wp-codebox-editor-validate-"))
  try {
    // WordPress 7.1 moved Custom HTML markup into innerContent.
    const runtime = await createWordPressRuntime({
      environment: { version: "7.1.2", phpVersion: "8.3", blueprint: { steps: [] }, workers: 6 },
      policy: {
        network: "deny",
        filesystem: "sandbox",
        commands: ["wordpress.run-php", "wordpress.editor-validate-blocks"],
        secrets: "none",
        approvals: "never",
      },
      artifactsDirectory,
    })

    try {
      const content = `<!-- wp:html -->
<table><tbody><tr><td>Custom HTML</td></tr></tbody></table>
<!-- /wp:html -->

<!-- wp:group -->
<div class="wp-block-group"><!-- wp:paragraph -->
<p>Nested paragraph</p>
<!-- /wp:paragraph --></div>
<!-- /wp:group -->`
      const runPhp = async (code: string) => {
        const result = await runtime.execute({ command: "wordpress.run-php", args: [`code=${code}`], timeoutMs: 60_000 })
        assert.equal(result.exitCode, 0, result.stderr || result.stdout)
        return result.stdout.trim()
      }
      const created = await runPhp(`echo wp_insert_post(array('post_type' => 'page', 'post_status' => 'publish', 'post_title' => 'Editor validation integration', 'post_content' => wp_slash(${JSON.stringify(content)})));`)
      const postId = Number(created)
      assert.ok(Number.isInteger(postId) && postId > 0, `expected a created page ID, received ${created}`)

      const validate = async () => {
        const command = await runtime.execute({
          command: "wordpress.editor-validate-blocks",
          args: [`post-id=${postId}`, "post-type=page", "wait-timeout=45s"],
          timeoutMs: 60_000,
        })
        assert.equal(command.exitCode, 0, command.stderr || command.stdout)
        const result = JSON.parse(command.stdout) as EditorValidateBlocksResult
        assert.equal(result.content_source, "edited-post-content")
        assert.equal(result.total_blocks, 3)
        assert.deepEqual(result.results.map(({ name }) => name), ["core/html", "core/group", "core/paragraph"])
        return result
      }

      const valid = await validate()
      assert.deepEqual(valid.results.filter(({ isValid }) => !isValid), [])
      assert.equal(valid.valid_blocks, 3)
      assert.equal(valid.invalid_blocks, 0)

      // A stray closing tag cannot be recovered by the paragraph's legacy markup migration.
      const broken = content.replace("<p>Nested paragraph</p>", "<p>Nested paragraph</p></aside>")
      assert.equal(await runPhp(`echo wp_update_post(array('ID' => ${postId}, 'post_content' => wp_slash(${JSON.stringify(broken)})));`), String(postId))
      const saved = await runPhp(`echo get_post_field('post_content', ${postId});`)
      assert.equal(saved, broken)
      const invalid = await validate()
      assert.equal(invalid.valid_blocks, 2)
      assert.equal(invalid.invalid_blocks, 1)
      const invalidBlocks = invalid.results.filter(({ isValid }) => !isValid)
      assert.deepEqual(invalidBlocks.map(({ name }) => name), ["core/paragraph"])
      assert.match(invalidBlocks[0]!.issues.join("\n"), /Expected end of content, instead saw.*aside/)
    } finally {
      await runtime.destroy()
    }
  } finally {
    await rm(artifactsDirectory, { recursive: true, force: true })
  }
})
