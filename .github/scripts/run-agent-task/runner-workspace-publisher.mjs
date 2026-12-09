import { githubApiUrl } from "./github-endpoints.mjs"

function string(value) { return typeof value === "string" ? value.trim() : "" }
function record(value) { return value && typeof value === "object" && !Array.isArray(value) ? value : {} }

// The publication head branch. An explicit `branch` (or `head_branch`) is the
// caller's branch and is used exactly as given. Otherwise the head is
// `branch_prefix` + run id, joined with a `-` unless the prefix already ends in a
// separator (`/`, `-`, `_`, `.`), so a prefix such as `docs/upkeep` yields
// `docs/upkeep-run-1` rather than `docs/upkeeprun-1`. When this head already
// exists without an open pull request, the publisher first reuses the most
// recently updated open pull request (same repo and base) whose head is
// `<head>-<12 hex>` from an earlier fresh-branch publication; only when none
// exists does the base-SHA fresh-branch rule append `-<base-sha-12>`.
export function publicationHeadBranch(config, request = {}) {
  const explicit = string(config.branch) || string(config.head_branch)
  if (explicit) return { prefix: "", head: explicit }
  const prefix = string(config.branch_prefix || "wp-codebox/agent-task/")
  const runId = string(config.run_id || request.workload?.id || "agent-task").replace(/[^A-Za-z0-9._/-]+/g, "-")
  const separator = !prefix || /[/_.-]$/.test(prefix) ? "" : "-"
  return { prefix, head: `${prefix}${separator}${runId}` }
}

// Pull request body: the caller's body plus a reviewer-facing list of the
// files this publication changed.
export function publicationPullBody(config, publicationFiles) {
  const callerBody = string(config.body)
  const files = (Array.isArray(publicationFiles) ? publicationFiles : [])
    .map((file) => ({ path: string(file?.path), deleted: Boolean(file?.deleted) }))
    .filter((file) => file.path)
  if (!files.length) return callerBody
  const shown = files.slice(0, 100).map((file) => `- \`${file.path}\`${file.deleted ? " (deleted)" : ""}`)
  if (files.length > shown.length) shown.push(`- …and ${files.length - shown.length} more`)
  return [callerBody, `### Changed files (${files.length})\n\n${shown.join("\n")}`].filter(Boolean).join("\n\n")
}

