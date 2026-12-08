// GitHub web and API endpoints come from the runner context so the reusable
// workflow runs on GitHub Enterprise Server as well as github.com. Actions sets
// GITHUB_SERVER_URL (github.server_url) and GITHUB_API_URL (github.api_url);
// the github.com values are only the fallback when a script runs outside Actions.
export const DEFAULT_GITHUB_SERVER_URL = "https://github.com"
export const DEFAULT_GITHUB_API_URL = "https://api.github.com"

function trimmed(value) {
  return typeof value === "string" ? value.trim().replace(/\/+$/, "") : ""
}

export function githubServerUrl(env = process.env) {
  return trimmed(env.GITHUB_SERVER_URL) || DEFAULT_GITHUB_SERVER_URL
}

export function githubApiUrl(env = process.env) {
  return trimmed(env.GITHUB_API_URL) || DEFAULT_GITHUB_API_URL
}

export function isGithubDotCom(serverUrl) {
  return trimmed(serverUrl).toLowerCase() === DEFAULT_GITHUB_SERVER_URL
}

// Environment the GitHub CLI needs to address a GitHub Enterprise Server host.
// Empty on github.com, where gh already defaults to the right host and token.
export function githubCliHostEnvironment(env = process.env) {
  const serverUrl = githubServerUrl(env)
  if (isGithubDotCom(serverUrl)) return {}
  const host = new URL(serverUrl).host
  const token = typeof env.GITHUB_TOKEN === "string" ? env.GITHUB_TOKEN : ""
  return { GH_HOST: host, ...(token ? { GH_ENTERPRISE_TOKEN: token } : {}) }
}
