# Recoverly — Payment Failure Recovery Agent

Live Deployment: https://payment-recovery-agent-three.vercel.app

A TypeScript, React 19, Express, and tRPC application for ingesting payment failure webhooks, classifying failure reasons, applying policy thresholds, gating high-risk recoveries for human approval, and logging audit trails.

---

## Workspace Credentials (In-Memory Seeded Accounts)

| Name | Email | Password | Role | Access Scope |
| :--- | :--- | :--- | :--- | :--- |
| Eren Rocha | `eren@recoverly.io` | `password123` | `admin` | Policy configuration (`updatePolicy`), approvals, cases, reports, AI tools |
| Maya Patel | `maya@recoverly.io` | `password123` | `user` | Cases, approvals (`decideApproval`), replay lab, reports, AI tools |
| Alex Thorne | `alex@recoverly.io` | `password123` | `user` | Cases, approvals (`decideApproval`), replay lab, reports, AI tools |

Note: New accounts can be registered on `/login` via the Create Account tab with `admin` or `user` role selection. When `DATABASE_URL` is unset, users are stored in memory.

---

## Real vs. Simulated Components

| Component | Behavior in Current Codebase | Source File |
| :--- | :--- | :--- |
| Webhook Ingestion (`POST /api/webhooks/payment`) | Real Express HTTP handler parsing Stripe, Razorpay, and custom JSON payloads | `server/webhooks.ts` |
| Failure Classification at Ingestion | Real deterministic substring heuristic (`normalizeFailureCode`); 100% heuristic, 0% LLM | `server/recovery.logic.ts` |
| On-Demand AI Diagnosis, Nudge, Copilot, Policy Advisor | Real Google Gemini API calls via REST (`gemini-3.5-flash` -> `gemini-3.5-flash-lite` fallback chain) when `GEMINI_API_KEY` is set; deterministic fallback otherwise | `server/ai.service.ts` |
| Policy Evaluation & Gating | Real threshold checks (`amountCeiling`, `confidenceFloor`, `maxRetries`) | `server/recovery.logic.ts` |
| Recovery Action Execution | Simulated dispatch (mints synthetic URLs/dispatch IDs and logs audit events; no live gateway retry, email, SMS, or WhatsApp API calls) | `server/execution.ts` |
| Persistence & Seed Metrics | Drizzle ORM + MySQL 2 schema (`drizzle/schema.ts`); falls back to in-memory seed arrays (`totalAtRisk: 74600`, `totalRecovered: 50850`, `eventCount: 48`, 6 sample cases) when `DATABASE_URL` is unset | `server/db.ts` |
| Authentication & RBAC | Real signed HS256 JWT session cookies (`jose`) and `protectedProcedure` / `adminProcedure` tRPC guards; no password hash verification against DB | `server/routers.ts`, `server/_core/sdk.ts`, `server/_core/trpc.ts` |

---

## Architecture and Decision Pipeline

```mermaid
flowchart LR
    A["Webhook Payload\n(Stripe / Razorpay / Custom)"] --> B["Ingest & Extract\n(server/webhooks.ts)"]
    B --> C["Heuristic Classifier\n(normalizeFailureCode)"]
    C --> D{"Policy Guardrails\n(evaluatePolicy)"}
    D -- "Within ceiling & floor" --> E["Simulated Dispatcher\n(executeRecoveryAction)"]
    D -- "Gated" --> F["Approval Queue\n(decideApproval)"]
    F -- "Approved" --> E
    F -- "Rejected" --> G["Marked Rejected in Audit Log"]
    E --> H["Audit Events & Case Status Updated"]
```

---

## Technology Stack

| Layer | Technologies |
| :--- | :--- |
| Frontend | React 19.2.1, TypeScript 5.9.3, Tailwind CSS 4.1.14, Radix UI, Wouter, TanStack React Query 5.90.2, Recharts |
| Backend | Node.js v22, Express 4.21.2, tRPC 11.6.0, SuperJSON, Zod, Jose (JWT) |
| AI Integration | Google Gemini REST API (`gemini-3.5-flash`, `gemini-3.5-flash-lite` fallback) |
| Database / ORM | Drizzle ORM 0.44.5, MySQL 2 (`mysql2` 3.15.0) with in-memory fallback |
| Deployment | Vercel serverless handler (`api/index.js` bundled via `esbuild` from `server/vercel.ts`) |
| Testing | Vitest 2.1.9, `tsc --noEmit` |

