const express = require('express');
const requireAdmin = require('../middleware/adminOrAdminUser');
const ContentItem = require('../models/ContentItem');
const Exam = require('../models/Exam');
const User = require('../models/User');
const Attempt = require('../models/Attempt');
const ActivityEvent = require('../models/ActivityEvent');
const StudyActivity = require('../models/StudyActivity');
const ReviewBatch = require('../models/ReviewBatch');
const { logActivity, EVENT_CONFIG, eventConfig, effectiveDefaults, buildAlertEmail, invalidateAlertPrefs } = require('../utils/activity');
const { sendMail, sendSms } = require('../utils/mailer');
const { BATCH_NAME_RX, reviewSheetSummary } = require('../tools/cases/reviewRoundTrip');
const { applyStoredBatch } = require('../tools/cases/batchApply');
const { renderCasesHtml } = require('../utils/caseExport');
const { computePassRates, computeIrr, DOMAIN_LABELS } = require('../lib/psychometrics');
const { appleSandboxUserIds } = require('../utils/appleSandbox');

const router = express.Router();
router.use(requireAdmin);

// ── Helpers ──────────────────────────────────────────────────────────

// The :externalId param on the single-case routes also accepts the Mongo _id.
// externalId is only unique per exam (ncmhce and ncmhce-2027 both mint D-ids),
// so the review page sends _id to be sure it acts on the case it showed.
function caseFilter(key) {
  return /^[0-9a-f]{24}$/i.test(key) ? { _id: key } : { externalId: key };
}

// The exam every manually-authored case belongs to. Created lazily so a fresh
// database (or a wiped dev copy) doesn't 500 on the first manual add.
async function getNcmhceExam() {
  let exam = await Exam.findOne({ key: 'ncmhce' });
  if (!exam) {
    exam = await Exam.create({
      key: 'ncmhce', name: 'NCMHCE', profession: 'counseling', board: 'NBCC',
      formatsSupported: ['case_sim'], status: 'live',
    });
  }
  return exam;
}

// Manual cases get their OWN id namespace: ncmhce-M###.
// The cron job mints ncmhce-D#, the AI generator mints ncmhce-G###. Keeping the
// hand-added cases on an M-series means the manual path can never collide with
// either automated minter — the coordination fix for the known D/G-id overlap.
async function nextManualExternalId() {
  const docs = await ContentItem.find({ externalId: /^ncmhce-M/ }).select('externalId').lean();
  let max = 0;
  docs.forEach((d) => {
    const m = /ncmhce-M(\d+)/.exec(d.externalId || '');
    if (m) max = Math.max(max, parseInt(m[1], 10));
  });
  return 'ncmhce-M' + String(max + 1).padStart(3, '0');
}

// Minimal skeleton so the "Add" form starts from a valid shape, not a blank box.
function blankCaseSim(id) {
  return {
    id,
    title: '',
    category: '',
    difficulty: 'medium',
    primaryDiagnosis: { name: '', code: '' },
    differentialOptions: [{ id: 'opt1', name: '', isCorrect: true }],
    narrative: { intake: '', session1: '', session2: '' },
    diagnosticRationale: '',
    references: [{ id: 'R1', source: '', detail: '' }],
    questions: [
      {
        id: 'q1', domain: 'treatment', question: '',
        options: [
          { id: 'a', text: '', isCorrect: true, weight: 3 },
          { id: 'b', text: '', isCorrect: false, weight: 0 },
          { id: 'c', text: '', isCorrect: false, weight: -1 },
          { id: 'd', text: '', isCorrect: false, weight: -2 },
        ],
        rationale: '',
      },
    ],
  };
}

// ── Review queue (existing behaviour, unchanged) ─────────────────────

// GET /api/admin/content?status=sme_review — list cases by status (default review)
router.get('/content', async (req, res) => {
  try {
    const status = req.query.status || 'sme_review';
    const items = await ContentItem.find({ status })
      .select('externalId title category difficulty status needsWork')
      .sort({ category: 1, externalId: 1 });
    return res.json({ count: items.length, items });
  } catch (err) {
    console.error('admin list error', err);
    return res.status(500).json({ error: 'Could not load cases' });
  }
});

// GET /api/admin/content-print?status=sme_review|published — printable hard
// copy of every case in that list (same filter as GET /content), for SME review.
router.get('/content-print', async (req, res) => {
  try {
    const status = ['sme_review', 'published', 'draft'].includes(req.query.status) ? req.query.status : 'sme_review';
    const docs = await ContentItem.find({ status })
      .select('externalId title category difficulty status reviewNote references caseSim')
      .sort({ category: 1, externalId: 1 })
      .lean();
    res.type('html').send(renderCasesHtml(docs, { status }));
  } catch (err) {
    console.error('admin content-print error', err);
    res.status(500).json({ error: 'Could not build the printable copy' });
  }
});

