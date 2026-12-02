/**
 * routes/payment.js
 *
 * Stripe payment integration for PassReady Prep.
 * Handles checkout session creation and webhook processing.
 *
 * Tiers:
 *   free       — default, no payment required
 *   monthly    — $29/mo recurring (Stripe subscription)
 *   pass3      — $79 recurring every 3 months (Stripe subscription)
 *   pass6      — $119 recurring every 6 months (Stripe subscription)
 *   guarantee  — $249 one-time, access until passing (bundles NCMHCE study guide)
 *   test       — $1.00 one-time, admin-only live-payment smoke test (grants nothing)
 *   nce_monthly / nce_pass3 / nce_pass6 — NCE plans, written to User.nceAccess
 *   nce_guarantee — NCE Pass Guarantee, same rules as `guarantee`, written to
 *                   User.nceAccess. Off until STRIPE_PRICE_NCE_GUARANTEE is set.
 *
 * Free trial (card up front). A recurring plan can be started as a free trial:
 * create-checkout-session with `trial: true` opens the Stripe subscription with
 * trial_period_days (TRIAL_DAYS / NCE_TRIAL_DAYS) and the card collected at
 * checkout. The webhook stores status 'trialing' plus trialUsedAt, and the
 * access rules (utils/access.js, utils/nceAccess.js) read that as the trial.
 * When the trial ends Stripe charges the card: a success makes the plan
 * 'active'; a decline moves currentPeriodEnd to now so access stops at once
 * instead of running through an unpaid period. One trial per account per exam
 * (cardTrialEligible / nceTrialEligible), and buying a Pass Guarantee cancels
 * a trialing subscription so the card is never charged for the plan it
 * replaced. Nothing else starts a trial: there is no no-card trial any more.
 *
 * ENV vars required (add to .env and Render dashboard):
 *   STRIPE_SECRET_KEY       — sk_live_xxx  (or sk_test_xxx for dev)
 *   STRIPE_WEBHOOK_SECRET   — whsec_xxx  (from Stripe dashboard → Webhooks)
 *   STRIPE_PRICE_MONTHLY    — price_xxx  (monthly $29 recurring price ID)
 *   STRIPE_PRICE_PASS3      — price_xxx  (3-month $79 recurring, interval 3 months)
 *   STRIPE_PRICE_PASS6      — price_xxx  (6-month $119 recurring, interval 6 months)
 *   STRIPE_PRICE_GUARANTEE  — price_xxx  ($249 one-time price ID — update in Stripe to match)
 *   STRIPE_PRICE_NCE_MONTHLY — price_xxx (NCE monthly $24.99 recurring)
 *   STRIPE_PRICE_NCE_PASS3   — price_xxx (NCE 3-month $59.99 recurring, interval 3 months)
 *   STRIPE_PRICE_NCE_PASS6   — price_xxx (NCE 6-month $89 recurring, interval 6 months)
 *   STRIPE_PRICE_NCE_GUARANTEE — price_xxx (NCE Pass Guarantee one-time; optional)
 *   STRIPE_PRICE_GUIDE       — price_xxx (NCMHCE Study Guide one-time digital)
 *   STRIPE_PRICE_GUIDE_NCE   — price_xxx (NCE Ownership Method one-time digital)
 *   CLIENT_URL              — https://passreadyprep-server.onrender.com (no trailing slash)
 *
 * The recurring plans bill on a multi-month interval, not monthly: the 3-month
 * passes must be `every 3 months` in Stripe and the 6-month passes `every 6
 * months`. A price whose interval disagrees with the plan is reported by
 * GET /api/payment/plans as `intervalMismatch` and logged on startup of that
 * lookup, because Stripe would otherwise charge the pass price every month.
 */

const express = require('express');
const router = express.Router();
const Stripe = require('stripe');
const User = require('../models/User');
const requireAuth = require('../middleware/auth');
const { logActivity } = require('../utils/activity');
const Attempt = require('../models/Attempt');
const { getNceExam } = require('../utils/nceExam');
const { cleanDomainScores, buildRetakePlan } = require('../utils/retakePlan');
const { isForfeited, nextRequestDue, RESULT_WINDOW_DAYS } = require('../utils/guaranteeRules');
const { refundEligibility, REFUND_RULES, REFUND_PLAN } = require('../utils/guaranteeRefund');
const { sendUserSms, canText, TEMPLATES } = require('../utils/sms');
const { TRIAL_DAYS } = require('../utils/trial');
const { cardTrialEligible, RECURRING_TIERS } = require('../utils/access');
const { nceTrialEligible, NCE_RECURRING_TIERS, NCE_TRIAL_DAYS } = require('../utils/nceAccess');

// Lazy init: construct the Stripe client on first use, not at module load.
// Building it at require-time meant a missing STRIPE_SECRET_KEY crashed the
// ENTIRE server at boot — taking down study, login, and progress with it.
// Now only an actual payment call fails (cleanly) when the key is unset.
let _stripe = null;
function getStripe(){
  if(!_stripe){
    if(!process.env.STRIPE_SECRET_KEY){
      throw new Error('Stripe is not configured (STRIPE_SECRET_KEY missing).');
    }
    _stripe = Stripe(process.env.STRIPE_SECRET_KEY);
  }
  return _stripe;
}

// Reads a subscription's current period end, working across Stripe API versions.
//
// Stripe's Basil release (API version 2025-03-31) REMOVED current_period_start /
// current_period_end from the Subscription object and moved them onto each
// subscription item. On newer API versions sub.current_period_end is undefined,
// which produced `new Date(NaN)` — an Invalid Date that Mongoose then rejected,
// throwing and turning every subscription webhook into a 500.
//
// Item-level is checked first (current versions), then the old top-level field
// (pre-Basil), so this keeps working whichever API version Stripe delivers.
// Returns a valid Date, or null when no usable value is present.
function subPeriodEnd(sub) {
  if (!sub) return null;
  const items = sub.items && Array.isArray(sub.items.data) ? sub.items.data : [];
  let raw = null;
  for (const item of items) {
    if (item && typeof item.current_period_end === 'number') {
      // If items ever bill on different cycles, keep the furthest-out date so
      // we never cut a paying user's access short.
      if (raw === null || item.current_period_end > raw) raw = item.current_period_end;
    }
  }
  if (raw === null && typeof sub.current_period_end === 'number') raw = sub.current_period_end;
  if (raw === null) return null;
  const d = new Date(raw * 1000);
  return isNaN(d.getTime()) ? null : d;
}

/**
 * Text a member that their card was declined, if they opted in to SMS.
 *
 * This is the "billing" half of the consent people gave at sign-up, and the
 * most useful of the three: a failed renewal is silent otherwise, and Stripe
 * will retry and then cancel the plan while the member has no idea.
 *
 * Stripe retries a failed invoice several times over about two weeks, firing
 * invoice.payment_failed each time. One text per fortnight is a reminder; four
 * is harassment and gets a campaign reported, so a send is suppressed if one
 * already went out inside PAYMENT_SMS_QUIET_DAYS.
 *
 * Never awaited by the webhook: Stripe retries anything that does not answer
 * promptly, and a slow SMS provider must not cause a webhook replay.
 */
const PAYMENT_SMS_QUIET_DAYS = 10;

function textPaymentFailed(user) {
  if (!canText(user)) return;
  const last = (user.smsSent || {}).payment_failed;
  if (last && Date.now() - new Date(last).getTime() < PAYMENT_SMS_QUIET_DAYS * 24 * 60 * 60 * 1000) return;

  User.updateOne({ _id: user._id }, { $set: { 'smsSent.payment_failed': new Date() } })
    .then(() => sendUserSms(user, TEMPLATES.paymentFailed(), { type: 'payment_failed' }))
    .catch((err) => console.error('[payment] payment-failed SMS failed:', err.message));
}

