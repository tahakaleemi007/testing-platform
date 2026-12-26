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
    if (exam && exam.name) {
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
    const responses = await StudentResponse.find({});
    const list = Array.isArray(responses) ? responses : [];

    const normalized = list.map((doc) => {
      const record = normalizeAttemptRecord(doc, examMap);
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

// Get full question-by-question details for a single attempt
router.get("/:id", async (req, res) => {
  try {
    const doc = await StudentResponse.findById(req.params.id);
    if (!doc) {
      return res.status(404).json({ error: "Test attempt not found." });
    }

    const { examMap } = await buildExamMap(req.admin.username);
    const attempt = normalizeAttemptRecord(doc, examMap);

    let cheatEvents = [];
    try {
      const filter = doc.examId && doc.email
        ? { examId: doc.examId, studentEmail: String(doc.email).trim().toLowerCase() }
        : { studentEmail: String(doc.email || "").trim().toLowerCase() };
      const found = await CheatEvent.find(filter);
      if (Array.isArray(found)) {
        cheatEvents = found
          .map((e) => (typeof e.toObject === "function" ? e.toObject() : e))
          .sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0))
          .slice(0, 50);
      }
    } catch {}

    attempt.cheatEvents = cheatEvents;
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