---

## Local Setup (Quick Start)

Prerequisites: Node.js v20+ (`v22.20.0` tested) and `pnpm` (or `npx pnpm`).

1. Clone the repository:
   ```bash
   git clone https://github.com/Asifkarim683/ai-payment-failure-recovery-agent.git
   cd ai-payment-failure-recovery-agent
   ```
2. Install dependencies:
   ```bash
   pnpm install
   # If pnpm is not installed globally:
   npx pnpm install
   ```
3. Configure environment variables:
   ```bash
   cp .env.example .env
   ```
   `DATABASE_URL` and `GEMINI_API_KEY` are optional; without them the app uses the in-memory store and deterministic AI fallbacks.
4. Start the development server:
   ```bash
   pnpm dev
   ```
   Open `http://localhost:3000`.

---

## Testing and Verification

```bash
pnpm check   # TypeScript typecheck (tsc --noEmit)
pnpm test    # Run Vitest unit & integration suite (7 files, 27 tests)
pnpm build   # Build Vite client, Express server (dist/index.js), and Vercel bundle (api/index.js)
```

---

## Results

All evaluation runs were executed on branch `eval/recoverly` (starting from commit `d0c8bd5` on 2026-12-15, Windows 11 x64, 12th Gen Intel Core i5-12450H, 16 GB RAM, Node.js `v22.20.0`). Raw outputs are stored in `evaluation/results/`.

### Evaluation Summary

| Metric | Value | Sample Size | Date and Commit | Raw Output |
| :--- | :--- | :--- | :--- | :--- |
| Vitest Test Suite | 27 passed / 27 total (7 files) | 27 tests | 2026-12-15 (`d0c8bd5`) | `evaluation/results/vitest_run.txt` |
| TypeScript Check (`tsc --noEmit`) | 0 errors (PASS) | Full repo | 2026-12-15 (`d0c8bd5`) | `evaluation/results/tsc_check.txt` |
| Heuristic Root-Cause Accuracy (`normalizeFailureCode`) | 66.67% (40/60); macro-P 0.8187, macro-R 0.6667, macro-F1 0.6903 | 60 synthetic events | 2026-12-15 (`d0c8bd5`) | `evaluation/results/eval_summary.json` |
| Gemini Root-Cause Accuracy (`generateAIDiagnosis`, `temp=0.3`) | 91.67% (55/60 overall incl. 2 timeout fallbacks); 94.83% (55/58 live responses); macro-P 0.9312, macro-R 0.9167 | 60 synthetic events | 2026-12-15 (`d0c8bd5`) | `evaluation/results/eval_summary.json` |
| Scripted Workflow Correctness (ingest, gate, approve, reject, RBAC) | 100% (12/12 scenarios passed) | 12 scenarios | 2026-12-15 (`d0c8bd5`) | `evaluation/results/eval_summary.json` |
| Webhook Idempotency (duplicate event ID processed twice) | FAIL (auto event logged 2 `execute` audit events and doubled `totalRecovered` from +4000 to +8000; gated event prevented duplicate approval row) | 2 duplicate events | 2026-12-15 (`d0c8bd5`) | `evaluation/results/eval_summary.json` |
| Local API Latency (`GET /api/trpc/auth.me`) | p50: 3.96 ms, p95: 7.01 ms, max: 11.66 ms | 50 requests | 2026-12-15 (`d0c8bd5`) | `evaluation/results/eval_summary.json` |
| Local API Latency (`POST /api/trpc/auth.login`) | p50: 5.52 ms, p95: 8.49 ms, max: 9.79 ms | 50 requests | 2026-12-15 (`d0c8bd5`) | `evaluation/results/eval_summary.json` |
| Local API Latency (`GET /api/trpc/recovery.overview`, authed) | p50: 4.77 ms, p95: 11.28 ms, max: 12.82 ms | 50 requests | 2026-12-15 (`d0c8bd5`) | `evaluation/results/eval_summary.json` |
| Local API Latency (`POST /api/webhooks/payment`) | p50: 2.59 ms, p95: 4.46 ms, max: 6.70 ms | 50 requests | 2026-12-15 (`d0c8bd5`) | `evaluation/results/eval_summary.json` |
| Live Demo Latency (`GET /` on Vercel) | Cold: 2343.87 ms; Warm mean: 899.46 ms (969.87, 1009.28, 719.24 ms) | 4 requests | 2026-12-15 (`d0c8bd5`) | `evaluation/results/live_demo_check.txt` |
| Live Demo Latency (`GET /api/trpc/auth.me` on Vercel) | Cold: 2842.28 ms; Warm mean: 685.59 ms (651.91, 674.22, 730.64 ms) | 4 requests | 2026-12-15 (`d0c8bd5`) | `evaluation/results/live_demo_check.txt` |
| Gemini Call Latency (`generateAIDiagnosis`, `temp=0.3`) | p50: 2855.19 ms, p95: 5207.11 ms, max: 31487.40 ms | 60 calls | 2026-12-15 (`d0c8bd5`) | `evaluation/results/eval_summary.json` |