// ── Tier config ──────────────────────────────────────────────────────────────
// Maps the tier name the frontend sends to the Stripe price ID and access rules.
const TIERS = {
  monthly: {
    priceId: () => process.env.STRIPE_PRICE_MONTHLY,
    mode: 'subscription',
    tierName: 'monthly',
    billingMonths: 1,
    // The free trial is offered on the monthly plan only. Someone choosing a
    // 3- or 6-month pass has already decided, so it bills at checkout.
    trial: true,
    // access expires when Stripe says subscription ends
  },
  pass3: {
    priceId: () => process.env.STRIPE_PRICE_PASS3,
    mode: 'subscription',
    tierName: 'pass3',
    billingMonths: 3,
    // Auto-renews every 3 months (Stripe recurring interval = 3 months).
    // Access expiry comes from Stripe (currentPeriodEnd), not accessDays.
  },
  pass6: {
    priceId: () => process.env.STRIPE_PRICE_PASS6,
    mode: 'subscription',
    tierName: 'pass6',
    billingMonths: 6,
    // Auto-renews every 6 months.
  },
  guarantee: {
    priceId: () => process.env.STRIPE_PRICE_GUARANTEE,
    mode: 'payment',
    tierName: 'guarantee',
    guarantee: true,
    // No re-payment, ever — but access is NOT open-ended. It runs in 6-month
    // periods (accessDays below) and the member requests a free extension at
    // each one by submitting an exam date (scheduled) or a score report
    // (taken). That checkpoint is the only thing stopping one purchase being
    // shared around, so it is a real gate, not a formality: without it a
    // single payment would buy permanent access for any number of people.
    // It is not a payment gate — extensions are free and unlimited until the
    // member passes. routes/content.js turns a lapsed period with no check-in
    // into accessLevel 'gated'.
    accessDays: 180,
    // Bundles the NCMHCE study guide as part of the Pass Guarantee purchase;
    // the webhook also grants `guidePurchasedAt` so the buyer can download it.
    bundleGuide: 'ncmhce',
  },
  guide: {
    priceId: () => process.env.STRIPE_PRICE_GUIDE,
    mode: 'payment',
    tierName: 'guide',
    entitlementOnly: true, // one-time PRODUCT (the NCMHCE study guide), NOT an access tier.
    entitlement: 'ncmhce',
  },
  guide_nce: {
    priceId: () => process.env.STRIPE_PRICE_GUIDE_NCE,
    mode: 'payment',
    tierName: 'guide_nce',
    entitlementOnly: true, // one-time PRODUCT (The NCE Ownership Method), NOT an access tier.
    entitlement: 'nce',
  },
  // ── NCE plans ── billed separately from NCMHCE: the webhook writes these to
  // User.nceAccess, never to User.subscription, so buying one exam can't grant
  // or overwrite the other. Prices live in Stripe (see .env price IDs).
  nce_monthly: {
    priceId: () => process.env.STRIPE_PRICE_NCE_MONTHLY,
    mode: 'subscription',
    tierName: 'nce_monthly',
    exam: 'nce',
    billingMonths: 1,
    trial: true, // see monthly
  },
  nce_pass3: {
    priceId: () => process.env.STRIPE_PRICE_NCE_PASS3,
    mode: 'subscription',
    tierName: 'nce_pass3',
    exam: 'nce',
    billingMonths: 3,
    // Auto-renews every 3 months.
  },
  nce_pass6: {
    priceId: () => process.env.STRIPE_PRICE_NCE_PASS6,
    mode: 'subscription',
    tierName: 'nce_pass6',
    exam: 'nce',
    billingMonths: 6,
    // Auto-renews every 6 months.
  },
  // NCE Pass Guarantee: the same promise as `guarantee` above (no repayment,
  // a candidate check-in every 6 months, pass → free CE course, fail → free
  // extension), on User.nceAccess. Not offered until its price is configured.
  nce_guarantee: {
    priceId: () => process.env.STRIPE_PRICE_NCE_GUARANTEE,
    mode: 'payment',
    tierName: 'nce_guarantee',
    exam: 'nce',
    guarantee: true,
    accessDays: 180,
    // Bundles the NCE study guide ("The NCE Ownership Method") as part of the
    // Pass Guarantee purchase; the webhook also grants `guideNcePurchasedAt`.
    bundleGuide: 'nce',
  },
  // $1.00 test purchase for verifying the live Stripe flow end to end
  // (checkout → webhook → activity log). Priced inline so it needs no
  // product/price in the Stripe dashboard. Admin-only, and the webhook
  // grants no tier or entitlement — refund it from the Stripe dashboard.
  test: {
    priceData: {
      currency: 'usd',
      unit_amount: 100, // $1.00
      product_data: { name: 'PassReady Prep — $1 test purchase' },
    },
    mode: 'payment',
    tierName: 'test',
    adminOnly: true,
    testOnly: true,
  },
};

// ── POST /api/payment/create-checkout-session ─────────────────────────────────
// Creates a Stripe Checkout session and returns the URL to redirect to.
// The frontend redirects the browser; no payment details ever touch your server.
// Which User plan a tier bills: NCE tiers live on nceAccess, the rest on
// subscription. Shared by the checkout guard and the webhook.
function planPathFor(tierConfig) {
  return tierConfig.exam === 'nce' ? 'nceAccess' : 'subscription';
}
function isRecurringTier(tier) {
  return RECURRING_TIERS.includes(tier) || NCE_RECURRING_TIERS.includes(tier);
}
// A Stripe subscription on this plan that is still running (or will bill
// again). A second checkout would open a second subscription and bill twice,
// so the route refuses while one of these exists.
function liveStripeSubscription(plan, now = new Date()) {
  if (!plan || plan.source === 'apple' || !plan.stripeSubscriptionId) return false;
  if (!isRecurringTier(plan.tier)) return false;
  if (!['active', 'trialing', 'past_due'].includes(plan.status)) return false;
  if (plan.cancelAtPeriodEnd) return false;
  return !plan.currentPeriodEnd || new Date(plan.currentPeriodEnd) > now;
}

// Which exam a tier sells: 'nce' or 'ncmhce'. A subscription with an unknown
// tier is recorded as the NCMHCE monthly plan (see subscriptionRecord).
function examOf(tierConfig) {
  return tierConfig && tierConfig.exam === 'nce' ? 'nce' : 'ncmhce';
}

// The account fields a Stripe subscription writes, shared by the webhook and
// the checkout-return sync below so the two never drift. Null for a
// subscription that is not tied to an account.
function subscriptionRecord(sub) {
  const userId = sub && sub.metadata && sub.metadata.userId;
  if (!userId) return null;
  // The tier the checkout was opened for. NCE tiers live on User.nceAccess
  // and never touch the NCMHCE plan; an NCMHCE subscription with an unknown
  // tier is recorded as monthly.
  const metaTier = sub.metadata.tier;
  const subTier = TIERS[metaTier]?.mode === 'subscription' ? metaTier : 'monthly';
  const cfg = TIERS[subTier];
  const path = planPathFor(cfg);
  const price = sub.items && sub.items.data && sub.items.data[0] && sub.items.data[0].price;
  const update = {
    [`${path}.tier`]: subTier,
    [`${path}.status`]: sub.status, // 'trialing', 'active', 'past_due', etc.
    [`${path}.source`]: 'stripe',
    [`${path}.stripeSubscriptionId`]: sub.id,
    [`${path}.cancelAtPeriodEnd`]: !!sub.cancel_at_period_end,
  };
  if (price && typeof price.unit_amount === 'number') update[`${path}.planAmount`] = price.unit_amount;
  // Only write the date when Stripe actually gave us one — never
  // overwrite a good value with null, and never write an Invalid Date.
  const periodEnd = subPeriodEnd(sub);
  if (periodEnd) update[`${path}.currentPeriodEnd`] = periodEnd;
  // trialUsedAt records that this account has had its one trial.
  if (sub.status === 'trialing') {
    update[`${path}.trialUsedAt`] = sub.trial_start ? new Date(sub.trial_start * 1000) : new Date();
  }
  return {
    userId, subTier, cfg, path, price, periodEnd, update,
    label: cfg.exam === 'nce' ? `NCE ${subTier}` : subTier,
    guaranteeTier: cfg.exam === 'nce' ? 'nce_guarantee' : 'guarantee',
  };
}

// Records a running Stripe subscription on the account when the webhook has
// not. Access to a trial or plan is only ever granted from the account record,
// and the webhook used to be the only thing that wrote it: when it was late,
// failed or never arrived, the member saw "Your free trial has started!" over
// a paywall, clicked "Start free trial" again and Stripe opened a second
// subscription on the same card. The checkout success pages and the checkout
// route call this with the subscription read from Stripe, so access no longer
// waits on the webhook.
//
// Only a 'trialing' or 'active' subscription is recorded, never over a Pass
// Guarantee and never over a different plan that is still running. The write
// is skipped if the webhook recorded this subscription meanwhile, so a later
// webhook update is never overwritten with older data. Returns true when the
// account holds this subscription afterwards.
async function recordLiveSubscription(sub, req) {
  if (!sub || !['trialing', 'active'].includes(sub.status)) return false;
  const rec = subscriptionRecord(sub);
  if (!rec) return false;
  const holder = await User.findById(rec.userId).select('subscription nceAccess');
  if (!holder) return false;
  const current = holder[rec.path] || {};
  if (current.stripeSubscriptionId === sub.id) return true;
  if (current.tier === rec.guaranteeTier) return false;
  if (liveStripeSubscription(current)) return false;

  const result = await User.updateOne(
    { _id: rec.userId, [`${rec.path}.stripeSubscriptionId`]: { $ne: sub.id } },
    rec.update,
  );
  if (!result.modifiedCount) return true; // the webhook got there first
  console.warn(`! ${rec.label} subscription ${sub.id} (${sub.status}) recorded for user ${rec.userId} before its webhook arrived`);
  logActivity({ type: 'subscription.synced', severity: 'warn', userId: rec.userId, message: `${rec.label} ${sub.status === 'trialing' ? 'free trial' : 'subscription'} recorded from Stripe before the webhook arrived. Check the Stripe webhook endpoint if this repeats.`, meta: { tier: rec.subTier, status: sub.status, subscriptionId: sub.id, periodEnd: rec.periodEnd }, req });
  return true;
}

