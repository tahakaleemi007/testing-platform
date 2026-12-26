require("dotenv").config();
const express = require("express");
const mongoose = require("mongoose");
const path = require("path");
const cors = require("cors");

const authRoutes = require("./routes/auth");
const { requireAdmin, getJwtSecret } = require("./routes/auth");
const uploadTestRoutes = require("./routes/uploadTest");
const examRoutes = require("./routes/exam");
const attemptRoutes = require("./routes/attempts");
const resultsRoutes = require("./routes/results");
const { finalizeAttemptSubmission } = require("./routes/attempts");
const Exam = require("./models/Test");
const CheatEvent = require("./models/CheatEvent");
const { normalizeQuestions } = require("./utils/normalizeQuestions");

// Validate JWT_SECRET configuration on startup
getJwtSecret();

const app = express();

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cors());

let dbConnectPromise = null;
async function ensureDbConnected() {
  if (mongoose.connection.readyState === 1) return;
  if (!process.env.MONGO_URI) return;
  if (!dbConnectPromise) {
    dbConnectPromise = mongoose
      .connect(process.env.MONGO_URI)
      .then(() => {
        console.log("Connected to MongoDB");
      })
      .catch((err) => {
        dbConnectPromise = null;
        console.error("MongoDB connection error:", err);
      });
  }
  await dbConnectPromise;
}

function parseExamQuestions(rawJson) {
  return normalizeQuestions(rawJson);
}

function sanitizeQuestionsForStudent(questions) {
  return questions.map((q) => ({
    question: q.question,
    a: q.a,
    b: q.b,
    c: q.c,
    d: q.d,
    isMultiple: Array.isArray(q.correct) && q.correct.length > 1,
  }));
}

function scoreExamSubmission(questions, userAnswers) {
  let correctAnswers = 0;
  for (let i = 0; i < questions.length; i++) {
    const expected = [
      ...new Set((questions[i]?.correct || []).map((v) => String(v).trim().toLowerCase())),
    ].sort();
    const given = Array.isArray(userAnswers?.[i])
      ? [...new Set(userAnswers[i].map((v) => String(v).trim().toLowerCase()))].sort()
      : [];
    if (expected.length > 0 && JSON.stringify(expected) === JSON.stringify(given)) {
      correctAnswers++;
    }
  }
  const scorePercentage =
    questions.length > 0 ? Math.round((correctAnswers / questions.length) * 100) : 0;
  return { correctAnswers, scorePercentage, totalQuestions: questions.length };
}

app.use(async (req, res, next) => {
  if (req.path.startsWith("/api") || req.path === "/submit") {
    await ensureDbConnected();
  }
  next();
});