### Per-Class Classification Breakdown (N = 60, 10 per class)

| Root Cause Class | Heuristic Precision | Heuristic Recall | Gemini Precision | Gemini Recall |
| :--- | :--- | :--- | :--- | :--- |
| `insufficient_funds` | 1.0000 | 0.6000 | 1.0000 | 0.9000 |
| `otp_abandoned` | 1.0000 | 0.7000 | 0.7692 | 1.0000 |
| `timeout` | 0.8333 | 0.5000 | 0.9091 | 1.0000 |
| `expired_card` | 0.8750 | 0.7000 | 1.0000 | 0.9000 |
| `do_not_honor` | 0.3704 | 1.0000 | 0.9091 | 1.0000 |
| `cart_abandoned` | 0.8333 | 0.5000 | 1.0000 | 0.7000 |

### Reproducing the Evaluation

```bash
# Full evaluation (runs 60 live Gemini calls if GEMINI_API_KEY is set, plus workflow, idempotency, and latency benchmarks)
pnpm eval

# Zero-cost offline mode (runs heuristic, workflow, idempotency, and local API latency without Gemini API calls)
pnpm eval -- --offline
```

### Test Data

`evaluation/dataset.json` (generated deterministically by `evaluation/generate_dataset.ts` with `seed = 20261215` prior to running evaluations) is a **synthetic labeled benchmark** of 60 payment failure events (10 per `RootCause` class). It combines canonical gateway codes (e.g., `insufficient_funds`, `otp_abandoned`, `expired_card`) and realistic non-canonical Stripe, Razorpay, and custom decline variants (e.g., `nsf_decline`, `GATEWAY_504_NO_RESPONSE`, `PAYMENT_PAGE_CLOSED_BY_CUSTOMER`).

---

## Limitations

1. **Heuristic vs. LLM Split in Production**: Automatic webhook ingestion (`processPaymentFailureEvent` in `server/webhooks.ts`) uses 100% deterministic substring matching (`normalizeFailureCode`), achieving 66.67% accuracy (40/60) on non-canonical decline codes and defaulting unknown codes to `do_not_honor` (`0.73` confidence, `0.3704` precision). The Gemini classifier (`91.67%` accuracy on 60 events) is only invoked on demand via `trpc.ai.diagnose`.
2. **Gemini Quota and Fallback Behavior**: On the free-tier API key (`gemini-3.5-flash` 20 RPD limit), `callGemini` cascaded to `gemini-3.5-flash-lite` (15 RPM limit). When all candidate models fail or time out (2/60 calls timed out), `generateAIDiagnosis` returns a hardcoded `otp_abandoned` (`0.91` confidence) fallback regardless of the actual decline code.
3. **Lack of Webhook Idempotency**: Processing the same auto-recoverable event ID twice in `processPaymentFailureEvent` triggers `executeRecoveryAction` twice, logging 2 `execute` audit events and double-counting `totalRecovered` (FAIL in `evaluation/results/eval_summary.json`).
4. **Simulated Execution and Ephemeral State**: Without `DATABASE_URL`, state lives in process memory (`server/db.ts`), resets across Vercel serverless cold starts, and seeds hardcoded dashboard totals (`totalAtRisk: 74600`, `totalRecovered: 50850`, `eventCount: 48`). Recovery dispatchers (`server/execution.ts`) simulate action delivery without calling live Stripe/Razorpay retry APIs or messaging providers.
5. **Authentication & Reporting Simplifications**: The `users` schema (`drizzle/schema.ts`) has no password hash column; `auth.login` accepts any password of 3+ characters for existing emails. In `recovery.report`, `medianApprovalSeconds: 402` is a constant.
6. **Coverage Tooling**: `@vitest/coverage-v8` is not installed in `package.json`, so line/branch code coverage is not generated out of the box.

---

## License

MIT License.
