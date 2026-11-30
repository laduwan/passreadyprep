const Attempt = require('../models/Attempt');
const ReviewBatch = require('../models/ReviewBatch');

const DOMAIN_LABELS = {
  intake: 'Intake & Assessment',
  core: 'Core Counseling',
  treatment: 'Treatment Planning',
  counseling: 'Counseling Process',
  ethics: 'Professional Ethics',
};

function cohensKappa(a, b) {
  if (a.length !== b.length || !a.length) return null;
  const n = a.length;
  let agree = 0, a1 = 0, b1 = 0;
  for (let i = 0; i < n; i++) {
    if (a[i] === b[i]) agree++;
    if (a[i]) a1++;
    if (b[i]) b1++;
  }
  const po = agree / n;
  const pe = ((a1 / n) * (b1 / n)) + (((n - a1) / n) * ((n - b1) / n));
  if (pe === 1) return 1;
  return (po - pe) / (1 - pe);
}

function pctAgreement(a, b) {
  if (a.length !== b.length || !a.length) return null;
  let agree = 0;
  for (let i = 0; i < a.length; i++) if (a[i] === b[i]) agree++;
  return agree / a.length;
}

function round(v, d) { const f = Math.pow(10, d); return Math.round(v * f) / f; }

// Item statistics below this many responses are noise: with 5 responses and
// p = 0.8 only one person picked a wrong option, so two or three options read
// as "dead" and the point-biserial swings on one answer.
const MIN_ITEM_N = 10;  // difficulty spread
const MIN_FLAG_N = 20;  // discrimination and distractor flags
const MIN_WRONG_FOR_DEAD = 10; // wrong answers needed before an unchosen option means anything
const MIN_ALPHA_ATTEMPTS = 10; // first attempts on one case before its alpha is computed

// Attempt.domainBreakdown is { domain: { ok, total } } (public/index.html,
// utils/examProducts.js breakdown). Older rows may hold a bare fraction.
function domainTally(v) {
  if (v && typeof v === 'object') {
    const ok = Number(v.ok != null ? v.ok : v.correct) || 0;
    const total = Number(v.total) || 0;
    return total > 0 ? { ok, total } : null;
  }
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return { ok: n > 1 ? n / 100 : n, total: 1 };
}

function itemKey(a, r) { return (a.externalId || '') + '|' + (r.questionId || ''); }

// KR-20 (Cronbach's alpha for 0/1 items) over attempts that all saw the same items.
function kr20(rows, k) {
  const n = rows.length;
  if (n < 2 || k < 2) return null;
  let sumItemVar = 0;
  for (let j = 0; j < k; j++) {
    const m = rows.reduce((s, r) => s + r[j], 0) / n;
    sumItemVar += m * (1 - m);
  }
  const totals = rows.map((r) => r.reduce((s, x) => s + x, 0));
  const tm = totals.reduce((s, x) => s + x, 0) / n;
  const tv = totals.reduce((s, x) => s + (x - tm) * (x - tm), 0) / n;
  if (tv <= 0) return null;
  return (k / (k - 1)) * (1 - sumItemVar / tv);
}

