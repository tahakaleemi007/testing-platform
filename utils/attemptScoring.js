const OPTION_KEYS = ["a", "b", "c", "d"];

function normalizeOptionSelection(entry) {
  if (!Array.isArray(entry)) return [];
  return [
    ...new Set(
      entry
        .map((v) => String(v).trim().toLowerCase())
        .filter((v) => OPTION_KEYS.includes(v))
    ),
  ].sort();
}

function sanitizeAnswerArray(rawAnswers, totalQuestions) {
  const len = Math.max(0, Number(totalQuestions) || 0);
  const out = [];
  for (let i = 0; i < len; i++) {
    out.push(normalizeOptionSelection(Array.isArray(rawAnswers) ? rawAnswers[i] : []));
  }
  return out;
}

function buildOptionsSnapshot(q) {
  const options = {};
  for (const key of OPTION_KEYS) {
    if (q && q[key] !== undefined && q[key] !== null) {
      options[key] = String(q[key]);
    }
  }
  return options;
}

/**
 * Grades an exam attempt strictly on the server and builds full per-question breakdown.
 */
function gradeAttempt({ questions, answers, questionTimeMs = [] }) {
  const totalQuestions = Array.isArray(questions) ? questions.length : 0;
  const normalizedAnswers = sanitizeAnswerArray(answers, totalQuestions);

  let attemptedCount = 0;
  let correctCount = 0;
  let wrongCount = 0;
  let skippedCount = 0;
  let marksScored = 0;
  const totalMarks = totalQuestions;
  const questionBreakdown = [];

  for (let i = 0; i < totalQuestions; i++) {
    const q = questions[i] || {};
    const correctAnswer = [
      ...new Set(
        (Array.isArray(q.correct) ? q.correct : [])
          .map((v) => String(v).trim().toLowerCase())
          .filter(Boolean)
      ),
    ].sort();
    const selectedAnswer = normalizedAnswers[i] || [];

    let status = "skipped";
    if (selectedAnswer.length > 0) {
      attemptedCount++;
      if (
        correctAnswer.length > 0 &&
        JSON.stringify(correctAnswer) === JSON.stringify(selectedAnswer)
      ) {
        status = "correct";
        correctCount++;
        marksScored += 1;
      } else {
        status = "wrong";
        wrongCount++;
      }
    } else {
      skippedCount++;
    }

    const rawMs = Array.isArray(questionTimeMs) ? Number(questionTimeMs[i]) || 0 : 0;
    const timeSpentSeconds = Math.max(0, Math.round(rawMs / 1000));

    questionBreakdown.push({
      questionIndex: i,
      question: String(q.question || `Question ${i + 1}`),
      options: buildOptionsSnapshot(q),
      selectedAnswer,
      correctAnswer,
      status,
      marksAwarded: status === "correct" ? 1 : 0,
      maxMarks: 1,
      timeSpentSeconds,
    });
  }

  const percentage =
    totalMarks > 0 ? Math.round((marksScored / totalMarks) * 100) : 0;

  return {
    totalQuestions,
    attemptedCount,
    correctCount,
    wrongCount,
    skippedCount,
    marksScored,
    totalMarks,
    percentage,
    questionBreakdown,
    normalizedAnswers,
  };
}

module.exports = {
  normalizeOptionSelection,
  sanitizeAnswerArray,
  gradeAttempt,
};
