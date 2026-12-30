// npm run agent: starts one fresh Claude Code run per customer until the queue is empty.
// A fresh run per customer keeps the screenshots of earlier customers out of the context.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const MAX_RUNS = 20
const TIMEOUT_MS = 15 * 60 * 1000 // a hung run is stopped, and the next start hands its customer to a person

const prompt = readFileSync(join(import.meta.dirname, 'prompt.md'), 'utf8')
const args = [
  '-p',
  '--model', 'sonnet',
  '--tools', '', // no shell and no files, so the agent has only the two MCP servers below
  '--mcp-config', join(import.meta.dirname, 'mcp.json'),
  '--strict-mcp-config',
  '--allowedTools', 'mcp__customers,mcp__windows',
  '--setting-sources', 'project', // leave out the personal hooks and plugins of whoever runs this
]

for (let run = 1; run <= MAX_RUNS; run++) {
  const { status, stdout, error } = spawnSync('claude', args, {
    cwd: join(import.meta.dirname, '..'),
    input: prompt,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'inherit'],
    timeout: TIMEOUT_MS,
    env: { MCP_TIMEOUT: '120000', ...process.env }, // Windows-MCP can need more than the default 30 seconds to start
  })
  if (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code === 'ENOENT') console.error('"claude" was not found. On Windows, use the native Claude Code installer, not the npm package.')
    else console.error(code === 'ETIMEDOUT' ? `Run ${run} took too long and was stopped.` : error)
    process.exit(1)
  }
  console.log(`Run ${run}: ${stdout.trim()}`)
  // The mark counts only at the start of a line: the agent may also name it in a sentence.
  if (/^\W*QUEUE EMPTY/m.test(stdout)) process.exit(0)
  // Anything but a finished customer (usage limit, GnuCash not open) would only repeat itself.
  if (status !== 0 || !/^\W*CUSTOMER FINISHED/m.test(stdout)) process.exit(1)
}
console.log(`Stopped after ${MAX_RUNS} runs. Start it again to continue.`)
