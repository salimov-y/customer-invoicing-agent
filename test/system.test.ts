import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { findProblems, Store, type Order } from '../src/store.ts'

const ROOT = join(import.meta.dirname, '..')
const dir = mkdtempSync(join(tmpdir(), 'customers-'))
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

const statuses = (store: Store) => store.list().map(customer => customer.status)
const lastEntry = (store: Store, id: number) => store.list().find(customer => customer.id === id)!.history.at(-1)!
const orderOf = (store: Store, id: number): Order => {
  const { name, address, email, service, quantity, unit_price_usd } = store.list().find(customer => customer.id === id)!
  return { name, address, email, service, quantity, unit_price_usd }
}

// The real web app and the real MCP server on one database, with this test in the place of the agent and the person.
test('all five customers, from Pending to Done', async t => {
  const env = { ...process.env, DB_FILE: join(dir, 'full-run.db'), PORT: '0' } as Record<string, string>
  const web = spawn(process.execPath, ['src/web.ts'], { cwd: ROOT, env })
  t.after(() => web.kill())
  const [line] = await once(web.stdout, 'data')
  const url = String(line).match(/http:\S+/)![0]

  const mcp = new Client({ name: 'test', version: '1.0.0' })
  await mcp.connect(new StdioClientTransport({ command: process.execPath, args: ['src/mcp.ts'], cwd: ROOT, env, stderr: 'ignore' }))
  t.after(() => mcp.close())
  const call = async (name: string, args = {}) => {
    const result = await mcp.callTool({ name, arguments: args })
    const [block] = result.content
    assert.equal(block.type, 'text')
    return { isError: result.isError ?? false, text: block.text }
  }
  const get = async () => (await fetch(`${url}/api/customers`)).json()
  const post = (path: string, body: unknown, type = 'application/json') =>
    fetch(`${url}/api/customers/${path}`, { method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(body) })

  let lastInvoice = 0
  // Follows the server's instructions the way the agent should.
  async function work() {
    for (;;) {
      const { customer, problems, possible_duplicates, last_review } = JSON.parse((await call('start_next_customer')).text)
      if (!customer) return
      const customer_id = customer.id
      if (!last_review && (problems.length > 0 || possible_duplicates.length > 0)) {
        const duplicates = possible_duplicates.map((other: { name: string }) => `may be the same customer as ${other.name}`)
        await call('mark_needs_review', { customer_id, reason: [...problems, ...duplicates].join('; ') })
        continue
      }
      const invoice_number = String(++lastInvoice).padStart(6, '0')
      await call('log_step', { customer_id, step: `Invoice ${invoice_number} posted` })
      await call('mark_done', { customer_id, invoice_number, invoice_total_usd: customer.quantity * customer.unit_price_usd })
    }
  }
  const overview = async () => (await get()).map((c: any) => [c.name, c.status, c.invoice_number, c.review_reason])

  assert.deepEqual((await mcp.listTools()).tools.map(tool => tool.name), ['start_next_customer', 'log_step', 'mark_done', 'mark_needs_review'])
  assert.ok(mcp.getInstructions()!.length < 2048, 'older Claude Code versions cut longer instructions')

  await work()
  assert.deepEqual(await overview(), [
    ['Northwind Bakery', 'Done', '000001', null],
    ['Harbor Dental Clinic', 'Done', '000002', null],
    ['Green Fork Catering', 'Done', '000003', null],
    ['Summit Bike Repair', 'Needs review', null, 'unit_price_usd is missing'],
    ['North Wind Bakery Ltd', 'Needs review', null, 'may be the same customer as Northwind Bakery'],
  ])

  // An error reaches the agent as text it can act on.
  const refused = await call('mark_done', { customer_id: 1, invoice_number: '000009', invoice_total_usd: 450 })
  assert.deepEqual(refused, { isError: true, text: 'Customer 1 (Northwind Bakery) is Done. This only works for a customer that is In progress.' })

  // The person cannot send Summit back without a price, then does, and closes the duplicate.
  const summit = { name: 'Summit Bike Repair', address: '41 Hill Avenue, Lakewood', email: 'info@summitbikes.example', service: 'Monthly bookkeeping', quantity: '1', unit_price_usd: '' }
  const withoutPrice = await post('4/answer', { answer: 'Go ahead', order: summit })
  assert.equal(withoutPrice.status, 400)
  assert.match((await withoutPrice.json()).error, /plain positive numbers/)
  assert.equal((await post('4/answer', { answer: 'Agreed price is 300', order: { ...summit, unit_price_usd: '300' } })).status, 200)
  assert.equal((await post('5/close', { answer: '' })).status, 400)
  assert.equal((await post('5/close', { answer: 'From another website' }, 'text/plain')).status, 400)
  assert.equal((await post('5/close', { answer: 'Same customer, already invoiced' })).status, 200)

  await work()
  const [, , , fourth, fifth] = await get()
  assert.deepEqual([fourth.status, fourth.invoice_number], ['Done', '000004'])
  assert.deepEqual([fifth.status, fifth.invoice_number], ['Done', null])
  assert.deepEqual(fourth.history.map((entry: any) => `${entry.actor}: ${entry.text}`), [
    'system: Loaded from test-task-customers.csv',
    'agent: Started',
    'agent: Needs review: unit_price_usd is missing',
    'person: Answered: Agreed price is 300; unit_price_usd changed from "" to "300"',
    'agent: Started',
    'agent: Invoice 000004 posted',
    'agent: Done. Invoice 000004, total $300.00',
  ])
})

