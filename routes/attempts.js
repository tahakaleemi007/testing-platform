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

function computeQuestionTimingDelta(session, now = new Date(), fallbackLength = 0) {
  const existingTimes = Array.isArray(session.questionTimeMs) ? session.questionTimeMs : [];
  const count = existingTimes.length || fallbackLength;
  if (count === 0) {
    return { idx: 0, elapsedMs: 0, times: [], needsArrayInit: false };
  }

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

  const needsArrayInit = existingTimes.length !== count;
  const times = needsArrayInit ? new Array(count).fill(0) : [...existingTimes];
  times[idx] = (Number(times[idx]) || 0) + elapsedMs;
  return { idx, elapsedMs, times, needsArrayInit };
}

function emptyWebRtcState(now = new Date()) {
  return {
    viewerId: "",
    focusId: "",
    offerId: "",
    offer: null,
    answer: null,
    adminCandidates: [],
    studentCandidates: [],
    updatedAt: now,
  };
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
      const timing = computeQuestionTimingDelta(existing, now, totalQuestions);
      const $set = {
        name: String(name).trim(),
        branch: String(branch).trim(),
        year: parsedYear,
        lastSavedAt: now,
        activeQuestionEnteredAt: now,
        // Reset stale WebRTC signaling so admin establishes a fresh live stream
        "proctor.webrtc": emptyWebRtcState(now),
      };
      if (typeof candidateId === "string" && candidateId.trim()) {
        $set.candidateId = candidateId.trim();
      }
      if (cameraGranted === true) {
        $set["proctor.cameraStatus"] = "live";
        $set["proctor.cameraUpdatedAt"] = now;
        $set["proctor.connectionHealth"] = "good";
      }
      if (timing.needsArrayInit || existing.questionTimeMs?.length !== totalQuestions) {
        const initTimes = new Array(totalQuestions).fill(0);
        if (timing.idx < totalQuestions) initTimes[timing.idx] = timing.elapsedMs;
        $set.questionTimeMs = initTimes;
      }

      const updateOps = { $set };
      if (!timing.needsArrayInit && existing.questionTimeMs?.length === totalQuestions && totalQuestions > 0) {
        updateOps.$inc = { [`questionTimeMs.${timing.idx}`]: timing.elapsedMs };
      }

      const refreshed = await AttemptSession.findOneAndUpdate(
        { _id: existing._id, status: "in_progress" },
        updateOps,
        { new: true }
      );
      const target = refreshed || existing;

      const remainingOverallSeconds = computeRemainingOverallSeconds(exam, target.startedAt, now);
      const activeIdx = target.activeQuestionIndex || 0;
      const activeQuestionElapsedSeconds = Math.floor(
        (Number(target.questionTimeMs?.[activeIdx]) || 0) / 1000
      );

      return res.status(200).json({
        attemptId: target._id,
        attemptToken: target.attemptToken,
        resumed: true,
        startedAt: target.startedAt,
        lastSavedAt: target.lastSavedAt,
        currentQuestionIndex: activeIdx,
        answers: sanitizeAnswerArray(target.answers, totalQuestions),
        cheatCount: target.cheatCount || 0,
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
    const timing = computeQuestionTimingDelta(session, now, questions.length);
    const $set = {
      activeQuestionEnteredAt: now,
      lastSavedAt: now,
      "proctor.webrtc": emptyWebRtcState(now),
    };
    const updateOps = { $set };
    if (!Array.isArray(session.questionTimeMs) || session.questionTimeMs.length !== questions.length) {
      const initTimes = new Array(questions.length).fill(0);
      if (timing.idx < questions.length) initTimes[timing.idx] = timing.elapsedMs;
      $set.questionTimeMs = initTimes;
    } else if (questions.length > 0) {
      updateOps.$inc = { [`questionTimeMs.${timing.idx}`]: timing.elapsedMs };
    }

    const updated = await AttemptSession.findOneAndUpdate(
      { _id: session._id, attemptToken, status: "in_progress" },
      updateOps,
      { new: true }
    );
    if (!updated) {
      return res.status(404).json({ valid: false, error: "Active attempt session not found." });
    }

    const remainingOverallSeconds = computeRemainingOverallSeconds(exam, updated.startedAt, now);
    const activeIdx = updated.activeQuestionIndex || 0;
    const activeQuestionElapsedSeconds = Math.floor(
      (Number(updated.questionTimeMs?.[activeIdx]) || 0) / 1000
    );

    return res.json({
      valid: true,
      attemptId: updated._id,
      examName: updated.examName,
      candidate: {
        name: updated.name,
        candidateId: updated.candidateId || "",
        branch: updated.branch,
        year: updated.year,
        email: updated.email,
      },
      startedAt: updated.startedAt,
      lastSavedAt: updated.lastSavedAt,
      currentQuestionIndex: activeIdx,
      answers: sanitizeAnswerArray(updated.answers, questions.length),
      cheatCount: updated.cheatCount || 0,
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
    const timing = computeQuestionTimingDelta(session, now);

    const $set = {
      activeQuestionEnteredAt: now,
      lastSavedAt: now,
    };
    if (
      Number.isInteger(currentQuestionIndex) &&
      currentQuestionIndex >= 0 &&
      currentQuestionIndex < totalQuestions
    ) {
      $set.activeQuestionIndex = currentQuestionIndex;
    }
    if (Array.isArray(answers)) {
      $set.answers = sanitizeAnswerArray(answers, totalQuestions);
    }

    const updateOps = { $set };
    if (totalQuestions > 0) {
      updateOps.$inc = { [`questionTimeMs.${timing.idx}`]: timing.elapsedMs };
    }
    if (typeof cheatCount === "number" && Number.isFinite(cheatCount) && cheatCount >= 0) {
      updateOps.$max = { cheatCount: Math.floor(cheatCount) };
    }

    const updated = await AttemptSession.findOneAndUpdate(
      { _id: session._id, attemptToken, status: "in_progress" },
      updateOps,
      { new: true }
    );
    if (!updated) {
      return res.json({ saved: false, alreadySubmitted: true });
    }

    return res.json({
      saved: true,
      currentQuestionIndex: updated.activeQuestionIndex,
      answers: updated.answers,
      cheatCount: updated.cheatCount,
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
  const timing = computeQuestionTimingDelta(session, now, questions.length);
  const flushedTimes =
    timing.times.length === questions.length ? timing.times : new Array(questions.length).fill(0);

  const finalAnswers =
    Array.isArray(answers) && answers.length > 0 ? answers : session.answers;
  const graded = gradeAttempt({
    questions,
    answers: finalAnswers,
    questionTimeMs: flushedTimes,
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

  // Atomically transition session to submitted first so concurrent progress/heartbeat/terminate cannot race
  const claimed = await AttemptSession.findOneAndUpdate(
    { _id: session._id, status: "in_progress" },
    {
      $set: {
        status: "submitted",
        submittedAt: now,
        answers: graded.normalizedAnswers,
        questionTimeMs: flushedTimes,
        activeQuestionEnteredAt: now,
        cheatCount: finalCheatCount,
        "proctor.cameraStatus": "stopped",
        "proctor.cameraUpdatedAt": now,
        "proctor.connectionHealth": "offline",
        "proctor.latestFrame": null,
        "proctor.fastFrameRequestedAt": null,
        "proctor.videoStream": {
          streamId: "",
          requestedAt: null,
          mimeType: "",
          initChunk: null,
          chunks: [],
          updatedAt: now,
        },
        "proctor.webrtc": emptyWebRtcState(now),
        ...(terminatedByAdmin
          ? {
              "proctor.terminated": true,
              "proctor.terminationReason": finalTerminationReason,
            }
          : {}),
      },
    },
    { new: true }
  );

  if (!claimed) {
    const latest = await AttemptSession.findById(session._id);
    if (latest && latest.studentResponseId) {
      const existingResp = await StudentResponse.findById(latest.studentResponseId);
      if (existingResp) {
        return {
          graded: {
            ...graded,
            marksScored: existingResp.marksScored ?? graded.marksScored,
            totalMarks: existingResp.totalMarks ?? graded.totalMarks,
            percentage: existingResp.percentage ?? graded.percentage,
            correctCount: existingResp.correctCount ?? graded.correctCount,
            totalQuestions: existingResp.totalQuestions ?? graded.totalQuestions,
          },
          totalTimeSeconds: existingResp.totalTimeSeconds ?? totalTimeSeconds,
          studentResponse: existingResp,
        };
      }
    }
  }

  const resolvedProctor = claimed?.proctor || existingProctor;
  const resolvedCheatCount = Math.max(claimed?.cheatCount || 0, finalCheatCount);

  const studentResponse = new StudentResponse({
    name: session.name,
    candidateId: session.candidateId || (typeof candidateId === "string" ? candidateId.trim() : ""),
    branch: session.branch,
    year: session.year,
    email: session.email,
    cheatCount: resolvedCheatCount,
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
      flagged: Boolean(resolvedProctor.flagged),
      flags: Array.isArray(resolvedProctor.flags)
        ? resolvedProctor.flags.map((f) => ({
            flaggedAt: f.flaggedAt,
            note: f.note || "",
            flaggedBy: f.flaggedBy || "admin",
          }))
        : [],
      terminatedByAdmin: Boolean(terminatedByAdmin || resolvedProctor.terminated),
      terminationReason: finalTerminationReason,
      cameraDisconnectCount: Number(resolvedProctor.cameraDisconnectCount) || 0,
    },
    questionBreakdown: graded.questionBreakdown,
  });

  await studentResponse.save();

  await AttemptSession.findOneAndUpdate(
    { _id: session._id },
    { $set: { studentResponseId: studentResponse._id } },
    { new: true }
  );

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