async function computePassRates(examId) {
  const raw = await Attempt.find({ examId, completedAt: { $ne: null } })
    .select('userId externalId score domainBreakdown responses mode completedAt')
    .lean();

  // Study breaks are 3-5 random questions scored 0-100% on their own; they are
  // not cases and would pile up at both ends of the distribution. Attempts with
  // no answered question are abandoned, not scored.
  const attempts = raw.filter((a) => a.mode !== 'break' &&
    (!(a.responses || []).length || a.responses.some((r) => r.selectedOptionId)));

  if (!attempts.length) return null;

  // Each member's first attempt at each case. Retakes follow the rationales,
  // so item difficulty and discrimination read from first attempts only.
  const firstSeen = {};
  attempts.slice()
    .sort((x, y) => new Date(x.completedAt) - new Date(y.completedAt))
    .forEach((a) => {
      const k = String(a.userId) + '|' + (a.externalId || '');
      if (!firstSeen[k]) firstSeen[k] = a;
    });
  const firstAttempts = Object.values(firstSeen);

  const scores = attempts.map((a) => a.score).filter((s) => s != null);
  const mean = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
  const sorted = scores.slice().sort((a, b) => a - b);
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
  const passThreshold = 70;
  const passing = scores.filter((s) => s >= passThreshold).length;

  const firstScores = firstAttempts.map((a) => a.score).filter((s) => s != null);
  const firstMean = firstScores.length ? firstScores.reduce((a, b) => a + b, 0) / firstScores.length : null;
  const firstPassing = firstScores.filter((s) => s >= passThreshold).length;

  const byCase = {};
  attempts.forEach((a) => {
    const id = a.externalId || 'unknown';
    if (!byCase[id]) byCase[id] = { attempts: 0, scores: [] };
    byCase[id].attempts++;
    if (a.score != null) byCase[id].scores.push(a.score);
  });

  // Pooled per domain: questions right / questions answered.
  const domainAll = {};
  attempts.forEach((a) => {
    if (!a.domainBreakdown) return;
    for (const [dom, v] of Object.entries(a.domainBreakdown)) {
      const t = domainTally(v);
      if (!t) continue;
      if (!domainAll[dom]) domainAll[dom] = { ok: 0, total: 0, attempts: 0 };
      domainAll[dom].ok += t.ok;
      domainAll[dom].total += t.total;
      domainAll[dom].attempts++;
    }
  });

  const questionStats = {};
  const attemptQMap = {};
  const questionOptionMap = {};
  firstAttempts.forEach((a) => {
    (a.responses || []).forEach((r) => {
      const qid = itemKey(a, r);
      if (!questionStats[qid]) questionStats[qid] = { correct: 0, total: 0, weights: [] };
      questionStats[qid].total++;
      if (r.correct) questionStats[qid].correct++;
      if (r.weight != null) questionStats[qid].weights.push(r.weight);

      if (a.score != null) {
        if (!attemptQMap[qid]) attemptQMap[qid] = [];
        attemptQMap[qid].push({ correct: r.correct ? 1 : 0, score: a.score });
      }

      if (!questionOptionMap[qid]) questionOptionMap[qid] = {};
      const opt = r.selectedOptionId || 'none';
      questionOptionMap[qid][opt] = (questionOptionMap[qid][opt] || 0) + 1;
    });
  });

  const discrimination = [];
  for (const [qid, pairs] of Object.entries(attemptQMap)) {
    if (pairs.length < MIN_FLAG_N) continue;
    const n = pairs.length;
    const sx = pairs.reduce((s, p) => s + p.correct, 0);
    const sy = pairs.reduce((s, p) => s + p.score, 0);
    const sxx = pairs.reduce((s, p) => s + p.correct * p.correct, 0);
    const syy = pairs.reduce((s, p) => s + p.score * p.score, 0);
    const sxy = pairs.reduce((s, p) => s + p.correct * p.score, 0);
    const denom = Math.sqrt((n * sxx - sx * sx) * (n * syy - sy * sy));
    const rpb = denom > 0 ? (n * sxy - sx * sy) / denom : 0;
    const pValue = sx / n;
    discrimination.push({ qid, rpb: round(rpb, 3), pValue: round(pValue, 2), n });
  }
  discrimination.sort((a, b) => a.rpb - b.rpb);

  const distractorAnalysis = [];
  for (const [qid, opts] of Object.entries(questionOptionMap)) {
    const total = Object.values(opts).reduce((a, b) => a + b, 0);
    if (total < MIN_FLAG_N) continue;
    const st = questionStats[qid];
    const wrong = total - (st ? st.correct : 0);
    // An option nobody chose only says something once enough people missed the item.
    if (wrong < MIN_WRONG_FOR_DEAD) continue;
    const expectedOpts = ['a', 'b', 'c', 'd'];
    const deadOptions = expectedOpts.filter((o) => !opts[o] || opts[o] === 0);
    distractorAnalysis.push({ qid, n: total, wrong, optionFreq: opts, deadDistractors: deadOptions.length, deadOptions });
  }

  // Alpha per case: attempts on one case share its items. Mixing every case
  // into one matrix and scoring unseen questions as wrong measures which case
  // someone took, not how consistently a case's items measure.
  let cronbachAlpha = null, alphaItemCount = 0, alphaAttemptCount = 0, alphaCaseCount = 0;
  {
    const perCase = {};
    firstAttempts.forEach((a) => {
      const rs = a.responses || [];
      if (rs.length < 5) return;
      const id = a.externalId || 'unknown';
      if (!perCase[id]) perCase[id] = [];
      perCase[id].push(rs);
    });
    let wSum = 0, wN = 0, itemSum = 0;
    for (const list of Object.values(perCase)) {
      if (list.length < MIN_ALPHA_ATTEMPTS) continue;
      const qids = [...new Set(list.flatMap((rs) => rs.map((r) => r.questionId)))];
      const rows = list.map((rs) => {
        const byQ = {};
        rs.forEach((r) => { byQ[r.questionId] = r.correct ? 1 : 0; });
        return qids.map((q) => byQ[q] || 0);
      });
      const alpha = kr20(rows, qids.length);
      if (alpha == null) continue;
      wSum += alpha * rows.length; wN += rows.length; itemSum += qids.length;
      alphaCaseCount++;
    }
    if (wN) {
      cronbachAlpha = round(wSum / wN, 3);
      alphaAttemptCount = wN;
      alphaItemCount = Math.round(itemSum / alphaCaseCount);
    }
  }

  let distribution = null;
  if (scores.length >= 5) {
    const n = scores.length;
    const sd = Math.sqrt(scores.reduce((s, x) => s + (x - mean) * (x - mean), 0) / n);
    const skew = sd > 0 ? scores.reduce((s, x) => s + Math.pow((x - mean) / sd, 3), 0) / n : 0;
    const bins = [];
    for (let lo = 0; lo < 100; lo += 10) {
      const hi = lo + 10;
      const count = scores.filter((s) => s >= lo && (hi === 100 ? s <= hi : s < hi)).length;
      bins.push({ label: lo + '-' + hi + '%', count });
    }
    distribution = { n, mean: round(mean, 1), sd: round(sd, 1), skew: round(skew, 2), bins };
  }

  return {
    totalAttempts: attempts.length,
    uniqueCases: Object.keys(byCase).length,
    scores: { mean: round(mean, 1), median: round(median, 1), min: sorted[0], max: sorted[sorted.length - 1] },
    passRate: scores.length ? round((passing / scores.length) * 100, 1) : null,
    passingCount: passing,
    passThreshold,
    firstAttempt: {
      count: firstAttempts.length,
      mean: firstMean != null ? round(firstMean, 1) : null,
      passRate: firstScores.length ? round((firstPassing / firstScores.length) * 100, 1) : null,
      passingCount: firstPassing,
    },
    excludedBreaks: raw.filter((a) => a.mode === 'break').length,
    excludedAbandoned: raw.length - raw.filter((a) => a.mode === 'break').length - attempts.length,
    byCase,
    domainAll,
    questionStats,
    discrimination,
    distractorAnalysis,
    cronbachAlpha,
    alphaItemCount,
    alphaAttemptCount,
    alphaCaseCount,
    minItemN: MIN_ITEM_N,
    minFlagN: MIN_FLAG_N,
    distribution,
  };
}

