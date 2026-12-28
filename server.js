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
const proctorRoutes = require("./routes/proctor");
const { finalizeAttemptSubmission } = require("./routes/attempts");
const Exam = require("./models/Test");
const AttemptSession = require("./models/AttemptSession");
const StudentResponse = require("./models/StudentResponse");
const CheatEvent = require("./models/CheatEvent");
const { normalizeQuestions } = require("./utils/normalizeQuestions");

const app = express();

// Middleware
app.use(express.json({ limit: "512kb" }));
app.use(express.urlencoded({ extended: true, limit: "512kb" }));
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
        // Drop legacy unique email index if present so candidates can submit multiple attempts
        StudentResponse.collection?.dropIndex("email_1").catch(() => {});
      })
      .catch((err) => {
        dbConnectPromise = null;
        console.error("MongoDB connection error:", err.message || err);
        throw err;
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

function mapCheatEventType(rawType) {
  const lower = String(rawType || "").trim().toLowerCase();
  if (!lower) return "other";
  if (lower.includes("fullscreen")) return "fullscreen_exit";
  if (lower.includes("tab") || lower.includes("minimized") || lower.includes("visibility")) {
    return "tab_switch";
  }
  if (lower.includes("blur")) return "window_blur";
  if (lower.includes("dev") || lower.includes("f12")) return "dev_tools_open";
  if (lower.includes("copy")) return "copy_attempt";
  if (lower.includes("paste")) return "paste_attempt";
  if (lower.includes("right")) return "right_click";
  if (lower.includes("shortcut") || lower.includes("key")) return "keyboard_shortcut";
  if (
    [
      "tab_switch",
      "window_blur",
      "window_focus",
      "copy_attempt",
      "paste_attempt",
      "right_click",
      "keyboard_shortcut",
      "dev_tools_open",
      "fullscreen_exit",
      "suspicious_activity",
      "other",
    ].includes(lower)
  ) {
    return lower;
  }
  return "other";
}

app.use(async (req, res, next) => {
  const needsDb =
    (req.path.startsWith("/api") && req.path !== "/api/health") ||
    req.path === "/submit" ||
    req.path === "/cheat";

  if (needsDb) {
    const enforceDb = Boolean(
      process.env.MONGO_URI || process.env.VERCEL || process.env.NODE_ENV === "production"
    );
    if (enforceDb) {
      try {
        await ensureDbConnected();
      } catch {
        return res.status(503).json({ error: "Database unavailable" });
      }
      if (mongoose.connection.readyState !== 1) {
        return res.status(503).json({ error: "Database unavailable" });
      }
    }
  }
  next();
});

app.use("/api/uploadTest", uploadTestRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/exam", examRoutes);
app.use("/api/attempts", attemptRoutes);
app.use("/api/results", resultsRoutes);
app.use("/api/proctor", proctorRoutes);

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

// Report and persist cheating event + increment active AttemptSession cheatCount authoritatively
app.post("/cheat", async (req, res) => {
  try {
    const {
      attemptId,
      attemptToken,
      studentEmail,
      examId,
      eventType,
      description,
      questionIndex,
    } = req.body || {};
    const now = new Date();
    const mappedType = mapCheatEventType(eventType || description);
    const cleanDesc =
      typeof description === "string" && description.trim()
        ? description.trim().slice(0, 300)
        : String(eventType || "Proctoring violation").slice(0, 300);

    let updatedCheatCount = null;
    let resolvedExamId = examId || null;
    let resolvedEmail =
      typeof studentEmail === "string" ? studentEmail.trim().toLowerCase() : "";
    let resolvedAttemptId = null;

    if (attemptId && attemptToken) {
      const updatedSession = await AttemptSession.findOneAndUpdate(
        { _id: attemptId, attemptToken, status: "in_progress" },
        { $inc: { cheatCount: 1 }, $set: { lastSavedAt: now } },
        { new: true }
      );
      if (updatedSession) {
        updatedCheatCount = updatedSession.cheatCount;
        resolvedAttemptId = updatedSession._id;
        resolvedExamId = resolvedExamId || updatedSession.examId;
        resolvedEmail = resolvedEmail || updatedSession.email;
      }
    }

    if (resolvedExamId && resolvedEmail) {
      const cheatDoc = new CheatEvent({
        ...(resolvedAttemptId ? { attemptId: resolvedAttemptId } : {}),
        examId: resolvedExamId,
        studentEmail: resolvedEmail,
        eventType: mappedType,
        description: cleanDesc,
        ...(Number.isInteger(questionIndex) && questionIndex >= 0 ? { questionIndex } : {}),
        actionTaken: "warning_shown",
        timestamp: now,
      });
      await cheatDoc.save();
    }

    return res.status(200).json({ ok: true, cheatCount: updatedCheatCount });
  } catch (err) {
    if (err.name === "CastError") {
      return res.status(200).json({ ok: true, cheatCount: null });
    }
    console.error("Cheating error:", err.message);
    return res.status(500).json({ error: "Failed to report cheating" });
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

// Admin: edit test metadata by ID
app.patch("/api/updateTest/:id", requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const test = await Exam.findById(id);
    if (!test) {
      return res.status(404).json({ success: false, error: "Test not found" });
    }

    const {
      name,
      description,
      uniqueCode,
      overallDuration,
      perQuestionDuration,
      cheatCount,
      AllowingKeyboard,
      Rules,
      isLive,
    } = req.body || {};

    if (typeof name !== "string" || !name.trim()) {
      return res.status(400).json({ success: false, error: "Test name is required." });
    }
    if (typeof uniqueCode !== "string" || !uniqueCode.trim()) {
      return res.status(400).json({ success: false, error: "Unique access code is required." });
    }

    const parsedCheat =
      cheatCount !== undefined && cheatCount !== "" && cheatCount !== null
        ? Number(cheatCount)
        : 0;
    if (!Number.isInteger(parsedCheat) || parsedCheat < 0) {
      return res
        .status(400)
        .json({ success: false, error: "Cheat count must be a non-negative integer." });
    }

    const hasOverall =
      overallDuration !== undefined && overallDuration !== null && overallDuration !== "";
    const hasPerQ =
      perQuestionDuration !== undefined &&
      perQuestionDuration !== null &&
      perQuestionDuration !== "";

    let nextOverall = null;
    let nextPerQ = null;
    if (hasOverall) {
      nextOverall = Number(overallDuration);
      if (!Number.isInteger(nextOverall) || nextOverall <= 0) {
        return res
          .status(400)
          .json({ success: false, error: "Overall duration must be a positive number." });
      }
    } else if (hasPerQ) {
      nextPerQ = Number(perQuestionDuration);
      if (!Number.isInteger(nextPerQ) || nextPerQ <= 0) {
        return res
          .status(400)
          .json({ success: false, error: "Per-question duration must be a positive number." });
      }
    }

    const oldName = test.name;
    test.name = name.trim();
    test.description = typeof description === "string" ? description.trim() : "";
    test.uniqueCode = uniqueCode.trim();
    test.overallDuration = nextOverall;
    test.perQuestionDuration = nextPerQ;
    test.cheatCount = parsedCheat;
    test.AllowingKeyboard = Boolean(AllowingKeyboard === true || AllowingKeyboard === "true" || AllowingKeyboard === "yes");
    test.Rules = typeof Rules === "string" ? Rules.trim() : "";
    if (typeof isLive === "boolean") {
      test.isLive = isLive;
    }

    await test.save();

    if (oldName !== test.name) {
      await Promise.all([
        AttemptSession.updateMany?.({ examId: test._id }, { $set: { examName: test.name } }).catch(
          () => {}
        ),
        StudentResponse.updateMany?.({ examId: test._id }, { $set: { examName: test.name } }).catch(
          () => {}
        ),
      ]);
    }

    return res.json({ success: true, test });
  } catch (err) {
    if (err.name === "CastError") {
      return res.status(404).json({ success: false, error: "Test not found" });
    }
    return res.status(500).json({ success: false, error: "Failed to update test." });
  }
});

// Health check endpoint (always responds cleanly even when DB is down)
app.get("/api/health", async (req, res) => {
  if (process.env.MONGO_URI && mongoose.connection.readyState !== 1) {
    try {
      await ensureDbConnected();
    } catch {}
  }
  res.json({
    status: "ok",
    dbConnected: mongoose.connection.readyState === 1,
  });
});

// Student: list live tests with optional partial keyword search (no answers, no uniqueCode)
app.get("/api/tests/live", async (req, res) => {
  try {
    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    const filter = { isLive: true };
    if (q) {
      const escapedQ = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const regex = new RegExp(escapedQ, "i");
      filter.$or = [{ name: regex }, { description: regex }];
    }

    const query = Exam.find(filter);
    const rawTests =
      query && typeof query.select === "function"
        ? await query
            .select("name description date overallDuration perQuestionDuration AllowingKeyboard cheatCount Rules username")
            .sort({ date: -1 })
        : await query;

    let tests = Array.isArray(rawTests)
      ? rawTests.map((t) => ({
          _id: t._id,
          name: t.name,
          description: t.description,
          date: t.date,
          overallDuration: t.overallDuration,
          perQuestionDuration: t.perQuestionDuration,
          AllowingKeyboard: t.AllowingKeyboard,
          cheatCount: t.cheatCount,
          Rules: t.Rules,
          username: t.username,
        }))
      : [];

    if (q && (!query || typeof query.select !== "function")) {
      const qLower = q.toLowerCase();
      tests = tests.filter(
        (t) =>
          String(t.name || "").toLowerCase().includes(qLower) ||
          String(t.description || "").toLowerCase().includes(qLower)
      );
    }

    return res.json(tests);
  } catch (err) {
    return res.status(500).json({ error: "Failed to fetch live tests" });
  }
});

function formatExamResponse(exam) {
  if (!exam.isLive) {
    return {
      _id: exam._id,
      name: exam.name,
      isLive: false,
    };
  }
  const sanitizedQuestions = sanitizeQuestionsForStudent(parseExamQuestions(exam.json));
  return {
    _id: exam._id,
    name: exam.name,
    description: exam.description,
    date: exam.date,
    overallDuration: exam.overallDuration,
    perQuestionDuration: exam.perQuestionDuration,
    Rules: exam.Rules,
    cheatCount: exam.cheatCount,
    AllowingKeyboard: exam.AllowingKeyboard,
    isLive: exam.isLive,
    questions: sanitizedQuestions,
  };
}

// Student: get sanitized exam by ID (never exposes correct answers or uniqueCode)
app.get("/api/examById/:id", async (req, res) => {
  try {
    const exam = await Exam.findById(req.params.id);
    if (!exam) {
      return res.status(404).json({ error: "Exam not found" });
    }
    return res.json(formatExamResponse(exam));
  } catch (err) {
    if (err.name === "CastError") {
      return res.status(404).json({ error: "Exam not found" });
    }
    return res.status(500).json({ error: "Server error" });
  }
});

// Student: get sanitized exam by exact name (never exposes correct answers or uniqueCode)
app.get("/api/examByName/:name", async (req, res) => {
  try {
    const escapedName = req.params.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const exam = await Exam.findOne({ name: { $regex: new RegExp(`^${escapedName}$`, "i") } });
    if (!exam) {
      return res.status(404).json({ error: "Exam not found" });
    }
    return res.json(formatExamResponse(exam));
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
