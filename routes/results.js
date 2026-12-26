const express = require("express");
const Exam = require("../models/Test");
const StudentResponse = require("../models/StudentResponse");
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

module.exports = router;