// GET /api/admin/content/all — every case, any status, with optional filters.
// Powers the manage/edit table. Query: ?status=&category=&format=&q=
router.get('/content/all', async (req, res) => {
  try {
    const { status, category, format, q } = req.query;
    const filter = {};
    if (status) filter.status = status;
    if (category) filter.category = category;
    if (format) filter.format = format;
    if (q) {
      const rx = new RegExp(String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ title: rx }, { externalId: rx }, { category: rx }];
    }
    const items = await ContentItem.find(filter)
      .select('externalId title category difficulty status format needsWork reviewNote updatedAt')
      .sort({ updatedAt: -1 })
      .limit(1000)
      .lean();
    return res.json({ count: items.length, items });
  } catch (err) {
    console.error('admin list-all error', err);
    return res.status(500).json({ error: 'Could not load cases' });
  }
});

// GET /api/admin/content/:externalId — one full case, any status (for review/edit)
router.get('/content/:externalId', async (req, res) => {
  try {
    const item = await ContentItem.findOne(caseFilter(req.params.externalId));
    if (!item) return res.status(404).json({ error: 'Case not found' });
    return res.json({ item });
  } catch (err) {
    console.error('admin get error', err);
    return res.status(500).json({ error: 'Could not load that case' });
  }
});

// ── Create / edit / delete ───────────────────────────────────────────

// POST /api/admin/content — create a manual case.
// Body: { title, category, difficulty, status?, references?, caseSim? }
// If caseSim is omitted a valid skeleton is used so the record is always well-formed.
router.post('/content', async (req, res) => {
  try {
    const b = req.body || {};
    const exam = await getNcmhceExam();

    // Insert-only with a collision guard, mirroring the generator, so a
    // concurrent add can't clobber an id.
    let externalId = await nextManualExternalId();
    const caseSim = (b.caseSim && typeof b.caseSim === 'object') ? b.caseSim : blankCaseSim(externalId);

    let saved = null;
    for (let attempt = 0; attempt < 5 && !saved; attempt++) {
      if (await ContentItem.exists({ externalId })) { externalId = await nextManualExternalId(); caseSim.id = externalId; continue; }
      caseSim.id = externalId;
      try {
        saved = await ContentItem.create({
          examId: exam._id,
          externalId,
          format: b.format || 'case_sim',
          title: b.title || caseSim.title || '',
          category: b.category || caseSim.category || '',
          difficulty: b.difficulty || caseSim.difficulty || 'medium',
          references: b.references || caseSim.references || [],
          status: ['draft', 'sme_review', 'published'].includes(b.status) ? b.status : 'draft',
          caseSim,
        });
      } catch (e) {
        if (e && e.code === 11000) { externalId = await nextManualExternalId(); caseSim.id = externalId; continue; }
        throw e;
      }
    }
    if (!saved) return res.status(409).json({ error: 'Could not allocate a unique id — try again.' });

    return res.status(201).json({
      externalId: saved.externalId, title: saved.title, category: saved.category,
      difficulty: saved.difficulty, status: saved.status,
    });
  } catch (err) {
    console.error('admin create error', err);
    return res.status(500).json({ error: 'Could not create that case' });
  }
});

// PUT /api/admin/content/:externalId — edit an existing case.
// externalId is immutable (it is the stable key learners/attempts reference).
router.put('/content/:externalId', async (req, res) => {
  try {
    const b = req.body || {};
    const set = {};
    if (typeof b.title === 'string') set.title = b.title;
    if (typeof b.category === 'string') set.category = b.category;
    if (['easy', 'medium', 'hard'].includes(b.difficulty)) set.difficulty = b.difficulty;
    if (['draft', 'sme_review', 'published'].includes(b.status)) set.status = b.status;
    if (Array.isArray(b.references)) set.references = b.references;
    const filter = caseFilter(req.params.externalId);
    if (b.caseSim && typeof b.caseSim === 'object') {
      const cur = filter._id ? await ContentItem.findOne(filter).select('externalId').lean() : { externalId: req.params.externalId };
      if (!cur) return res.status(404).json({ error: 'Case not found' });
      b.caseSim.id = cur.externalId; // keep payload id aligned with the key
      set.caseSim = b.caseSim;
    }

    const item = await ContentItem.findOneAndUpdate(
      filter,
      { $set: set },
      { new: true }
    );
    if (!item) return res.status(404).json({ error: 'Case not found' });
    return res.json({ externalId: item.externalId, status: item.status, title: item.title });
  } catch (err) {
    console.error('admin update error', err);
    return res.status(500).json({ error: 'Could not save that case' });
  }
});

// DELETE /api/admin/content/:externalId — remove a case.
router.delete('/content/:externalId', async (req, res) => {
  try {
    const item = await ContentItem.findOneAndDelete(caseFilter(req.params.externalId));
    if (!item) return res.status(404).json({ error: 'Case not found' });
    return res.json({ externalId: item.externalId, deleted: true });
  } catch (err) {
    console.error('admin delete error', err);
    return res.status(500).json({ error: 'Could not delete that case' });
  }
});

// ── Publish workflow (existing behaviour, unchanged) ─────────────────

