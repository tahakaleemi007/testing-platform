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
const upload = multer({ storage });

router.post("/", requireAdmin, upload.single("json"), async (req, res) => {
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
      await fs.unlink(req.file.path).catch(() => {});
      return res.status(400).json({ error: "Cheat count must be a non-negative number." });
    }

    const parsedOverall = overallDuration ? parseInt(overallDuration, 10) : null;
    if (overallDuration && (isNaN(parsedOverall) || parsedOverall <= 0)) {
      await fs.unlink(req.file.path).catch(() => {});
      return res.status(400).json({ error: "Overall duration must be a positive number." });
    }

    const parsedPerQ = perQuestionDuration ? parseInt(perQuestionDuration, 10) : null;
    if (perQuestionDuration && (isNaN(parsedPerQ) || parsedPerQ <= 0)) {
      await fs.unlink(req.file.path).catch(() => {});
      return res.status(400).json({ error: "Per-question duration must be a positive number." });
    }

    let jsonString = "";

    if (req.file) {
      const fileExt = path.extname(req.file.originalname).toLowerCase();

      if (fileExt === ".json") {
        // Read uploaded JSON file, parse, and normalize to canonical question format
        const fileContent = await fs.readFile(req.file.path, "utf-8");
        let parsedJson;
        try {
          parsedJson = parseJsonContent(fileContent);
        } catch (parseErr) {
          await fs.unlink(req.file.path).catch(() => {});
          return res.status(400).json({ error: "Invalid JSON file content." });
        }

        const validation = validateAndNormalizeQuestions(parsedJson);
        if (!validation.valid) {
          await fs.unlink(req.file.path).catch(() => {});
          return res.status(400).json({ error: validation.error });
        }
        jsonString = JSON.stringify(validation.questions);
      } else if (fileExt === ".pdf") {
        // Ensure file is completely written before parsing
        await new Promise(resolve => setTimeout(resolve, 100));

        // Read and parse PDF file
        const pdfBuffer = await fs.readFile(req.file.path);
        const data = await pdfParse(pdfBuffer);
        const text = data.text;

        // Improved parser: handles empty lines, trims spaces
        const questions = [];
        const questionBlocks = text.split(/Q\d+:/).slice(1);
        questionBlocks.forEach(block => {
          const lines = block
            .split("\n")
            .map(line => line.trim())
            .filter(line => line.length > 0);

          if (!lines.length) return;

          const questionText = lines[0];
          const options = {};
          let correct = [];
          lines.slice(1).forEach(line => {
            if (line.startsWith("a)")) options.a = line.slice(2).trim();
            if (line.startsWith("b)")) options.b = line.slice(2).trim();
            if (line.startsWith("c)")) options.c = line.slice(2).trim();
            if (line.startsWith("d)")) options.d = line.slice(2).trim();
            if (line.toLowerCase().startsWith("answer:")) {
              const ans = line.split(":")[1];
              if (ans) correct = [ans.trim()];
            }
          });

          if (
            questionText &&
            (options.a || options.b || options.c || options.d) &&
            correct.length
          ) {
            questions.push({
              question: questionText,
              ...options,
              correct,
            });
          }
        });

        if (questions.length === 0) {
          await fs.unlink(req.file.path).catch(() => {});
          return res.status(400).json({
            error: "No valid questions found in PDF. Use Q1: ... a) ... Answer: ... format.",
          });
        }

        jsonString = JSON.stringify(questions);
      } else {
        await fs.unlink(req.file.path).catch(() => {});
        return res
          .status(400)
          .json({ error: "Unsupported file type. Only JSON and PDF are allowed." });
      }
    }

    const testData = new Test({
      username,
      name: name.trim(),
      description,
      date: date || new Date(),
      filePath: req.file.path,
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

    res.status(200).json({ message: "Test created successfully", data: testData });
  } catch (err) {
    console.error("Upload Test Error:", err);
    
    // More detailed error responses
    if (err.name === 'ValidationError') {
      const errors = Object.values(err.errors).map(e => e.message);
      return res.status(400).json({ error: `Validation Error: ${errors.join(', ')}` });
    }
    
    if (err.code === 11000) {
      return res.status(409).json({ error: "A test with this name already exists for this user." });
    }
    
    res.status(500).json({ error: `Server Error: ${err.message}` });
  }
});

module.exports = router;
