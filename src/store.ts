// The system: database, CSV load and every rule about customers.
// The web app and the MCP server both go through this file, so a rule exists only once.
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { parse } from 'csv-parse/sync'

const DATA_DIR = join(import.meta.dirname, '..', 'data')
export const CSV_FILE = join(DATA_DIR, 'test-task-customers.csv')
const DB_FILE = process.env.DB_FILE ?? join(DATA_DIR, 'app.db')

type Status = 'Pending' | 'In progress' | 'Done' | 'Needs review'
type Actor = 'agent' | 'person' | 'system'

const FIELDS = ['name', 'address', 'email', 'service', 'quantity', 'unit_price_usd'] as const
// All text, exactly as it came in the CSV. A strange value is a question for a person, not something to convert.
export type Order = Record<(typeof FIELDS)[number], string>

export type Customer = Order & {
  id: number
  status: Status
  invoice_number: string | null
  review_reason: string | null
  review_answer: string | null
}
type HistoryRow = { customer_id: number; at: string; actor: Actor; text: string }

const isAmount = (text: string) => /^\d+(\.\d{1,2})?$/.test(text) && Number(text) > 0
const cents = (amount: number) => Math.round(amount * 100)
const usd = (amount: number) => `$${amount.toFixed(2)}`

export function findProblems(order: Order): string[] {
  const problems = FIELDS.filter(field => !order[field]).map(field => `${field} is missing`)
  if (order.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(order.email)) {
    problems.push(`email "${order.email}" is not a valid address`)
  }
  for (const field of ['quantity', 'unit_price_usd'] as const) {
    if (order[field] && !isAmount(order[field])) problems.push(`${field} "${order[field]}" is not a plain positive number`)
  }
  return problems
}

const normalise = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
const comparable = {
  name: (c: Order) => normalise(c.name.replace(/\b(ltd|limited|inc|llc|corp|co)\b/gi, '')),
  address: (c: Order) => normalise(c.address),
  email: (c: Order) => normalise(c.email),
}
function matchingFields(a: Order, b: Order): string[] {
  return Object.entries(comparable)
    .filter(([, key]) => key(a) !== '' && key(a) === key(b))
    .map(([field]) => field)
}

export class Store {
  #db: DatabaseSync