router.post('/content/:externalId/publish', async (req, res) => {
  try {
    const reviewer = (req.body && req.body.reviewer) || 'admin';
    const item = await ContentItem.findOneAndUpdate(
      caseFilter(req.params.externalId),
      { $set: { status: 'published', reviewedBy: { name: reviewer, date: new Date() } } },
      { new: true }
    );
    if (!item) return res.status(404).json({ error: 'Case not found' });
    return res.json({ externalId: item.externalId, status: item.status });
  } catch (err) {
    console.error('admin publish error', err);
    return res.status(500).json({ error: 'Could not publish that case' });
  }
});

router.post('/content/:externalId/unpublish', async (req, res) => {
  try {
    const item = await ContentItem.findOneAndUpdate(
      caseFilter(req.params.externalId),
      { $set: { status: 'sme_review' } },
      { new: true }
    );
    if (!item) return res.status(404).json({ error: 'Case not found' });
    return res.json({ externalId: item.externalId, status: item.status });
  } catch (err) {
    console.error('admin unpublish error', err);
    return res.status(500).json({ error: 'Could not update that case' });
  }
});

router.post('/content/:externalId/note', async (req, res) => {
  try {
    const note = req.body && typeof req.body.note === 'string' ? req.body.note : '';
    const item = await ContentItem.findOneAndUpdate(
      caseFilter(req.params.externalId),
      { $set: { reviewNote: note, needsWork: note.trim().length > 0 } },
      { new: true }
    );
    if (!item) return res.status(404).json({ error: 'Case not found' });
    return res.json({ externalId: item.externalId, reviewNote: item.reviewNote, needsWork: item.needsWork });
  } catch (err) {
    console.error('admin note error', err);
    return res.status(500).json({ error: 'Could not save the note' });
  }
});

// Mark a flagged case as fixed: clears needsWork but keeps the reviewer's note
// on record (prefixed with the date it was resolved). Used by the cases table.
router.post('/content/:externalId/resolve', async (req, res) => {
  try {
    const item = await ContentItem.findOne(caseFilter(req.params.externalId));
    if (!item) return res.status(404).json({ error: 'Case not found' });
    const note = (item.reviewNote || '').trim();
    const stamp = 'Resolved ' + new Date().toISOString().slice(0, 10);
    item.reviewNote = note && !note.startsWith('Resolved ') ? stamp + ' — ' + note : (note || stamp);
    item.needsWork = false;
    await item.save();
    return res.json({ externalId: item.externalId, status: item.status, needsWork: item.needsWork, reviewNote: item.reviewNote });
  } catch (err) {
    console.error('admin resolve error', err);
    return res.status(500).json({ error: 'Could not update that case' });
  }
});

// ── SME review batches ──────────────────────────────────────────────
// Stored by tools/cases/rewrite-questions.js --save NAME (or --push-db).
// The reviewer downloads the HTML document + CSV decision sheet here, fills
// the sheet, and uploads it back; `--from NAME --apply` then applies it.

function batchParam(req, res) {
  const name = String(req.params.name || '');
  if (!BATCH_NAME_RX.test(name)) { res.status(400).json({ error: 'Bad batch name' }); return null; }
  return name;
}

// GET /api/admin/review-batches — every stored batch, oldest first.
router.get('/review-batches', async (_req, res) => {
  try {
    const rows = await ReviewBatch.find({})
      .select('name tool mode model generatedAt caseCount questionCount progress reviewedAt reviewedBy appliedAt reviewCsv updatedAt')
      .sort({ generatedAt: 1 })
      .lean();
    const items = rows.map((b) => {
      let review = null;
      if (b.reviewCsv) { try { review = reviewSheetSummary(b.reviewCsv); } catch (_) { review = { error: 'unreadable' }; } }
      return {
        name: b.name, tool: b.tool, mode: b.mode, model: b.model, generatedAt: b.generatedAt,
        caseCount: b.caseCount, questionCount: b.questionCount,
        progress: b.progress && b.progress.total ? { done: b.progress.done, total: b.progress.total } : null,
        hasReview: !!b.reviewCsv, reviewedAt: b.reviewedAt || null, reviewedBy: b.reviewedBy || null, review,
        appliedAt: b.appliedAt || null, updatedAt: b.updatedAt,
      };
    });
    return res.json({ count: items.length, items });
  } catch (err) {
    console.error('admin review-batches list error', err);
    return res.status(500).json({ error: 'Could not load review batches' });
  }
});

// GET /api/admin/review-batches/:name/html|csv|json|review — one stored file.
//   html   the review document          csv     the blank decision sheet
//   json   the exact proposals          review  the uploaded (filled) sheet
router.get('/review-batches/:name/:part(html|csv|json|review)', async (req, res) => {
  const name = batchParam(req, res);
  if (!name) return undefined;
  try {
    const field = { html: 'html', csv: 'csv', json: 'proposals', review: 'reviewCsv' }[req.params.part];
    const b = await ReviewBatch.findOne({ name }).select(field).lean();
    if (!b) return res.status(404).json({ error: 'Batch not found' });
    if (b[field] == null || b[field] === '') return res.status(404).json({ error: 'That batch has no ' + req.params.part + ' yet' });
    const filename = name + (req.params.part === 'review' ? '.reviewed.csv' : '.' + req.params.part);
    res.set('Content-Disposition', 'attachment; filename="' + filename + '"');
    if (field === 'proposals') return res.json(b.proposals);
    res.type(req.params.part === 'html' ? 'text/html' : 'text/csv');
    return res.send(b[field]);
  } catch (err) {
    console.error('admin review-batch get error', err);
    return res.status(500).json({ error: 'Could not load that batch file' });
  }
});

