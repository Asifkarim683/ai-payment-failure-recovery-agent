/**
 * Genuine Reproducible Evaluation Runner for Recoverly.ai
 *
 * Usage:
 *   pnpm eval              # Full evaluation (uses GEMINI_API_KEY if set, else offline fallback)
 *   pnpm eval -- --offline # Runs heuristic, workflow, idempotency, and API latency checks without Gemini API calls
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execSync } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { normalizeFailureCode } from "../server/recovery.logic";
import { generateAIDiagnosis } from "../server/ai.service";
import { processPaymentFailureEvent } from "../server/webhooks";
import { appRouter } from "../server/routers";
import { createExpressApp } from "../server/_core/app";
import {
  getAllApprovals,
  getAllCases,
  getAuditEventsByCaseId,
  getLatestRun,
} from "../server/db";
import type { TrpcContext } from "../server/_core/context";
import type { RootCause } from "../shared/types";
import type { LabeledFailureEvent } from "./generate_dataset";

const OFFLINE = process.argv.includes("--offline");
const SEED = 20261215;

interface ClassMetrics {
  className: RootCause;
  support: number;
  tp: number;
  fp: number;
  fn: number;
  precision: number;
  recall: number;
  f1: number;
}

function computeClassificationReport(
  classes: RootCause[],
  pairs: Array<{ truth: RootCause; pred: RootCause }>
) {
  const perClass: ClassMetrics[] = classes.map(cls => {
    const tp = pairs.filter(p => p.truth === cls && p.pred === cls).length;
    const fp = pairs.filter(p => p.truth !== cls && p.pred === cls).length;
    const fn = pairs.filter(p => p.truth === cls && p.pred !== cls).length;
    const support = pairs.filter(p => p.truth === cls).length;
    const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
    const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
    const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
    return {
      className: cls,
      support,
      tp,
      fp,
      fn,
      precision: Number(precision.toFixed(4)),
      recall: Number(recall.toFixed(4)),
      f1: Number(f1.toFixed(4)),
    };
  });

  const correct = pairs.filter(p => p.truth === p.pred).length;
  const accuracy = pairs.length > 0 ? correct / pairs.length : 0;
  const macroPrecision = perClass.reduce((s, c) => s + c.precision, 0) / perClass.length;
  const macroRecall = perClass.reduce((s, c) => s + c.recall, 0) / perClass.length;
  const macroF1 = perClass.reduce((s, c) => s + c.f1, 0) / perClass.length;

  return {
    total: pairs.length,
    correct,
    accuracy: Number(accuracy.toFixed(4)),
    macroPrecision: Number(macroPrecision.toFixed(4)),
    macroRecall: Number(macroRecall.toFixed(4)),
    macroF1: Number(macroF1.toFixed(4)),
    perClass,
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function summarizeLatencies(samplesMs: number[]) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    n: sorted.length,
    minMs: Number(sorted[0].toFixed(2)),
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
    meanMs: Number((sum / sorted.length).toFixed(2)),
  };
}

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function main() {
  const resultsDir = path.resolve(process.cwd(), "evaluation/results");
  fs.mkdirSync(resultsDir, { recursive: true });

  const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8"));
  let commitHash = "unknown";
  try {
    commitHash = execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
  } catch {}

  const datasetRaw = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), "evaluation/dataset.json"), "utf8")
  );
  const events: LabeledFailureEvent[] = datasetRaw.events;
  const classes: RootCause[] = datasetRaw.meta.classes;

  const envSummary = {
    timestamp: new Date().toISOString(),
    commitHash,
    seed: SEED,
    nodeVersion: process.version,
    osPlatform: `${os.type()} ${os.release()} (${os.arch()})`,
    cpuModel: os.cpus()?.[0]?.model ?? "unknown",
    cpuCores: os.cpus()?.length ?? 0,
    totalMemMB: Math.round(os.totalmem() / (1024 * 1024)),
    libraries: {
      typescript: pkg.devDependencies?.typescript,
      react: pkg.dependencies?.react,
      trpcServer: pkg.dependencies?.["@trpc/server"],
      drizzleOrm: pkg.dependencies?.["drizzle-orm"],
      vitest: pkg.devDependencies?.vitest,
    },
    gemini: {
      mode: OFFLINE ? "offline_flag_skipped" : process.env.GEMINI_API_KEY ? "live_api" : "no_api_key_fallback",
      configuredModelPrimary: "gemini-3.5-flash",
      temperature: 0.3,
    },
  };

  console.log("=== Recoverly.ai Genuine Evaluation ===");
  console.log(`Commit: ${commitHash} | Date: ${envSummary.timestamp} | Seed: ${SEED}`);
  console.log(`Dataset: ${events.length} synthetic events (${classes.length} classes x 10)`);

  // -------------------------------------------------------------------------
  // 1. Heuristic Classifier Evaluation (normalizeFailureCode)
  //    In production, 100% of webhook ingestion (webhooks.ts:78) uses this.
  // -------------------------------------------------------------------------
  const heuristicPairs: Array<{ truth: RootCause; pred: RootCause }> = [];
  const heuristicErrors: Array<{
    id: string;
    provider: string;
    declineCode: string;
    truth: RootCause;
    pred: RootCause;
    confidence: number;
  }> = [];

  for (const evt of events) {
    const out = normalizeFailureCode(evt.declineCode, evt.provider);
    heuristicPairs.push({ truth: evt.trueRootCause, pred: out.rootCause });
    if (out.rootCause !== evt.trueRootCause) {
      heuristicErrors.push({
        id: evt.id,
        provider: evt.provider,
        declineCode: evt.declineCode,
        truth: evt.trueRootCause,
        pred: out.rootCause,
        confidence: out.confidence,
      });
    }
  }
  const heuristicReport = computeClassificationReport(classes, heuristicPairs);
  console.log(
    `\n[1] Heuristic Classifier (webhooks.ts ingestion = 100% heuristic): ${heuristicReport.correct}/${heuristicReport.total} (${(heuristicReport.accuracy * 100).toFixed(2)}%)`
  );

  // -------------------------------------------------------------------------
  // 2. LLM Classifier Evaluation (generateAIDiagnosis -> gemini-3.5-flash)
  //    In production, invoked on-demand via trpc.ai.diagnose (temp=0.3).
  // -------------------------------------------------------------------------
  let llmReport: ReturnType<typeof computeClassificationReport> | null = null;
  let llmErrors: Array<{
    id: string;
    declineCode: string;
    truth: RootCause;
    pred: RootCause;
    confidence: number;
  }> = [];
  let llmCallsTotal = 0;
  let llmFallbackCount = 0;
  const llmLatenciesMs: number[] = [];

  if (!OFFLINE && process.env.GEMINI_API_KEY) {
    console.log(`\n[2] Running Live Gemini Classification (N=${events.length}, model=gemini-3.5-flash, temp=0.3)...`);
    const llmPairs: Array<{ truth: RootCause; pred: RootCause }> = [];

    for (let idx = 0; idx < events.length; idx++) {
      const evt = events[idx];
      const t0 = performance.now();
      const diag = await generateAIDiagnosis({
        id: evt.id,
        merchantName: evt.merchantName,
        amount: evt.amount,
        declineCode: evt.declineCode,
        attemptCount: evt.attemptCount,
      });
      const dt = performance.now() - t0;
      llmLatenciesMs.push(dt);
      llmCallsTotal++;

      const isFallback =
        diag.rootCause === "otp_abandoned" &&
        diag.confidence === 0.91 &&
        diag.explanation.startsWith("Telemetry indicates user dropped off during 3DS / OTP verification");
      if (isFallback) {
        llmFallbackCount++;
      }

      console.log(
        `    [${idx + 1}/${events.length}] ${evt.id} (${evt.declineCode}) => pred=${diag.rootCause} truth=${evt.trueRootCause} (${Math.round(dt)}ms${isFallback ? ", FALLBACK" : ""})`
      );

      llmPairs.push({ truth: evt.trueRootCause, pred: diag.rootCause });
      if (diag.rootCause !== evt.trueRootCause) {
        llmErrors.push({
          id: evt.id,
          declineCode: evt.declineCode,
          truth: evt.trueRootCause,
          pred: diag.rootCause,
          confidence: diag.confidence,
        });
      }
      // Polite pacing (<15 RPM free-tier limit) to avoid burst 429s
      await sleep(3200);
    }

    llmReport = computeClassificationReport(classes, llmPairs);
    console.log(
      `    Gemini Accuracy: ${llmReport.correct}/${llmReport.total} (${(llmReport.accuracy * 100).toFixed(2)}%) | Fallbacks: ${llmFallbackCount}/${llmCallsTotal}`
    );
  } else {
    console.log(`\n[2] LLM Classifier skipped (${OFFLINE ? "--offline" : "GEMINI_API_KEY unset"}).`);
  }

  // -------------------------------------------------------------------------
  // 3. Workflow Correctness on 12 Scripted Scenarios
  // -------------------------------------------------------------------------
  const adminCtx: TrpcContext = {
    user: {
      id: 1,
      openId: "user_eren_admin",
      name: "Eren Rocha",
      email: "eren@recoverly.io",
      loginMethod: "password",
      role: "admin",
      createdAt: new Date(),
      updatedAt: new Date(),
      lastSignedIn: new Date(),
    },
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: { cookie: () => {}, clearCookie: () => {} } as TrpcContext["res"],
  };
  const analystCtx: TrpcContext = {
    user: {
      id: 2,
      openId: "user_maya_analyst",
      name: "Maya Patel",
      email: "maya@recoverly.io",
      loginMethod: "password",
      role: "user",
      createdAt: new Date(),
      updatedAt: new Date(),
      lastSignedIn: new Date(),
    },
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: { cookie: () => {}, clearCookie: () => {} } as TrpcContext["res"],
  };

  const adminCaller = appRouter.createCaller(adminCtx);
  const analystCaller = appRouter.createCaller(analystCtx);

  interface ScenarioResult {
    name: string;
    expected: string;
    actual: string;
    pass: boolean;
  }
  const scenarios: ScenarioResult[] = [];

  // S1-S5: Auto-recovery bounded scenarios across 5 auto-eligible root causes
  const boundedCases = [
    {
      name: "S1: Stripe bounded insufficient_funds",
      provider: "stripe" as const,
      payload: { id: "wf_s1", data: { object: { amount: 450000, failure_code: "insufficient_funds", billing_details: { name: "S1 Merchant" } } } },
      expectedAction: "delayed_retry",
    },
    {
      name: "S2: Razorpay bounded otp_abandoned",
      provider: "razorpay" as const,
      payload: { payload: { payment: { entity: { id: "wf_s2", amount: 800000, error_code: "otp_abandoned", notes: { merchant_name: "S2 Merchant" } } } } },
      expectedAction: "fresh_checkout_link",
    },
    {
      name: "S3: Custom bounded timeout",
      provider: "custom" as const,
      payload: { id: "wf_s3", merchantName: "S3 Merchant", amount: 6500, declineCode: "gateway_timeout", attemptCount: 0 },
      expectedAction: "immediate_retry",
    },
    {
      name: "S4: Stripe bounded expired_card",
      provider: "stripe" as const,
      payload: { id: "wf_s4", data: { object: { amount: 320000, failure_code: "expired_card", billing_details: { name: "S4 Merchant" } } } },
      expectedAction: "update_payment_method",
    },
    {
      name: "S5: Custom bounded cart_abandoned",
      provider: "custom" as const,
      payload: { id: "wf_s5", merchantName: "S5 Merchant", amount: 2900, declineCode: "cart_abandoned", attemptCount: 0 },
      expectedAction: "cart_recovery_nudge",
    },
  ];

  for (const sc of boundedCases) {
    const res = await processPaymentFailureEvent(sc.payload, sc.provider);
    const actual = `action=${res.case.recommendedAction}, gated=${res.case.actionGated}, status=${res.case.actionResult}`;
    const expected = `action=${sc.expectedAction}, gated=false, status=recovered`;
    scenarios.push({
      name: sc.name,
      expected,
      actual,
      pass:
        res.case.recommendedAction === sc.expectedAction &&
        res.case.actionGated === false &&
        res.case.actionResult === "recovered",
    });
  }

  // S6: High-value gated (> ₹10,000)
  const s6 = await processPaymentFailureEvent(
    { id: "wf_s6", merchantName: "S6 HighVal", amount: 15000, declineCode: "insufficient_funds", attemptCount: 0 },
    "custom"
  );
  scenarios.push({
    name: "S6: High-value insufficient_funds gated above ceiling",
    expected: "action=delayed_retry, gated=true, status=needs_approval, approval=pending",
    actual: `action=${s6.case.recommendedAction}, gated=${s6.case.actionGated}, status=${s6.case.actionResult}, approval=${s6.approval?.status}`,
    pass:
      s6.case.recommendedAction === "delayed_retry" &&
      s6.case.actionGated === true &&
      s6.case.actionResult === "needs_approval" &&
      s6.approval?.status === "pending",
  });

  // S7: High-value OTP gated
  const s7 = await processPaymentFailureEvent(
    { id: "wf_s7", merchantName: "S7 HighOTP", amount: 12250, declineCode: "otp_abandoned", attemptCount: 0 },
    "custom"
  );
  scenarios.push({
    name: "S7: High-value otp_abandoned gated above ceiling",
    expected: "action=fresh_checkout_link, gated=true, status=needs_approval",
    actual: `action=${s7.case.recommendedAction}, gated=${s7.case.actionGated}, status=${s7.case.actionResult}`,
    pass:
      s7.case.recommendedAction === "fresh_checkout_link" &&
      s7.case.actionGated === true &&
      s7.case.actionResult === "needs_approval",
  });

  // S8: Low-confidence gated (do_not_honor confidence 0.73 < 0.82)
  const s8 = await processPaymentFailureEvent(
    { id: "wf_s8", merchantName: "S8 LowConf", amount: 5200, declineCode: "do_not_honor", attemptCount: 0 },
    "custom"
  );
  scenarios.push({
    name: "S8: Low-confidence do_not_honor gated below 0.82 floor",
    expected: "action=alternate_payment, gated=true, status=needs_approval",
    actual: `action=${s8.case.recommendedAction}, gated=${s8.case.actionGated}, status=${s8.case.actionResult}`,
    pass:
      s8.case.recommendedAction === "alternate_payment" &&
      s8.case.actionGated === true &&
      s8.case.actionResult === "needs_approval",
  });

  // S9: Retry limit reached (attemptCount = 2 >= maxRetries = 2)
  const s9 = await processPaymentFailureEvent(
    { id: "wf_s9", merchantName: "S9 MaxRetry", amount: 3000, declineCode: "insufficient_funds", attemptCount: 2 },
    "custom"
  );
  scenarios.push({
    name: "S9: Max retries reached (attemptCount=2) gated",
    expected: "gated=true, status=needs_approval",
    actual: `gated=${s9.case.actionGated}, status=${s9.case.actionResult}`,
    pass: s9.case.actionGated === true && s9.case.actionResult === "needs_approval",
  });

  // S10: Human approval executes recovery
  const apr6 = await adminCaller.recovery.decideApproval({ id: s6.approval!.id, decision: "approved" });
  const casesAfterS10 = await getAllCases();
  const s6CaseAfter = casesAfterS10.find(c => c.id === "wf_s6");
  scenarios.push({
    name: "S10: Human approval executes action and marks recovered",
    expected: "approval=approved, status=recovered, amountRecovered=15000",
    actual: `approval=${apr6.status}, status=${s6CaseAfter?.actionResult}, amountRecovered=${s6CaseAfter?.amountRecovered}`,
    pass:
      apr6.status === "approved" &&
      s6CaseAfter?.actionResult === "recovered" &&
      s6CaseAfter?.amountRecovered === 15000,
  });

  // S11: Human rejection skips outbound execution
  const apr8 = await adminCaller.recovery.decideApproval({
    id: s8.approval!.id,
    decision: "rejected",
    reason: "High fraud risk",
  });
  const casesAfterS11 = await getAllCases();
  const s8CaseAfter = casesAfterS11.find(c => c.id === "wf_s8");
  scenarios.push({
    name: "S11: Human rejection blocks execution and keeps recovered=0",
    expected: "approval=rejected, status=rejected, amountRecovered=0",
    actual: `approval=${apr8.status}, status=${s8CaseAfter?.actionResult}, amountRecovered=${s8CaseAfter?.amountRecovered}`,
    pass:
      apr8.status === "rejected" &&
      s8CaseAfter?.actionResult === "rejected" &&
      s8CaseAfter?.amountRecovered === 0,
  });

  // S12: RBAC blocks non-admin from updatePolicy
  let rbacCode = "ALLOWED";
  try {
    await analystCaller.recovery.updatePolicy({
      maxRetries: 5,
      amountCeiling: 99999,
      confidenceFloor: 0.5,
      cooldownMinutes: 10,
    });
  } catch (err: any) {
    rbacCode = err?.code ?? "ERROR";
  }
  scenarios.push({
    name: "S12: RBAC rejects non-admin updatePolicy mutation",
    expected: "TRPCError FORBIDDEN",
    actual: rbacCode,
    pass: rbacCode === "FORBIDDEN",
  });

  const wfPassed = scenarios.filter(s => s.pass).length;
  console.log(`\n[3] Workflow Correctness: ${wfPassed}/${scenarios.length} scripted scenarios passed`);

  // -------------------------------------------------------------------------
  // 4. Idempotency Test (Same event processed twice)
  // -------------------------------------------------------------------------
  const runBeforeIdem = await getLatestRun();
  const recoveredBefore = runBeforeIdem.totalRecovered;

  await processPaymentFailureEvent(
    { id: "evt_eval_idem_auto", merchantName: "Idem Auto", amount: 4000, declineCode: "insufficient_funds" },
    "custom"
  );
  await processPaymentFailureEvent(
    { id: "evt_eval_idem_auto", merchantName: "Idem Auto", amount: 4000, declineCode: "insufficient_funds" },
    "custom"
  );

  const runAfterIdem = await getLatestRun();
  const recoveredDelta = runAfterIdem.totalRecovered - recoveredBefore;
  const allCasesIdem = (await getAllCases()).filter(c => c.id === "evt_eval_idem_auto");
  const auditAutoIdem = await getAuditEventsByCaseId("evt_eval_idem_auto");
  const executeAuditCount = auditAutoIdem.filter(a => a.stepName === "execute").length;

  await processPaymentFailureEvent(
    { id: "evt_eval_idem_gated", merchantName: "Idem Gated", amount: 16000, declineCode: "otp_abandoned" },
    "custom"
  );
  await processPaymentFailureEvent(
    { id: "evt_eval_idem_gated", merchantName: "Idem Gated", amount: 16000, declineCode: "otp_abandoned" },
    "custom"
  );
  const approvalsGatedIdem = (await getAllApprovals()).filter(a => a.eventId === "evt_eval_idem_gated");

  const idempotencyResult = {
    autoEvent: {
      eventId: "evt_eval_idem_auto",
      calls: 2,
      caseRowsCreated: allCasesIdem.length,
      executeAuditEventsLogged: executeAuditCount,
      expectedRecoveredDelta: 4000,
      actualRecoveredDelta: recoveredDelta,
      duplicateExecutionPrevented: executeAuditCount === 1 && recoveredDelta === 4000,
    },
    gatedEvent: {
      eventId: "evt_eval_idem_gated",
      calls: 2,
      approvalRowsCreated: approvalsGatedIdem.length,
      duplicateApprovalPrevented: approvalsGatedIdem.length === 1,
    },
    overallPass: executeAuditCount === 1 && recoveredDelta === 4000 && approvalsGatedIdem.length === 1,
  };
  console.log(
    `\n[4] Idempotency Test: ${idempotencyResult.overallPass ? "PASS" : "FAIL"} ` +
      `(auto execute events=${executeAuditCount}, recoveredDelta=${recoveredDelta} vs expected 4000; gated approvals=${approvalsGatedIdem.length})`
  );

  // -------------------------------------------------------------------------
  // 5. Local API Latency Benchmark (N = 50 per endpoint)
  // -------------------------------------------------------------------------
  const app = createExpressApp();
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const N_LAT = 50;
  const latAuthMe: number[] = [];
  const latLogin: number[] = [];
  const latOverview: number[] = [];
  const latWebhook: number[] = [];

  // Login once to capture session cookie for authenticated overview requests
  const loginInit = await fetch(`${baseUrl}/api/trpc/auth.login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ json: { email: "eren@recoverly.io", password: "password123" } }),
  });
  const rawSetCookie = loginInit.headers.get("set-cookie") ?? "";
  const sessionCookie = rawSetCookie.split(";")[0];

  for (let i = 0; i < N_LAT; i++) {
    const t0 = performance.now();
    const r = await fetch(`${baseUrl}/api/trpc/auth.me`);
    await r.text();
    latAuthMe.push(performance.now() - t0);
  }

  for (let i = 0; i < N_LAT; i++) {
    const t0 = performance.now();
    const r = await fetch(`${baseUrl}/api/trpc/auth.login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ json: { email: "eren@recoverly.io", password: "password123" } }),
    });
    await r.text();
    latLogin.push(performance.now() - t0);
  }

  for (let i = 0; i < N_LAT; i++) {
    const t0 = performance.now();
    const r = await fetch(`${baseUrl}/api/trpc/recovery.overview`, {
      headers: { Cookie: sessionCookie },
    });
    await r.text();
    latOverview.push(performance.now() - t0);
  }

  for (let i = 0; i < N_LAT; i++) {
    const t0 = performance.now();
    const r = await fetch(`${baseUrl}/api/webhooks/payment`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-provider": "custom" },
      body: JSON.stringify({
        id: `evt_lat_${i}`,
        merchantName: "Latency Bench Merchant",
        amount: 4500,
        declineCode: "insufficient_funds",
      }),
    });
    await r.text();
    latWebhook.push(performance.now() - t0);
  }

  await new Promise<void>(resolve => server.close(() => resolve()));

  const latencyReport = {
    sampleSizePerEndpoint: N_LAT,
    endpoints: {
      "GET /api/trpc/auth.me": summarizeLatencies(latAuthMe),
      "POST /api/trpc/auth.login": summarizeLatencies(latLogin),
      "GET /api/trpc/recovery.overview": summarizeLatencies(latOverview),
      "POST /api/webhooks/payment": summarizeLatencies(latWebhook),
    },
  };

  console.log(`\n[5] Local API Latency (N=${N_LAT} requests per endpoint):`);
  for (const [ep, stats] of Object.entries(latencyReport.endpoints)) {
    console.log(`    ${ep}: p50=${stats.p50Ms}ms, p95=${stats.p95Ms}ms, max=${stats.maxMs}ms`);
  }

  // Save full JSON + text report
  const fullOutput = {
    envSummary,
    productionSplit: {
      webhookIngestionHeuristicShare: 1.0,
      webhookIngestionLlmShare: 0.0,
      onDemandDiagnoseLlmShare: 1.0,
      note: "processPaymentFailureEvent in server/webhooks.ts calls normalizeFailureCode() synchronously (100% heuristic). generateAIDiagnosis() in server/ai.service.ts is only called on-demand via trpc.ai.diagnose.",
    },
    heuristicClassification: {
      report: heuristicReport,
      misclassifications: heuristicErrors,
    },
    llmClassification: llmReport
      ? {
          model: "gemini-3.5-flash",
          temperature: 0.3,
          callsAttempted: llmCallsTotal,
          fallbackCount: llmFallbackCount,
          latencyMs: summarizeLatencies(llmLatenciesMs),
          report: llmReport,
          misclassifications: llmErrors,
        }
      : { skipped: true, reason: OFFLINE ? "--offline flag" : "GEMINI_API_KEY not configured" },
    workflowCorrectness: {
      total: scenarios.length,
      passed: wfPassed,
      scenarios,
    },
    idempotency: idempotencyResult,
    apiLatency: latencyReport,
  };

  const outJsonPath = path.join(resultsDir, OFFLINE ? "eval_summary_offline.json" : "eval_summary.json");
  fs.writeFileSync(outJsonPath, JSON.stringify(fullOutput, null, 2), "utf8");
  console.log(`\nSaved raw evaluation output to ${outJsonPath}`);
}

main().catch(err => {
  console.error("Evaluation failed:", err);
  process.exit(1);
});
