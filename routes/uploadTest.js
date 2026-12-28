const express = require("express");
const router = express.Router();
const multer = require("multer");
const path = require("path");
const Test = require("../models/Test");
const fs = require("fs").promises;
const fsSync = require("fs"); // for sync folder checks
const pdfParse = require("pdf-parse");
const { requireAdmin } = require("./auth");
const {
  parseJsonContent,
  validateAndNormalizeQuestions,
} = require("../utils/normalizeQuestions");

// Setup file upload destination
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const uploadDir = process.env.VERCEL
      ? "/tmp/uploads"
      : path.join(__dirname, "../uploads");
    if (!fsSync.existsSync(uploadDir)) {
      fsSync.mkdirSync(uploadDir, { recursive: true });
    }
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
    cb(null, uniqueSuffix + path.extname(file.originalname));
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    if (ext !== ".json" && ext !== ".pdf") {
      const err = new Error("Unsupported file type. Only .json and .pdf files are allowed.");
      err.status = 400;
      return cb(err);
    }
    cb(null, true);
  },
});

/**
 * Parse extracted PDF text supporting Q1./Q1:/1. headers, a)/a./A)/(a) options,
 * multi-line question stems & options, and Answer:/Ans: lines (including MSQ).
 */
function parsePdfQuestions(rawText) {
  const lines = String(rawText || "")
    .replace(/\r\n?/g, "\n")
    .split("\n");

  const questionHeaderRe = /^\s*(?:Q(?:uestion)?\s*#?\s*)?(\d+)\s*[:.)\-]\s*(.*)$/i;
  const strictQRe = /^\s*Q(?:uestion)?\s*#?\s*\d+\s*[:.)\-]\s*(.*)$/i;
  const hasExplicitQPrefix = lines.some((l) => strictQRe.test(l));
  const activeHeaderRe = hasExplicitQPrefix ? strictQRe : questionHeaderRe;

  const optionRe = /^\s*\(?([a-d])\)?[).:]\s*(.+)$/i;
  const parenOptionRe = /^\s*\(([a-d])\)\s+(.+)$/i;
  const answerRe = /^\s*(?:answer|ans|correct(?:\s+answer)?)\s*[:\-]\s*(.+)$/i;

  const blocks = [];
  let current = null;
  let activeOptionKey = null;

  const flushCurrent = () => {
    if (!current) return;
    current.question = current.questionLines.join(" ").replace(/\s+/g, " ").trim();
    const cleaned = {
      question: current.question,
      ...(current.options.a ? { a: current.options.a } : {}),
      ...(current.options.b ? { b: current.options.b } : {}),
      ...(current.options.c ? { c: current.options.c } : {}),
      ...(current.options.d ? { d: current.options.d } : {}),
      correct: current.answerRaw,
    };
    blocks.push(cleaned);
    current = null;
    activeOptionKey = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      activeOptionKey = null;
      continue;
    }

    const qMatch = activeHeaderRe.exec(trimmed);
    if (qMatch && !optionRe.test(trimmed) && !parenOptionRe.test(trimmed)) {
      flushCurrent();
      const stem = hasExplicitQPrefix ? qMatch[1] : qMatch[2];
      current = {
        questionLines: stem ? [stem.trim()] : [],
        options: {},
        answerRaw: "",
      };
      continue;
    }

    if (!current) continue;

    const ansMatch = answerRe.exec(trimmed);
    if (ansMatch) {
      current.answerRaw = ansMatch[1].trim();
      activeOptionKey = null;
      continue;
    }

    const optMatch = optionRe.exec(trimmed) || parenOptionRe.exec(trimmed);
    if (optMatch) {
      const key = optMatch[1].toLowerCase();
      current.options[key] = optMatch[2].trim();
      activeOptionKey = key;
      continue;
    }

    if (activeOptionKey && current.options[activeOptionKey]) {
      current.options[activeOptionKey] = `${current.options[activeOptionKey]} ${trimmed}`.trim();
    } else if (!current.answerRaw && Object.keys(current.options).length === 0) {
      current.questionLines.push(trimmed);
    }
  }

  flushCurrent();

  const candidateList = blocks.filter(
    (b) => b.question && (b.a || b.b || b.c || b.d) && b.correct
  );
  if (candidateList.length === 0) {
    return {
      valid: false,
      questions: [],
      error:
        "No valid questions found in PDF. Use Q1:/Q1. ... a)/a. ... Answer: <letter> format.",
    };
  }

  const normalized = validateAndNormalizeQuestions(candidateList);
  if (!normalized.valid) {
    return { valid: false, questions: [], error: normalized.error };
  }
  return { valid: true, questions: normalized.questions };
}

