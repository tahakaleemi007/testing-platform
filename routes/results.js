const express = require("express");
const Exam = require("../models/Test");
const StudentResponse = require("../models/StudentResponse");
const AttemptSession = require("../models/AttemptSession");
const CheatEvent = require("../models/CheatEvent");
const { requireAdmin } = require("./auth");
const { normalizeAttemptRecord, queryAttempts } = require("../utils/resultsQuery");

const router = express.Router();

// Every results endpoint is restricted to authenticated admins
router.use(requireAdmin);

async function buildExamMap(adminUsername) {
  const exams = await Exam.find({ username: adminUsername });
  const map = new Map();
  const names = new Set();

  for (const exam of Array.isArray(exams) ? exams : []) {
    if (!exam) continue;
    if (exam._id) {
      map.set(`id:${String(exam._id)}`, exam);
    }
    if (exam.name) {
      map.set(exam.name.trim().toLowerCase(), exam);
      names.add(exam.name);
    }
  }
  return { examMap: map, testNames: names };
}

// List filtered, sorted, paginated test attempts + summary metrics
router.get("/", async (req, res) => {
  try {
    const { examMap, testNames } = await buildExamMap(req.admin.username);
    const dbFilter = {};
    if (typeof req.query.test === "string" && req.query.test.trim()) {
      const escaped = req.query.test.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      dbFilter.examName = { $regex: new RegExp(`^${escaped}$`, "i") };
    }

    // Project out bulky questionBreakdown arrays on list requests while keeping answers for any legacy record
    const responses = await StudentResponse.find(dbFilter, "-questionBreakdown");
    const list = Array.isArray(responses) ? responses : [];

    // Populate dropdown list with all existing test names from StudentResponse if test filter was applied
    if (dbFilter.examName && list.length === 0) {
      const allExams = Array.from(testNames);
      allExams.forEach((n) => testNames.add(n));
    }

    const normalized = list.map((doc) => {
      const record = normalizeAttemptRecord(doc, examMap, { includeBreakdown: false });
      if (record.examName) testNames.add(record.examName);
      return record;
    });

    const result = queryAttempts(normalized, req.query);
    return res.json({
      ...result,
      tests: Array.from(testNames).sort((a, b) => a.localeCompare(b)),
    });
  } catch (err) {
    console.error("Results list error:", err.message);
    return res.status(500).json({ error: "Failed to fetch test results." });
  }
});

// Delete all previous test attempt records (responses, active/past sessions, cheat events)
router.delete("/", async (req, res) => {
  try {
    const [respResult, sessionResult, cheatResult] = await Promise.all([
      StudentResponse.deleteMany({}),
      AttemptSession.deleteMany({}),
      CheatEvent.deleteMany({}),
    ]);

    return res.json({
      success: true,
      deletedResponses: respResult?.deletedCount ?? 0,
      deletedSessions: sessionResult?.deletedCount ?? 0,
      deletedCheatEvents: cheatResult?.deletedCount ?? 0,
    });
  } catch (err) {
    console.error("Delete all results error:", err.message);
    return res.status(500).json({ error: "Failed to delete test records." });
  }
});

// List active in-progress attempts ("who is attempting right now")
router.get("/live", async (req, res) => {
  try {
    const testFilter =
      typeof req.query.test === "string" ? req.query.test.trim().toLowerCase() : "";

    const rawSessions = await AttemptSession.find({ status: "in_progress" });
    const list = Array.isArray(rawSessions) ? rawSessions : [];
    const nowMs = Date.now();

    const activeAttempts = list
      .filter((s) => s && s.status === "in_progress")
      .filter((s) => {
        if (!testFilter) return true;
        return String(s.examName || "").trim().toLowerCase() === testFilter;
      })
      .map((s) => {
        const doc = typeof s.toObject === "function" ? s.toObject() : s;
        const answers = Array.isArray(doc.answers) ? doc.answers : [];
        const totalQuestions = Array.isArray(doc.questionTimeMs)
          ? doc.questionTimeMs.length
          : answers.length;
        const answeredCount = answers.filter(
          (a) => Array.isArray(a) && a.length > 0
        ).length;
        const startedAtMs = doc.startedAt ? new Date(doc.startedAt).getTime() : nowMs;
        const lastSavedMs = doc.lastSavedAt
          ? new Date(doc.lastSavedAt).getTime()
          : startedAtMs;
        const elapsedSeconds = Math.max(0, Math.round((nowMs - startedAtMs) / 1000));
        const lastActiveSecondsAgo = Math.max(0, Math.round((nowMs - lastSavedMs) / 1000));

        return {
          _id: String(doc._id || ""),
          name: doc.name || "Unknown",
          candidateId: doc.candidateId || "",
          email: doc.email || "",
          branch: doc.branch || "",
          year: doc.year ?? null,
          examName: doc.examName || "Unknown Test",
          startedAt: doc.startedAt || null,
          lastSavedAt: doc.lastSavedAt || doc.startedAt || null,
          elapsedSeconds,
          lastActiveSecondsAgo,
          isActiveRecently: lastActiveSecondsAgo <= 45,
          currentQuestion: (Number.isInteger(doc.activeQuestionIndex) ? doc.activeQuestionIndex : 0) + 1,
          answeredCount,
          totalQuestions,
          cheatCount: doc.cheatCount ?? 0,
        };
      })
      .sort((a, b) => {
        const aTime = a.lastSavedAt ? new Date(a.lastSavedAt).getTime() : 0;
        const bTime = b.lastSavedAt ? new Date(b.lastSavedAt).getTime() : 0;
        return bTime - aTime;
      });

    return res.json({
      count: activeAttempts.length,
      activeAttempts,
    });
  } catch (err) {
    console.error("Live attempts error:", err.message);
    return res.status(500).json({ error: "Failed to fetch live attempts." });
  }
});

// Get full question-by-question details for a single attempt
router.get("/:id", async (req, res) => {
  try {
    const doc = await StudentResponse.findById(req.params.id);
    if (!doc) {
      return res.status(404).json({ error: "Test attempt not found." });
    }

    const { examMap } = await buildExamMap(req.admin.username);
    const attempt = normalizeAttemptRecord(doc, examMap);
    return res.json({ attempt });
  } catch (err) {
    if (err.name === "CastError") {
      return res.status(404).json({ error: "Test attempt not found." });
    }
    console.error("Result detail error:", err.message);
    return res.status(500).json({ error: "Failed to fetch test attempt details." });
  }
});

// Delete a single test attempt record by ID
router.delete("/:id", async (req, res) => {
  try {
    const deleted = await StudentResponse.findByIdAndDelete(req.params.id);
    if (!deleted) {
      return res.status(404).json({ error: "Test attempt not found." });
    }
    await AttemptSession.deleteMany({ studentResponseId: deleted._id }).catch(() => {});
    await CheatEvent.deleteMany({ studentResponseId: deleted._id }).catch(() => {});

    return res.json({ success: true, message: "Test attempt deleted." });
  } catch (err) {
    if (err.name === "CastError") {
      return res.status(404).json({ error: "Test attempt not found." });
    }
    console.error("Delete result error:", err.message);
    return res.status(500).json({ error: "Failed to delete test attempt." });
  }
});

module.exports = router;