// POST /api/admin/review-batches/:name/review — upload the filled decision
// sheet. Body is the CSV text (Content-Type text/csv or text/plain). The
// sheet must still carry the decision columns; a partially filled sheet is
// fine (blank = accept as proposed). Re-uploading replaces the earlier one.
router.post('/review-batches/:name/review', express.text({ type: ['text/csv', 'text/plain', 'application/csv'], limit: '10mb' }), async (req, res) => {
  const name = batchParam(req, res);
  if (!name) return undefined;
  try {
    const text = typeof req.body === 'string' ? req.body : '';
    if (!text.trim()) return res.status(400).json({ error: 'Empty sheet — send the CSV text as the request body (Content-Type: text/csv)' });
    let summary;
    try { summary = reviewSheetSummary(text); }
    catch (e) { return res.status(400).json({ error: 'Not a review sheet: ' + e.message }); }
    if (!summary.questions) return res.status(400).json({ error: 'The sheet has a header but no rows' });
    const b = await ReviewBatch.findOne({ name }).select('questionCount appliedAt').lean();
    if (!b) return res.status(404).json({ error: 'Batch not found' });
    const reviewedBy = req.query.by || '';
    await ReviewBatch.updateOne({ _id: b._id }, { $set: { reviewCsv: text, reviewedAt: new Date(), reviewedBy: String(reviewedBy).slice(0, 120) } });
    return res.json({ name, review: summary, questionCount: b.questionCount, warning: summary.questions !== b.questionCount ? 'the sheet covers ' + summary.questions + ' question(s) but the batch has ' + b.questionCount : null });
  } catch (err) {
    console.error('admin review-batch upload error', err);
    return res.status(500).json({ error: 'Could not store the review sheet' });
  }
});

// POST /api/admin/review-batches/:name/apply — { dryRun?: bool }
// Applies the batch to the live cases with the same rules as
// `rewrite-questions.js --from NAME --apply --keep-status`: the uploaded sheet
// decides each question (no sheet = every proposal approved), stale or
// gate-failing questions are skipped, and case status is left unchanged.
router.post('/review-batches/:name/apply', async (req, res) => {
  const name = batchParam(req, res);
  if (!name) return undefined;
  try {
    const dryRun = !!(req.body && req.body.dryRun);
    const r = await applyStoredBatch(name, { write: !dryRun, keepStatus: true });
    return res.json(Object.assign({ dryRun }, r));
  } catch (err) {
    console.error('admin review-batch apply error', err);
    return res.status(err.status || 500).json({ error: err.message || 'Could not apply that batch' });
  }
});

// DELETE /api/admin/review-batches/:name — discard a batch (its proposals,
// files and any uploaded sheet). Does not touch cases.
router.delete('/review-batches/:name', async (req, res) => {
  const name = batchParam(req, res);
  if (!name) return undefined;
  try {
    const r = await ReviewBatch.deleteOne({ name });
    if (!r.deletedCount) return res.status(404).json({ error: 'Batch not found' });
    return res.json({ name, deleted: true });
  } catch (err) {
    console.error('admin review-batch delete error', err);
    return res.status(500).json({ error: 'Could not delete that batch' });
  }
});

// ── Analytics ────────────────────────────────────────────────────────