test('an invoice that does not add up goes to a person', () => {
  const store = new Store(':memory:')
  store.startNext()
  assert.equal(store.markDone(1, '000001', 450).status, 'Done')

  store.startNext() // Harbor Dental Clinic, 3 x 120
  assert.deepEqual(store.markDone(2, '000002', 120), { status: 'Needs review', reason: 'Invoice 000002 shows $120.00, but the order is 3 x 120 = $360.00.' })
  store.startNext() // Green Fork Catering, 2 x 200
  assert.deepEqual(store.markDone(3, '000001', 400), { status: 'Needs review', reason: 'Invoice 000001 is already recorded for Northwind Bakery.' })
  store.startNext() // Summit Bike Repair has no price: an agent that guessed one is caught here
  assert.match(store.markDone(4, '000004', 450).reason!, /no valid quantity and price/)

  // Both products are not exact in floating point
  store.answer(2, 'New price', { ...orderOf(store, 2), unit_price_usd: '10.10' })
  store.startNext()
  assert.equal(store.markDone(2, '000005', 30.3).status, 'Done')
  store.answer(3, 'New order', { ...orderOf(store, 3), quantity: '0.09', unit_price_usd: '21.50' })
  store.startNext()
  assert.equal(store.markDone(3, '000006', 1.94).status, 'Done')
})

test('a customer left In progress by a dead run goes to a person, and the queue moves on', () => {
  const store = new Store(':memory:')
  assert.equal(store.startNext()!.customer.id, 1)
  store.logStep(1, 'Customer 000001 created in GnuCash')

  assert.equal(store.startNext()!.customer.id, 2)
  assert.deepEqual(statuses(store), ['Needs review', 'In progress', 'Pending', 'Pending', 'Pending'])
  assert.match(lastEntry(store, 1).text, /stopped in the middle/)
})

test('nobody can act on a customer in the wrong status', () => {
  const store = new Store(':memory:')
  assert.throws(() => store.markNeedsReview(1, 'x'), /is Pending/)
  assert.throws(() => store.logStep(9, 'x'), /no customer with id 9/)
  assert.throws(() => store.answer(1, 'x', orderOf(store, 1)), /is Pending/)

  store.startNext()
  store.markNeedsReview(1, 'Which address?')
  store.answer(1, 'The one in the order', orderOf(store, 1))
  assert.throws(() => store.answer(1, 'Sent twice', orderOf(store, 1)), /is Pending/)
  assert.throws(() => store.closeWithoutInvoice(1, 'Too late'), /is Pending/)
  assert.deepEqual(store.startNext()!.last_review, { reason: 'Which address?', answer: 'The one in the order' })
})

test('strange data is reported, never repaired', () => {
  const good: Order = { name: 'A', address: 'B', email: 'a@b.example', service: 'C', quantity: '1', unit_price_usd: '450.50' }
  assert.deepEqual(findProblems(good), [])
  for (const value of ['', '0', '-5', '$450', '1,200', '1.200', '1e3', 'abc']) {
    assert.equal(findProblems({ ...good, unit_price_usd: value }).length, 1, `price "${value}"`)
  }
  assert.deepEqual(findProblems({ ...good, email: 'info(at)acme.example', address: '' }), [
    'address is missing',
    'email "info(at)acme.example" is not a valid address',
  ])
})

test('loading a CSV replaces everything and refuses a file with other columns', () => {
  const store = new Store(':memory:')
  store.startNext()

  const header = 'customer_name,address,email,service,quantity,unit_price_usd'
  const fromExcel = join(dir, 'excel.csv') // byte order mark and Windows line endings
  writeFileSync(fromExcel, `\uFEFF${header}\r\n"שלום בע""מ",Haifa 1,a@one.example,Tax,1,10\r\n"תודה בע""מ",Haifa 2,b@two.example,Tax,1,20\r\n`)
  store.load(fromExcel)
  assert.deepEqual(statuses(store), ['Pending', 'Pending'])
  store.startNext()
  store.markNeedsReview(1, 'x')
  assert.deepEqual(store.startNext()!.possible_duplicates, [], 'different names in another alphabet are not duplicates')

  const wrong = join(dir, 'wrong.csv')
  writeFileSync(wrong, 'name,price\nA,1\n')
  assert.throws(() => store.load(wrong), /has no column customer_name/)
  writeFileSync(wrong, Buffer.from(`${header}\nCaf\u00e9,A,a@b.example,Tax,1,10\n`, 'latin1'))
  assert.throws(() => store.load(wrong), /not valid for encoding utf-8/)
  assert.equal(store.list().length, 2)
})
