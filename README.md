# TraceForge - AI-Powered API Workflow Testing Agent

> **Discover. Investigate. Reproduce.**
>
> **Nebula9.ai Full Stack GenAI Internship Assignment**

TraceForge is an AI agent that helps backend developers and QA engineers find business-logic bugs that only appear when several valid API requests are combined. *Gemini* plans the investigation and chooses the requests. Deterministic code checks the business rule, shortens the failing sequence and replays it in fresh copies of the API before anything is called a verified bug.

**The problem in one example.** Every response below looks correct alone. Together, the shop has returned ₹2,000 for a ₹1,000 payment.

| Step | Request | Response |
|------|---------|----------|
| 1 | Create an order for ₹1,000 | `201` |
| 2 | Pay ₹1,000 | `201` |
| 3 | Refund ₹1,000 | `201` |
| 4 | Refund ₹1,000 again | `201`, and this is the bug |

**Why an agent?** Testing endpoints one at a time misses this kind of bug, and there are too many request sequences to try them all. The best next request also depends on what the previous response revealed.

> **The guiding principle:** the LLM suspects a bug, and deterministic code proves it.

---

## Live Demo

| | Link |
|---|---|
| **Frontend** | https://traceforge-pearl.vercel.app |
| **Backend** | https://traceforge-api-tir4.onrender.com (API only, with no home page: use the [health check](https://traceforge-api-tir4.onrender.com/api/health)) |
| **Repository** | https://github.com/Sarthakkashyapp/TraceForge |
| **Demo Video** | [Face-Camera Project Demonstration (14 Minutes)](https://drive.google.com/file/d/1RbmlGez4opWJAKI6Qyj_nrmUrOJjea82/view?usp=drive_link) |

### Screenshots

| Screen | Image |
|--------|-------|
| Choosing a shop | *Placeholder: to be added* |
| Approving the plan | *Placeholder: to be added* |
| Live timeline | *Placeholder: to be added* |
| Verified bug report | *Placeholder: to be added* |

### Demo Access

There are no shared demo credentials. You can create your own account on the site.

1. Open the frontend. The backend runs on a free plan and sleeps when idle, so the first visit can take up to about a minute. The page shows "Waking up the backend" and connects by itself.
2. Select **Create account** or **Sign in**.
3. Choose a shop and select **Start investigation**.
4. Read the plan, then select **Approve and test**. A plan expires after 10 minutes.
5. Follow the live timeline and read the report.

| Shop | Setting | Behaviour |
|------|---------|-----------|
| **Buggy shop** | Bug on | Accepts a second refund for money that was already returned |
| **Correct shop** | Bug off | Rejects a refund larger than the remaining balance with `409` |

The agent is never told which shop it received. Investigations share one Gemini quota, so [usage limits](#usage-limits) apply.

---

## Features

### Core Agent Capabilities

- **AI investigation planning** — Gemini proposes an objective and up to 20 steps, returned as structured output and validated with Zod
- **Autonomous tool selection** — after approval, Gemini chooses each next tool call from the responses it has seen. The plan is a starting point, not a fixed script
- **LangGraph orchestration** — one agent runs as a graph with an approval pause and explicit stopping rules
- **MCP tools** — after approval, the agent can act only through five MCP tools, whose inputs and outputs are validated with Zod
- **Hidden scenario** — the agent is given the business rule to test, but not whether the bug is on or which requests would break the rule

### Investigation & Verification

- **Deterministic rule check** — after every request, code checks that a payment's successful refunds never exceed the payment
- **Automatic minimization** — code removes steps that are not needed to reproduce the failure
- **Independent replay** — the shortened sequence must fail in three out of three fresh sandboxes
- **Evidence-based report** — built by code from recorded requests and responses. Gemini writes no part of the conclusion
- **Honest outcomes** — a rule that was never properly challenged is reported as *not tested*, not as passed

### Security & Reliability

- **Human approval enforced by the backend** — no sandbox exists and no shop request is sent before the plan is approved
- **Clerk authentication** — every investigation route needs a valid session token
- **Run ownership** — another user's run returns the same `404` as a run that does not exist
- **Execution limits** — requests, replays, decisions, tool calls, tokens and time are all capped
- **Usage limits** — hourly and daily counts are stored in PostgreSQL, so a restart does not reset them
- **Safe cancellation** — a run can be stopped at any point and keeps the evidence collected so far

### Dashboard & Observability

- **Live timeline** — decisions, tool calls, requests, responses and retries, streamed with Server-Sent Events
- **Automatic reconnection** — the stream continues after the last event received
- **Report view** — verdict, minimal sequence, replay results and every refund attempted
- **Run metrics** — Gemini requests, tokens, latency, retries, tool calls and error counts for each run
- **API specification view** — lists the operations of the API under test
- **Clear states** — loading, waking up, reconnecting, error and retry

---

## Architecture Overview

```mermaid
flowchart TB
    U([User])

    subgraph Vercel
        W["Next.js dashboard<br/>plan approval, timeline, report"]
    end

    C["Clerk<br/>sign-in"]

    subgraph Render["Render: one Node.js process"]
        API["Express API<br/>token check, ownership, SSE"]
        RM["Run manager<br/>usage limits, cancellation"]
        AG["LangGraph agent"]
        GATE{{"Approval gate"}}
        MCP["MCP client and server<br/>5 tools, in memory"]
        PG["Policy guard<br/>approved scope and limits"]
        ENG["Execution and proof engine<br/>rule check, minimization, replay"]
        SB["Fresh mock shop sandboxes<br/>127.0.0.1 only"]
        REP["Report builder"]
    end

    GEM["Google Gemini"]
    DB[("PostgreSQL on Neon<br/>through Prisma")]

    U --> W
    W <--> C
    W -->|"REST and SSE with a session token"| API
    API --> RM
    RM -->|"passes on the user's decision"| GATE
    RM --> AG
    AG <-->|"plans and tool choices"| GEM
    AG -->|"waits for"| GATE
    AG --> MCP
    MCP --> PG
    PG -->|"checks approval"| GATE
    PG --> ENG
    ENG <-->|"HTTP"| SB
    ENG -->|"recorded evidence"| REP
    REP --> RM
    RM --> DB
```

| Part | Decides | Cannot do |
|------|---------|-----------|
| **Gemini** | What to plan, which tool to call next, when to stop | Approve plans, raise limits, choose a URL, declare a bug |
| **Backend code** | Whether an action is allowed, whether a rule is broken, whether a bug is verified | |
| **User** | Whether the proposed plan may run | |

### Agent Investigation Pipeline

```mermaid
flowchart TD
    A["User signs in through Clerk"] --> B["User selects Buggy shop or Correct shop"]
    B --> C["Investigation is created and saved"]
    C --> D["Gemini proposes a plan"]
    D --> E{"Backend validation<br/>passes?"}
    E -->|"No, up to 3 attempts"| D
    E -->|"Still invalid"| N["Report: inconclusive"]
    E -->|Yes| F{"User approves?"}
    F -->|"Rejected or expired"| N
    F -->|Approved| G["A fresh sandbox is created"]
    G --> H["Gemini chooses an MCP tool"]
    H --> I["Policy guard checks approval and limits"]
    I --> J["Mock API responds"]
    J --> K["Code tracks state and checks the rule"]
    K -->|"More to test"| H
    K -->|"No violation, agent stops"| L{"Was the refund limit<br/>really challenged?"}
    L -->|Yes| M["Report: no violation found"]
    L -->|No| N
    K -->|"Stopped early, no violation"| N
    K -->|"Rule violated"| O["Reproduce in a fresh sandbox"]
    O -->|"Fails again"| P["Minimize the sequence"]
    O -->|"No failure or unclear"| S
    P --> Q{"3 of 3 fresh replays<br/>fail again?"}
    Q -->|Yes| R["Report: bug verified"]
    Q -->|No| S["Report: violation not verified"]
    M --> T["Report is saved and displayed"]
    N --> T
    R --> T
    S --> T
```

**How the main steps work**

1. **Planning.** Gemini must answer with exactly one `propose_plan` call. The backend checks its operations, users, rules and step counts. Gemini has two chances to correct an invalid plan.
2. **Human approval.** LangGraph pauses the run. The screen shows Gemini's plan beside what the backend would allow. The answer must match the run, the approval ID and a SHA-256 fingerprint of the plan and its limits, so it cannot apply to a different plan.
3. **Investigation.** Gemini calls MCP tools. Each request uses an operation from a fixed list, never a URL.
4. **Rule check.** Code adds up the refunds it observed and compares them with the payment. If a refund's outcome is unclear, such as after a timeout, the rule cannot pass. It becomes `unknown`, unless a violation was already observed.
5. **Minimization.** Code removes one step at a time and keeps the removal only if the failure remains. A completed search is **one-minimal**: removing any single remaining step makes the failure disappear. It is not guaranteed to be the shortest possible sequence. If a limit or an unclear replay prevents a complete search, the report says that some steps may be unnecessary.
6. **Verification.** The minimized sequence runs in three more fresh sandboxes. A **sandbox** is a new, isolated instance of the mock shop with its own data and new IDs. Earlier replays, and replays that end in a technical error, do not count towards the three.

If Gemini overlooks a violation or stops before proving it, the code starts the proof itself, unless the user cancelled the run.

### MCP Tools

| Tool | Purpose |
|------|---------|
| `list_operations` | List the operations that can be tested, with their input and output shapes |
| `execute_request` | Send one approved request to the sandbox |
| `get_workflow_state` | Read the evidence so far and the result of each rule |
| `replay_workflow` | Repeat the recorded requests once in a fresh sandbox |
| `minimize_failure` | Reproduce, minimize and verify a violation |

---

## Fail-Safe Behaviour and Security

The system **never reports a pass or a verified bug because Gemini said so**. When something goes wrong, the result becomes less certain, not more.

| Situation | What happens |
|-----------|--------------|
| Gemini has a temporary error or rate limit | The request is retried when a retry makes sense, at most three times per run |
| Gemini still fails, times out or returns an unusable answer | The run ends, and any violation already observed is kept. Without one, the result is `inconclusive` |
| Gemini claims a bug that the evidence does not show | The claim is ignored |
| The plan is rejected or expires | Nothing is tested |
| Fewer than three final replays reproduce the failure | The violation is reported as observed, not verified |
| No refund challenged the remaining balance | The rule is reported as `not_tested` and the run as `inconclusive` |
| The database cannot save an event | The run stops, because history with gaps would be misleading |
| The database cannot count a Gemini request | The request is not sent |
| The backend restarts during a run | The run is marked as interrupted, and its plan can no longer be approved |

**Security measures**

- **Only the bundled mock API can be tested.** The agent cannot supply a URL, a header or a shell command, and redirects are refused
- **The mock shop is not public.** Sandboxes listen on `127.0.0.1` and are deleted afterwards
- **API responses are treated as untrusted data.** They are validated against the API contract and limited to 64 KB, and the prompt tells Gemini never to follow instructions inside them
- **Prompt injection is limited by design.** Approval, scope and limits are enforced in code that Gemini cannot change
- **Tokens are verified in the backend** with Clerk's public key. The website's sign-in screen is a convenience, not the protection
- **CORS lets only the configured website** read API responses in a browser
- **Secrets stay on the server** in environment variables. The only settings sent to the browser are the API address and Clerk's publishable key, which are both public

### Execution Limits

| Limit for each run | Value |
|--------------------|-------|
| Requests while testing | 40, and at most 10 per operation |
| Requests including all replays | 300 |
| Replays | 30 |
| Gemini decisions | 25 |
| Tool calls | 60 |
| Tokens | 200,000, checked before each decision |
| Planning time | 2 minutes |
| Investigation time after approval | 5 minutes; the final proof is limited by its replays |
| Single request | 5 seconds, 64 KB response |

### Usage Limits

| Scope | Limit |
|-------|-------|
| Per user | 2 open investigations, 6 starts per hour |
| Per network address | 2 open investigations, 6 starts per hour (kept in memory only) |
| Whole site | 3 open investigations, 20 starts per hour, 30 in 24 hours |
| Gemini | At least 4.3 seconds between requests, 28 requests per run, 400 requests in 24 hours |

---

## Tech Stack

| Layer | Technology | Why |
|-------|-----------|-----|
| Frontend | Next.js 16 + React 19 | Familiar React framework that is simple to deploy on Vercel |
| Styling | Tailwind CSS 4 | Consistent dark interface without a component library |
| Backend | Node.js 22 + Express 5 | A long-running process suits live streams and paused runs |
| Language | TypeScript | One language and checked types in both apps |
| Agent orchestration | LangGraph JS | Explicit nodes and routing, with built-in pause and resume |
| LLM | Gemini (`gemini-3.5-flash-lite` by default) | Supports tool calling and structured output, and has a free tier |
| Tool integration | MCP TypeScript SDK | A clear boundary between the agent and what it may do |
| Validation | Zod 4 | One schema gives both runtime checks and TypeScript types |
| Database | PostgreSQL (Neon) + Prisma 7 | Durable runs, and transactions for exact usage limits |
| Authentication | Clerk | No passwords to store, and tokens can be verified without a network call |
| Streaming | Server-Sent Events | Progress flows one way, so WebSockets are not needed |
| Testing | Vitest | Fast TypeScript tests |
| Observability | Built-in run metrics | Records calls, tokens and latency without another service |
| Deployment | Vercel + Render | Free plans that fit a website and a long-running backend |

---

## Setup Instructions

### Prerequisites

- Node.js 22 (the deployment uses 22.12.0) and npm
- A [Google AI Studio](https://aistudio.google.com) API key
- A [Clerk](https://clerk.com) application, for sign-in
- A PostgreSQL database. This is optional locally: without one, runs and limits are kept in memory

### Step 1 — Clone the repository

```bash
git clone https://github.com/Sarthakkashyapp/TraceForge.git
cd TraceForge
```

### Step 2 — Install dependencies

The project uses npm workspaces, so one command installs both apps.

```bash
npm ci
```

### Step 3 — Configure environment variables

```bash
cp apps/server/.env.example apps/server/.env
cp apps/web/.env.example apps/web/.env.local
```

**Backend: `apps/server/.env`**

| Variable | Needed | Description |
|----------|--------|-------------|
| `GEMINI_API_KEY` | To run investigations | Google AI Studio key. **Secret** |
| `CLERK_JWT_KEY` | To sign in | Clerk's JWT public key (PEM), on one line. It is not secret |
| `DATABASE_URL` | Optional locally, required on Render | Pooled PostgreSQL address. **Secret** |
| `DIRECT_URL` | For migrations | Direct address of the same database. **Secret** |
| `WEB_ORIGIN` | Has a default | Website allowed to call the API (`http://localhost:3000`) |
| `PORT` | Has a default | API port (`4000`) |
| `GEMINI_MODEL` | Has a default | `gemini-3.5-flash-lite` |
| `GEMINI_CHECK_TOKEN` | Leave empty | Turns on a temporary diagnostic route |

**Frontend: `apps/web/.env.local`**

| Variable | Needed | Description |
|----------|--------|-------------|
| `NEXT_PUBLIC_API_URL` | Yes | Backend address (`http://localhost:4000`) |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | To sign in | Clerk's publishable key. It is public by design |

Both Clerk keys must come from the same Clerk application. Never put Clerk's secret key in either file; TraceForge does not use it.

### Step 4 — Set up the database (optional)

Set `DATABASE_URL` and `DIRECT_URL`, then apply the migrations:

```bash
npm run db:migrate --workspace @traceforge/server
```

> Use a separate database for development. At startup, the backend marks every unfinished run in its database as interrupted, so sharing the production database would end live runs.

### Step 5 — Start the development servers

```bash
# Terminal 1: backend on http://localhost:4000
npm run dev:server

# Terminal 2: frontend on http://localhost:3000
npm run dev:web
```

### Step 6 — Run the checks and production builds

```bash
npm test
npm run typecheck
npm run build
```

`NEXT_PUBLIC_` values are built into the website, so set them before `npm run build`. To start the production builds locally, run each command in its own terminal:

```bash
node --env-file=apps/server/.env apps/server/dist/index.js
npm run start --workspace @traceforge/web
```

Database tests run only if `TEST_DATABASE_URL` is set, in the shell or in `apps/server/.env`. **The tests empty that database**, so never use one with real data. They refuse to run if it is the same database as `DATABASE_URL` or `DIRECT_URL`.

### Step 7 — Deploy (optional)

**Backend on Render**

1. Create a Blueprint from the repository. `render.yaml` contains the build, migration, start and health-check settings.
2. Enter the values Render asks for: `WEB_ORIGIN`, `GEMINI_API_KEY`, `DATABASE_URL`, `DIRECT_URL` and `CLERK_JWT_KEY`. `WEB_ORIGIN` is the address of the website, so update it if that address changes.
3. Later deployments must be started by hand, because automatic deployment is off. Migrations run at the end of each build, and a failed migration stops the deployment.

**Frontend on Vercel**

1. Import the repository and set the root directory to `apps/web`.
2. Set `NEXT_PUBLIC_API_URL` to the Render address and `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` to the key from the same Clerk application, then deploy.

### Try the engine without AI

These commands need no API key, account or database:

```bash
# Prove the bug from a fixed list of seven steps
npm run demo:proof

# The same steps against the correct shop
npm run demo:proof -- --bug-off

# Run the mock shop by itself on http://127.0.0.1:4001
npm run dev:mock -- --duplicate-refund-bug
```

With `GEMINI_API_KEY` set, `npm run demo:agent` runs the real agent in the terminal. Add `-- --bug-off` for the correct shop.

---

## API Reference

### Public

| Method | Endpoint | Access | Description |
|--------|----------|--------|-------------|
| GET | `/api/health` | Public | Health check |
| GET | `/api/specification` | Public | OpenAPI 3.1 document of the mock shop |
| GET | `/api/stream-check` | Public | 20-second test stream that proves SSE works on the host |

### Investigations

All of these need `Authorization: Bearer <Clerk session token>`. Routes with an `:id` also require you to own the run.

| Method | Endpoint | Access | Description |
|--------|----------|--------|-------------|
| POST | `/api/runs` | Signed in | Start an investigation. Body: `{"duplicateRefund": true}` for the Buggy shop or `false` for the Correct shop |
| GET | `/api/runs/:id` | Owner | Status, plan, approval, report and metrics |
| GET | `/api/runs/:id/events` | Owner | Live events (SSE). Continues after `Last-Event-ID` |
| POST | `/api/runs/:id/approval` | Owner | Body: `approvalId`, `fingerprint` and `decision` (`approve` or `reject`) |
| POST | `/api/runs/:id/cancel` | Owner | Stop the investigation and keep its evidence |
| GET | `/api/runs/:id/report` | Owner | The final report |

### Diagnostics

| Method | Endpoint | Access | Description |
|--------|----------|--------|-------------|
| POST | `/api/internal/gemini-check` | Diagnostic token | Makes one fixed Gemini call. Returns `404` unless it is turned on with `GEMINI_CHECK_TOKEN` and the request sends that token. Off in production |

### Common errors

Errors have the form `{"error": {"code": "...", "message": "..."}}`.

| Status | Meaning |
|--------|---------|
| `400` | Invalid request body or decision |
| `401` | Missing or invalid sign-in |
| `404` | The run does not exist or belongs to someone else |
| `409` | The run has ended, the plan was already decided, or no report exists yet |
| `429` | A usage limit was reached |
| `503` | Gemini or sign-in is not configured, or too many streams are open |

### Mock shop operations

The agent tests these inside a sandbox. They are **not** reachable on the public backend.

| Method | Path | Operation | Changes data |
|--------|------|-----------|--------------|
| GET | `/products` | `listProducts` | No |
| POST | `/orders` | `createOrder` | Yes |
| GET | `/orders/{id}` | `getOrder` | No |
| POST | `/orders/{id}/payments` | `createPayment` | Yes |
| GET | `/payments/{id}` | `getPayment` | No |
| POST | `/payments/{id}/refunds` | `createRefund` | Yes |

---

## Project Structure

```
TraceForge/
├── apps/
│   ├── server/
│   │   ├── prisma/          Database schema and migrations
│   │   ├── scripts/         Terminal demos and OpenAPI generator
│   │   ├── src/
│   │   │   ├── agent/       LangGraph graph, plan checks and prompts
│   │   │   ├── api/         Express routes, sign-in and visitor checks
│   │   │   ├── contracts/   Mock shop contract and OpenAPI document
│   │   │   ├── engine/      Execution, rule check, replay, minimization, proof
│   │   │   ├── llm/         Gemini client, request pacing, rate limits
│   │   │   ├── mcp/         MCP server, client and tools
│   │   │   ├── mock-api/    Mock shop, seeded bug and sandboxes
│   │   │   ├── policy/      Approval gate and policy guard
│   │   │   ├── report/      Evidence-based report
│   │   │   ├── runs/        Run manager, usage limits and metrics
│   │   │   └── store/       PostgreSQL and in-memory storage
│   │   ├── tests/           Vitest tests
│   │   └── openapi.json     Generated specification of the mock shop
│   └── web/
│       ├── app/             Next.js page and layout
│       ├── components/      Dashboard, approval, timeline and report
│       └── lib/             API client, live events and formatting
├── package.json             Workspace scripts
└── render.yaml              Render deployment settings
```

---

## Assumptions & Implementation Details

### Key decisions and trade-offs

| Decision | Alternative | Why, and what it costs |
|----------|-------------|------------------------|
| Code decides the verdict | Let the LLM judge | Results are repeatable and explainable, but every new kind of rule needs code |
| One agent | Several agents | One goal and one shared context. Easier to follow and limit |
| Separate backend | Next.js API routes | Runs can pause for minutes and stream events, at the cost of a second deployment |
| MCP inside one process | A remote MCP server | No open port and no extra credentials, but outside MCP clients cannot connect |
| A direct Gemini client | A LangChain model wrapper | Full control of retries, pacing and errors, but more code to maintain |
| Fresh sandbox for each replay | Reset one shared shop | Replays cannot affect each other, but each needs its own server |
| Built-in metrics | Langfuse | One less service, but no external trace viewer |

### Business rule

- The current rule is: *for every payment, the total of its successful refunds must never exceed the payment amount*
- Money is stored as whole rupees, so the check uses exact integer arithmetic
- Several refunds for one payment are fine while their total stays within the payment
- A single refund larger than the payment is rejected even in the Buggy shop, so only a *sequence* reveals the bug

### Data storage

- PostgreSQL stores runs, events, approvals, reports, evidence and usage counts. Without a database, all of this stays in memory and is lost at a restart
- TraceForge stores Clerk's user ID, but not names or email addresses
- Active runs live in the memory of one backend process. The database keeps their history but cannot resume them

### What has been tested

| Scenario | Environment | Result |
|----------|-------------|--------|
| 691 automated tests in 28 files | Local, with a test database and a **simulated Gemini** | All passed. Without a test database, 665 pass and 26 are skipped |
| Fixed seven-step proof, bug on | Local, no AI | Reduced to four steps, verified 3/3 |
| Fixed seven-step proof, bug off | Local, no AI | Not reproduced, as expected |
| Buggy shop with real Gemini | **Production**, 30 December 2026 | **Bug verified.** The shop refunded ₹1,500 on a ₹1,000 payment. Five requests were reduced to four and failed in 3/3 fresh sandboxes. Used 10 decisions and 28,913 tokens |
| Correct shop with real Gemini | **Production**, 30 December 2026 | **No violation found.** The shop refused all four excess refunds with `409`, three of which exceeded only the remaining balance. Used all 25 allowed decisions and 142,377 tokens |
| Buggy shop with real Gemini | Local terminal, earlier version | Verified 3/3 after 12 decisions |
| Correct shop with real Gemini | Local terminal, earlier version | One run found no violation after 23 decisions. Another was inconclusive because of a Gemini rate limit |

The production results come from the saved run records: one approved run for each shop. The two local agent rows were recorded before plan approval and the stricter *not tested* rule were added. These few runs show that the workflow works. They are **not** a detection rate or a false-alarm rate.

---

## Limitations

- **Mock API only.** TraceForge cannot test external APIs or microservices, and there is no way to upload an OpenAPI file
- **One seeded bug and one rule.** Only duplicate or excess refunds are covered. The bug was planted, and the rule was written to detect it, so the results do not show how it would perform on real APIs
- **Small evaluation sample.** There is one production run for each shop, so the AI's reliability has not been measured
- **Little room in the decision limit.** The production run on the Correct shop finished on its last allowed decision. A longer run would end as `inconclusive` unless it found a violation
- **A pass is not a proof of correctness.** "No violation found" means the rule was challenged and held during that run
- **No run list in the interface.** Runs are saved, but you need a run's address to open it again
- **Restarts end active runs.** They cannot be resumed, and the backend must stay a single process
- **Prompt-injection defences have no dedicated adversarial test** with a hostile API response and the real model
- **Free-tier hosting and quota.** Expect a slow first visit, and a possible wait or refusal when a limit is reached
- **Clerk runs in development mode**, which limits the number of users
- **Existing tools are broader.** Schemathesis and RESTler already generate stateful API tests. TraceForge explores a narrower idea: adaptive investigation, human approval and evidence that is easy to follow

---

## What I'd Add With More Time

- **A proper evaluation suite** — repeated runs with the bug on and off, measuring detection, false alarms, tokens and time
- **More seeded bugs** — missing idempotency, invalid order states, incorrect inventory and authorization failures, each with its own rule
- **Adversarial tests** — hostile text in API responses, tested against the real model
- **OpenAPI upload** — read the operations of another API from its specification instead of the built-in contract
- **External APIs and microservices** — test approved staging environments, with strict address controls and safe handling of credentials and test data
- **Proposed business rules** — Gemini suggests rules, and a person confirms them before testing
- **Resumable runs** — save LangGraph checkpoints so that a restart does not end an investigation
- **Run history page** — browse, compare and share past reports
- **External tracing** — Langfuse or OpenTelemetry for a detailed view of each run

---

## AI Tools Used and Development Approach

I used **Claude Code** as a development assistant for planning, writing code and tests, reviewing changes and drafting documentation, including this README. **Google Gemini** is the model inside the product.

The project was built in small milestones, starting with a proof engine that works without AI. Each milestone was tested and reviewed before I approved its commit. In many of them, the code was also broken on purpose to check that the tests would notice.

### AI-generated code that had to be fixed

| Problem in the generated code | How it was found | Fix |
|-------------------------------|------------------|-----|
| **An empty Gemini reply counted as "finished"**, so a run could pass without testing anything | A code review, while all 255 tests were passing | The client refuses empty replies, and new tests cover them ([`gemini.ts`](apps/server/src/llm/gemini.ts)) |
| **The MCP tool schema was recursive**, and Gemini rejected it with a `400` | The first real Gemini request that used the schema | Request bodies accept only simple values, and a test checks the schema ([`tools.ts`](apps/server/src/mcp/tools.ts)) |
| **A replay could miss a real bug** when the agent used a real payment ID, because a new sandbox does not know that ID | A review before the replay milestone | Recorded steps are rewritten with placeholders before each replay ([`replay-steps.ts`](apps/server/src/engine/replay-steps.ts)) |

**The main lesson:** passing tests were not enough. The most serious mistakes were found by calling the real service and by asking what happens when the model says nothing.

---

*Built by **Sarthak Kashyap** as an assignment for the Nebula9.ai Full Stack GenAI Internship — December 2026*