// GET /api/admin/stats — overview dashboard numbers.
// Everything is wrapped defensively: a missing/empty collection returns zeros,
// never a 500, so the panel loads on a fresh database too.
router.get('/stats', async (_req, res) => {
  const out = {
    content: { total: 0, byStatus: {}, byCategory: {}, byDifficulty: {}, byFormat: {}, deep: 0, shallow: 0, manual: 0 },
    users: { total: 0, byTier: {}, guaranteeAccepted: 0, signups30d: 0, signups7d: 0 },
    attempts: { total: 0, avgScore: null, byMode: {}, last30d: 0 },
    generatedAt: new Date().toISOString(),
  };

  // Content
  try {
    const rows = await ContentItem.find({}).select('status category difficulty format externalId caseSim').lean();
    out.content.total = rows.length;
    for (const r of rows) {
      const st = r.status || 'unknown';
      const cat = r.category || (r.caseSim && r.caseSim.category) || 'uncategorized';
      const diff = r.difficulty || 'unspecified';
      const fmt = r.format || 'unknown';
      out.content.byStatus[st] = (out.content.byStatus[st] || 0) + 1;
      out.content.byCategory[cat] = (out.content.byCategory[cat] || 0) + 1;
      out.content.byDifficulty[diff] = (out.content.byDifficulty[diff] || 0) + 1;
      out.content.byFormat[fmt] = (out.content.byFormat[fmt] || 0) + 1;
      const id = r.externalId || '';
      if (/^ncmhce-D/.test(id)) out.content.deep += 1;
      else if (/^ncmhce-M/.test(id)) out.content.manual += 1;
      else out.content.shallow += 1;
    }
  } catch (e) { console.error('stats/content', e.message); }

  // Users
  try {
    const now = Date.now();
    const d30 = new Date(now - 30 * 864e5);
    const d7 = new Date(now - 7 * 864e5);
    const users = await User.find({}).select('subscription guaranteeTermsAcceptedAt createdAt').lean();
    // Apple sandbox test accounts (App Review, TestFlight) count as free.
    const tests = new Set((await appleSandboxUserIds()).map(String));
    out.users.total = users.length;
    out.users.appleSandboxTests = tests.size;
    for (const u of users) {
      const test = tests.has(String(u._id));
      const tier = (!test && u.subscription && u.subscription.tier) || 'free';
      out.users.byTier[tier] = (out.users.byTier[tier] || 0) + 1;
      if (u.guaranteeTermsAcceptedAt && !test) out.users.guaranteeAccepted += 1;
      if (u.createdAt && u.createdAt >= d30) out.users.signups30d += 1;
      if (u.createdAt && u.createdAt >= d7) out.users.signups7d += 1;
    }
  } catch (e) { console.error('stats/users', e.message); }

  // Attempts
  try {
    const now = Date.now();
    const d30 = new Date(now - 30 * 864e5);
    const attempts = await Attempt.find({}).select('score mode createdAt').lean();
    out.attempts.total = attempts.length;
    let scoreSum = 0, scoreN = 0;
    for (const a of attempts) {
      const mode = a.mode || 'unknown';
      out.attempts.byMode[mode] = (out.attempts.byMode[mode] || 0) + 1;
      if (typeof a.score === 'number') { scoreSum += a.score; scoreN += 1; }
      if (a.createdAt && a.createdAt >= d30) out.attempts.last30d += 1;
    }
    out.attempts.avgScore = scoreN ? Math.round((scoreSum / scoreN) * 10) / 10 : null;
  } catch (e) { console.error('stats/attempts', e.message); }

  return res.json(out);
});

// ── Live psychometrics ───────────────────────────────────────────────

let _analyticsCache = { data: null, ts: 0 };
const ANALYTICS_TTL = 5 * 60 * 1000; // 5 min cache

