const express = require("express");
const crypto = require("crypto");
const Exam = require("../models/Test");
const AttemptSession = require("../models/AttemptSession");
const StudentResponse = require("../models/StudentResponse");
const { normalizeQuestions } = require("../utils/normalizeQuestions");
const { sanitizeAnswerArray, gradeAttempt } = require("../utils/attemptScoring");

const router = express.Router();
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function escapeRegex(str) {
  return String(str).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function findLiveExamByName(examName) {
  if (typeof examName !== "string" || !examName.trim()) return null;
  const exam = await Exam.findOne({
    name: { $regex: new RegExp(`^${escapeRegex(examName)}$`, "i") },
  });
  if (!exam || !exam.isLive) return null;
  return exam;
}

function computeRemainingOverallSeconds(exam, startedAt, now = new Date()) {
  if (!exam || !exam.overallDuration) return null;
  const totalAllowed = Math.max(0, Number(exam.overallDuration) * 60);
  const elapsed = Math.max(0, Math.floor((now.getTime() - new Date(startedAt).getTime()) / 1000));
  return Math.max(0, totalAllowed - elapsed);
}

function flushActiveQuestionTime(session, now = new Date()) {
  const count = Array.isArray(session.questionTimeMs) ? session.questionTimeMs.length : 0;
  if (count === 0) return;

  const idx =
    Number.isInteger(session.activeQuestionIndex) &&
    session.activeQuestionIndex >= 0 &&
    session.activeQuestionIndex < count
      ? session.activeQuestionIndex
      : 0;

  const enteredAt = session.activeQuestionEnteredAt
    ? new Date(session.activeQuestionEnteredAt)
    : new Date(session.startedAt || now);
  const elapsedMs = Math.max(0, now.getTime() - enteredAt.getTime());

  const updatedTimes = [...session.questionTimeMs];
  updatedTimes[idx] = (Number(updatedTimes[idx]) || 0) + elapsedMs;
  session.questionTimeMs = updatedTimes;
  session.activeQuestionEnteredAt = now;
}

// Start or resume an active student attempt session
router.post("/start", async (req, res) => {
  try {
    const { name, candidateId, branch, year, email, uniqueCode, examName, cameraGranted } =
      req.body || {};

    if (!name || !branch || !year || !email || !uniqueCode || !examName) {
      return res.status(400).json({ error: "Missing required fields." });
    }
    if (cameraGranted === false) {
      return res.status(403).json({
        error: "Camera permission and proctoring consent are required before starting the exam.",
      });
    }
    if (typeof email !== "string" || !EMAIL_REGEX.test(email.trim())) {
      return res.status(400).json({ error: "Invalid email format." });
    }
    const parsedYear = Number(year);
    if (!Number.isInteger(parsedYear) || parsedYear < 1 || parsedYear > 4) {
      return res.status(400).json({ error: "Year must be a number between 1 and 4." });
    }

    const exam = await findLiveExamByName(examName);
    if (!exam) {
      return res.status(404).json({ error: "Live exam not found." });
    }
    if (exam.uniqueCode && String(uniqueCode).trim() !== exam.uniqueCode) {
      return res.status(403).json({ error: "Invalid unique access code." });
    }

    const questions = normalizeQuestions(exam.json);
    const totalQuestions = questions.length;
    const now = new Date();
    const cleanEmail = email.trim().toLowerCase();

    // Resume existing in-progress session for the same student & exam so timer cannot be reset
    let existing = await AttemptSession.findOne({
      examId: exam._id,
      email: cleanEmail,
      status: "in_progress",
    });

    if (existing && !existing.proctor?.terminated) {
      if (!Array.isArray(existing.questionTimeMs) || existing.questionTimeMs.length !== totalQuestions) {
        existing.questionTimeMs = new Array(totalQuestions).fill(0);
      }
      flushActiveQuestionTime(existing, now);
      existing.name = String(name).trim();
      existing.branch = String(branch).trim();
      existing.year = parsedYear;
      if (typeof candidateId === "string" && candidateId.trim()) {
        existing.candidateId = candidateId.trim();
      }
      existing.lastSavedAt = now;
      if (!existing.proctor) existing.proctor = {};
      if (cameraGranted === true) {
        existing.proctor.cameraStatus = "live";
        existing.proctor.cameraUpdatedAt = now;
        existing.proctor.connectionHealth = "good";
      }
      // Reset stale WebRTC signaling so admin establishes a fresh live stream
      existing.proctor.webrtc = {
        viewerId: "",
        focusId: "",
        offer: null,
        answer: null,
        adminCandidates: [],
        studentCandidates: [],
        updatedAt: now,
      };
      await existing.save();

      const remainingOverallSeconds = computeRemainingOverallSeconds(exam, existing.startedAt, now);
      const activeIdx = existing.activeQuestionIndex || 0;
      const activeQuestionElapsedSeconds = Math.floor(
        (Number(existing.questionTimeMs[activeIdx]) || 0) / 1000
      );

      return res.status(200).json({
        attemptId: existing._id,
        attemptToken: existing.attemptToken,
        resumed: true,
        startedAt: existing.startedAt,
        currentQuestionIndex: activeIdx,
        answers: sanitizeAnswerArray(existing.answers, totalQuestions),
        cheatCount: existing.cheatCount || 0,
        remainingOverallSeconds,
        activeQuestionElapsedSeconds,
        expired: remainingOverallSeconds === 0,
      });
    }

    const attemptToken = crypto.randomBytes(24).toString("hex");
    const session = new AttemptSession({
      attemptToken,
      examId: exam._id,
      examName: exam.name,
      name: String(name).trim(),
      candidateId: typeof candidateId === "string" ? candidateId.trim() : "",
      branch: String(branch).trim(),
      year: parsedYear,
      email: cleanEmail,
      startedAt: now,
      lastSavedAt: now,
      activeQuestionIndex: 0,
      activeQuestionEnteredAt: now,
      questionTimeMs: new Array(totalQuestions).fill(0),
      answers: sanitizeAnswerArray([], totalQuestions),
      cheatCount: 0,
      status: "in_progress",
      proctor: {
        cameraStatus: cameraGranted === true ? "live" : "pending",
        cameraUpdatedAt: now,
        connectionHealth: "good",
        latestFrame: null,
        flagged: false,
        flags: [],
        warnings: [],
        terminated: false,
      },
    });

    await session.save();

    return res.status(201).json({
      attemptId: session._id,
      attemptToken: session.attemptToken,
      resumed: false,
      startedAt: session.startedAt,
      currentQuestionIndex: 0,
      answers: session.answers,
      cheatCount: 0,
      remainingOverallSeconds: computeRemainingOverallSeconds(exam, session.startedAt, now),
      activeQuestionElapsedSeconds: 0,
      expired: false,
    });
  } catch (err) {
    console.error("Attempt start error:", err.message);
    return res.status(500).json({ error: "Failed to start test attempt." });
  }
});

// Resume an in-progress attempt after browser refresh
router.post("/resume", async (req, res) => {
  try {
    const { attemptId, attemptToken } = req.body || {};
    if (!attemptId || !attemptToken) {
      return res.status(400).json({ valid: false, error: "Attempt ID and token are required." });
    }

    const session = await AttemptSession.findById(attemptId);
    if (!session || session.attemptToken !== attemptToken || session.status !== "in_progress") {
      return res.status(404).json({ valid: false, error: "Active attempt session not found." });
    }

    const exam = await Exam.findById(session.examId);
    if (!exam || !exam.isLive) {
      return res.status(404).json({ valid: false, error: "Live exam not found." });
    }

    const questions = normalizeQuestions(exam.json);
    const now = new Date();
    if (!Array.isArray(session.questionTimeMs) || session.questionTimeMs.length !== questions.length) {
      session.questionTimeMs = new Array(questions.length).fill(0);
    }
    flushActiveQuestionTime(session, now);
    session.lastSavedAt = now;
    if (!session.proctor) session.proctor = {};
    session.proctor.webrtc = {
      viewerId: "",
      focusId: "",
      offer: null,
      answer: null,
      adminCandidates: [],
      studentCandidates: [],
      updatedAt: now,
    };
    await session.save();

    const remainingOverallSeconds = computeRemainingOverallSeconds(exam, session.startedAt, now);
    const activeIdx = session.activeQuestionIndex || 0;
    const activeQuestionElapsedSeconds = Math.floor(
      (Number(session.questionTimeMs[activeIdx]) || 0) / 1000
    );

    return res.json({
      valid: true,
      attemptId: session._id,
      examName: session.examName,
      candidate: {
        name: session.name,
        candidateId: session.candidateId || "",
        branch: session.branch,
        year: session.year,
        email: session.email,
      },
      startedAt: session.startedAt,
      currentQuestionIndex: activeIdx,
      answers: sanitizeAnswerArray(session.answers, questions.length),
      cheatCount: session.cheatCount || 0,
      remainingOverallSeconds,
      activeQuestionElapsedSeconds,
      expired: remainingOverallSeconds === 0,
    });
  } catch (err) {
    if (err.name === "CastError") {
      return res.status(404).json({ valid: false, error: "Active attempt session not found." });
    }
    console.error("Attempt resume error:", err.message);
    return res.status(500).json({ valid: false, error: "Failed to resume attempt." });
  }
});

async function handleProgressUpdate(req, res) {
  try {
    const { attemptId } = req.params;
    const { attemptToken, answers, currentQuestionIndex, cheatCount } = req.body || {};

    if (!attemptToken) {
      return res.status(400).json({ error: "Attempt token is required." });
    }

    const session = await AttemptSession.findById(attemptId);
    if (!session || session.attemptToken !== attemptToken) {
      return res.status(404).json({ error: "Attempt session not found." });
    }
    if (session.status !== "in_progress") {
      return res.json({ saved: false, alreadySubmitted: true });
    }

    const totalQuestions = Array.isArray(session.questionTimeMs) ? session.questionTimeMs.length : 0;
    const now = new Date();
    flushActiveQuestionTime(session, now);

    if (
      Number.isInteger(currentQuestionIndex) &&
      currentQuestionIndex >= 0 &&
      currentQuestionIndex < totalQuestions
    ) {
      session.activeQuestionIndex = currentQuestionIndex;
    }

    if (Array.isArray(answers)) {
      session.answers = sanitizeAnswerArray(answers, totalQuestions);
    }

    if (typeof cheatCount === "number" && Number.isFinite(cheatCount) && cheatCount >= 0) {
      session.cheatCount = Math.max(session.cheatCount || 0, Math.floor(cheatCount));
    }

    session.lastSavedAt = now;
    await session.save();

    return res.json({
      saved: true,
      currentQuestionIndex: session.activeQuestionIndex,
      answers: session.answers,
      cheatCount: session.cheatCount,
    });
  } catch (err) {
    if (err.name === "CastError") {
      return res.status(404).json({ error: "Attempt session not found." });
    }
    console.error("Attempt progress error:", err.message);
    return res.status(500).json({ error: "Failed to save progress." });
  }
}

router.patch("/:attemptId/progress", handleProgressUpdate);
router.post("/:attemptId/progress", handleProgressUpdate);

async function completeAttemptSession(
  session,
  exam,
  { answers, cheatCount, candidateId, reason, terminatedByAdmin = false, terminationReason = "" } = {}
) {
  const now = new Date();
  const questions = normalizeQuestions(exam.json);
  if (!Array.isArray(session.questionTimeMs) || session.questionTimeMs.length !== questions.length) {
    session.questionTimeMs = new Array(questions.length).fill(0);
  }
  flushActiveQuestionTime(session, now);

  const finalAnswers = Array.isArray(answers) ? answers : session.answers;
  const graded = gradeAttempt({
    questions,
    answers: finalAnswers,
    questionTimeMs: session.questionTimeMs,
  });

  const startedAt = session.startedAt ? new Date(session.startedAt) : now;
  const totalTimeSeconds = Math.max(0, Math.round((now.getTime() - startedAt.getTime()) / 1000));
  const finalCheatCount = Math.max(
    session.cheatCount || 0,
    typeof cheatCount === "number" && cheatCount >= 0 ? Math.floor(cheatCount) : 0
  );

  const existingProctor = session.proctor || {};
  const finalTerminationReason =
    terminationReason || existingProctor.terminationReason || "";

  const studentResponse = new StudentResponse({
    name: session.name,
    candidateId: session.candidateId || (typeof candidateId === "string" ? candidateId.trim() : ""),
    branch: session.branch,
    year: session.year,
    email: session.email,
    cheatCount: finalCheatCount,
    score: graded.percentage,
    answers: graded.normalizedAnswers,
    examId: exam._id,
    examName: exam.name,
    attemptDate: startedAt,
    timestamp: now,
    startedAt,
    submittedAt: now,
    totalTimeSeconds,
    totalQuestions: graded.totalQuestions,
    attemptedCount: graded.attemptedCount,
    correctCount: graded.correctCount,
    wrongCount: graded.wrongCount,
    skippedCount: graded.skippedCount,
    marksScored: graded.marksScored,
    totalMarks: graded.totalMarks,
    percentage: graded.percentage,
    submissionReason:
      typeof reason === "string" && reason.trim()
        ? reason.trim()
        : terminatedByAdmin
        ? "Terminated by admin"
        : "Manual submission",
    proctorSummary: {
      flagged: Boolean(existingProctor.flagged),
      flags: Array.isArray(existingProctor.flags)
        ? existingProctor.flags.map((f) => ({
            flaggedAt: f.flaggedAt,
            note: f.note || "",
            flaggedBy: f.flaggedBy || "admin",
          }))
        : [],
      terminatedByAdmin: Boolean(terminatedByAdmin || existingProctor.terminated),
      terminationReason: finalTerminationReason,
      cameraDisconnectCount: Number(existingProctor.cameraDisconnectCount) || 0,
    },
    questionBreakdown: graded.questionBreakdown,
  });

  await studentResponse.save();

  const applyFinalSessionFields = (target) => {
    target.status = "submitted";
    target.submittedAt = now;
    target.answers = graded.normalizedAnswers;
    target.cheatCount = finalCheatCount;
    target.studentResponseId = studentResponse._id;
    if (!target.proctor) target.proctor = {};
    target.proctor.cameraStatus = "stopped";
    target.proctor.cameraUpdatedAt = now;
    target.proctor.connectionHealth = "offline";
    target.proctor.latestFrame = null; // Never retain webcam frames after exam ends
    target.proctor.webrtc = {
      viewerId: "",
      focusId: "",
      offer: null,
      answer: null,
      adminCandidates: [],
      studentCandidates: [],
      updatedAt: now,
    };
    if (terminatedByAdmin) {
      target.proctor.terminated = true;
      target.proctor.terminationReason = finalTerminationReason;
    }
  };

  applyFinalSessionFields(session);
  try {
    await session.save();
  } catch (saveErr) {
    if (saveErr && saveErr.name === "VersionError") {
      const latest = await AttemptSession.findById(session._id);
      if (latest) {
        applyFinalSessionFields(latest);
        await latest.save();
      }
    } else {
      throw saveErr;
    }
  }

  return { graded, totalTimeSeconds, studentResponse };
}

async function finalizeAttemptSubmission(req, res) {
  try {
    const body = req.body || {};
    const {
      attemptId,
      attemptToken,
      name,
      candidateId,
      branch,
      year,
      email,
      cheatCount,
      answers,
      examName,
      uniqueCode,
      reason,
    } = body;

    const now = new Date();

    // Server-tracked attempt session path
    if (attemptId && attemptToken) {
      const session = await AttemptSession.findById(attemptId);
      if (session && session.attemptToken !== attemptToken) {
        return res.status(404).json({ error: "Attempt session not found." });
      }
      if (!session) {
        // Fall through to verified direct submission only if full candidate + uniqueCode fields are provided
        if (!name || !branch || !year || !email || !uniqueCode || !examName) {
          return res.status(404).json({ error: "Attempt session not found." });
        }
      } else {
        if (session.status === "submitted" && session.studentResponseId) {
          const existingResp = await StudentResponse.findById(session.studentResponseId);
          if (existingResp) {
            return res.status(200).json({
              message: "Data submitted successfully.",
              score: existingResp.percentage,
              percentage: existingResp.percentage,
              correctAnswers: existingResp.correctCount,
              marksScored: existingResp.marksScored,
              totalMarks: existingResp.totalMarks,
              totalQuestions: existingResp.totalQuestions,
              totalTimeSeconds: existingResp.totalTimeSeconds,
            });
          }
        }

        const exam =
          (await Exam.findById(session.examId)) || (await findLiveExamByName(session.examName));
        if (!exam) {
          return res.status(404).json({ error: "Exam not found." });
        }

        const { graded, totalTimeSeconds } = await completeAttemptSession(session, exam, {
          answers,
          cheatCount,
          candidateId,
          reason,
        });

        return res.status(200).json({
          message: "Data submitted successfully.",
          score: graded.percentage,
          percentage: graded.percentage,
          correctAnswers: graded.correctCount,
          marksScored: graded.marksScored,
          totalMarks: graded.totalMarks,
          totalQuestions: graded.totalQuestions,
          totalTimeSeconds,
        });
      }
    }

    // Legacy direct submission fallback (without prior /start session)
    if (!name || !branch || !year || !email || !uniqueCode || !examName) {
      return res.status(400).json({ error: "Missing required fields." });
    }
    if (typeof email !== "string" || !EMAIL_REGEX.test(email.trim())) {
      return res.status(400).json({ error: "Invalid email format." });
    }
    if (typeof year !== "number" || year < 1 || year > 4) {
      return res.status(400).json({ error: "Year must be a number between 1 and 4." });
    }
    if (cheatCount !== undefined && (typeof cheatCount !== "number" || cheatCount < 0)) {
      return res.status(400).json({ error: "Cheat count must be a non-negative number." });
    }

    const exam = await findLiveExamByName(examName);
    if (!exam) {
      return res.status(404).json({ error: "Live exam not found." });
    }
    if (exam.uniqueCode && String(uniqueCode).trim() !== exam.uniqueCode) {
      return res.status(403).json({ error: "Invalid unique access code." });
    }

    const questions = normalizeQuestions(exam.json);
    const graded = gradeAttempt({ questions, answers });

    const studentResponse = new StudentResponse({
      name: String(name).trim(),
      candidateId: typeof candidateId === "string" ? candidateId.trim() : "",
      branch: String(branch).trim(),
      year,
      email: email.trim(),
      cheatCount: cheatCount || 0,
      score: graded.percentage,
      answers: graded.normalizedAnswers,
      examId: exam._id,
      examName: exam.name,
      attemptDate: now,
      timestamp: now,
      startedAt: now,
      submittedAt: now,
      totalTimeSeconds: 0,
      totalQuestions: graded.totalQuestions,
      attemptedCount: graded.attemptedCount,
      correctCount: graded.correctCount,
      wrongCount: graded.wrongCount,
      skippedCount: graded.skippedCount,
      marksScored: graded.marksScored,
      totalMarks: graded.totalMarks,
      percentage: graded.percentage,
      submissionReason: typeof reason === "string" && reason.trim() ? reason.trim() : "Manual submission",
      questionBreakdown: graded.questionBreakdown,
    });

    await studentResponse.save();

    return res.status(200).json({
      message: "Data submitted successfully.",
      score: graded.percentage,
      percentage: graded.percentage,
      correctAnswers: graded.correctCount,
      marksScored: graded.marksScored,
      totalMarks: graded.totalMarks,
      totalQuestions: graded.totalQuestions,
      totalTimeSeconds: 0,
    });
  } catch (err) {
    console.error("Submit error:", err.message);
    if (err.code === 11000) {
      return res.status(409).json({ error: "Student response already exists for this email." });
    }
    return res.status(500).json({ error: "Submission failed." });
  }
}

router.post("/submit", finalizeAttemptSubmission);

module.exports = router;
module.exports.finalizeAttemptSubmission = finalizeAttemptSubmission;
module.exports.completeAttemptSession = completeAttemptSession;
