const OPTION_KEYS = ["a", "b", "c", "d"];

/**
 * Parses a JSON string, stripping any leading UTF-8 BOM.
 */
function parseJsonContent(text) {
  if (typeof text !== "string") {
    throw new SyntaxError("JSON content must be a string.");
  }
  const cleaned = text.replace(/^\uFEFF/, "").trim();
  return JSON.parse(cleaned);
}

/**
 * Extracts the raw question array from supported root shapes:
 * - Top-level array: [...]
 * - Wrapper object: { questions: [...] } / { data: [...] } / { items: [...] } / { quiz: [...] }
 */
function extractQuestionArray(parsed) {
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (parsed && typeof parsed === "object") {
    for (const key of ["questions", "data", "items", "quiz"]) {
      if (Array.isArray(parsed[key])) {
        return parsed[key];
      }
    }
  }
  return null;
}

function pickQuestionText(item) {
  for (const key of ["question", "prompt", "text", "title"]) {
    const val = item[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return "";
}

function extractOptions(item) {
  const options = {};
  const nested =
    item.options && typeof item.options === "object"
      ? item.options
      : item.choices && typeof item.choices === "object"
      ? item.choices
      : null;

  if (Array.isArray(nested)) {
    nested.slice(0, OPTION_KEYS.length).forEach((val, idx) => {
      if (val !== undefined && val !== null && String(val).trim() !== "") {
        options[OPTION_KEYS[idx]] = String(val).trim();
      }
    });
  } else if (nested) {
    for (const [rawKey, val] of Object.entries(nested)) {
      const normalizedKey = rawKey.trim().toLowerCase();
      if (
        OPTION_KEYS.includes(normalizedKey) &&
        val !== undefined &&
        val !== null &&
        String(val).trim() !== ""
      ) {
        options[normalizedKey] = String(val).trim();
      }
    }
  }

  for (const key of OPTION_KEYS) {
    if (options[key] !== undefined) continue;
    const val = item[key] !== undefined ? item[key] : item[key.toUpperCase()];
    if (val !== undefined && val !== null && String(val).trim() !== "") {
      options[key] = String(val).trim();
    }
  }

  return options;
}

function resolveSingleCorrectToken(token, options) {
  if (token === undefined || token === null) return null;
  const raw = String(token).trim();
  if (!raw) return null;

  const keyCandidate = raw.replace(/[).:\]]+$/, "").toLowerCase();
  if (OPTION_KEYS.includes(keyCandidate) && options[keyCandidate] !== undefined) {
    return keyCandidate;
  }

  // Fallback: match against option text (exact first, then case-insensitive)
  for (const key of OPTION_KEYS) {
    if (options[key] === raw) {
      return key;
    }
  }
  const lowerRaw = raw.toLowerCase();
  for (const key of OPTION_KEYS) {
    if (options[key] !== undefined && options[key].toLowerCase() === lowerRaw) {
      return key;
    }
  }

  return null;
}

function extractCorrectKeys(item, options) {
  const rawCorrect =
    item.correct ??
    item.correct_answer ??
    item.correct_answers ??
    item.correctAnswer ??
    item.correctAnswers ??
    item.correct_option ??
    item.correctOption ??
    item.answer ??
    item.answers;

  if (rawCorrect === undefined || rawCorrect === null) {
    return [];
  }

  const tokens = [];
  if (Array.isArray(rawCorrect)) {
    for (const entry of rawCorrect) {
      tokens.push(entry);
    }
  } else if (typeof rawCorrect === "string") {
    const trimmed = rawCorrect.trim();
    // Try direct match first (e.g. a single option text containing commas)
    const direct = resolveSingleCorrectToken(trimmed, options);
    if (direct) {
      tokens.push(trimmed);
    } else if (/[,;]/.test(trimmed)) {
      for (const part of trimmed.split(/[,;]+/)) {
        if (part.trim()) tokens.push(part.trim());
      }
    } else {
      tokens.push(trimmed);
    }
  } else {
    tokens.push(rawCorrect);
  }

  const resolved = [];
  for (const token of tokens) {
    const key = resolveSingleCorrectToken(token, options);
    if (!key) {
      return null; // signals an invalid/unmatched answer token
    }
    if (!resolved.includes(key)) {
      resolved.push(key);
    }
  }

  return resolved;
}

function normalizeSingleQuestion(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return { error: "Each question must be an object." };
  }

  const question = pickQuestionText(item);
  if (!question) {
    return { error: "Missing question text." };
  }

  const options = extractOptions(item);
  if (Object.keys(options).length < 2) {
    return { error: "Must include at least 2 options (a-d or options.A-D)." };
  }

  const correct = extractCorrectKeys(item, options);
  if (!correct || correct.length === 0) {
    return { error: "Missing or invalid correct answer." };
  }

  return {
    question: {
      question,
      ...options,
      correct,
    },
  };
}

/**
 * Validates and normalizes a parsed JSON payload for upload.
 * Fails fast with a descriptive error if any question is malformed.
 */
function validateAndNormalizeQuestions(parsed) {
  const rawList = extractQuestionArray(parsed);
  if (!rawList || rawList.length === 0) {
    return {
      valid: false,
      error:
        "JSON must contain a non-empty array of questions or an object with a 'questions' array.",
    };
  }

  const normalized = [];
  for (let i = 0; i < rawList.length; i++) {
    const result = normalizeSingleQuestion(rawList[i]);
    if (result.error) {
      return {
        valid: false,
        error: `Question ${i + 1}: ${result.error}`,
      };
    }
    normalized.push(result.question);
  }

  return { valid: true, questions: normalized };
}

/**
 * Tolerantly parses and normalizes stored exam JSON (string, array, or object).
 */
function normalizeQuestions(rawJson) {
  let parsed = rawJson;
  if (typeof rawJson === "string") {
    try {
      parsed = parseJsonContent(rawJson);
    } catch {
      return [];
    }
  }

  const rawList = extractQuestionArray(parsed);
  if (!rawList) return [];

  const normalized = [];
  for (const item of rawList) {
    const result = normalizeSingleQuestion(item);
    if (result.question) {
      normalized.push(result.question);
    }
  }
  return normalized;
}

module.exports = {
  parseJsonContent,
  extractQuestionArray,
  validateAndNormalizeQuestions,
  normalizeQuestions,
};