router.get('/analytics', async (_req, res) => {
  try {
    const now = Date.now();
    if (_analyticsCache.data && now - _analyticsCache.ts < ANALYTICS_TTL) {
      return res.json(_analyticsCache.data);
    }

    const exam = await Exam.findOne({ key: 'ncmhce' });
    if (!exam) return res.json({ error: null, passRates: null, irr: null, generatedAt: new Date().toISOString(), message: 'No exam configured yet.' });

    const [passRates, irr] = await Promise.all([
      computePassRates(exam._id),
      computeIrr(exam._id),
    ]);

    const domainPerf = {};
    if (passRates && passRates.domainAll) {
      for (const [dom, t] of Object.entries(passRates.domainAll)) {
        const mean = t.total ? Math.round((t.ok / t.total) * 1000) / 10 : null;
        domainPerf[dom] = { label: DOMAIN_LABELS[dom] || dom, mean, n: t.total, attempts: t.attempts };
      }
    }

    const casePerf = [];
    if (passRates && passRates.byCase) {
      for (const [id, d] of Object.entries(passRates.byCase)) {
        const avg = d.scores.length ? d.scores.reduce((a, b) => a + b, 0) / d.scores.length : null;
        if (avg != null && d.attempts >= 2) {
          casePerf.push({ id, attempts: d.attempts, avgScore: Math.round(avg * 10) / 10 });
        }
      }
      casePerf.sort((a, b) => a.avgScore - b.avgScore);
    }

    const minItemN = passRates ? passRates.minItemN : 10;
    const minFlagN = passRates ? passRates.minFlagN : 20;
    const itemSummary = { minItemN, minFlagN, total: 0, veryHard: 0, hard: 0, moderate: 0, easy: 0, veryEasy: 0, negativeDisc: 0, poorDisc: 0, deadDistractors: 0 };
    if (passRates && passRates.questionStats) {
      const items = Object.entries(passRates.questionStats)
        .map(([, d]) => ({ pValue: d.total ? d.correct / d.total : null, total: d.total }))
        .filter((i) => i.total >= minItemN);
      itemSummary.total = items.length;
      items.forEach((i) => {
        if (i.pValue < 0.3) itemSummary.veryHard++;
        else if (i.pValue < 0.5) itemSummary.hard++;
        else if (i.pValue < 0.7) itemSummary.moderate++;
        else if (i.pValue < 0.9) itemSummary.easy++;
        else itemSummary.veryEasy++;
      });
    }
    if (passRates && passRates.discrimination) {
      itemSummary.negativeDisc = passRates.discrimination.filter((d) => d.rpb < 0).length;
      itemSummary.poorDisc = passRates.discrimination.filter((d) => d.rpb >= 0 && d.rpb < 0.15).length;
    }
    if (passRates && passRates.distractorAnalysis) {
      itemSummary.deadDistractors = passRates.distractorAnalysis.filter((d) => d.deadDistractors > 0).length;
    }

    const alphaInterp = (a) => a >= 0.9 ? 'excellent' : a >= 0.8 ? 'good' : a >= 0.7 ? 'acceptable' : a >= 0.6 ? 'questionable' : a >= 0.5 ? 'poor' : 'unacceptable';

    const out = {
      generatedAt: new Date().toISOString(),
      cacheTtlMs: ANALYTICS_TTL,
      overview: passRates ? {
        totalAttempts: passRates.totalAttempts,
        uniqueCases: passRates.uniqueCases,
        scores: passRates.scores,
        passRate: passRates.passRate,
        passingCount: passRates.passingCount,
        passThreshold: passRates.passThreshold,
        firstAttempt: passRates.firstAttempt,
        excludedBreaks: passRates.excludedBreaks,
        excludedAbandoned: passRates.excludedAbandoned,
      } : null,
      cronbachAlpha: passRates && passRates.cronbachAlpha != null ? {
        value: passRates.cronbachAlpha,
        interpretation: alphaInterp(passRates.cronbachAlpha),
        items: passRates.alphaItemCount,
        attempts: passRates.alphaAttemptCount,
        cases: passRates.alphaCaseCount,
      } : null,
      domainPerformance: domainPerf,
      distribution: passRates ? passRates.distribution : null,
      itemSummary,
      hardestCases: casePerf.slice(0, 10),
      easiestCases: casePerf.slice(-10).reverse(),
      flaggedItems: {
        negativeDiscrimination: passRates ? passRates.discrimination.filter((d) => d.rpb < 0).slice(0, 20) : [],
        deadDistractors: passRates ? passRates.distractorAnalysis.filter((d) => d.deadDistractors > 0).slice(0, 20) : [],
      },
      irr: {
        reviewerAgreement: irr.reviewerAgreement,
        testRetest: irr.userResponseConsistency,
        interUser: irr.interUserAgreement,
      },
    };

    _analyticsCache = { data: out, ts: now };
    return res.json(out);
  } catch (err) {
    console.error('admin analytics error', err);
    return res.status(500).json({ error: 'Could not compute analytics' });
  }
});

router.get('/analytics/items', async (req, res) => {
  try {
    const exam = await Exam.findOne({ key: 'ncmhce' });
    if (!exam) return res.json({ items: [] });

    const passRates = await computePassRates(exam._id);
    if (!passRates) return res.json({ items: [], message: 'No attempt data yet.' });

    const sort = req.query.sort || 'pValue';
    const order = req.query.order === 'desc' ? -1 : 1;
    const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);

    const items = Object.entries(passRates.questionStats)
      .map(([qid, d]) => {
        const disc = passRates.discrimination.find((x) => x.qid === qid);
        const dist = passRates.distractorAnalysis.find((x) => x.qid === qid);
        return {
          qid,
          pValue: d.total ? Math.round((d.correct / d.total) * 100) / 100 : null,
          n: d.total,
          avgWeight: d.weights.length ? Math.round((d.weights.reduce((a, b) => a + b, 0) / d.weights.length) * 10) / 10 : null,
          rpb: disc ? disc.rpb : null,
          deadDistractors: dist ? dist.deadDistractors : 0,
          deadOptions: dist ? dist.deadOptions : [],
          optionFreq: dist ? dist.optionFreq : null,
        };
      })
      .filter((i) => i.n >= 3)
      .sort((a, b) => {
        const av = a[sort] != null ? a[sort] : 999;
        const bv = b[sort] != null ? b[sort] : 999;
        return (av - bv) * order;
      })
      .slice(0, limit);

    return res.json({ total: items.length, items, generatedAt: new Date().toISOString() });
  } catch (err) {
    console.error('admin analytics/items error', err);
    return res.status(500).json({ error: 'Could not compute item analytics' });
  }
});

// ── Activity tracking ────────────────────────────────────────────────

// GET /api/admin/activity?type=&severity=&q=&limit= — recent events, newest first
router.get('/activity', async (req, res) => {
  try {
    const { type, severity, q } = req.query;
    const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
    const filter = {};
    if (type) filter.type = type;
    if (severity) filter.severity = severity;
    if (q) {
      const rx = new RegExp(String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ message: rx }, { email: rx }, { type: rx }, { path: rx }];
    }
    const items = await ActivityEvent.find(filter)
      .select('type severity message email path ip notified createdAt')
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
    return res.json({ count: items.length, items });
  } catch (err) {
    console.error('admin activity list error', err);
    return res.status(500).json({ error: 'Could not load activity' });
  }
});

