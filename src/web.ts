// The web app: one page and a small JSON API for it. Only reachable from this computer.
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import * as z from 'zod'
import { Store } from './store.ts'

const store = new Store()
const page = readFileSync(join(import.meta.dirname, 'index.html'))

const text = z.string().trim()
const answer = text.min(1, 'Please write an answer.')
const answerBody = z.object({
  answer,
  order: z.object({ name: text, address: text, email: text, service: text, quantity: text, unit_price_usd: text }),
})

async function api(req: IncomingMessage): Promise<unknown> {
  if (req.method === 'GET' && req.url === '/api/customers') return store.list()

  const [, id, action] = req.url?.match(/^\/api\/customers\/(\d+)\/(answer|close)$/) ?? []
  if (req.method !== 'POST' || !id) throw new Error('Unknown address')
  // Browsers do not let other websites send this type, so only our own page can answer for the person.
  if (req.headers['content-type'] !== 'application/json') throw new Error('Send application/json')
  if (action === 'answer') {
    const body = answerBody.parse(await json(req))
    store.answer(Number(id), body.answer, body.order)
  } else {
    const body = z.object({ answer }).parse(await json(req))
    store.closeWithoutInvoice(Number(id), body.answer)
  }
  return { ok: true }
}

function errorMessage(error: unknown) {
  if (error instanceof z.ZodError) return error.issues.map(issue => issue.message).join(' ')
  return error instanceof Error ? error.message : String(error)
}

const server = createServer(async (req, res) => {
  if (req.url === '/') {
    res.setHeader('content-type', 'text/html; charset=utf-8').end(page)
    return
  }
  res.setHeader('content-type', 'application/json')
  try {
    res.end(JSON.stringify(await api(req)))
  } catch (error) {
    res.statusCode = 400
    res.end(JSON.stringify({ error: errorMessage(error) }))
  }
})

server.listen(Number(process.env.PORT ?? 3000), '127.0.0.1', () => {
  console.log(`Open http://127.0.0.1:${(server.address() as AddressInfo).port}`)
})
