# PassReadyPrep — codebase notes for Claude

## Cross-file invariants

### LENGTH_BAND ↔ quality gate (1.25 ratio threshold)

**Files:** `tools/cases/fix-distractors.js` and `tools/cases/qualityGate.js`

`LENGTH_BAND` (currently `1.11`) lives in `fix-distractors.js`.
The `1.25` max/min ratio threshold lives in `qualityGate.js`.
They are mathematically bound:

```
band² ≤ threshold   →   1.11² = 1.2321 ≤ 1.25   ✓
```

Four options all within the `LENGTH_BAND` window have a worst-case ratio of `band²`.
If you raise `LENGTH_BAND` without also raising the gate, valid items will be rejected.
If you raise the gate without updating `LENGTH_BAND`, the documented ceiling comment in
`fix-distractors.js` becomes wrong and the length-fix logic will allow outputs the gate
then rejects in a later pass.

**Rule:** never edit one constant without checking the other.
The current safe ceiling is `sqrt(1.25) ≈ 1.118`; `1.11` leaves a small safety margin.
A full explanation sits in the comment block above `LENGTH_BAND` in `fix-distractors.js`.

### Plan-gated features go through `resolveAccess`

**Files:** `routes/content.js` (`resolveAccess`, exported as `router.resolveAccess`), `routes/debrief.js`

`resolveAccess` turns the request's token into the account's NCMHCE access
level (`free`, `trial`, `expired`, `paid`, `gated`) and, when paid, the tier
(`req.subscriptionTier`). The guarantee check-in gate (past the paid period
with no exam appointment or score letter on file → `gated`) lives inside it.

**Rule:** a feature sold on one plan is gated by mounting `resolveAccess` and
reading `req.accessLevel` / `req.subscriptionTier`, as `routes/debrief.js`
does. Never re-derive the rule from `subscription.currentPeriodEnd` and
`scoreReport.status` in another route: two copies drift, and the drift reads
as a member keeping a feature the rest of the app has already gated.

## Exam products live in one registry

**File:** `utils/examProducts.js`

One entry per exam product sold (today `ncmhce` and `nce`): its name, how
access to it is decided, the account's exam-date field, its `Exam` record,
its progress summary, where its questions come from, the tally shape its
readiness reads, and where a member practises a domain. A revision of an exam
(the 2027 outlines) is not a product; `nceBlueprint.specFor` handles that
inside the product. `sold: false` keeps a product resolvable but not offered.