  constructor(file = DB_FILE) {
    this.#db = new DatabaseSync(file)
    this.#db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS customers (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        address TEXT NOT NULL,
        email TEXT NOT NULL,
        service TEXT NOT NULL,
        quantity TEXT NOT NULL,
        unit_price_usd TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'In progress', 'Done', 'Needs review')),
        invoice_number TEXT UNIQUE,
        review_reason TEXT,
        review_answer TEXT
      );
      CREATE TABLE IF NOT EXISTS history (
        id INTEGER PRIMARY KEY,
        customer_id INTEGER NOT NULL REFERENCES customers (id),
        at TEXT NOT NULL,
        actor TEXT NOT NULL,
        text TEXT NOT NULL
      );
    `)
    if (this.#customers().length === 0) this.load(CSV_FILE)
  }

  /** Replaces everything in the system with the rows of a CSV file. */
  load(csvFile: string): number {
    // fatal: a file in another encoding is refused instead of loading broken names
    const csv = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(csvFile))
    const rows: Record<string, string>[] = parse(csv, { columns: true, bom: true, trim: true, skip_empty_lines: true })
    if (rows.length === 0) throw new Error(`${csvFile} has no customers`)
    const columns = ['customer_name', ...FIELDS.slice(1)]
    const missing = columns.filter(column => !(column in rows[0]))
    if (missing.length > 0) throw new Error(`${csvFile} has no column ${missing.join(', ')}`)

    return this.#transaction(() => {
      this.#db.exec('DELETE FROM history; DELETE FROM customers;')
      const insert = this.#db.prepare(`INSERT INTO customers (${FIELDS.join(', ')}) VALUES (?, ?, ?, ?, ?, ?)`)
      for (const row of rows) {
        const { lastInsertRowid } = insert.run(...columns.map(column => row[column]))
        this.#log(Number(lastInsertRowid), 'system', `Loaded from ${basename(csvFile)}`)
      }
      return rows.length
    })
  }

  list() {
    const history = this.#db.prepare('SELECT customer_id, at, actor, text FROM history ORDER BY id').all() as HistoryRow[]
    const byCustomer = Map.groupBy(history, row => row.customer_id)
    return this.#customers().map(customer => ({ ...customer, history: byCustomer.get(customer.id) ?? [] }))
  }

  // ---- What the agent can do (through the MCP server) ----

  startNext() {
    return this.#transaction(() => {
      // One agent works at a time, so a customer that is still In progress belongs to a run that died.
      // Nobody knows what it left in GnuCash, and trying again could create a second invoice.
      const [interrupted] = this.#customers("status = 'In progress'")
      if (interrupted) {
        this.#sendToReview(interrupted.id, 'system', 'The agent stopped in the middle of this customer. Please check what exists in GnuCash (customer, invoice, posted or not) and describe it in the answer.')
      }

      const [next] = this.#customers("status = 'Pending'")
      if (!next) return null
      this.#update(next.id, { status: 'In progress' })
      this.#log(next.id, 'agent', 'Started')

      const { id, name, address, email, service, quantity, unit_price_usd, review_reason, review_answer } = next
      return {
        customer: { id, name, address, email, service, quantity, unit_price_usd },
        problems: findProblems(next),
        possible_duplicates: this.#possibleDuplicates(next),
        last_review: review_reason && { reason: review_reason, answer: review_answer },
        history: this.#db.prepare('SELECT at, actor, text FROM history WHERE customer_id = ? ORDER BY id').all(id),
      }
    })
  }

  logStep(id: number, step: string) {
    this.#transaction(() => {
      this.#require(id, 'In progress')
      this.#log(id, 'agent', step)
    })
  }

  /** Done only if the invoice adds up. Otherwise a person looks at it, the agent does not get a second try at the number. */
  markDone(id: number, invoiceNumber: string, invoiceTotal: number): { status: Status; reason?: string } {
    return this.#transaction(() => {
      const customer = this.#require(id, 'In progress')
      const reason = this.#invoiceProblem(customer, invoiceNumber, invoiceTotal)
      if (reason) {
        this.#sendToReview(id, 'system', reason)
        return { status: 'Needs review', reason }
      }
      this.#update(id, { status: 'Done', invoice_number: invoiceNumber })
      this.#log(id, 'agent', `Done. Invoice ${invoiceNumber}, total ${usd(invoiceTotal)}`)
      return { status: 'Done' }
    })
  }

  markNeedsReview(id: number, reason: string) {
    this.#transaction(() => {
      this.#require(id, 'In progress')
      this.#sendToReview(id, 'agent', reason)
    })
  }

  // ---- What a person can do (on the web page) ----

  answer(id: number, answer: string, order: Order) {
    this.#transaction(() => {
      const before = this.#require(id, 'Needs review')
      if (!isAmount(order.quantity) || !isAmount(order.unit_price_usd)) {
        throw new Error('Quantity and unit price must be plain positive numbers, for example 2 or 450.50.')
      }
      const changes = FIELDS.filter(field => order[field] !== before[field]).map(
        field => `${field} changed from "${before[field]}" to "${order[field]}"`,
      )
      this.#update(id, { ...order, status: 'Pending', review_answer: answer })
      this.#log(id, 'person', [`Answered: ${answer}`, ...changes].join('; '))
    })
  }

  closeWithoutInvoice(id: number, answer: string) {
    this.#transaction(() => {
      this.#require(id, 'Needs review')
      this.#update(id, { status: 'Done', review_answer: answer })
      this.#log(id, 'person', `Closed without invoice: ${answer}`)
    })
  }

  // ---- Helpers ----

  #invoiceProblem(customer: Customer, invoiceNumber: string, invoiceTotal: number): string | null {
    const { quantity, unit_price_usd } = customer
    const invoice = `Invoice ${invoiceNumber} shows ${usd(invoiceTotal)}`
    if (!isAmount(quantity) || !isAmount(unit_price_usd)) return `${invoice}, but the order has no valid quantity and price to compare it with.`

    // Whole numbers until the last step: 0.09 x 21.50 must round to 1.94, in floating point it gives 1.93.
    const expected = Math.round((cents(Number(quantity)) * cents(Number(unit_price_usd))) / 100)
    if (cents(invoiceTotal) !== expected) return `${invoice}, but the order is ${quantity} x ${unit_price_usd} = ${usd(expected / 100)}.`

    const [other] = this.#customers('invoice_number = ?', invoiceNumber)
    if (other) return `Invoice ${invoiceNumber} is already recorded for ${other.name}.`
    return null
  }

  /** Compares with earlier rows and with everyone already done, so the first record goes through and the later one is questioned. */
  #possibleDuplicates(customer: Customer) {
    return this.#customers("id <> ? AND (id < ? OR status = 'Done')", customer.id, customer.id)
      .map(({ id, name, status, invoice_number, ...other }) => ({
        id, name, status, invoice_number, same: matchingFields(customer, { name, ...other }),
      }))
      .filter(other => other.same.length > 0)
  }

  #sendToReview(id: number, actor: Actor, reason: string) {
    this.#update(id, { status: 'Needs review', review_reason: reason, review_answer: null })
    this.#log(id, actor, `Needs review: ${reason}`)
  }

  #require(id: number, status: Status): Customer {
    const [customer] = this.#customers('id = ?', id)
    if (!customer) throw new Error(`There is no customer with id ${id}.`)
    if (customer.status !== status) throw new Error(`Customer ${id} (${customer.name}) is ${customer.status}. This only works for a customer that is ${status}.`)
    return customer
  }

  #customers(where = '1 = 1', ...params: SQLInputValue[]) {
    return this.#db.prepare(`SELECT * FROM customers WHERE ${where} ORDER BY id`).all(...params) as Customer[]
  }

  #update(id: number, values: Partial<Omit<Customer, 'id'>>) {
    const columns = Object.keys(values).map(column => `${column} = ?`)
    this.#db.prepare(`UPDATE customers SET ${columns.join(', ')} WHERE id = ?`).run(...Object.values(values), id)
  }

  #log(customerId: number, actor: Actor, text: string) {
    this.#db.prepare('INSERT INTO history (customer_id, at, actor, text) VALUES (?, ?, ?, ?)').run(customerId, new Date().toISOString(), actor, text)
  }

  // IMMEDIATE takes the write lock before reading, so the web app and the MCP server cannot act on the same old state.
  #transaction<T>(work: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }
}
