import { spawn } from "node:child_process"
import { createServer } from "node:http"

const [port, mode, literal] = process.argv.slice(2)
console.log(`fixture cwd=${process.cwd()} label=${process.env.FIXTURE_LABEL} arg=${literal}`)
if (mode === "exit") {
  console.log("old output that must not appear in the tail\n" + "x".repeat(8192))
  console.error("fixture exited early")
  process.exitCode = 17
} else {
  if (mode === "stubborn") {
    process.on("SIGTERM", () => {})
    // This child exits on SIGTERM and the server reaps it before being killed.
    const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
    console.log(`worker pid=${worker.pid}`)
  }
  let probes = 0
  createServer((req, res) => {
    if (req.url === "/health") {
      const status = mode === "timeout" || ++probes === 1 ? 503 : 404
      console.log(`health ${status}`)
      res.writeHead(status).end()
      return
    }
    const title = req.url === "/next" ? "Second page" : "Managed app"
    res.writeHead(200, { "content-type": "text/html" })
    res.end(`<!doctype html><title>${title}</title><h1>${title}</h1><a href="/next">Next page</a>`)
  }).listen(Number(port), "127.0.0.1")
}