async function computeIrr(examId) {
  const result = { reviewerAgreement: null, userResponseConsistency: null, interUserAgreement: null };

  let readReviewSheet;
  try { readReviewSheet = require('../tools/cases/reviewRoundTrip').readReviewSheet; } catch (_) {}

  if (readReviewSheet) {
    const batches = await ReviewBatch.find({ reviewCsv: { $ne: null } }).select('name reviewCsv').lean();
    if (batches.length >= 2) {
      const reviewerDecisions = [];
      batches.forEach((b) => {
        try {
          const decisions = readReviewSheet(b.reviewCsv);
          const entries = {};
          for (const [key, d] of Object.entries(decisions)) {
            entries[key] = d.rejected ? 0 : 1;
          }
          if (Object.keys(entries).length) reviewerDecisions.push({ name: b.name, entries });
        } catch (_) {}
      });

      if (reviewerDecisions.length >= 2) {
        const pairResults = [];
        for (let i = 0; i < reviewerDecisions.length; i++) {
          for (let j = i + 1; j < reviewerDecisions.length; j++) {
            const a = reviewerDecisions[i], b = reviewerDecisions[j];
            const commonKeys = Object.keys(a.entries).filter((k) => k in b.entries);
            if (commonKeys.length >= 5) {
              const va = commonKeys.map((k) => a.entries[k]);
              const vb = commonKeys.map((k) => b.entries[k]);
              pairResults.push({
                raterA: a.name, raterB: b.name, n: commonKeys.length,
                kappa: round(cohensKappa(va, vb), 3),
                pctAgree: round(pctAgreement(va, vb) * 100, 1),
              });
            }
          }
        }
        if (pairResults.length) result.reviewerAgreement = pairResults;
      }
    }
  }

  const attempts = await Attempt.find({ examId, completedAt: { $ne: null } })
    .select('userId externalId responses')
    .lean();

  const userQMap = {};
  attempts.forEach((a) => {
    (a.responses || []).forEach((r) => {
      const key = String(a.userId) + '|' + (a.externalId || '') + '|' + (r.questionId || '');
      if (!userQMap[key]) userQMap[key] = [];
      userQMap[key].push(r.selectedOptionId);
    });
  });

  const retestPairs = Object.values(userQMap).filter((arr) => arr.length >= 2);
  if (retestPairs.length >= 10) {
    let consistent = 0;
    retestPairs.forEach((arr) => { if (arr[0] === arr[arr.length - 1]) consistent++; });
    result.userResponseConsistency = {
      pairs: retestPairs.length,
      consistent,
      rate: round(consistent / retestPairs.length * 100, 1),
    };
  }

  const questionResponses = {};
  attempts.forEach((a) => {
    (a.responses || []).forEach((r) => {
      const qKey = (a.externalId || '') + '|' + (r.questionId || '');
      if (!questionResponses[qKey]) questionResponses[qKey] = [];
      questionResponses[qKey].push(r.selectedOptionId);
    });
  });

  const interUser = [];
  for (const [qKey, resps] of Object.entries(questionResponses)) {
    if (resps.length < 5) continue;
    const freq = {};
    resps.forEach((r) => { freq[r] = (freq[r] || 0) + 1; });
    const modal = Math.max(...Object.values(freq));
    interUser.push({ qKey, n: resps.length, modalPct: modal / resps.length });
  }
  if (interUser.length >= 10) {
    const avgModal = interUser.reduce((s, i) => s + i.modalPct, 0) / interUser.length;
    result.interUserAgreement = {
      items: interUser.length,
      avgModalPct: round(avgModal * 100, 1),
      highAgreement: interUser.filter((i) => i.modalPct >= 0.8).length,
      lowAgreement: interUser.filter((i) => i.modalPct < 0.5).length,
    };
  }

  return result;
}

module.exports = {
  DOMAIN_LABELS,
  domainTally,
  kr20,
  cohensKappa,
  pctAgreement,
  computePassRates,
  computeIrr,
};