function handleUploadMiddleware(req, res, next) {
  upload.single("json")(req, res, (err) => {
    if (!err) return next();
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({ error: "Uploaded file is too large (max 10 MB)." });
    }
    return res.status(err.status || 400).json({ error: err.message || "Invalid file upload." });
  });
}

router.post("/", requireAdmin, handleUploadMiddleware, async (req, res) => {
  try {
    const username = req.admin.username;

    const {
      name,
      description,
      date,
      overallDuration,
      perQuestionDuration,
      Rules,
      AllowingKeyboard,
      cheatCount,
      uniqueCode,
    } = req.body;

    // Validation
    if (!name || name.trim() === "") {
      return res.status(400).json({ error: "Test name is required." });
    }

    if (!uniqueCode || uniqueCode.trim() === "") {
      return res.status(400).json({ error: "Unique code is required." });
    }

    if (!req.file) {
      return res.status(400).json({ error: "No file uploaded." });
    }

    const parsedCheatCount = parseInt(cheatCount, 10);
    if (cheatCount !== undefined && cheatCount !== "" && (isNaN(parsedCheatCount) || parsedCheatCount < 0)) {
      return res.status(400).json({ error: "Cheat count must be a non-negative number." });
    }

    const parsedOverall = overallDuration ? parseInt(overallDuration, 10) : null;
    if (overallDuration && (isNaN(parsedOverall) || parsedOverall <= 0)) {
      return res.status(400).json({ error: "Overall duration must be a positive number." });
    }

    const parsedPerQ = perQuestionDuration ? parseInt(perQuestionDuration, 10) : null;
    if (perQuestionDuration && (isNaN(parsedPerQ) || parsedPerQ <= 0)) {
      return res.status(400).json({ error: "Per-question duration must be a positive number." });
    }

    let jsonString = "";
    const fileExt = path.extname(req.file.originalname).toLowerCase();

    if (fileExt === ".json") {
      // Read uploaded JSON file, parse, and normalize to canonical question format
      const fileContent = await fs.readFile(req.file.path, "utf-8");
      let parsedJson;
      try {
        parsedJson = parseJsonContent(fileContent);
      } catch (parseErr) {
        return res.status(400).json({ error: "Invalid JSON file content." });
      }

      const validation = validateAndNormalizeQuestions(parsedJson);
      if (!validation.valid) {
        return res.status(400).json({ error: validation.error });
      }

      jsonString = JSON.stringify(validation.questions);
    } else if (fileExt === ".pdf") {
      const pdfBuffer = await fs.readFile(req.file.path);
      const data = await pdfParse(pdfBuffer);
      const parsedPdf = parsePdfQuestions(data.text);
      if (!parsedPdf.valid) {
        return res.status(400).json({ error: parsedPdf.error });
      }
      jsonString = JSON.stringify(parsedPdf.questions);
    } else {
      return res
        .status(400)
        .json({ error: "Unsupported file type. Only JSON and PDF are allowed." });
    }

    const testData = new Test({
      username,
      name: name.trim(),
      description,
      date: date || new Date(),
      fileType: req.file.mimetype,
      json: jsonString,
      overallDuration: parsedOverall,
      perQuestionDuration: parsedPerQ,
      Rules,
      uniqueCode: uniqueCode.trim(),
      AllowingKeyboard: AllowingKeyboard === "true" || AllowingKeyboard === "yes",
      cheatCount: !isNaN(parsedCheatCount) && parsedCheatCount >= 0 ? parsedCheatCount : 0,
      isLive: true,
    });

    await testData.save();

    return res.status(200).json({ message: "Test created successfully", data: testData });
  } catch (err) {
    console.error("Upload Test Error:", err);

    if (err.name === "ValidationError") {
      const errors = Object.values(err.errors).map((e) => e.message);
      return res.status(400).json({ error: `Validation Error: ${errors.join(", ")}` });
    }

    if (err.code === 11000) {
      return res.status(409).json({ error: "A test with this name already exists for this user." });
    }

    return res.status(500).json({ error: `Server Error: ${err.message}` });
  } finally {
    if (req.file && req.file.path) {
      await fs.unlink(req.file.path).catch(() => {});
    }
  }
});

module.exports = router;
module.exports.parsePdfQuestions = parsePdfQuestions;