app.use("/api/uploadTest", uploadTestRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/exam", examRoutes);
app.use("/api/attempts", attemptRoutes);
app.use("/api/results", resultsRoutes);

ensureDbConnected();

// Student: verify unique access code without exposing it
app.post("/api/exam/verify-code", async (req, res) => {
  try {
    const { examName, uniqueCode } = req.body || {};
    if (typeof examName !== "string" || typeof uniqueCode !== "string") {
      return res.status(400).json({ valid: false, error: "Exam name and access code are required." });
    }
    const exam = await Exam.findOne({
      name: { $regex: new RegExp(`^${examName.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
    });
    if (!exam || !exam.isLive) {
      return res.status(404).json({ valid: false, error: "Live exam not found." });
    }
    if (exam.uniqueCode && uniqueCode.trim() !== exam.uniqueCode) {
      return res.status(403).json({ valid: false, error: "Invalid unique access code." });
    }
    return res.json({ valid: true });
  } catch (err) {
    return res.status(500).json({ valid: false, error: "Failed to verify access code." });
  }
});

// Student: submit answers (scored server-side)
app.post("/submit", finalizeAttemptSubmission);

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "./public/page.html"));
});
app.use(express.static(path.join(__dirname, "public")));

// Report Cheating
app.post("/cheat", async (req, res) => {
  try {
    const {
      studentEmail,
      examId,
      attemptId,
      questionIndex,
      eventType,
      description,
      evidenceSnapshot,
    } = req.body || {};

    const allowedEvents = new Set([
      "tab_switch",
      "window_blur",
      "window_focus",
      "copy_attempt",
      "paste_attempt",
      "right_click",
      "keyboard_shortcut",
      "dev_tools_open",
      "fullscreen_exit",
      "camera_denied",
      "camera_lost",
      "camera_covered",
      "camera_in_front",
      "hand_movement",
      "phone_detected",
      "candidate_absent",
      "multiple_persons",
      "suspicious_activity",
      "other",
    ]);

    const normalizedType = allowedEvents.has(eventType) ? eventType : "other";
    const safeSnapshot =
      typeof evidenceSnapshot === "string" &&
      evidenceSnapshot.startsWith("data:image/jpeg;base64,") &&
      evidenceSnapshot.length <= 65000
        ? evidenceSnapshot
        : undefined;

    if (studentEmail && typeof studentEmail === "string") {
      const ev = new CheatEvent({
        studentEmail: studentEmail.trim().toLowerCase(),
        examId: examId || undefined,
        attemptId: attemptId || undefined,
        questionIndex: typeof questionIndex === "number" ? questionIndex : undefined,
        eventType: normalizedType,
        description: typeof description === "string" ? description.slice(0, 300) : String(eventType || ""),
        evidenceSnapshot: safeSnapshot,
        actionTaken: "warning_shown",
      });
      await ev.save().catch(() => {});
    }

    res.status(200).json({ recorded: true });
  } catch (err) {
    console.error("Cheating error:", err.message);
    res.status(500).send("Failed to report cheating");
  }
});

// Admin: get all tests for authenticated admin
app.post("/api/getAllTests", requireAdmin, async (req, res) => {
  try {
    const tests = await Exam.find({ username: req.admin.username }).sort({ date: -1 });
    return res.status(200).json(tests);
  } catch (err) {
    return res.status(500).json({ error: "Failed to fetch tests" });
  }
});

// Admin: delete a test by ID
app.delete("/api/deleteTest/:id", requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const deleted = await Exam.findByIdAndDelete(id);
    if (!deleted) {
      return res.status(404).json({ success: false, message: "Test not found" });
    }
    return res.json({ success: true, message: "Test deleted successfully" });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// Admin: toggle isLive status by ID
app.patch("/api/toggleLive/:id", requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const test = await Exam.findById(id);
    if (!test) {
      return res.status(404).json({ success: false, message: "Test not found" });
    }
    test.isLive = !test.isLive;
    await test.save();
    return res.json({ success: true, isLive: test.isLive });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// Admin: toggle requireCamera status by ID
app.patch("/api/toggleCamera/:id", requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const test = await Exam.findById(id);
    if (!test) {
      return res.status(404).json({ success: false, message: "Test not found" });
    }
    const currentlyEnabled = test.requireCamera !== false;
    test.requireCamera = !currentlyEnabled;
    await test.save();
    return res.json({ success: true, requireCamera: test.requireCamera });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// Health check endpoint
app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    dbConnected: mongoose.connection.readyState === 1,
  });
});

// Student: list live tests (no answers, no uniqueCode)
app.get("/api/tests/live", async (req, res) => {
  try {
    const tests = await Exam.find({ isLive: true })
      .select("name description date overallDuration perQuestionDuration AllowingKeyboard requireCamera cheatCount Rules username")
      .sort({ date: -1 });
    return res.json(tests);
  } catch (err) {
    return res.status(500).json({ error: "Failed to fetch live tests" });
  }
});

// Student: get sanitized exam by name (never exposes correct answers or uniqueCode)
app.get("/api/examByName/:name", async (req, res) => {
  try {
    const escapedName = req.params.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const exam = await Exam.findOne({ name: { $regex: new RegExp(`^${escapedName}$`, "i") } });
    if (!exam) {
      return res.status(404).json({ error: "Exam not found" });
    }
    if (!exam.isLive) {
      return res.json({
        _id: exam._id,
        name: exam.name,
        isLive: false,
      });
    }

    const sanitizedQuestions = sanitizeQuestionsForStudent(parseExamQuestions(exam.json));
    return res.json({
      _id: exam._id,
      name: exam.name,
      description: exam.description,
      date: exam.date,
      overallDuration: exam.overallDuration,
      perQuestionDuration: exam.perQuestionDuration,
      Rules: exam.Rules,
      cheatCount: exam.cheatCount,
      AllowingKeyboard: exam.AllowingKeyboard,
      requireCamera: exam.requireCamera !== false,
      isLive: exam.isLive,
      questions: sanitizedQuestions,
    });
  } catch (err) {
    return res.status(500).json({ error: "Server error" });
  }
});

const PORT = process.env.PORT || 3000;
if (!process.env.VERCEL && require.main === module) {
  app.listen(PORT, () => {
    console.log(`Proxy server running at http://localhost:${PORT}`);
  });
}

module.exports = app;
module.exports.parseExamQuestions = parseExamQuestions;
module.exports.sanitizeQuestionsForStudent = sanitizeQuestionsForStudent;
module.exports.scoreExamSubmission = scoreExamSubmission;
