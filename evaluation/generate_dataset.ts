/**
 * Deterministic synthetic failure-event dataset generator (seed = 20261215).
 * Generates 60 labeled payment failure events (10 per RootCause class) spanning
 * Stripe, Razorpay, and custom gateway payloads—including both canonical codes
 * and realistic non-canonical gateway error variants.
 *
 * Usage: npx tsx evaluation/generate_dataset.ts
 */
import fs from "node:fs";
import path from "node:path";
import type { RootCause } from "../shared/types";

export interface LabeledFailureEvent {
  id: string;
  provider: "stripe" | "razorpay" | "custom";
  merchantName: string;
  amount: number;
  attemptCount: number;
  declineCode: string;
  trueRootCause: RootCause;
  notes: string;
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TEMPLATES: Record<
  RootCause,
  Array<{ provider: "stripe" | "razorpay" | "custom"; declineCode: string; notes: string }>
> = {
  insufficient_funds: [
    { provider: "stripe", declineCode: "insufficient_funds", notes: "Canonical Stripe insufficient_funds" },
    { provider: "stripe", declineCode: "card_velocity_exceeded", notes: "Stripe velocity/limit exceeded" },
    { provider: "razorpay", declineCode: "low_balance", notes: "Razorpay low_balance variant" },
    { provider: "razorpay", declineCode: "BAD_REQUEST_INSUFFICIENT_FUNDS", notes: "Razorpay uppercase error code" },
    { provider: "custom", declineCode: "insufficient_balance_in_account", notes: "Custom insufficient balance text" },
    { provider: "stripe", declineCode: "withdrawal_count_limit_exceeded", notes: "Daily balance/withdrawal cap" },
    { provider: "razorpay", declineCode: "PAYMENT_FAILED_BALANCE_LOW", notes: "Non-substring balance low variant" },
    { provider: "custom", declineCode: "nsf_decline", notes: "Industry abbreviation NSF (non-sufficient funds)" },
    { provider: "stripe", declineCode: "credit_limit_reached", notes: "Credit limit exhausted" },
    { provider: "custom", declineCode: "insufficient_funds", notes: "Canonical custom insufficient_funds" },
  ],
  otp_abandoned: [
    { provider: "razorpay", declineCode: "otp_abandoned", notes: "Canonical Razorpay OTP drop" },
    { provider: "stripe", declineCode: "authentication_required", notes: "Stripe 3DS authentication_required" },
    { provider: "stripe", declineCode: "cardholder_action_required", notes: "Stripe 3DS challenge incomplete" },
    { provider: "razorpay", declineCode: "user_dropped", notes: "Razorpay modal dropped by user" },
    { provider: "custom", declineCode: "3ds_challenge_incomplete", notes: "3DS challenge dropped" },
    { provider: "razorpay", declineCode: "OTP_VERIFICATION_FAILED_BY_USER", notes: "OTP verification error" },
    { provider: "stripe", declineCode: "three_d_secure_redirect_abandoned", notes: "3DS redirect abandoned" },
    { provider: "custom", declineCode: "two_factor_timeout_user_cancel", notes: "2FA user cancellation" },
    { provider: "razorpay", declineCode: "PIN_OR_OTP_NOT_ENTERED", notes: "OTP not submitted" },
    { provider: "custom", declineCode: "acs_challenge_dropped", notes: "Issuer ACS 3DS challenge abandoned" },
  ],
  timeout: [
    { provider: "custom", declineCode: "timeout", notes: "Canonical timeout" },
    { provider: "razorpay", declineCode: "gateway_timeout", notes: "Gateway timeout" },
    { provider: "stripe", declineCode: "processing_error", notes: "Stripe transient processing error" },
    { provider: "razorpay", declineCode: "BANK_DOWN_RETRY_LATER", notes: "Bank downtime" },
    { provider: "custom", declineCode: "network_error", notes: "Network error" },
    { provider: "stripe", declineCode: "try_again_later", notes: "Transient issuer busy code" },
    { provider: "razorpay", declineCode: "GATEWAY_504_NO_RESPONSE", notes: "504 gateway drop without 'timeout' substring" },
    { provider: "custom", declineCode: "issuer_switch_unreachable", notes: "Bank switch connectivity failure" },
    { provider: "stripe", declineCode: "lock_timeout", notes: "Stripe lock timeout" },
    { provider: "razorpay", declineCode: "npci_upi_switch_down", notes: "UPI switch temporary outage" },
  ],
  expired_card: [
    { provider: "stripe", declineCode: "expired_card", notes: "Canonical Stripe expired_card" },
    { provider: "custom", declineCode: "invalid_expiry", notes: "Invalid expiry date" },
    { provider: "razorpay", declineCode: "CARD_EXPIRED_ERR", notes: "Razorpay expired card error" },
    { provider: "stripe", declineCode: "card_has_expired", notes: "Card has expired message" },
    { provider: "custom", declineCode: "expiry_date_passed", notes: "Expiry passed without 'expired' substring" },
    { provider: "razorpay", declineCode: "INVALID_EXPIRY_MONTH_YEAR", notes: "Invalid expiry month/year" },
    { provider: "stripe", declineCode: "expired_payment_token", notes: "Expired card/token" },
    { provider: "custom", declineCode: "past_validity_date_card", notes: "Card past validity date" },
    { provider: "razorpay", declineCode: "EXPIRY_CHECK_FAILED", notes: "Expiry check failed" },
    { provider: "custom", declineCode: "expired_card", notes: "Canonical custom expired_card" },
  ],
  do_not_honor: [
    { provider: "stripe", declineCode: "do_not_honor", notes: "Canonical Stripe do_not_honor" },
    { provider: "stripe", declineCode: "generic_decline", notes: "Generic issuer decline" },
    { provider: "razorpay", declineCode: "BAD_REQUEST_PAYMENT_DECLINED_BY_BANK", notes: "Generic bank decline" },
    { provider: "stripe", declineCode: "fraudulent", notes: "Issuer suspected fraud / hard decline" },
    { provider: "custom", declineCode: "issuer_declined_transaction", notes: "Generic issuer refusal" },
    { provider: "stripe", declineCode: "transaction_not_allowed", notes: "Card restriction / do not honor" },
    { provider: "razorpay", declineCode: "RISK_CHECK_BLOCKED", notes: "Bank risk block" },
    { provider: "custom", declineCode: "call_issuer", notes: "Refer to card issuer" },
    { provider: "stripe", declineCode: "restricted_card", notes: "Restricted card decline" },
    { provider: "custom", declineCode: "do_not_honor", notes: "Canonical custom do_not_honor" },
  ],
  cart_abandoned: [
    { provider: "custom", declineCode: "cart_abandoned", notes: "Canonical cart_abandoned" },
    { provider: "custom", declineCode: "checkout_dropped", notes: "Checkout dropped" },
    { provider: "stripe", declineCode: "checkout_session_expired", notes: "Stripe Checkout session expired before pay" },
    { provider: "razorpay", declineCode: "PAYMENT_PAGE_CLOSED_BY_CUSTOMER", notes: "Customer closed payment sheet" },
    { provider: "custom", declineCode: "abandoned_before_method_select", notes: "Abandoned before payment method selected" },
    { provider: "stripe", declineCode: "intent_canceled_by_customer", notes: "Customer canceled before submitting" },
    { provider: "razorpay", declineCode: "ORDER_DROPPED_NO_ATTEMPT", notes: "Order created, no payment attempt" },
    { provider: "custom", declineCode: "session_idle_abandonment", notes: "Idle checkout session abandonment" },
    { provider: "custom", declineCode: "user_exited_checkout_flow", notes: "Exited checkout flow" },
    { provider: "custom", declineCode: "cart_abandoned", notes: "Canonical duplicate sample with different merchant/amount" },
  ],
};

const MERCHANTS = [
  "Northstar Learning",
  "Arc & Pine Studio",
  "Morrow Health",
  "Cedar & Co.",
  "Hearthside Goods",
  "Lumen Events",
  "Vanguard Media",
  "Kiteworks SaaS",
];

export function buildDataset(seed = 20261215): {
  meta: {
    seed: number;
    synthetic: boolean;
    totalEvents: number;
    classes: RootCause[];
    perClassCount: number;
    generatedAt: string;
    description: string;
  };
  events: LabeledFailureEvent[];
} {
  const rng = mulberry32(seed);
  const classes = Object.keys(TEMPLATES) as RootCause[];
  const events: LabeledFailureEvent[] = [];

  let counter = 1;
  for (const rootCause of classes) {
    for (const tpl of TEMPLATES[rootCause]) {
      const merchantName = MERCHANTS[Math.floor(rng() * MERCHANTS.length)];
      const amount = Math.round((1500 + rng() * 22000) / 50) * 50;
      const attemptCount = Math.floor(rng() * 3); // 0, 1, or 2
      events.push({
        id: `eval_evt_${String(counter).padStart(3, "0")}`,
        provider: tpl.provider,
        merchantName,
        amount,
        attemptCount,
        declineCode: tpl.declineCode,
        trueRootCause: rootCause,
        notes: tpl.notes,
      });
      counter++;
    }
  }

  return {
    meta: {
      seed,
      synthetic: true,
      totalEvents: events.length,
      classes,
      perClassCount: 10,
      generatedAt: "2026-12-15T06:08:00Z",
      description:
        "Fixed seeded synthetic payment failure benchmark (60 events, 10 per class) combining canonical gateway codes and realistic non-canonical Stripe/Razorpay/custom variants. Created prior to running evaluation.",
    },
    events,
  };
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("generate_dataset.ts")) {
  const outPath = path.resolve(process.cwd(), "evaluation/dataset.json");
  const dataset = buildDataset(20261215);
  fs.writeFileSync(outPath, JSON.stringify(dataset, null, 2), "utf8");
  console.log(`Wrote ${dataset.events.length} labeled synthetic events to ${outPath}`);
}
