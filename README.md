# Customer invoicing agent

An agent takes customers from a small web system, creates each one in GnuCash through its windows, posts one invoice and reports back. If something looks wrong, it asks a person instead of guessing.

> Full run on 30 December 2026 (Windows 11, GnuCash 5.18, Claude Sonnet 5.5): five customers became five posted invoices, $1,710 in all. Two of them needed an answer from a person first. The agent worked for about 8 minutes.

- `src/store.ts`: SQLite database, CSV load and all rules (statuses, checks, history)
- `src/web.ts`, `src/index.html`: the web page
- `src/mcp.ts`: the MCP server, the agent's only way into the system
- `agent/`: the prompt, the MCP configuration and the loop that starts the agent

## Setup

The system runs on any computer with [Node.js](https://nodejs.org) 22.18 or newer:

```
git clone https://github.com/salimov-y/customer-invoicing-agent
cd customer-invoicing-agent
npm install
npm test
npm start
```

Open http://127.0.0.1:3000. The five customers are loaded on the first start. `npm run load` puts everything back to the start, `npm run load other.csv` loads another file (UTF-8, same columns).

The agent needs Windows. Use Command Prompt.

1. Install [GnuCash](https://www.gnucash.org/download.phtml), [Claude Code](https://code.claude.com/docs/en/setup) (the native installer, not npm) and [uv](https://docs.astral.sh/uv/getting-started/installation/).
2. Run `claude` once and sign in. Run `uvx --python 3.14 windows-mcp@0.9.1 --help` once, because its first download is slow.
3. In GnuCash create a new file with the "Business Accounts" set in USD. Set Preferences > Accounts > Default Currency to USD. Untick Preferences > General > Show auto-save confirmation question, otherwise that question opens in the middle of the work. Save the file, and keep an empty copy for the next run.
4. Leave GnuCash open in the top left 1920 x 1080 pixels of the main screen, because the agent only looks there. Start the web app with `npm start`, then run `npm run agent` in a second window. Do not use the mouse or keyboard while it works.
5. When the agent has stopped, answer the customers in "Needs review" on the page and run `npm run agent` again.

## How it works

`npm run agent` starts a fresh Claude Code run for each customer, until the queue is empty:

1. `start_next_customer` returns the order together with the problems and possible duplicates that the system found.
2. If something is open, the agent calls `mark_needs_review` with a question. The person answers on the page, corrects the data if needed and sends the customer back to Pending.
3. Otherwise the agent works in GnuCash and calls `log_step` after each step, so the page shows how far it got.
4. After posting, it reads the number and the total from the invoice on the screen and calls `mark_done`. The system compares the total with quantity x unit price. If it does not match, the customer goes to Needs review.

If a run dies in the middle, its customer also goes to Needs review. Nobody knows what already exists in GnuCash, and a second try could create a second invoice.

## Why these tools

- **Claude Code** is a ready agent with MCP support, so there is no agent code to write apart from a short loop (`agent/run.ts`).
- **[Windows-MCP](https://github.com/CursorTouch/Windows-MCP)** gives the agent screenshots, mouse and keyboard. GnuCash does not expose its fields to Windows automation, so the agent has to read the screen. Only the screen, mouse and keyboard tools are switched on, and Claude Code's own shell and file tools are off.
- **SQLite and plain Node** need no server, no build and no framework. The web app and the MCP server share one file with the rules, so the agent cannot skip a check that the page has.
- **Four MCP tools**, one for each decision the agent makes. It cannot set a status freely or edit an order.

"Screens only" is a rule in the prompt. An agent with a mouse and keyboard could technically open another program, so for real use I would run it in a separate Windows account or virtual machine.

## What would break first with 600 customers

1. **Time.** One desktop and one GnuCash file mean one customer at a time. In the recorded run one invoice took 67 to 94 seconds with the start of the agent, so 600 customers take 11 to 16 hours without a break. `npm run agent` also stops after 20 runs, a safety limit that has to go up first. At API prices one invoice costs about 40 cents, so 600 cost about $240.
2. **Something unexpected on the screen** while nobody is watching: an update, a save question, or a person who moves the mouse. The last one happened in my first try. The agent could not click, stopped, and its customer went to a person. The queue then waits until someone starts it again.
3. **The review queue.** If 2 of 5 customers need an answer, that is 240 questions. I would group similar ones and add search and filters to the page.

Two things that I saw while testing. GnuCash uses the number format of Windows. My PC has a decimal comma, and there GnuCash read 49.50 as 4,950.00 without a warning. So the agent types the separator it sees on the screen and compares the subtotal before posting, and the system compares the total again. All prices in the run were whole numbers, so the agent has not been tested on this yet.

The agent also makes typing mistakes. In the recorded run it once typed the quantity 11 instead of 1, saw that on the next screenshot and needed two tries to correct it before posting. If it misses such a mistake, the total does not match the order, and the customer goes to a person.