// Every subscription Stripe holds for this customer on one exam, newest first,
// including cancelled ones. The account record can lag Stripe (see
// recordLiveSubscription), so the checkout route asks Stripe before opening a
// second subscription or a second trial.
async function stripeSubscriptionsFor(customerId, exam) {
  const list = await getStripe().subscriptions.list({ customer: customerId, status: 'all', limit: 100 });
  return (list.data || []).filter((s) => {
    const t = TIERS[s.metadata && s.metadata.tier];
    return examOf(t && t.mode === 'subscription' ? t : TIERS.monthly) === exam;
  });
}

router.post('/create-checkout-session', requireAuth, async (req, res) => {
  try {
    const { tier, guaranteeTermsAccepted } = req.body;
    const wantsTrial = req.body.trial === true || req.body.trial === 'true' || req.body.trial === 1;

    if (!TIERS[tier]) {
      return res.status(400).json({ error: 'Invalid tier' });
    }

    // Pass Guarantee requires explicit acknowledgment of the check-in terms
    if (TIERS[tier].guarantee && !guaranteeTermsAccepted) {
      return res.status(400).json({
        error: 'You must acknowledge the Pass Guarantee candidate verification terms to proceed',
        code: 'GUARANTEE_TERMS_REQUIRED',
      });
    }

    const tierConfig = TIERS[tier];
    const priceId = tierConfig.priceData ? null : tierConfig.priceId();

    if (!tierConfig.priceData && !priceId) {
      return res.status(500).json({ error: `Price ID for tier "${tier}" is not configured` });
    }

    const user = await User.findById(req.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    if (tierConfig.adminOnly && user.role !== 'admin') {
      return res.status(403).json({ error: 'Admin only' });
    }

    // One running subscription per exam. A trialist or subscriber who wants a
    // different recurring plan changes it from the billing portal; the Pass
    // Guarantee (mode 'payment') is still allowed and the webhook cancels the
    // subscription it replaces.
    if (tierConfig.mode === 'subscription' && liveStripeSubscription(user[planPathFor(tierConfig)])) {
      return res.status(409).json({
        code: 'ALREADY_SUBSCRIBED',
        error: 'You already have a plan for this exam. Manage or change it from your account page.',
      });
    }

    // Free trial: only on a recurring plan, only once per account per exam
    // (utils/access.js, utils/nceAccess.js). The card is collected now and
    // charged when the trial ends unless the member cancels first.
    // Only the monthly plans carry a trial (TIERS[...].trial); a pass asked
    // for with `trial` (an old page) simply starts today at its price, which
    // Stripe Checkout shows before anything is charged.
    let trialDays = 0;
    if (wantsTrial && tierConfig.mode === 'subscription' && !tierConfig.trial) {
      // no trial on this plan: fall through to a plain purchase
    } else if (wantsTrial) {
      if (tierConfig.mode !== 'subscription') {
        return res.status(400).json({ code: 'TRIAL_NOT_AVAILABLE', error: 'The free trial is on the Monthly plan. The Pass Guarantee is a one-time purchase.' });
      }
      const eligible = tierConfig.exam === 'nce' ? nceTrialEligible(user) : cardTrialEligible(user);
      if (!eligible) {
        return res.status(400).json({ code: 'TRIAL_NOT_AVAILABLE', error: 'This account has already had its free trial, so this plan starts right away.' });
      }
      trialDays = tierConfig.exam === 'nce' ? NCE_TRIAL_DAYS : TRIAL_DAYS;
    }

    // Retrieve or create Stripe customer so we can pre-fill their email
    let customerId = user.subscription?.stripeCustomerId;
    if (!customerId) {
      const customer = await getStripe().customers.create({
        email: user.email,
        name: user.name || undefined,
        metadata: { userId: user._id.toString() },
      });
      customerId = customer.id;
      user.subscription.stripeCustomerId = customerId;
      await user.save();
    }

    // The account record can lag Stripe when a webhook is late or lost, so
    // ask Stripe too before opening a subscription: a running one on this
    // exam is recorded and refused (no second subscription on the card), and
    // a trial already taken on this exam is refused even if it was cancelled.
    if (tierConfig.mode === 'subscription') {
      const existing = await stripeSubscriptionsFor(customerId, examOf(tierConfig));
      const running = existing.find((s) => ['trialing', 'active', 'past_due'].includes(s.status) && !s.cancel_at_period_end);
      if (running) {
        await recordLiveSubscription(running, req).catch((e) => console.error('subscription sync error:', e.message));
        return res.status(409).json({
          code: 'ALREADY_SUBSCRIBED',
          error: 'You already have a plan for this exam. Manage or change it from your account page.',
        });
      }
      if (trialDays && existing.some((s) => s.trial_start)) {
        return res.status(400).json({ code: 'TRIAL_NOT_AVAILABLE', error: 'This account has already had its free trial, so this plan starts right away.' });
      }
    }

    // Record guarantee terms acceptance timestamp
    if (tierConfig.guarantee && !user.guaranteeTermsAcceptedAt) {
      await User.findByIdAndUpdate(req.userId, {
        guaranteeTermsAcceptedAt: new Date(),
      });
    }

    const sessionParams = {
      customer: customerId,
      mode: tierConfig.mode,
      line_items: [
        tierConfig.priceData
          ? { price_data: tierConfig.priceData, quantity: 1 }
          : { price: priceId, quantity: 1 },
      ],
      // Show a promo-code field at checkout so ebook readers can redeem
      // PASSREADY10 (and any future codes). The coupon + promotion code
      // themselves live in the Stripe dashboard, not in this repo.
      allow_promotion_codes: true,
      success_url: `${process.env.CLIENT_URL}/checkout.html?tier=${tier}&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${process.env.CLIENT_URL}/landing.html#pricing`,
      metadata: {
        userId: user._id.toString(),
        tier,
      },
    };

    // For subscriptions, attach metadata to the subscription too
    if (tierConfig.mode === 'subscription') {
      sessionParams.subscription_data = {
        metadata: { userId: user._id.toString(), tier, trial: trialDays ? '1' : '0' },
      };
      if (trialDays) {
        sessionParams.subscription_data.trial_period_days = trialDays;
        // Card up front: Checkout collects a payment method even though
        // nothing is charged today, so the plan can bill when the trial ends.
        sessionParams.payment_method_collection = 'always';
        sessionParams.success_url = `${process.env.CLIENT_URL}/checkout.html?tier=${tier}&trial=1&session_id={CHECKOUT_SESSION_ID}`;
      }
    }

    // For one-time payments, embed metadata in payment_intent
    if (tierConfig.mode === 'payment') {
      sessionParams.payment_intent_data = {
        metadata: { userId: user._id.toString(), tier },
      };
    }

    // The guides aren't app access — send the buyer back to their guide page,
    // which flips to a download button once the webhook grants the entitlement.
    if (tier === 'guide') {
      sessionParams.success_url = `${process.env.CLIENT_URL}/study-guide.html?purchase=success&session_id={CHECKOUT_SESSION_ID}`;
      sessionParams.cancel_url = `${process.env.CLIENT_URL}/study-guide.html`;
    }
    if (tier === 'guide_nce') {
      sessionParams.success_url = `${process.env.CLIENT_URL}/nce-study-guide.html?purchase=success&session_id={CHECKOUT_SESSION_ID}`;
      sessionParams.cancel_url = `${process.env.CLIENT_URL}/nce-study-guide.html`;
    }

    // NCE plans return to the NCE study page.
    if (tierConfig.exam === 'nce') {
      sessionParams.success_url = `${process.env.CLIENT_URL}/nce.html?purchase=success&tier=${tier}${trialDays ? '&trial=1' : ''}&session_id={CHECKOUT_SESSION_ID}`;
      sessionParams.cancel_url = `${process.env.CLIENT_URL}/nce.html#pricing`;
    }

    // Test purchase returns to the checkout page's success view.
    if (tierConfig.testOnly) {
      sessionParams.allow_promotion_codes = false;
      sessionParams.success_url = `${process.env.CLIENT_URL}/checkout.html?tier=test&session_id={CHECKOUT_SESSION_ID}`;
      sessionParams.cancel_url = `${process.env.CLIENT_URL}/checkout.html?tier=test`;
    }

    const session = await getStripe().checkout.sessions.create(sessionParams);
    res.json({ url: session.url });

  } catch (err) {
    console.error('create-checkout-session error:', err);
    res.status(500).json({ error: 'Could not create checkout session' });
  }
});

// ── GET /api/payment/status ───────────────────────────────────────────────────
// Returns the current user's subscription tier and expiry.
// The frontend uses this to show/hide gated content.
router.get('/status', requireAuth, async (req, res) => {
  try {
    const user = await User.findById(req.userId).select('subscription');
    if (!user) return res.status(404).json({ error: 'User not found' });

    const sub = user.subscription || {};
    const now = new Date();
    const expired = sub.currentPeriodEnd && sub.currentPeriodEnd < now;

    res.json({
      tier: expired ? 'free' : (sub.tier || 'free'),
      status: sub.status || 'active',
      currentPeriodEnd: sub.currentPeriodEnd || null,
      expired: !!expired,
    });
  } catch (err) {
    console.error('payment status error:', err);
    res.status(500).json({ error: 'Could not retrieve subscription status' });
  }
});

// ── GET /api/payment/session/:id ──────────────────────────────────────────────
// What a finished Checkout Session charged, for the Google Ads / GA4 purchase
// conversion fired by /conversions.js on the success page. Only the buyer can
// read their own session, and the amount comes from Stripe (after promo codes),
// never from the page. Test purchases are flagged so they are not reported.
router.get('/session/:id', requireAuth, async (req, res) => {
  const id = String(req.params.id || '');
  if (!/^cs_[A-Za-z0-9_]{10,200}$/.test(id)) return res.status(400).json({ error: 'Invalid session id' });
  try {
    const session = await getStripe().checkout.sessions.retrieve(id, { expand: ['subscription'] });
    if (!session || session.metadata?.userId !== String(req.userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }
    const tier = session.metadata?.tier || '';
    // A free trial charged nothing today; the success page says what the card
    // will be charged and when, from the subscription Stripe opened.
    const sub = session.subscription && typeof session.subscription === 'object' ? session.subscription : null;
    const trial = !!(sub && sub.status === 'trialing' && sub.trial_end);
    // A finished subscription checkout is recorded on the account now rather
    // than waiting on the webhook, so the plan or trial opens the moment the
    // member is back. `recorded` false means the account does not hold it yet
    // and the success page says setup is still finishing.
    let recorded = null;
    if (session.mode === 'subscription' && session.status === 'complete' && sub
        && sub.metadata?.userId === String(req.userId)) {
      recorded = await recordLiveSubscription(sub, req).catch((e) => {
        console.error('subscription sync error:', e.message);
        return false;
      });
    }
    const price = sub && sub.items && sub.items.data && sub.items.data[0] && sub.items.data[0].price;
    res.json({
      id: session.id,
      tier,
      complete: session.status === 'complete',
      test: !!TIERS[tier]?.testOnly,
      value: (session.amount_total || 0) / 100,
      currency: String(session.currency || 'usd').toUpperCase(),
      trial,
      trialEnd: trial ? new Date(sub.trial_end * 1000) : null,
      planAmount: price && typeof price.unit_amount === 'number' ? price.unit_amount : null,
      recorded,
    });
  } catch (err) {
    console.error('payment session lookup error:', err.message);
    res.status(404).json({ error: 'Session not found' });
  }
});

// ── POST /api/payment/portal ──────────────────────────────────────────────────
// Opens Stripe's hosted Customer Portal for the signed-in user, where they can
// cancel their Monthly subscription or update their card themselves. Stripe
// reports changes back through the webhook below. Requires the portal to be
// enabled in the Stripe dashboard (Settings → Billing → Customer portal).
router.post('/portal', requireAuth, async (req, res) => {
  try {
    const user = await User.findById(req.userId).select('subscription');
    if (!user) return res.status(404).json({ error: 'User not found' });
    const customer = user.subscription && user.subscription.stripeCustomerId;
    if (!customer) return res.status(400).json({ error: 'No billing account found for this sign-in' });

    const base = process.env.APP_URL || process.env.CLIENT_URL;
    const session = await getStripe().billingPortal.sessions.create({
      customer,
      return_url: `${base}/study`,
    });
    res.json({ url: session.url });
  } catch (err) {
    console.error('billing portal error:', err);
    res.status(500).json({ error: 'Could not open subscription management. Please try again or contact support.' });
  }
});

// ── POST /api/payment/webhook ─────────────────────────────────────────────────
// Stripe calls this endpoint when payments complete or subscriptions change.
// CRITICAL: Must use express.raw() body parser (configured in server.js).
// This is where user tiers are actually updated in the database.
router.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const sig = req.headers['stripe-signature'];

  let event;
  try {
    // ── TEMP DEBUG — remove after fixing ──
    console.log('webhook debug:', {
      bodyType: typeof req.body,
      isBuffer: Buffer.isBuffer(req.body),
      bodyLen: req.body?.length,
      sigHeader: sig?.substring(0, 30) + '...',
      secretLen: process.env.STRIPE_WEBHOOK_SECRET?.length,
      secretStart: process.env.STRIPE_WEBHOOK_SECRET?.substring(0, 10),
      secretEnd: process.env.STRIPE_WEBHOOK_SECRET?.slice(-5),
    });
    event = getStripe().webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    switch (event.type) {

      // ── One-time payment completed (pass3 or guarantee) ──────────────────
      case 'checkout.session.completed': {
        const session = event.data.object;
        if (session.mode !== 'payment') break; // subscriptions handled below

        const userId = session.metadata?.userId;
        const tier = session.metadata?.tier;
        if (!userId || !tier || !TIERS[tier]) break;

        const tierConfig = TIERS[tier];

        // A Pass Guarantee replaces whatever recurring plan the account had
        // on that exam, so the card is never charged for it again: a trial
        // ends now (nothing was paid), a paid plan runs out its period. Done
        // before the grant so a failure here is logged but never blocks it.
        if (tierConfig.guarantee) {
          const holder = await User.findById(userId).select('subscription nceAccess');
          const plan = holder && holder[planPathFor(tierConfig)];
          if (plan && plan.source !== 'apple' && plan.stripeSubscriptionId && ['trialing', 'active', 'past_due'].includes(plan.status)) {
            try {
              if (plan.status === 'trialing') {
                await getStripe().subscriptions.cancel(plan.stripeSubscriptionId);
              } else {
                await getStripe().subscriptions.update(plan.stripeSubscriptionId, { cancel_at_period_end: true });
              }
              console.log(`✓ ${tier} replaces subscription ${plan.stripeSubscriptionId} (${plan.status}) for user ${userId}`);
              logActivity({ type: 'subscription.canceled', severity: 'info', userId, message: `${plan.tier} ${plan.status === 'trialing' ? 'trial cancelled' : 'set to end at period end'}: replaced by ${tier}`, meta: { tier: plan.tier, subscriptionId: plan.stripeSubscriptionId, replacedBy: tier }, req });
            } catch (cancelErr) {
              console.error(`Could not cancel subscription ${plan.stripeSubscriptionId} replaced by ${tier}:`, cancelErr.message);
              logActivity({ type: 'subscription.cancel_failed', severity: 'warn', userId, message: `Could not cancel ${plan.tier} replaced by ${tier}: ${cancelErr.message}`, meta: { tier: plan.tier, subscriptionId: plan.stripeSubscriptionId, replacedBy: tier }, req });
            }
          }
        }

        // $1 test purchase: log it, change nothing on the account.
        if (tierConfig.testOnly) {
          console.log(`✓ Test purchase: user ${userId}, session ${session.id}`);
          logActivity({ type: 'payment.succeeded', severity: 'info', userId, email: session.customer_details?.email, message: 'Test purchase ($1.00) — no access granted', meta: { tier, amount: session.amount_total, currency: session.currency, sessionId: session.id }, req });
          break;
        }

        // One-time PRODUCT (e.g. the study guide): grant an entitlement, never a tier.
        // tierConfig.entitlement picks which guide SKU to grant:
        //   'ncmhce' (default) → guidePurchasedAt / guideOrderId
        //   'nce'              → guideNcePurchasedAt / guideNceOrderId
        if (tierConfig.entitlementOnly) {
          const entitlement = tierConfig.entitlement || 'ncmhce';
          const update = entitlement === 'nce'
            ? { guideNcePurchasedAt: new Date(), guideNceOrderId: session.id }
            : { guidePurchasedAt: new Date(), guideOrderId: session.id };
          await User.findByIdAndUpdate(userId, update);
          console.log(`✓ One-time product: user ${userId} → entitlement "${tier}" (${entitlement})`);
          logActivity({ type: 'payment.succeeded', severity: 'info', userId, email: session.customer_details?.email, message: `One-time product purchased: ${tier}`, meta: { tier, entitlement, amount: session.amount_total, currency: session.currency }, req });
          break;
        }

        // NCE one-time pass: extend from whichever is later, now or the end of
        // time already paid for, so buying early never loses days.
        if (tierConfig.exam === 'nce') {
          const u = await User.findById(userId).select('nceAccess');
          const cur = u && u.nceAccess && u.nceAccess.currentPeriodEnd;
          const from = cur && cur > new Date() ? cur.getTime() : Date.now();
          const nceEnd = new Date(from + tierConfig.accessDays * 24 * 60 * 60 * 1000);
          const nceUpdate = {
            'nceAccess.tier': tier,
            'nceAccess.status': 'active',
            'nceAccess.currentPeriodEnd': nceEnd,
            'nceAccess.lastPaymentIntentId': session.payment_intent,
          };
          // Pass Guarantee bundles the matching study guide; grant the
          // entitlement so the buyer can download it from /nce-study-guide.html.
          if (tierConfig.bundleGuide === 'nce') {
            nceUpdate.guideNcePurchasedAt = new Date();
            nceUpdate.guideNceOrderId = session.id;
          }
          // The refund option's timing rules start from the purchase date.
          if (tierConfig.guarantee) {
            nceUpdate['nceAccess.guaranteePurchasedAt'] = new Date();
            nceUpdate['nceAccess.source'] = 'stripe';
          }
          await User.findByIdAndUpdate(userId, nceUpdate);
          console.log(`✓ NCE one-time payment: user ${userId} → ${tier}, expires ${nceEnd}${tierConfig.bundleGuide ? ' (+ bundled guide)' : ''}`);
          logActivity({ type: 'payment.succeeded', severity: 'info', userId, email: session.customer_details?.email, message: `Purchased ${tier}`, meta: { tier, expires: nceEnd, amount: session.amount_total, currency: session.currency, bundledGuide: tierConfig.bundleGuide || null }, req });
          break;
        }

        const accessDays = tierConfig.accessDays;
        const periodEnd = accessDays
          ? new Date(Date.now() + accessDays * 24 * 60 * 60 * 1000)
          : null; // null = no expiry set; the guarantee tiers set accessDays, so they land 6 months out

        const subUpdate = {
          'subscription.tier': tier,
          'subscription.status': 'active',
          'subscription.currentPeriodEnd': periodEnd,
          'subscription.lastPaymentIntentId': session.payment_intent,
        };
        // Pass Guarantee bundles the NCMHCE study guide; grant the entitlement
        // so the buyer can download it from /study-guide.html.
        if (tierConfig.bundleGuide === 'ncmhce') {
          subUpdate.guidePurchasedAt = new Date();
          subUpdate.guideOrderId = session.id;
        }
        // The refund option's timing rules start from the purchase date, and
        // only website purchases can be refunded from here.
        if (tierConfig.guarantee) {
          subUpdate['subscription.guaranteePurchasedAt'] = new Date();
          subUpdate['subscription.source'] = 'stripe';
        }
        await User.findByIdAndUpdate(userId, subUpdate);

        console.log(`✓ One-time payment: user ${userId} → tier "${tier}", expires ${periodEnd || 'never'}${tierConfig.bundleGuide ? ' (+ bundled guide)' : ''}`);
        logActivity({ type: 'payment.succeeded', severity: 'info', userId, email: session.customer_details?.email, message: `Purchased ${tier}`, meta: { tier, expires: periodEnd, amount: session.amount_total, currency: session.currency, bundledGuide: tierConfig.bundleGuide || null }, req });
        break;
      }

      // ── Recurring plan opened or changed (monthly, 3- and 6-month passes) ──
      case 'customer.subscription.created':
      case 'customer.subscription.updated': {
        const sub = event.data.object;
        const rec = subscriptionRecord(sub);
        if (!rec) break;
        const { userId, subTier, path, label, price, periodEnd, update } = rec;

        // A Pass Guarantee on this exam outranks any recurring plan: once it is
        // on the account, events from the subscription it replaced (set to
        // cancel at period end by the checkout handler above) must not write
        // over it.
        const holder = await User.findById(userId).select('subscription nceAccess');
        const current = holder && holder[path];
        if (current && current.tier === rec.guaranteeTier) {
          console.log(`– Subscription ${event.type} ignored: user ${userId} holds the ${current.tier}`);
          break;
        }

        // Free trial (card up front). While it runs, currentPeriodEnd is the
        // day the card is charged, and trialUsedAt (set by subscriptionRecord)
        // records that this account has had its one trial. The transition out
        // of 'trialing' is the moment that matters: to 'active' the card was
        // charged and the plan is paid; to anything else the charge failed, so
        // access stops now rather than running through a period nobody paid
        // for (Stripe keeps retrying; a later success arrives as another
        // update, back to 'active', and restores the real period end).
        const wasTrialing = event.data.previous_attributes?.status === 'trialing';
        let trialNote = null;
        if (wasTrialing && sub.status === 'active') {
          trialNote = 'converted';
        } else if (wasTrialing && ['past_due', 'unpaid', 'incomplete', 'incomplete_expired'].includes(sub.status)) {
          trialNote = 'declined';
          update[`${path}.currentPeriodEnd`] = new Date();
        }

        await User.findByIdAndUpdate(userId, update);

        console.log(`✓ Subscription ${event.type}: user ${userId}, ${label}, status ${sub.status}${trialNote ? ` (trial ${trialNote})` : ''}`);
        const amount = price && typeof price.unit_amount === 'number' ? price.unit_amount : null;
        if (event.type === 'customer.subscription.created') {
          logActivity({ type: 'payment.succeeded', severity: 'info', userId, message: sub.status === 'trialing' ? `${label} free trial started (card on file, bills ${periodEnd ? periodEnd.toISOString().slice(0, 10) : 'at trial end'})` : `${label} subscription started`, meta: { tier: subTier, status: sub.status, trial: sub.status === 'trialing', periodEnd, amount }, req });
        } else if (trialNote === 'converted') {
          logActivity({ type: 'payment.succeeded', severity: 'info', userId, message: `${label} free trial converted: first charge succeeded`, meta: { tier: subTier, status: sub.status, periodEnd, amount }, req });
        } else if (trialNote === 'declined') {
          logActivity({ type: 'payment.failed', severity: 'warn', userId, message: `${label} free trial ended but the card was declined; access stopped`, meta: { tier: subTier, status: sub.status, amount }, req });
        } else if (sub.status === 'past_due') {
          logActivity({ type: 'subscription.past_due', severity: 'warn', userId, message: `${label} subscription is past due`, meta: { tier: subTier, status: sub.status }, req });
        }
        break;
      }

      // ── Recurring plan cancelled ──────────────────────────────────────────
      case 'customer.subscription.deleted': {
        const sub = event.data.object;
        const userId = sub.metadata?.userId;
        if (!userId) break;

        const cfg = TIERS[sub.metadata?.tier]?.mode === 'subscription' ? TIERS[sub.metadata.tier] : TIERS.monthly;
        const path = planPathFor(cfg);
        const label = cfg.exam === 'nce' ? 'NCE' : 'NCMHCE';

        const holder = await User.findById(userId).select('subscription nceAccess');
        const current = holder && holder[path];
        // A Pass Guarantee bought meanwhile outranks the subscription it
        // replaced (see the created/updated handler).
        if (current && current.tier === (cfg.exam === 'nce' ? 'nce_guarantee' : 'guarantee')) {
          console.log(`– Subscription deleted ignored: user ${userId} holds the ${current.tier}`);
          break;
        }
        // A subscription deleted for the account's own sake is not the one on
        // file any more (a newer one replaced it): leave the current plan be.
        if (current && current.stripeSubscriptionId && current.stripeSubscriptionId !== sub.id) {
          console.log(`– Subscription deleted ignored: ${sub.id} is not user ${userId}'s current ${label} plan`);
          break;
        }

        // Don't immediately drop to free — a voluntary cancel runs through
        // the period already paid for. The date Stripe sends is only taken
        // when none is on file: a plan Stripe cancelled for non-payment (a
        // declined card at the end of a trial, say) carries the end of the
        // unpaid period, and the one already stored is the honest one.
        const cancelUpdate = { [`${path}.status`]: 'canceled' };
        const cancelPeriodEnd = subPeriodEnd(sub);
        if (cancelPeriodEnd && !(current && current.currentPeriodEnd)) cancelUpdate[`${path}.currentPeriodEnd`] = cancelPeriodEnd;

        await User.findByIdAndUpdate(userId, cancelUpdate);

        const endsAt = (current && current.currentPeriodEnd) || cancelPeriodEnd;
        const duringTrial = current && current.status === 'trialing';
        console.log(`✓ ${label} subscription cancelled: user ${userId}${duringTrial ? ' (during the free trial)' : ''}`);
        logActivity({ type: 'subscription.canceled', severity: 'info', userId, message: `${label} ${(current && current.tier) || 'subscription'} cancelled${duringTrial ? ' during the free trial; no charge' : ''}`, meta: { tier: current && current.tier, periodEnd: endsAt, duringTrial: !!duringTrial }, req });
        break;
      }

      // ── Payment failed (monthly) ──────────────────────────────────────────
      case 'invoice.payment_failed': {
        const invoice = event.data.object;
        const customerId = invoice.customer;
        const user = await User.findOne({ 'subscription.stripeCustomerId': customerId });
        if (!user) break;

        // A failed NCE renewal marks only the NCE plan past due. The invoice's
        // subscription id moved under parent.subscription_details in newer
        // Stripe API versions, so check both places.
        const invSubId = invoice.subscription || invoice.parent?.subscription_details?.subscription;
        if (invSubId && user.nceAccess?.stripeSubscriptionId === invSubId) {
          await User.findByIdAndUpdate(user._id, { 'nceAccess.status': 'past_due' });
          console.log(`✓ NCE payment failed: user ${user._id}`);
          logActivity({ type: 'payment.failed', severity: 'warn', userId: user._id, email: user.email, message: 'NCE monthly payment failed', meta: { customerId }, req });
          textPaymentFailed(user);
          break;
        }

        await User.findByIdAndUpdate(user._id, {
          'subscription.status': 'past_due',
        });

        console.log(`✓ Payment failed: user ${user._id}`);
        logActivity({ type: 'payment.failed', severity: 'warn', userId: user._id, email: user.email, message: 'Monthly payment failed', meta: { customerId }, req });
        textPaymentFailed(user);
        break;
      }

      default:
        // Unhandled event — safe to ignore
        break;
    }

    res.json({ received: true });

  } catch (err) {
    console.error('Webhook handler error:', err);
    res.status(500).json({ error: 'Webhook processing failed' });
  }
});

