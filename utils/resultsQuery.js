const { normalizeQuestions } = require("./normalizeQuestions");
const { gradeAttempt } = require("./attemptScoring");

function toNumberOrNull(val) {
  if (val === undefined || val === null || val === "") return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function parseBoundaryDate(val, isEnd) {
  if (typeof val !== "string" || !val.trim()) return null;
  const trimmed = val.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const suffix = isEnd ? "T23:59:59.999Z" : "T00:00:00.000Z";
    const parsed = new Date(`${trimmed}${suffix}`);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Normalizes both newly structured StudentResponse records and legacy records
 * so the admin dashboard can display consistent metrics and question breakdowns.
 */
function normalizeAttemptRecord(rawDoc, examByNameMap = new Map(), options = {}) {
  const doc =
    rawDoc && typeof rawDoc.toObject === "function" ? rawDoc.toObject() : { ...rawDoc };
  const includeBreakdown = options.includeBreakdown !== false;

  const attemptDate =
    doc.attemptDate || doc.timestamp || doc.startedAt || doc.createdAt || doc.submittedAt || null;
  const timestamp = doc.timestamp || doc.submittedAt || doc.createdAt || attemptDate;
  const startedAt = doc.startedAt || doc.createdAt || attemptDate;
  const submittedAt = doc.submittedAt || doc.timestamp || doc.createdAt || attemptDate;

  const examIdKey = doc.examId ? `id:${String(doc.examId)}` : "";
  const examKey = String(doc.examName || "").trim().toLowerCase();
  const matchedExam = (examIdKey && examByNameMap.get(examIdKey)) || examByNameMap.get(examKey);
  const resolvedExamName = doc.examName || matchedExam?.name || "Unknown Test";

  const hasStoredSummary =
    typeof doc.totalQuestions === "number" &&
    doc.totalQuestions > 0 &&
    typeof doc.marksScored === "number";
  const hasStoredBreakdown =
    Array.isArray(doc.questionBreakdown) && doc.questionBreakdown.length > 0;

  if (hasStoredSummary && (!includeBreakdown || hasStoredBreakdown)) {
    return {
      _id: String(doc._id || ""),
      name: doc.name || "Unknown",
      candidateId: doc.candidateId || "",
      email: doc.email || "",
      branch: doc.branch || "",
      year: doc.year ?? null,
      examName: resolvedExamName,
      attemptDate,
      timestamp,
      startedAt,
      submittedAt,
      totalTimeSeconds: Math.max(0, Number(doc.totalTimeSeconds) || 0),
      totalQuestions: doc.totalQuestions,
      attemptedCount: doc.attemptedCount ?? 0,
      correctCount: doc.correctCount ?? 0,
      wrongCount: doc.wrongCount ?? 0,
      skippedCount: doc.skippedCount ?? 0,
      marksScored: doc.marksScored ?? doc.correctCount ?? 0,
      totalMarks: doc.totalMarks ?? doc.totalQuestions,
      percentage: doc.percentage ?? doc.score ?? 0,
      cheatCount: doc.cheatCount ?? 0,
      submissionReason: doc.submissionReason || "Manual submission",
      proctorSummary: doc.proctorSummary || null,
      questionBreakdown: hasStoredBreakdown ? doc.questionBreakdown : [],
    };
  }

  // Reconstruct breakdown for legacy StudentResponse documents if the Exam exists
  if (matchedExam) {
    const questions = normalizeQuestions(matchedExam.json);
    if (questions.length > 0) {
      const graded = gradeAttempt({
        questions,
        answers: Array.isArray(doc.answers) ? doc.answers : [],
      });
      return {
        _id: String(doc._id || ""),
        name: doc.name || "Unknown",
        candidateId: doc.candidateId || "",
        email: doc.email || "",
        branch: doc.branch || "",
        year: doc.year ?? null,
        examName: resolvedExamName,
        attemptDate,
        timestamp,
        startedAt,
        submittedAt,
        totalTimeSeconds: Math.max(0, Number(doc.totalTimeSeconds) || 0),
        totalQuestions: graded.totalQuestions,
        attemptedCount: graded.attemptedCount,
        correctCount: graded.correctCount,
        wrongCount: graded.wrongCount,
        skippedCount: graded.skippedCount,
        marksScored: graded.marksScored,
        totalMarks: graded.totalMarks,
        percentage: typeof doc.score === "number" ? doc.score : graded.percentage,
        cheatCount: doc.cheatCount ?? 0,
        submissionReason: doc.submissionReason || "Manual submission",
        proctorSummary: doc.proctorSummary || null,
        questionBreakdown: includeBreakdown ? graded.questionBreakdown : [],
      };
    }
  }

  // Fallback if exam was deleted and no stored breakdown exists
  const fallbackTotal = Array.isArray(doc.answers) ? doc.answers.length : 0;
  const fallbackAttempted = Array.isArray(doc.answers)
    ? doc.answers.filter((a) => Array.isArray(a) && a.length > 0).length
    : 0;

  return {
    _id: String(doc._id || ""),
    name: doc.name || "Unknown",
    candidateId: doc.candidateId || "",
    email: doc.email || "",
    branch: doc.branch || "",
    year: doc.year ?? null,
    examName: doc.examName || "Unknown Test",
    attemptDate,
    timestamp,
    startedAt,
    submittedAt,
    totalTimeSeconds: Math.max(0, Number(doc.totalTimeSeconds) || 0),
    totalQuestions: doc.totalQuestions || fallbackTotal,
    attemptedCount: doc.attemptedCount || fallbackAttempted,
    correctCount: doc.correctCount || 0,
    wrongCount: doc.wrongCount || 0,
    skippedCount:
      doc.skippedCount ?? Math.max(0, (doc.totalQuestions || fallbackTotal) - fallbackAttempted),
    marksScored: doc.marksScored ?? doc.score ?? 0,
    totalMarks: doc.totalMarks ?? (doc.totalQuestions || fallbackTotal || 100),
    percentage: doc.percentage ?? doc.score ?? 0,
    cheatCount: doc.cheatCount ?? 0,
    submissionReason: doc.submissionReason || "Manual submission",
    proctorSummary: doc.proctorSummary || null,
    questionBreakdown: [],
  };
}

function summarizeAttempts(attempts) {
  const totalAttempts = attempts.length;
  if (totalAttempts === 0) {
    return {
      totalAttempts: 0,
      averageMarks: 0,
      highestMarks: 0,
      averageTimeSeconds: 0,
    };
  }

  let marksSum = 0;
  let highestMarks = -Infinity;
  let timeSum = 0;

  for (const a of attempts) {
    const marks = Number(a.marksScored) || 0;
    const time = Number(a.totalTimeSeconds) || 0;
    marksSum += marks;
    if (marks > highestMarks) highestMarks = marks;
    timeSum += time;
  }

  return {
    totalAttempts,
    averageMarks: Math.round((marksSum / totalAttempts) * 100) / 100,
    highestMarks: highestMarks === -Infinity ? 0 : highestMarks,
    averageTimeSeconds: Math.round(timeSum / totalAttempts),
  };
}

function stripBreakdownForList(attempt) {
  const { questionBreakdown, ...rest } = attempt;
  return rest;
}

/**
 * Filters, summarizes, sorts, and paginates normalized attempts.
 */
function queryAttempts(normalizedAttempts, query = {}) {
  const search = typeof query.search === "string" ? query.search.trim().toLowerCase() : "";
  const testFilter = typeof query.test === "string" ? query.test.trim().toLowerCase() : "";
  const dateFrom = parseBoundaryDate(query.dateFrom, false);
  const dateTo = parseBoundaryDate(query.dateTo, true);
  const minMarks = toNumberOrNull(query.minMarks);
  const maxMarks = toNumberOrNull(query.maxMarks);
  const minTime = toNumberOrNull(query.minTime);
  const maxTime = toNumberOrNull(query.maxTime);

  const filtered = normalizedAttempts.filter((item) => {
    if (search) {
      const haystacks = [item.name, item.email, item.candidateId, item._id]
        .filter(Boolean)
        .map((v) => String(v).toLowerCase());
      if (!haystacks.some((h) => h.includes(search))) {
        return false;
      }
    }

    if (testFilter && String(item.examName || "").trim().toLowerCase() !== testFilter) {
      return false;
    }

    if (dateFrom || dateTo) {
      const itemDate = item.attemptDate ? new Date(item.attemptDate) : null;
      if (!itemDate || Number.isNaN(itemDate.getTime())) return false;
      if (dateFrom && itemDate < dateFrom) return false;
      if (dateTo && itemDate > dateTo) return false;
    }

    if (minMarks !== null && (Number(item.marksScored) || 0) < minMarks) return false;
    if (maxMarks !== null && (Number(item.marksScored) || 0) > maxMarks) return false;
    if (minTime !== null && (Number(item.totalTimeSeconds) || 0) < minTime) return false;
    if (maxTime !== null && (Number(item.totalTimeSeconds) || 0) > maxTime) return false;

    return true;
  });

  const summary = summarizeAttempts(filtered);

  const sortByRaw = typeof query.sortBy === "string" ? query.sortBy.trim() : "date";
  const sortOrder = query.sortOrder === "asc" ? 1 : -1;

  filtered.sort((a, b) => {
    let valA;
    let valB;

    if (sortByRaw === "marks" || sortByRaw === "marksScored") {
      valA = Number(a.marksScored) || 0;
      valB = Number(b.marksScored) || 0;
    } else if (sortByRaw === "time" || sortByRaw === "totalTimeSeconds") {
      valA = Number(a.totalTimeSeconds) || 0;
      valB = Number(b.totalTimeSeconds) || 0;
    } else {
      valA = a.submittedAt ? new Date(a.submittedAt).getTime() : 0;
      valB = b.submittedAt ? new Date(b.submittedAt).getTime() : 0;
    }

    if (valA === valB) {
      const timeA = a.submittedAt ? new Date(a.submittedAt).getTime() : 0;
      const timeB = b.submittedAt ? new Date(b.submittedAt).getTime() : 0;
      return timeB - timeA;
    }
    return (valA - valB) * sortOrder;
  });

  const rawLimit = parseInt(query.limit, 10);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : 10;
  const totalCount = filtered.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / limit));
  const rawPage = parseInt(query.page, 10);
  const page = Number.isFinite(rawPage) && rawPage > 0 ? Math.min(rawPage, totalPages) : 1;

  const start = (page - 1) * limit;
  const pageItems = filtered.slice(start, start + limit).map(stripBreakdownForList);

  return {
    summary,
    pagination: {
      page,
      limit,
      totalCount,
      totalPages,
    },
    attempts: pageItems,
  };
}

module.exports = {
  normalizeAttemptRecord,
  summarizeAttempts,
  queryAttempts,
};
