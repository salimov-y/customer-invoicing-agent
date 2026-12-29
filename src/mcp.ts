// The MCP server: the only way the agent can read or change the system.
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import * as z from 'zod'
import { Store } from './store.ts'

// Claude Code cuts this text at 2,048 characters in older versions, so keep it short.
const INSTRUCTIONS = `This system holds the customers to invoice. GnuCash is the accounting app on the desktop. Handle one customer at a time:

1. Call start_next_customer. If it returns no customer, the queue is empty: stop.
2. Read last_review and history first. An answer settles only the points it talks about.
3. Call mark_needs_review, without opening GnuCash, if any of these is true:
   - problems or possible_duplicates contains a point that no answer has settled. Name every open point.
   - something else in the data looks wrong, even if both lists are empty.
   - the answer is unclear, contradicts the customer's data, or says that no invoice is needed (for that, the person can press "Close without invoice").
4. In GnuCash, first look for this customer and their invoices. Use what an earlier run already created. If the answer says this is the same customer as another one, put the invoice on that existing customer.
5. Create the customer if needed, then create and post one invoice, and save. Call log_step after each finished step.
6. Open the posted invoice again and read from the screen: customer, number, total, currency, posted or not. Only then call mark_done.
7. If GnuCash shows something you did not expect, do not repair it and do not try again. Call mark_needs_review and say what now exists in GnuCash.

Never guess, correct or fill in data yourself, and never create a second customer or invoice for the same order.`

const store = new Store()
const reply = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] })
const customer_id = z.number().int().describe('The id returned by start_next_customer')

serveStdio(() => {
  const server = new McpServer({ name: 'customers', version: '1.0.0' }, { instructions: INSTRUCTIONS })

  server.registerTool(
    'start_next_customer',
    {
      description:
        'Takes the next Pending customer, sets it to In progress and returns everything known about it: the order, problems found in the data, possible duplicates, the last review question with the person\'s answer, and the history. Finish this customer with mark_done or mark_needs_review before calling this again.',
    },
    async () => reply(store.startNext() ?? { customer: null, message: 'No pending customers. The queue is empty.' }),
  )

  server.registerTool(
    'log_step',
    {
      description:
        'Adds one line to the customer\'s history. Call it right after each finished step in GnuCash, with the numbers GnuCash shows, for example "Customer 000004 created in GnuCash". If the run stops, this is how a person sees how far it got.',
      inputSchema: z.object({ customer_id, step: z.string().trim().min(1) }),
    },
    async ({ customer_id, step }) => {
      store.logStep(customer_id, step)
      return reply({ logged: true })
    },
  )

  server.registerTool(
    'mark_done',
    {
      description:
        'Finishes the customer after the invoice is posted and checked. The system compares the total with quantity x unit price and checks that the invoice number is not used by another customer. If something does not match, the system itself moves the customer to Needs review and returns the reason. Your work on this customer is finished then too.',
      inputSchema: z.object({
        customer_id,
        invoice_number: z.string().trim().min(1).describe('The number shown on the posted invoice in GnuCash'),
        invoice_total_usd: z.number().describe('The total shown on the posted invoice in GnuCash. Read it from the screen, do not calculate it'),
      }),
    },
    async ({ customer_id, invoice_number, invoice_total_usd }) => reply(store.markDone(customer_id, invoice_number, invoice_total_usd)),
  )

  server.registerTool(
    'mark_needs_review',
    {
      description:
        'Hands the customer to a person and finishes your work on it. Use it whenever the data looks wrong or incomplete, or something unexpected happened. The person answers on the web page and the customer comes back as Pending with that answer.',
      inputSchema: z.object({
        customer_id,
        reason: z.string().trim().min(1).describe('For a person who has not seen the data: what is wrong, what you need to know, and what already exists in GnuCash, if anything'),
      }),
    },
    async ({ customer_id, reason }) => {
      store.markNeedsReview(customer_id, reason)
      return reply({ status: 'Needs review' })
    },
  )

  return server
})