// Which Pass Guarantee a score report belongs to: the NCMHCE guarantee lives
// on User.subscription, the NCE guarantee on User.nceAccess. Requests name the
// exam with `exam: 'nce'`; anything else means NCMHCE, as before.
function guaranteePlan(user, exam) {
  return exam === 'nce'
    ? { exam: 'nce', name: 'NCE', path: 'nceAccess', tier: 'nce_guarantee', plan: user.nceAccess || {} }
    : { exam: 'ncmhce', name: 'NCMHCE', path: 'subscription', tier: 'guarantee', plan: user.subscription || {} };
}

// ── POST /api/payment/score-report ───────────────────────────────────────────
// User submits a check-in or an exam result for their Pass Guarantee.
// Puts the guarantee into 'pending' state for admin review.
// Accepts: { examDate, result: 'pass'|'fail'|'scheduled', notes?, exam ('nce' | default NCMHCE),
//            letter (data URI, always required), domainScores? { key: { earned, possible } } }
// Every check-in comes with a document so it can be verified against the
// account (Pass Guarantee terms, policies.html#guarantee): the exam appointment
// confirmation for 'scheduled', the score letter for 'pass' / 'fail'. An
// approved 'scheduled' or 'fail' adds 3 months. A fail also needs the
// per-domain scores from the letter; they build the retake plan.
const LETTER_MAX = 7_000_000; // data-URI length, ~5 MB file
const LETTER_TYPES = /^data:(image\/(png|jpeg|webp|heic)|application\/pdf);base64,/;