export async function publishRunnerWorkspace({ request, changedFiles, publicationFiles, workspace, token, fetchImpl = fetch, apiUrl = githubApiUrl() }) {
  const targetRepo = string(request.target_repo).toLowerCase()
  const config = record(request.runner_workspace)
  const configuredRepo = string(config.repo).toLowerCase()
  const allowed = Array.isArray(record(request.access).allowed_repos) ? request.access.allowed_repos.map((value) => string(value).toLowerCase()) : []
  if (!token) throw new Error("No GitHub token is available for runner workspace publication.")
  if (!targetRepo || targetRepo !== configuredRepo || !allowed.includes(targetRepo)) throw new Error("Runner workspace publication repository is not authorized.")
  let base = string(config.base) || string(config.base_branch)
  const hasConfiguredBase = Boolean(base)
  const { prefix, head: configuredHead } = publicationHeadBranch(config, request)
  const apiBase = string(apiUrl).replace(/\/+$/, "")
  const api = async (method, path, body) => {
    const response = await fetchImpl(`${apiBase}/repos/${targetRepo}${path}`, { method, headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28", ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(`GitHub API ${method} ${path} failed with ${response.status}.`)
    return payload
  }
  if (!base) base = string((await api("GET", "")).default_branch)
  if (!/^[A-Za-z0-9._/-]*$/.test(prefix) || !/^[A-Za-z0-9._/-]+$/.test(configuredHead) || !configuredHead.startsWith(prefix) || configuredHead.includes("..") || configuredHead.startsWith("/") || configuredHead.endsWith("/") || !/^[A-Za-z0-9._/-]+$/.test(base)) {
    throw new Error(hasConfiguredBase ? "Runner workspace branch configuration is invalid." : "Runner workspace branch configuration is invalid: repository metadata must provide a valid default branch when base is omitted.")
  }
  const refPath = (name) => `/git/ref/heads/${name.split("/").map(encodeURIComponent).join("/")}`
  const openPulls = async (head) => {
    const pulls = await api("GET", `/pulls?state=open&head=${encodeURIComponent(`${targetRepo.split("/")[0]}:${head}`)}&base=${encodeURIComponent(base)}`)
    return Array.isArray(pulls) ? pulls : []
  }
  const isExactPull = (pull, head) => string(pull?.base?.repo?.full_name).toLowerCase() === targetRepo
    && string(pull?.head?.repo?.full_name).toLowerCase() === targetRepo
    && string(pull?.head?.ref) === head
    && string(pull?.base?.ref) === base
  // Most recently updated open PR against base whose head is an earlier
  // `<configuredHead>-<base-sha-12>` fresh-branch publication.
  const findSuffixedPull = async () => {
    const escapedHead = configuredHead.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&")
    const pattern = new RegExp(`^${escapedHead}-[0-9a-f]{12}$`)
    const matches = []
    for (let page = 1; page <= 10; page++) {
      const pulls = await api("GET", `/pulls?state=open&base=${encodeURIComponent(base)}&per_page=100&page=${page}`)
      const list = Array.isArray(pulls) ? pulls : []
      for (const candidate of list) {
        const ref = string(candidate?.head?.ref)
        if (pattern.test(ref) && isExactPull(candidate, ref)) matches.push(candidate)
      }
      if (list.length < 100) break
    }
    matches.sort((a, b) => (Date.parse(string(b.updated_at)) || 0) - (Date.parse(string(a.updated_at)) || 0))
    return matches[0] || null
  }
  const baseRef = await api("GET", refPath(base))
  const baseSha = string(baseRef.object?.sha)
  if (!baseSha) throw new Error("Runner workspace publication base branch did not resolve to a commit SHA.")
  let existing = null
  try { existing = await api("GET", refPath(configuredHead)) } catch (error) { if (!String(error.message).includes(" 404.")) throw error }
  let head = configuredHead
  let pull = null
  let parent = baseSha
  let reusedPull = false
  let replacedSha = ""
  if (existing) {
    const pulls = await openPulls(head)
    pull = pulls.find((candidate) => isExactPull(candidate, head)) || null
    if (!pull) {
      const suffixed = await findSuffixedPull()
      if (suffixed) {
        const suffixedHead = string(suffixed.head.ref)
        let suffixedRef = null
        try { suffixedRef = await api("GET", refPath(suffixedHead)) } catch (error) { if (!String(error.message).includes(" 404.")) throw error }
        if (suffixedRef) {
          head = suffixedHead
          existing = suffixedRef
          pull = suffixed
        }
      }
    }
    if (!pull) {
      head = `${configuredHead}-${baseSha.slice(0, 12)}`
      if (!/^[A-Za-z0-9._/-]+$/.test(head)) throw new Error("Runner workspace fresh publication branch configuration is invalid.")
      try {
        existing = await api("GET", refPath(head))
      } catch (error) {
        if (!String(error.message).includes(" 404.")) throw error
        existing = null
      }
      if (existing) {
        const freshPulls = await openPulls(head)
        pull = freshPulls.find((candidate) => isExactPull(candidate, head)) || null
        if (!pull) throw new Error(`Fresh publication branch ${head} already exists without an exact open pull request; choose a new run ID or resolve the branch before publishing.`)
      }
    }
    if (pull) {
      const existingSha = string(existing?.object?.sha)
      const comparison = await api("GET", `/compare/${baseSha}...${existingSha}`)
      if (!existingSha) throw new Error(`Existing publication branch ${head} did not resolve to a commit SHA.`)
      if (["ahead", "identical"].includes(string(comparison.status)) && string(comparison.merge_base_commit?.sha) === baseSha) {
        parent = existingSha
      } else {
        // The publication branch is runner-owned and the workspace was seeded
        // from the current base, so a stale branch is replaced by a commit on
        // the current base (force-updated ref) while the open PR is kept.
        replacedSha = existingSha
      }
      reusedPull = true
    }
  }
  const parentCommit = await api("GET", `/git/commits/${parent}`)
  const tree = []
  const captured = Array.isArray(publicationFiles) ? publicationFiles : []
  if (!captured.length) throw new Error("Runner workspace publication requires immutable approved file content.")
  for (const changed of captured) {
    const relativePath = string(changed?.path)
    if (!relativePath || relativePath.startsWith("/") || relativePath.split("/").some((part) => !part || part === "." || part === ".." || part === ".git")) throw new Error("Publication changed file path is invalid.")
    if (changed.deleted) { tree.push({ path: relativePath, mode: "100644", type: "blob", sha: null }); continue }
    if (changed.mode !== "100644" && changed.mode !== "100755" || typeof changed.content !== "string") throw new Error("Publication file is not an approved regular file.")
    const blob = await api("POST", "/git/blobs", { content: changed.content, encoding: "base64" })
    tree.push({ path: relativePath, mode: changed.mode, type: "blob", sha: string(blob.sha) })
  }
  const nextTree = await api("POST", "/git/trees", { base_tree: string(parentCommit.tree?.sha), tree })
  const commit = await api("POST", "/git/commits", { message: string(config.commit_message || request.workload?.label || "Apply agent task changes"), tree: string(nextTree.sha), parents: [parent] })
  if (pull) await api("PATCH", `/git/refs/heads/${head.split("/").map(encodeURIComponent).join("/")}`, { sha: string(commit.sha), force: Boolean(replacedSha) })
  else await api("POST", "/git/refs", { ref: `refs/heads/${head}`, sha: string(commit.sha) })
  pull ||= await api("POST", "/pulls", { title: string(config.title || request.workload?.label || "Apply agent task changes"), head, base, body: publicationPullBody(config, captured) })
  if (!isExactPull(pull, head) || !/^https:\/\/github\.com\//.test(string(pull.html_url))) throw new Error("GitHub publication response did not match the requested repository and branches.")
  return { schema: "wp-codebox/runner-workspace-publication-result/v1", success: true, status: "published", backend: "github-rest", branch: { base, base_sha: baseSha, head, name: head }, commit: { sha: string(commit.sha), parent_sha: parent, ...(replacedSha ? { replaced_sha: replacedSha } : {}) }, pull_request: { number: pull.number, url: pull.html_url, reused: reusedPull, opened: !reusedPull } }
}