// GET /api/admin/activity/stats — counts for the last 24h / 7d + top types
router.get('/activity/stats', async (_req, res) => {
  const out = {
    last24h: { total: 0, info: 0, warn: 0, error: 0 },
    last7d: { total: 0, info: 0, warn: 0, error: 0 },
    topTypes7d: [],
    generatedAt: new Date().toISOString(),
  };
  try {
    const now = Date.now();
    const d1 = new Date(now - 24 * 3600 * 1000);
    const d7 = new Date(now - 7 * 86400 * 1000);
    const rows = await ActivityEvent.find({ createdAt: { $gte: d7 } })
      .select('type severity createdAt')
      .lean();
    const typeCounts = {};
    for (const r of rows) {
      const sev = ['info', 'warn', 'error'].includes(r.severity) ? r.severity : 'info';
      out.last7d.total += 1;
      out.last7d[sev] += 1;
      if (r.createdAt && r.createdAt >= d1) { out.last24h.total += 1; out.last24h[sev] += 1; }
      typeCounts[r.type] = (typeCounts[r.type] || 0) + 1;
    }
    out.topTypes7d = Object.keys(typeCounts)
      .map((t) => ({ type: t, count: typeCounts[t] }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);
    return res.json(out);
  } catch (err) {
    console.error('admin activity stats error', err);
    return res.json(out); // return zeros rather than 500 so the panel still loads
  }
});

// GET /api/admin/activity/study?days=7 — learner study time: totals, active
// learner count, and the most active learners over the window.
router.get('/activity/study', async (req, res) => {
  try {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 7, 1), 90);
    // Days are learner-local 'YYYY-MM-DD' strings; comparing against the UTC
    // day is at most one day fuzzy at the window edge, which is fine for a
    // dashboard.
    const since = new Date(Date.now() - (days - 1) * 86400 * 1000).toISOString().slice(0, 10);

    const rows = await StudyActivity.aggregate([
      { $match: { day: { $gte: since } } },
      { $group: { _id: '$userId', seconds: { $sum: '$seconds' }, days: { $sum: 1 } } },
      { $sort: { seconds: -1 } },
    ]);

    const totalSeconds = rows.reduce((sum, r) => sum + (r.seconds || 0), 0);
    const top = rows.slice(0, 20);
    const users = await User.find({ _id: { $in: top.map((r) => r._id) } })
      .select('email').lean();
    const emailById = new Map(users.map((u) => [String(u._id), u.email]));

    return res.json({
      days,
      activeLearners: rows.length,
      totalSeconds,
      topLearners: top.map((r) => ({
        email: emailById.get(String(r._id)) || '(deleted account)',
        seconds: r.seconds,
        activeDays: r.days,
      })),
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error('admin study activity error', err);
    return res.status(500).json({ error: 'Could not load study activity' });
  }
});

// GET /api/admin/alert-prefs — every alert event with its emoji/label and the
// channels it currently reaches (saved pref, or today's default when unset).
router.get('/alert-prefs', async (_req, res) => {
  try {
    const admin = await User.findOne({ role: 'admin' }).sort({ createdAt: 1 }).select('adminAlertPrefs').lean();
    const saved = (admin && admin.adminAlertPrefs && typeof admin.adminAlertPrefs === 'object') ? admin.adminAlertPrefs : {};
    const events = Object.keys(EVENT_CONFIG).map((type) => {
      const cfg = eventConfig(type);
      const def = effectiveDefaults(type);
      const p = saved[type] || {};
      return {
        type, label: cfg.label, emoji: cfg.emoji, tone: cfg.tone,
        email: typeof p.email === 'boolean' ? p.email : def.email,
        sms: typeof p.sms === 'boolean' ? p.sms : def.sms,
        defaults: def,
      };
    });
    return res.json({ events, smsConfigured: !!process.env.ADMIN_ALERT_SMS_TO, disabled: process.env.ADMIN_ALERT_DISABLE === '1' });
  } catch (err) {
    console.error('admin alert-prefs load error', err);
    return res.status(500).json({ error: 'Could not load alert settings' });
  }
});

// PUT /api/admin/alert-prefs — body { events: { "<type>": { email, sms } } }
// (or { "<type>": { email, sms } } directly). Saves the whole map onto the
// first admin account; utils/activity.js reads it (cached 60 s) before sending.
router.put('/alert-prefs', async (req, res) => {
  try {
    const body = req.body || {};
    const incoming = (body.events && typeof body.events === 'object' && !Array.isArray(body.events)) ? body.events : body;
    const prefs = {};
    for (const type of Object.keys(incoming)) {
      if (!EVENT_CONFIG[type]) continue;
      const v = incoming[type] || {};
      const entry = {};
      if (typeof v.email === 'boolean') entry.email = v.email;
      if (typeof v.sms === 'boolean') entry.sms = v.sms;
      if (Object.keys(entry).length) prefs[type] = entry;
    }
    const admin = await User.findOne({ role: 'admin' }).sort({ createdAt: 1 }).select('_id');
    if (!admin) return res.status(404).json({ error: 'No admin account found to save settings on' });
    await User.updateOne({ _id: admin._id }, { $set: { adminAlertPrefs: prefs } });
    invalidateAlertPrefs();
    return res.json({ ok: true, saved: Object.keys(prefs).length });
  } catch (err) {
    console.error('admin alert-prefs save error', err);
    return res.status(500).json({ error: 'Could not save alert settings' });
  }
});

// POST /api/admin/activity/test — log a test event and send one email and one
// SMS to the admin, reporting each channel's result separately.
//
// Sends go through sendMail/sendSms directly rather than through the normal
// alert pipeline: the pipeline's 10-minute throttle and the
// ADMIN_ALERT_SMS_EVENTS scope both apply to real events, but a test button
// that silently does nothing because of either is exactly what this exists to
// avoid. The provider's own error (Twilio 30034, 21211, 20003…) is echoed back
// so the reason shows in the admin toast, not just in the server logs.
router.post('/activity/test', async (req, res) => {
  try {
    const saved = await logActivity({
      type: 'admin.test_alert',
      severity: 'warn',
      message: 'Test alert triggered from the admin panel.',
      notify: false,
      req,
    });

    const to = process.env.ADMIN_ALERT_EMAIL || process.env.MAIL_FROM_EMAIL || '';
    const smsTo = process.env.ADMIN_ALERT_SMS_TO || '';
    const twilioReady = !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN &&
      (process.env.TWILIO_FROM || process.env.TWILIO_MESSAGING_SERVICE_SID));
    const problems = [];
    if (!process.env.PRP_RESEND_API_KEY && !process.env.BREVO_API_KEY) problems.push('PRP_RESEND_API_KEY is not set (nor BREVO_API_KEY), so email is only logged, not sent');
    if (!process.env.ADMIN_ALERT_EMAIL) problems.push(`ADMIN_ALERT_EMAIL is not set, so alerts go to MAIL_FROM_EMAIL (${to || 'unset'})`);
    if (process.env.ADMIN_ALERT_DISABLE === '1') problems.push('ADMIN_ALERT_DISABLE=1 silences all real alerts (this test still sends)');
    if (!smsTo) problems.push('ADMIN_ALERT_SMS_TO is not set, so no SMS is attempted');
    else if (!twilioReady && !process.env.BREVO_API_KEY) problems.push('ADMIN_ALERT_SMS_TO is set but no SMS provider is configured: need TWILIO_ACCOUNT_SID + TWILIO_AUTH_TOKEN + TWILIO_FROM (or TWILIO_MESSAGING_SERVICE_SID), or BREVO_API_KEY');
    else if (!twilioReady && process.env.TWILIO_ACCOUNT_SID) problems.push('Twilio is only partly configured (SMS is falling back to Brevo): check TWILIO_AUTH_TOKEN and TWILIO_FROM / TWILIO_MESSAGING_SERVICE_SID');

    const card = buildAlertEmail({
      type: 'admin.test_alert', severity: 'warn',
      message: 'Test alert triggered from the admin panel.',
      path: req.originalUrl,
    });
    const { subject, html, text } = card;

    const email = to ? await sendMail({ to, subject, html, text }) : null;
    const sms = [];
    for (const n of String(smsTo).split(',').map((s) => s.trim()).filter(Boolean)) {
      sms.push({ to: n, ...(await sendSms({ to: n, text: card.sms })) });
    }

    const emailSent = !!(email && email.ok && !email.dev);
    const smsSent = sms.filter((r) => r.ok && !r.dev);
    const smsFailed = sms.filter((r) => !r.ok || r.dev);
    const delivered = emailSent || smsSent.length > 0;
    if (saved && delivered) { try { saved.notified = true; await saved.save(); } catch (e) {} }

    const parts = [];
    if (!to) parts.push('Email: no recipient');
    else if (emailSent) parts.push(`Email: sent to ${to}`);
    else if (email && email.dev) parts.push(`Email: NOT sent to ${to} (no email key, logged only)`);
    else parts.push(`Email: FAILED to ${to}${email && email.status ? ' (HTTP ' + email.status + ')' : ''}`);
    if (!smsTo) parts.push('SMS: not configured');
    for (const r of smsSent) parts.push(`SMS: sent to ${r.to} via ${r.provider}`);
    for (const r of smsFailed) {
      if (r.dev) parts.push(`SMS: NOT sent to ${r.to} (no SMS provider configured, logged only)`);
      else parts.push(`SMS: FAILED to ${r.to} — ${r.provider || 'provider'}${r.code ? ' ' + r.code : ''}${r.status ? ' (HTTP ' + r.status + ')' : ''}: ${r.message || r.error || 'rejected'}`);
    }

    return res.json({
      ok: true,
      delivered,
      to: to || null,
      sms: smsTo || null,
      email,
      smsResults: sms,
      problems,
      message: parts.join('. ') + (problems.length ? '. Config: ' + problems.join('; ') : ''),
    });
  } catch (err) {
    console.error('admin activity test error', err);
    return res.status(500).json({ error: 'Could not send test alert' });
  }
});

module.exports = router;