router.post('/score-report', requireAuth, async (req, res) => {
  try {
    const user = await User.findById(req.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const { examDate, result, notes, exam, letter, domainScores, remedy } = req.body || {};
    const g = guaranteePlan(user, exam);

    if (g.plan.tier !== g.tier) {
      return res.status(403).json({ error: `Score report only applies to the ${g.name} Pass Guarantee` });
    }

    if (!examDate || !['pass', 'fail', 'scheduled'].includes(result)) {
      return res.status(400).json({ error: 'examDate and result (pass|fail|scheduled) are required' });
    }

    // No request within 90 days of a verified non-pass forfeits the guarantee.
    if (isForfeited(g.plan.scoreReport)) {
      return res.status(403).json({
        error: 'This Pass Guarantee was forfeited: no new request was made within 90 days of your last exam. Contact support with any questions.',
        code: 'GUARANTEE_FORFEITED',
      });
    }

    const taken = result !== 'scheduled';
    if (typeof letter !== 'string' || !LETTER_TYPES.test(letter)) {
      return res.status(400).json({
        error: taken
          ? 'Attach your score letter (PDF or photo) to verify your result.'
          : 'Attach your exam appointment confirmation (PDF or photo).',
      });
    }
    if (letter.length > LETTER_MAX) {
      return res.status(400).json({ error: 'That file is too large. Please attach a file under 5 MB.' });
    }
    if (taken) {
      // A result is claimed within 14 days of the exam (Pass Guarantee terms).
      const days = (Date.now() - new Date(examDate).getTime()) / 86400000;
      if (!(days >= -1)) return res.status(400).json({ error: 'The exam date for a result can’t be in the future.' });
      if (days > RESULT_WINDOW_DAYS) {
        return res.status(400).json({
          error: 'Results must be submitted within 14 days of the exam date. Contact support if you need help.',
          code: 'CLAIM_WINDOW_CLOSED',
        });
      }
    }

    const clean = cleanDomainScores(g.exam, domainScores);
    if (clean.error) return res.status(400).json({ error: clean.error });
    let retakePlan = null;
    if (result === 'fail') {
      if (Object.keys(clean.scores).length < 2) {
        return res.status(400).json({ error: 'Enter the domain scores from your letter so we can build your retake plan.' });
      }
      retakePlan = buildRetakePlan(g.exam, clean.scores, await practiceByDomain(user._id, g.exam));
    }

    // Non-pass: the member picks the 3-month extension (default) or a refund.
    // A refund request must meet the refund terms now; an admin re-checks
    // them before paying (utils/guaranteeRefund.js).
    const wantsRefund = result === 'fail' && remedy === 'refund';
    let refundCheck = null;
    if (wantsRefund) {
      const prior = [...(g.plan.scoreReportHistory || []), g.plan.scoreReport].filter(Boolean);
      refundCheck = await refundEligibility(user, examDate, prior, g.exam);
      if (!refundCheck.eligible) {
        return res.status(400).json({
          error: 'This result doesn’t qualify for a refund: ' + refundCheck.checks.filter((c) => !c.ok).map((c) => c.label).join('; ') + '. You can choose the 3-month extension instead.',
          code: 'REFUND_NOT_ELIGIBLE',
          checks: refundCheck.checks,
        });
      }
    }

    // Keep the previous report (minus its letter) so each attempt stays on record.
    const prev = g.plan.scoreReport;
    if (prev && prev.status && prev.status !== 'none') {
      const { letter: _omit, ...rest } = typeof prev.toObject === 'function' ? prev.toObject() : prev;
      user.set(`${g.path}.scoreReportHistory`, [...(g.plan.scoreReportHistory || []), rest]);
    }

    user.set(`${g.path}.scoreReport`, {
      status: 'pending',
      submittedAt: new Date(),
      examDate: new Date(examDate),
      result,
      notes: notes || '',
      extensionCount: (prev && prev.extensionCount) || 0,
      letter,
      letterType: letter.slice(5, letter.indexOf(';')),
      domainScores: Object.keys(clean.scores).length ? clean.scores : undefined,
      retakePlan: retakePlan || undefined,
      remedy: result === 'fail' ? (wantsRefund ? 'refund' : 'extend') : undefined,
      refundCheck: refundCheck ? { checks: refundCheck.checks, stats: refundCheck.stats, at: new Date() } : undefined,
    });
    await user.save();

    // Admin alert on every submission so review can land inside the 48-hour
    // SLA. notify:true forces email/SMS regardless of ADMIN_ALERT_EVENTS; SMS
    // fires when ADMIN_ALERT_SMS_TO is set and the event matches
    // ADMIN_ALERT_SMS_EVENTS (or that env is unset — SMS then mirrors email).
    logActivity({
      type: 'guarantee.score_report_submitted',
      severity: 'info',
      notify: true,
      userId: user._id,
      email: user.email,
      message: `${g.name} ${result === 'scheduled' ? 'retest appointment' : result === 'fail' ? (wantsRefund ? 'non-pass result (refund requested)' : 'non-pass result') : 'pass result'} submitted — review in /admin/score-reports`,
      meta: { exam: g.exam, result, examDate, remedy: wantsRefund ? 'refund' : undefined, extensionCount: (prev && prev.extensionCount) || 0 },
      req,
    });

    res.json({
      ok: true,
      retakePlan,
      remedy: wantsRefund ? 'refund' : undefined,
      message: wantsRefund
        ? 'Result submitted with your refund request — we\'ll review it within 48 hours.'
        : 'Score report submitted — we\'ll review it within 48 hours.',
    });
  } catch (err) {
    console.error('score-report submit error:', err);
    res.status(500).json({ error: 'Could not submit score report' });
  }
});

// Practice accuracy by domain from the member's PassReady attempts, in the
// shape utils/retakePlan.js expects: { key: { correct, total } }.
async function practiceByDomain(userId, exam) {
  const attempts = await Attempt.find({ userId }).select('examId domainBreakdown').limit(2000).lean();
  const nceExam = await getNceExam().catch(() => null);
  const isNce = (a) => nceExam && String(a.examId) === String(nceExam._id);
  const out = {};
  attempts.filter((a) => (exam === 'nce') === !!isNce(a)).forEach((a) => {
    Object.entries(a.domainBreakdown || {}).forEach(([k, v]) => {
      // NCMHCE attempts store { ok, total }; NCE attempts store { correct, total }.
      const c = +(v && (v.correct != null ? v.correct : v.ok)) || 0, t = +(v && v.total) || 0;
      out[k] = out[k] || { correct: 0, total: 0 };
      out[k].correct += c; out[k].total += t;
    });
  });
  return out;
}

// ── GET /api/payment/refund-eligibility?examDate=YYYY-MM-DD&exam=nce ──────────
// The refund checks for a non-pass on that date, so score-report.html can show
// the member where they stand before they choose a refund or an extension.
router.get('/refund-eligibility', requireAuth, async (req, res) => {
  try {
    const user = await User.findById(req.userId).select('subscription nceAccess guaranteeTermsAcceptedAt guaranteeRefundedAt nceGuaranteeRefundedAt');
    if (!user) return res.status(404).json({ error: 'User not found' });
    const g = guaranteePlan(user, req.query.exam);
    const sub = g.plan;
    if (sub.tier !== g.tier) return res.status(403).json({ error: `Refunds only apply to the ${g.name} Pass Guarantee` });
    const examDate = req.query.examDate;
    if (!examDate || isNaN(new Date(examDate).getTime())) return res.status(400).json({ error: 'examDate is required' });
    const prior = [...(sub.scoreReportHistory || []), sub.scoreReport].filter(Boolean);
    const check = await refundEligibility(user, examDate, prior, g.exam);
    res.json({ ...check, guideCents: REFUND_RULES.GUIDE_CENTS });
  } catch (err) {
    console.error('refund-eligibility error:', err);
    res.status(500).json({ error: 'Could not check refund eligibility' });
  }
});

// ── GET /api/payment/score-report-status?exam=nce ─────────────────────────────
// Returns the user's current gate state so the frontend knows what to show.
router.get('/score-report-status', requireAuth, async (req, res) => {
  try {
    const user = await User.findById(req.userId).select('subscription nceAccess guaranteeRefundedAt nceGuaranteeRefundedAt');
    if (!user) return res.status(404).json({ error: 'User not found' });

    const g = guaranteePlan(user, req.query.exam);
    const sub = g.plan;
    const now = new Date();
    const expired = sub.currentPeriodEnd && sub.currentPeriodEnd < now;
    const sr = sub.scoreReport || {};

    res.json({
      exam: g.exam,
      tier: sub.tier,
      expired: !!expired,
      currentPeriodEnd: sub.currentPeriodEnd,
      scoreReport: {
        status: sr.status || 'none',       // none | pending | approved_extension | passed
        submittedAt: sr.submittedAt || null,
        extensionCount: sr.extensionCount || 0,
      },
      // The key flag: is the gate currently blocking access? A 'pending'
      // check-in (fail letter or retest appointment uploaded, awaiting admin
      // review) counts as checked in — the gate releases immediately so the
      // member isn't locked out while admin review runs. An approved
      // extension only lasts until the new currentPeriodEnd.
      gated: sub.tier === g.tier && !!expired && sr.status !== 'passed' && sr.status !== 'pending',
      // Any guarantee holder can report a result (within 14 days of the exam),
      // not only one whose access is currently paused.
      eligible: sub.tier === g.tier && sr.status !== 'passed' && !isForfeited(sr),
      forfeited: sub.tier === g.tier && isForfeited(sr),
      // After a verified non-pass: the last day to make the next request.
      nextRequestDue: nextRequestDue(sr),
      lastResult: sr.result || null,
      examDate: sr.examDate || null,
      retakePlan: sr.retakePlan || null,
      // Whether a non-pass can be taken as a refund at all (per-result rules
      // are checked by /refund-eligibility).
      refundOffered: sub.tier === g.tier && sub.source !== 'apple' && !user[REFUND_PLAN[g.exam].refundedField],
      remedy: sr.remedy || null,
    });
  } catch (err) {
    console.error('score-report-status error:', err);
    res.status(500).json({ error: 'Could not retrieve status' });
  }
});

// ── GET /api/payment/score-reports  (admin only) ─────────────────────────────
// Pending Pass Guarantee check-ins for both exams, oldest first, without the
// documents (fetch each with the letter route below), then forfeited
// guarantees (forfeited: true) so an admin can reopen one.
router.get('/score-reports', requireAuth, async (req, res) => {
  try {
    const reviewer = await User.findById(req.userId).select('role');
    if (!reviewer || reviewer.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
    const users = await User.find({
      $or: [
        { 'subscription.scoreReport.status': 'pending' }, { 'nceAccess.scoreReport.status': 'pending' },
        { 'subscription.scoreReport.status': 'approved_extension', 'subscription.scoreReport.result': 'fail' },
        { 'nceAccess.scoreReport.status': 'approved_extension', 'nceAccess.scoreReport.result': 'fail' },
      ],
    }).select('email name subscription nceAccess').lean();
    const reports = [];
    users.forEach((u) => {
      [['ncmhce', u.subscription], ['nce', u.nceAccess]].forEach(([exam, plan]) => {
        const sr = plan && plan.scoreReport;
        const forfeited = isForfeited(sr);
        if (!sr || (sr.status !== 'pending' && !forfeited)) return;
        reports.push({
          forfeited, nextRequestDue: nextRequestDue(sr),
          userId: u._id, email: u.email, name: u.name, exam,
          result: sr.result, examDate: sr.examDate, submittedAt: sr.submittedAt, notes: sr.notes,
          letterType: sr.letterType || null, domainScores: sr.domainScores || null,
          retakePlan: sr.retakePlan || null, extensionCount: sr.extensionCount || 0,
          currentPeriodEnd: plan.currentPeriodEnd || null,
          remedy: sr.remedy || null, refundCheck: sr.refundCheck || null,
        });
      });
    });
    reports.sort((a, b) => (a.forfeited - b.forfeited) || (new Date(a.submittedAt) - new Date(b.submittedAt)));
    res.json({ reports });
  } catch (err) {
    console.error('score-reports list error:', err);
    res.status(500).json({ error: 'Could not load score reports' });
  }
});

// ── GET /api/payment/score-report/:userId/letter?exam=nce  (admin only) ───────
// The uploaded document (score letter or appointment confirmation) as a data URI.
router.get('/score-report/:userId/letter', requireAuth, async (req, res) => {
  try {
    const reviewer = await User.findById(req.userId).select('role');
    if (!reviewer || reviewer.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
    const g = req.query.exam === 'nce' ? 'nceAccess' : 'subscription';
    const user = await User.findById(req.params.userId).select(`+${g}.scoreReport.letter`).lean();
    const sr = user && user[g] && user[g].scoreReport;
    if (!sr || !sr.letter) return res.status(404).json({ error: 'No document on file' });
    res.set('Cache-Control', 'no-store');
    res.json({ letter: sr.letter, letterType: sr.letterType || null });
  } catch (err) {
    console.error('score-report letter error:', err);
    res.status(500).json({ error: 'Could not load the document' });
  }
});

// ── POST /api/payment/score-report/:userId/review  (admin only) ───────────────
// Admin approves a submitted score report.
// action: 'extend' (failed → add 90 days) | 'pass' (passed → close out + trigger CE)
// exam: 'nce' for the NCE guarantee; anything else means NCMHCE.
router.post('/score-report/:userId/review', requireAuth, async (req, res) => {
  try {
    const reviewer = await User.findById(req.userId);
    if (!reviewer || reviewer.role !== 'admin') {
      return res.status(403).json({ error: 'Admin only' });
    }

    const { action, notes, exam } = req.body || {};
    if (!['extend', 'pass', 'reopen', 'refund'].includes(action)) {
      return res.status(400).json({ error: 'action must be "extend", "pass", "reopen" or "refund"' });
    }

    const user = await User.findById(req.params.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const g = guaranteePlan(user, exam);
    const sr = g.plan.scoreReport || {};

    // Reopen a forfeited guarantee (e.g. a state-board delay): 3 more months
    // of access and a fresh 90 days to make the next request.
    if (action === 'reopen') {
      if (!isForfeited(sr)) return res.status(400).json({ error: `This ${g.name} guarantee is not forfeited` });
      const newEnd = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);
      user.set(`${g.path}.currentPeriodEnd`, newEnd);
      user.set(`${g.path}.scoreReport.reopenedAt`, new Date());
      user.set(`${g.path}.scoreReport.notes`, notes || 'Reopened by admin');
      await user.save();
      return res.json({ ok: true, message: `${g.name} guarantee reopened. Access until ${newEnd.toDateString()}; next request due the same day.` });
    }

    if (sr.status !== 'pending') {
      return res.status(400).json({ error: `No pending ${g.name} score report to review` });
    }

    if (action === 'extend') {
      // Failed — extend access by 90 days from today (never shortening a
      // period that already runs longer)
      const cur = g.plan.currentPeriodEnd ? new Date(g.plan.currentPeriodEnd).getTime() : 0;
      const newEnd = new Date(Math.max(Date.now() + 90 * 24 * 60 * 60 * 1000, cur));
      const count = (sr.extensionCount || 0) + 1;
      user.set(`${g.path}.currentPeriodEnd`, newEnd);
      user.set(`${g.path}.scoreReport.status`, 'approved_extension');
      user.set(`${g.path}.scoreReport.extensionCount`, count);
      user.set(`${g.path}.scoreReport.reviewedAt`, new Date());
      user.set(`${g.path}.scoreReport.notes`, notes || '');
      await user.save();
      return res.json({
        ok: true,
        message: `${g.name} access extended 90 days (extension #${count}). New expiry: ${newEnd.toDateString()}`,
      });
    }

    if (action === 'refund') {
      // Verified non-pass taken as a refund: re-check the terms, refund the
      // purchase minus the study guide the member keeps, and end the
      // guarantee. Extend instead if the checks no longer pass.
      if (sr.result !== 'fail' || sr.remedy !== 'refund') {
        return res.status(400).json({ error: 'This report did not request a refund' });
      }
      const check = await refundEligibility(user, sr.examDate, g.plan.scoreReportHistory || [], g.exam);
      if (!check.eligible) {
        return res.status(400).json({
          error: 'Refund checks no longer pass: ' + check.checks.filter((c) => !c.ok).map((c) => `${c.label}${c.detail ? ` (${c.detail})` : ''}`).join('; ') + '. Use Extend instead.',
        });
      }
      const stripe = getStripe();
      const pi = await stripe.paymentIntents.retrieve(g.plan.lastPaymentIntentId, { expand: ['latest_charge'] });
      const paid = pi.amount_received || 0;
      const already = (pi.latest_charge && pi.latest_charge.amount_refunded) || 0;
      const amount = Math.min(paid - already, paid - REFUND_RULES.GUIDE_CENTS);
      if (!(amount > 0)) return res.status(400).json({ error: 'Nothing left to refund on this payment' });
      const refund = await stripe.refunds.create(
        { payment_intent: pi.id, amount, metadata: { userId: String(user._id), reason: 'pass_guarantee_non_pass' } },
        { idempotencyKey: `guarantee-refund-${user._id}-${pi.id}` },
      );

      const now = new Date();
      user.set(`${g.path}.tier`, 'free');
      user.set(`${g.path}.status`, 'canceled');
      user.set(`${g.path}.currentPeriodEnd`, now);
      user.set(`${g.path}.scoreReport.status`, 'refunded');
      user.set(`${g.path}.scoreReport.reviewedAt`, now);
      user.set(`${g.path}.scoreReport.notes`, notes || '');
      user.set(`${g.path}.scoreReport.refundId`, refund.id);
      user.set(`${g.path}.scoreReport.refundAmount`, amount);
      user.set(REFUND_PLAN[g.exam].refundedField, now);
      await user.save();

      const dollars = `$${(amount / 100).toFixed(2)}`;
      logActivity({ type: 'guarantee.refunded', severity: 'warn', userId: user._id, email: user.email, message: `${g.name} Pass Guarantee refunded after a verified non-pass: ${dollars}`, meta: { exam: g.exam, refundId: refund.id, amount, paymentIntent: pi.id }, req });
      const { sendMail } = require('../utils/mailer');
      sendMail({
        to: user.email,
        subject: 'Your PassReady Prep refund is on its way',
        text: `Hi${user.name ? ' ' + user.name : ''},

We verified your ${g.name} result and refunded ${dollars} to your original payment method (your Pass Guarantee price minus the $25 study guide, which is yours to keep). It usually shows up within 5–10 business days.

Your ${g.name} Pass Guarantee has now ended. If you decide to try again, you're welcome back any time.

PassReady Prep`,
      }).catch((e) => console.error('refund email failed:', e.message));

      return res.json({ ok: true, message: `Refunded ${dollars} (Stripe ${refund.id}). Guarantee closed and access ended.` });
    }

    if (action === 'pass') {
      // Passed — mark as passed, close out access, trigger CE benefit
      user.set(`${g.path}.scoreReport.status`, 'passed');
      user.set(`${g.path}.scoreReport.reviewedAt`, new Date());
      user.set(`${g.path}.scoreReport.notes`, notes || '');
      // Keep currentPeriodEnd as-is (they don't need more prep time)
      await user.save();

      // Free CE benefit on CounselorReady is not yet automated (no grant
      // endpoint exists there yet) — email the admin so it's actioned
      // manually instead of getting lost in server logs.
      const { sendMail } = require('../utils/mailer');
      const adminEmail = process.env.ADMIN_ALERT_EMAIL || process.env.MAIL_FROM_EMAIL;
      sendMail({
        to: adminEmail,
        subject: `[PRP] ${g.name} passed — grant CE benefit for ${user.email}`,
        text: `${user.email} (user ${user._id}) just passed their ${g.name} score report review.\n\nManually grant their free CounselorReady CE course benefit.\n\nReviewed at: ${new Date().toISOString()}`,
      }).catch(err => console.error('CE benefit alert email failed:', err.message));
      console.log(`🎉 PASSED ${g.name}: user ${user._id} (${user.email}) — CE benefit alert emailed to ${adminEmail}`);

      return res.json({ ok: true, message: `Marked as passed. CE benefit trigger logged for ${user.email}.` });
    }
  } catch (err) {
    console.error('score-report review error:', err);
    res.status(500).json({ error: 'Could not process review' });
  }
});

// ── GET /api/payment/pending-score-reports  (admin only) ─────────────────────
// Lists all users with a pending score report, NCMHCE and NCE, for the admin
// review queue. Each entry carries `exam` — pass it back to the review route.
router.get('/pending-score-reports', requireAuth, async (req, res) => {
  try {
    const reviewer = await User.findById(req.userId);
    if (!reviewer || reviewer.email !== process.env.ADMIN_EMAIL) {
      return res.status(403).json({ error: 'Admin only' });
    }

    const docs = await User.find({ $or: [
      { 'subscription.scoreReport.status': 'pending' },
      { 'nceAccess.scoreReport.status': 'pending' },
    ] })
      .select('email name subscription.scoreReport subscription.currentPeriodEnd subscription.tier nceAccess.scoreReport nceAccess.currentPeriodEnd nceAccess.tier')
      .lean();

    const users = [];
    docs.forEach((u) => {
      ['ncmhce', 'nce'].forEach((exam) => {
        const g = guaranteePlan(u, exam);
        if (g.plan.scoreReport && g.plan.scoreReport.status === 'pending') {
          users.push(Object.assign({}, u, { exam: g.exam }));
        }
      });
    });
    users.sort((x, y) => {
      const sx = guaranteePlan(x, x.exam).plan.scoreReport.submittedAt || 0;
      const sy = guaranteePlan(y, y.exam).plan.scoreReport.submittedAt || 0;
      return new Date(sx) - new Date(sy);
    });

    res.json({ count: users.length, users });
  } catch (err) {
    console.error('pending-score-reports error:', err);
    res.status(500).json({ error: 'Could not load pending reports' });
  }
});

// ── GET /api/payment/plans?exam=nce ─────────────────────────────────────────
// Live prices for an exam's plans, read from Stripe using the price IDs in the
// environment, so pages show what Stripe will charge. A plan whose price ID is
// not set is left out — that is how the NCE Pass Guarantee stays hidden until
// STRIPE_PRICE_NCE_GUARANTEE exists. Cached for 10 minutes.
const PLAN_CACHE_MS = 10 * 60 * 1000;
const planCache = {};
router.get('/plans', async (req, res) => {
  const exam = req.query.exam === 'nce' ? 'nce' : 'ncmhce';
  const hit = planCache[exam];
  if (hit && Date.now() - hit.at < PLAN_CACHE_MS) return res.json(hit.body);
  try {
    const tiers = Object.keys(TIERS).filter((t) => {
      const c = TIERS[t];
      if (c.adminOnly || c.entitlementOnly || c.priceData) return false;
      return (c.exam || 'ncmhce') === exam && !!c.priceId();
    });
    const plans = await Promise.all(tiers.map(async (t) => {
      const cfg = TIERS[t];
      const price = await getStripe().prices.retrieve(cfg.priceId());
      const rec = price.recurring || null;
      // How many months this plan is meant to bill on (1, 3, 6). A one-time
      // plan has none. Stripe states its own interval as a unit plus a count,
      // so "every 3 months" is month × 3 — a price left at month × 1 would
      // charge the 3-month price monthly, which is why the mismatch is
      // reported rather than quietly rendered as "per month".
      const months = rec ? (rec.interval === 'year' ? rec.interval_count * 12
        : rec.interval === 'month' ? rec.interval_count : 0) : null;
      const expected = cfg.billingMonths || null;
      const intervalMismatch = !!(expected && months !== expected);
      if (intervalMismatch) {
        console.warn(`plans: Stripe price for "${t}" bills every ${rec ? rec.interval_count + ' ' + rec.interval : 'one-time'}, expected every ${expected} month(s)`);
      }
      return {
        tier: t,
        amount: price.unit_amount,          // in cents
        currency: price.currency,
        interval: (rec && rec.interval) || null,
        intervalCount: (rec && rec.interval_count) || null,
        billingMonths: expected,            // what the plan is sold as
        intervalMismatch,                   // true when Stripe disagrees with it
        guarantee: !!cfg.guarantee,
        accessDays: cfg.accessDays || null,
        // Days of free trial a new account gets on this plan (card up front).
        trialDays: cfg.trial ? (cfg.exam === 'nce' ? NCE_TRIAL_DAYS : TRIAL_DAYS) : null,
      };
    }));
    const body = { exam, plans };
    planCache[exam] = { at: Date.now(), body };
    res.json(body);
  } catch (err) {
    console.error('plans error:', err.message);
    res.status(502).json({ error: 'Could not load plan prices' });
  }
});

module.exports = router;
// The tier table is shared with the App Store In-App Purchase route
// (routes/applePayment.js), so both stores grant access by the same rules.
module.exports.TIERS = TIERS;