**Rule:** a feature that serves every exam (the fast study break first)
iterates this registry and never branches on `'nce'` / `'ncmhce'`. Selling a
new exam is one entry here plus its bank and summary. Older exam switches
(`dashboard.html`'s `EXAMS`, `routes/content.js`, `progressSummary`) predate
the registry and should be moved onto it when touched.

## Fast study break (text or email with a link)

**Files:** `utils/studyBreak.js` (what to send, the scorer), `utils/examProducts.js`
(per-exam access, summary, bank, links), `jobs/studyBreaks.js` (who is due,
every 5 min), `routes/studyBreak.js`, `routes/sms.js` (Twilio STOP/START
webhook), `models/StudyBreak.js`, `public/break.html` (the page the link
opens), the `#break` panel in `public/dashboard.html`, `User.studyBreak`
(the member's choices).

A member turns it on in the dashboard and picks the exam, days, local time
(07:00–21:00), 3–5 questions and text or email. The link carries a random
16-character `linkToken` that opens one session for 3 days with no sign-in,
and the text stays within one carrier segment: do not swap it for a signed
token or lengthen `smsText` without checking `sendSms`'s 300-character cap.
Answers are recorded as an `Attempt` in mode `'break'`, which moves domain
scores and readiness but is excluded from case counts
(`utils/ncmhceReadiness.js`, `utils/guaranteeRefund.js`). Eligibility is
`trial` or `paid` for the chosen exam by that product's own rule in the
registry (`accessFor` for the NCMHCE, the same rule `resolveAccess` uses;
`nceLevel` for the NCE). A member gets breaks for the exam they registered
for: the dashboard's exam picker lists only the exams they have a trial or
plan for (`accessibleExamProducts`), hides the row when that is one exam, and
explains when it is none; saving an exam without access is refused. An
account with no trial or plan on an exam is not registered for it. Texts need
the account's `smsOptedIn` number; otherwise the break goes by email.

## Plan naming

The one-time plan is the **Pass Guarantee** (a product name, capitalised; `$249`
NCMHCE, `$189` NCE). What it gives is **access extensions until you pass**, a
benefit phrase in lower case. Write "the Pass Guarantee includes free access
extensions until you pass", never "the Access Extensions Until You Pass plan".
This matches the App Store listing and the FAQ.

## Free trial: card up front, one per account per exam

**Files:** `utils/trial.js` (`TRIAL_DAYS`, the legacy clock), `utils/access.js`
(`accessFor`, `cardTrialEligible`, `RECURRING_TIERS`), `utils/nceAccess.js`
(`nceLevel`, `nceTrialEligible`), `routes/payment.js` (checkout + webhook),
`jobs/trialReminders.js`, `public/pricing.html`, `public/checkout.html`.

There is no no-card trial. A trial is a Stripe subscription on a **monthly**
plan (`monthly`, `nce_monthly`: the tiers with `trial: true` in
`routes/payment.js` `TIERS`) opened from checkout with `trial: true`. The 3-
and 6-month passes never carry a trial: someone choosing a pass has decided,
so it bills at checkout. A pass asked for with `trial` starts today at its
price; the pages offer the trial on Monthly only (`pricing.html` `hasTrial`,
`checkout.html`, `nce.html`'s plan cards) and `?trial=1` preselects Monthly. `trial_period_days` is `TRIAL_DAYS`
(`NCE_TRIAL_DAYS` for NCE), the card is collected, nothing is charged until the
trial ends. The webhook stores status `'trialing'`, `trialUsedAt` and
`planAmount`; `accessFor` / `nceLevel` read `'trialing'` as level `'trial'`
with `cardTrial: true`. A new account is `'expired'` with `trialEligible: true`
until it starts one, and every paywall offers "Start free trial" in that state
instead of "Your trial has ended".

Rules the code keeps, and that must stay true together:

- **One trial per account per exam.** Eligibility is `cardTrialEligible` /
  `nceTrialEligible`: no guest, no plan ever on that exam, no `trialUsedAt`,
  no legacy `trialStartedAt`, no admin grant running. The checkout route
  refuses `trial` otherwise (`TRIAL_NOT_AVAILABLE`), and the pages fall back
  to a plain purchase.
- **A declined card at trial end stops access now.** On
  `customer.subscription.updated` with `previous_attributes.status ===
  'trialing'` and a non-active status, the webhook sets `currentPeriodEnd` to
  now. `customer.subscription.deleted` never writes a later `currentPeriodEnd`
  over one already on file.
- **A Pass Guarantee outranks a recurring plan.** Buying one cancels a
  trialing subscription at once (nothing paid) or sets a paid one to end at
  period end, and subscription events are ignored while the guarantee tier is
  on the account.
- **One live subscription per exam.** `create-checkout-session` answers
  `ALREADY_SUBSCRIBED` while one runs; plan changes go through the billing
  portal. The pricing page disables recurring plans for members on one.
- **Access never waits on the webhook.** `GET /api/payment/session/:id`
  (read by `checkout.html` and `nce.html` on return from Stripe) records a
  `trialing` / `active` subscription on the account with
  `recordLiveSubscription`, and `create-checkout-session` lists the customer's
  subscriptions in Stripe before opening one, so a late or lost webhook can't
  leave a member with a saved card, no access and a second trial.
  `subscriptionRecord` builds the account fields for both the webhook and the
  sync; change it, not a copy. A sync logs `subscription.synced` (warn): if
  those keep appearing, the Stripe webhook endpoint is not delivering.
- The legacy clock (`trialStartedAt`, `nceAccess.trialStartedAt`) and admin
  grants (`trialEndsAt`) still run out on their own; nothing sets the clocks.
- The iOS app has no Stripe: it keeps selling through In-App Purchase, and a
  free trial there is an App Store introductory offer on the product, not
  this code. Web-only trial copy stays inside `prp-web-only` markers.

## Where sign-in lands

A signed-in member lands on `dashboard.html`: the home page's signed-in redirect,
and `register.html`'s default `next` for a *sign-in*, both go there. A new
account with no `next` goes to `pricing.html?exam=…&trial=1` to start its free
trial, because nothing is studyable until a trial or plan is on the account.
Flows that pass their own `?next=` (the NCE page, checkout) keep it. The case
list stays at `/study`.

## NCE and NCMHCE are separate products, offered equally

Two products, one account. Each exam has its own study pages (`/study` and
`exam.html` for the NCMHCE; `nce.html` for the NCE), its own plans and its own
trial. Where a page serves both, it carries an exam toggle that switches the
whole page, never a blend: the dashboard (`dashboard.html?exam=…`), the plan
picker (`pricing.html?exam=…`) and the home page's sample question and plan
grid. Links into those pages carry the exam, so a visitor never lands on the
wrong product. The home page is the hub that names both and links out to each.

## The React app under `client/src` does not ship — do not edit it

`client/src` (`main.jsx`, `App.jsx`, `pages/*.jsx`) is **unused code**. Nothing
imports it:

- `client/index.html` has no `type="module"` script and no reference to `src/`.
- `vite.config.js` sets no entry, so Vite builds `client/index.html` as a plain
  HTML page. A build transforms 3 modules and emits no JS bundle.
- Nothing anywhere references `main.jsx` or `App.jsx`.

So editing a `.jsx` file changes nothing that runs. The pages that actually
ship are vanilla HTML with inline script:

| What | File | Served at |
|---|---|---|
| Study dashboard and case player | `public/index.html` | `/study` (explicit route in `server.js`) |
| Dashboard, both exams behind a toggle (screens 3 and 7) | `public/dashboard.html` | `/dashboard.html?exam=…` |
| Plan picker (screens 6a/6b) | `public/pricing.html` | `/pricing.html?exam=…` |
| Older copy of the study page | `client/index.html` → `client/dist/index.html` | `/index.html` and the SPA fallback |
| Home page | `public/landing.html` | `/` |

A change to the case player usually belongs in **both** `public/index.html` and
`client/index.html`. In the iOS bundle the question doesn't arise:
`client/scripts/build-ios.mjs` copies `public/index.html` over
`client/dist/index.html`. New pages a bundled page links to must be added to
`PAGES` in that script, or the iOS build fails.

The redesign's shared tokens live in `public/prp-ui.css`; a page opts in by
linking it. Pages that have not been rebuilt keep their own styles.

## Git conventions (owner's rules — always follow)

- **Branch names start with `Keke/`** and describe the change (e.g. `Keke/youtube-thumbnails`).
  Use this even if the session was handed a `claude/...` branch name.
- **No attribution of any kind:** no `Co-Authored-By`, no `Claude-Session` lines, no
  "Generated with Claude Code" in commits, PR descriptions or comments. Commit as the
  repo owner (`git config user.name laduwan`, `git config user.email kelajoh@gmail.com`).
- **Don't open pull requests automatically.** Push the branch, then ask whether to open a PR.

## YouTube tools (separate branch)

The YouTube channel tools (titles, descriptions, playlists, thumbnails, scheduling from
the upload sheets) live on branch `Keke/youtube-fix-preview-bugs` under `tools/youtube/`,
kept off `main` on purpose. They run on the owner's Mac from a separate folder,
`~/passreadyprep-youtube`. Status and per-batch steps are at the top of
`tools/youtube/README.md` on that branch.

