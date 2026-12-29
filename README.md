# Customer invoicing agent

An agent takes customers from a small web system, creates each one in GnuCash through its windows, posts one invoice and reports back. If something looks wrong, it asks a person instead of guessing.

> Status on 29 December: the system and the MCP server are finished and tested. The agent's decisions were tested with a stand-in for GnuCash. `npm run agent` has not run on Windows with the real GnuCash yet.

- `src/store.ts`: SQLite database, CSV load and all rules (statuses, checks, history)
- `src/web.ts`, `src/index.html`: the web page
- `src/mcp.ts`: the MCP server, the agent's only way into the system
- `agent/`: the prompt, the MCP configuration and the loop that starts the agent

## Setup

The system runs on any computer with [Node.js](https://nodejs.org) 22.18 or newer:

```
npm install
npm test
npm start
```

Open http://127.0.0.1:3000. The five customers are loaded on the first start. `npm run load` puts everything back to the start, `npm run load other.csv` loads another file (UTF-8, same columns).

The agent needs Windows. Use Command Prompt.

1. Install [GnuCash](https://www.gnucash.org/download.phtml), [Claude Code](https://code.claude.com/docs/en/setup) (the native installer, not npm) and [uv](https://docs.astral.sh/uv/getting-started/installation/).
2. Run `claude` once and sign in. Run `uv tool install windows-mcp` once, because its first download is slow.
3. In GnuCash create a new file with the "Business Accounts" set in USD. Set Preferences > Accounts > Default Currency to USD. Save it, and keep a copy of the empty file for the next run.
4. Leave GnuCash open and visible, start the web app with `npm start`, then run `npm run agent` in a second window. Do not use the mouse or keyboard while it works.

## How it works

`npm run agent` starts a fresh Claude Code run for each customer, until the queue is empty:

1. `start_next_customer` returns the order together with the problems and possible duplicates that the system found.
2. If something is open, the agent calls `mark_needs_review` with a question. The person answers on the page, corrects the data if needed and sends the customer back to Pending.
3. Otherwise the agent works in GnuCash and calls `log_step` after each step, so the page shows how far it got.
4. It opens the posted invoice again, reads the number and the total from the screen and calls `mark_done`. The system compares the total with quantity x unit price. If it does not match, the customer goes to Needs review.

If a run dies in the middle, its customer also goes to Needs review. Nobody knows what already exists in GnuCash, and a second try could create a second invoice.

## Why these tools

- **Claude Code** is a ready agent with MCP support, so there is no agent code to write apart from a 40-line loop.
- **[Windows-MCP](https://github.com/CursorTouch/Windows-MCP)** gives the agent screenshots, mouse and keyboard. GnuCash does not expose its fields to Windows automation, so the agent has to read the screen. Only the screen, mouse and keyboard tools are switched on, and Claude Code's own shell and file tools are off.
- **SQLite and plain Node** need no server, no build and no framework. The web app and the MCP server share one file with the rules, so the agent cannot skip a check that the page has.
- **Four MCP tools**, one for each decision the agent makes. It cannot set a status freely or edit an order.

"Screens only" is a rule in the prompt. An agent with a mouse and keyboard could technically open another program, so for real use I would run it in a separate Windows account or virtual machine.

## What would break first with 600 customers

1. **Time.** One desktop and one GnuCash file mean one customer at a time. At a few minutes each, 600 customers take more than a day of nonstop work.
2. **An unexpected window** (an update, a save question, a lost focus) while nobody is watching. The loop stops after 15 minutes at most, and the customer goes to a person, but the queue waits until someone starts it again.
3. **The review queue.** If 2 of 5 customers need an answer, that is 240 questions. I would group similar ones and add search and filters to the page.
