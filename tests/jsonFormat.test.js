const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const jwt = require("jsonwebtoken");

process.env.JWT_SECRET =
  process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32
    ? process.env.JWT_SECRET
    : "test_jwt_secret_must_be_at_least_32_characters_long_12345";

const app = require("../server");
const { getJwtSecret } = require("../routes/auth");
const {
  parseExamQuestions,
  sanitizeQuestionsForStudent,
  scoreExamSubmission,
} = require("../server");
const {
  parseJsonContent,
  validateAndNormalizeQuestions,
  normalizeQuestions,
} = require("../utils/normalizeQuestions");
const { parsePdfQuestions } = require("../routes/uploadTest");
const Exam = require("../models/Test");
const StudentResponse = require("../models/StudentResponse");

let server;
let baseUrl;

function uploadMultipart(endpoint, { token, fields = {}, fileField = "json", fileName, fileContent }) {
  return new Promise((resolve, reject) => {
    const boundary = "----TestBoundary" + Date.now();
    const parts = [];

    for (const [k, v] of Object.entries(fields)) {
      parts.push(
        `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`
      );
    }

    if (fileName !== undefined) {
      parts.push(
        `--${boundary}\r\nContent-Disposition: form-data; name="${fileField}"; filename="${fileName}"\r\nContent-Type: application/json\r\n\r\n${fileContent}\r\n`
      );
    }

    parts.push(`--${boundary}--\r\n`);
    const bodyBuffer = Buffer.from(parts.join(""), "utf-8");

    const url = new URL(endpoint, baseUrl);
    const headers = {
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
      "Content-Length": bodyBuffer.length,
    };
    if (token) headers.Authorization = `Bearer ${token}`;

    const req = http.request(url, { method: "POST", headers }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        let json = null;
        try {
          json = JSON.parse(data);
        } catch {}
        resolve({ status: res.statusCode, text: data, json });
      });
    });

    req.on("error", reject);
    req.write(bodyBuffer);
    req.end();
  });
}

function requestJson(method, endpoint, body) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const url = new URL(endpoint, baseUrl);
    const headers = {};
    if (payload) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(payload);
    }
    const req = http.request(url, { method, headers }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        let json = null;
        try {
          json = JSON.parse(data);
        } catch {}
        resolve({ status: res.statusCode, text: data, json });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("JSON question format normalization and upload", () => {
  const origExamSave = Exam.prototype.save;
  const origExamFindOne = Exam.findOne;
  const origStudentSave = StudentResponse.prototype.save;

  before(async () => {
    await new Promise((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    Exam.prototype.save = origExamSave;
    Exam.findOne = origExamFindOne;
    StudentResponse.prototype.save = origStudentSave;
    await new Promise((resolve) => server.close(resolve));
  });

  it("normalizes abc.json nested options and correct_answer format", () => {
    const abcRaw = fs.readFileSync(path.join(__dirname, "../abc.json"), "utf-8");
    const parsed = parseJsonContent(abcRaw);
    const result = validateAndNormalizeQuestions(parsed);

    assert.equal(result.valid, true);
    assert.equal(result.questions.length, 10);
    assert.deepEqual(result.questions[0], {
      question: "Which organisation is India's national space agency?",
      a: "DRDO",
      b: "ISRO",
      c: "CSIR",
      d: "BARC",
      correct: ["b"],
    });
  });

  it("normalizes sql-quiz.json canonical format including MSQ", () => {
    const sqlRaw = fs.readFileSync(path.join(__dirname, "../sql-quiz.json"), "utf-8");
    const parsed = parseJsonContent(sqlRaw);
    const result = validateAndNormalizeQuestions(parsed);

    assert.equal(result.valid, true);
    assert.equal(result.questions.length, 20);
    assert.deepEqual(result.questions[7].correct, ["a", "b", "c"]);
  });

  it("supports UTF-8 BOM, array options, comma-separated answers, and option-text answers", () => {
    const bomJson = "\uFEFF" + JSON.stringify({
      questions: [
        {
          prompt: "Pick primes",
          choices: ["2", "3", "4", "6"],
          correct_answers: "A, B",
        },
        {
          text: "Capital of France?",
          A: "Berlin",
          B: "Paris",
          C: "Rome",
          D: "Madrid",
          answer: "Paris",
        },
      ],
    });

    const parsed = parseJsonContent(bomJson);
    const result = validateAndNormalizeQuestions(parsed);
    assert.equal(result.valid, true);
    assert.deepEqual(result.questions[0], {
      question: "Pick primes",
      a: "2",
      b: "3",
      c: "4",
      d: "6",
      correct: ["a", "b"],
    });
    assert.deepEqual(result.questions[1], {
      question: "Capital of France?",
      a: "Berlin",
      b: "Paris",
      c: "Rome",
      d: "Madrid",
      correct: ["b"],
    });
  });

  it("rejects empty or malformed JSON question payloads with clear errors", () => {
    assert.equal(validateAndNormalizeQuestions([]).valid, false);
    assert.equal(validateAndNormalizeQuestions({ foo: "bar" }).valid, false);

    const missingCorrect = validateAndNormalizeQuestions([
      { question: "Q1", a: "1", b: "2" },
    ]);
    assert.equal(missingCorrect.valid, false);
    assert.match(missingCorrect.error, /Question 1/);

    const badKey = validateAndNormalizeQuestions([
      { question: "Q1", options: { A: "1", B: "2" }, correct_answer: "D" },
    ]);
    assert.equal(badKey.valid, false);
  });

  it("uploads abc.json via /api/uploadTest and stores normalized questions", async () => {
    let savedDoc = null;
    Exam.prototype.save = async function () {
      savedDoc = this;
      return this;
    };

    const adminToken = jwt.sign(
      { id: "1", username: "admin", role: "admin" },
      getJwtSecret(),
      { expiresIn: "8h" }
    );
    const abcRaw = fs.readFileSync(path.join(__dirname, "../abc.json"), "utf-8");

    const uploadDir = path.join(__dirname, "../uploads");
    const beforeFiles = fs.existsSync(uploadDir) ? fs.readdirSync(uploadDir) : [];

    const res = await uploadMultipart("/api/uploadTest", {
      token: adminToken,
      fields: {
        name: "India Current Affairs 2026",
        uniqueCode: "INDIA2026",
        overallDuration: "15",
        cheatCount: "3",
        AllowingKeyboard: "true",
      },
      fileName: "abc.json",
      fileContent: abcRaw,
    });

    assert.equal(res.status, 200);
    assert.ok(savedDoc);

    const storedQuestions = JSON.parse(savedDoc.json);
    assert.equal(Array.isArray(storedQuestions), true);
    assert.equal(storedQuestions.length, 10);
    assert.equal(storedQuestions[0].b, "ISRO");
    assert.deepEqual(storedQuestions[0].correct, ["b"]);

    // Verify temporary multer file was cleaned up automatically in finally block
    const remainingFiles = fs.existsSync(uploadDir) ? fs.readdirSync(uploadDir) : [];
    assert.equal(remainingFiles.length, beforeFiles.length);
  });

  it("cleans up temp file on invalid JSON upload and returns JSON error on unsupported extension", async () => {
    const adminToken = jwt.sign(
      { id: "1", username: "admin", role: "admin" },
      getJwtSecret(),
      { expiresIn: "8h" }
    );
    const uploadDir = path.join(__dirname, "../uploads");
    const beforeCount = fs.existsSync(uploadDir) ? fs.readdirSync(uploadDir).length : 0;

    const badJsonRes = await uploadMultipart("/api/uploadTest", {
      token: adminToken,
      fields: { name: "Malformed", uniqueCode: "BAD1" },
      fileName: "broken.json",
      fileContent: "{ not valid json",
    });
    assert.equal(badJsonRes.status, 400);
    assert.match(badJsonRes.json.error, /Invalid JSON/i);

    const unsupportedRes = await uploadMultipart("/api/uploadTest", {
      token: adminToken,
      fields: { name: "Unsupported", uniqueCode: "BAD2" },
      fileName: "notes.txt",
      fileContent: "hello world",
    });
    assert.equal(unsupportedRes.status, 400);
    assert.equal(typeof unsupportedRes.json?.error, "string");
    assert.match(unsupportedRes.json.error, /Unsupported file type/i);

    const afterCount = fs.existsSync(uploadDir) ? fs.readdirSync(uploadDir).length : 0;
    assert.equal(afterCount, beforeCount);
  });

  it("parses PDF questions with Q1./Q2: headers, A./b) options, multi-line text, and MSQ answers", () => {
    const pdfText = `
Q1. Which protocol is stateless
and used on port 80?
A. HTTP
of the web
B. FTP
C. SSH
D. SMTP
Answer: a

q2: Select prime numbers:
a) 2
b) 3
c) 4
d) 6
Ans: A, B
`;
    const parsed = parsePdfQuestions(pdfText);
    assert.equal(parsed.valid, true);
    assert.equal(parsed.questions.length, 2);
    assert.equal(parsed.questions[0].question, "Which protocol is stateless and used on port 80?");
    assert.equal(parsed.questions[0].a, "HTTP of the web");
    assert.deepEqual(parsed.questions[0].correct, ["a"]);
    assert.deepEqual(parsed.questions[1].correct, ["a", "b"]);
  });

  it("returns 400 when /api/uploadTest receives invalid question structure JSON", async () => {
    const adminToken = jwt.sign(
      { id: "1", username: "admin", role: "admin" },
      getJwtSecret(),
      { expiresIn: "8h" }
    );

    const res = await uploadMultipart("/api/uploadTest", {
      token: adminToken,
      fields: {
        name: "Bad Quiz",
        uniqueCode: "BAD123",
      },
      fileName: "bad.json",
      fileContent: JSON.stringify({ title: "Empty", questions: [] }),
    });

    assert.equal(res.status, 400);
    assert.match(res.json.error, /non-empty array/i);
  });

  it("serves and scores legacy unnormalized abc.json stored in DB", async () => {
    const abcRaw = fs.readFileSync(path.join(__dirname, "../abc.json"), "utf-8");
    Exam.findOne = async () => ({
      _id: "exam-abc",
      name: "India Current Affairs Quiz 2026",
      description: "Current affairs",
      date: new Date(),
      overallDuration: 15,
      perQuestionDuration: null,
      Rules: "",
      cheatCount: 3,
      AllowingKeyboard: true,
      isLive: true,
      uniqueCode: "INDIA2026",
      json: abcRaw,
    });
    StudentResponse.prototype.save = async function () {
      return this;
    };

    const parsed = parseExamQuestions(abcRaw);
    assert.equal(parsed.length, 10);
    const sanitized = sanitizeQuestionsForStudent(parsed);
    assert.equal(sanitized[0].b, "ISRO");
    assert.equal("correct" in sanitized[0], false);

    const examRes = await requestJson(
      "GET",
      "/api/examByName/India%20Current%20Affairs%20Quiz%202026"
    );
    assert.equal(examRes.status, 200);
    assert.equal(examRes.json.questions.length, 10);
    assert.equal(examRes.json.questions[0].b, "ISRO");

    const submitRes = await requestJson("POST", "/submit", {
      name: "Test Student",
      branch: "CSE",
      year: 2,
      email: "student@example.com",
      uniqueCode: "INDIA2026",
      examName: "India Current Affairs Quiz 2026",
      cheatCount: 0,
      answers: [
        ["b"],
        ["a"],
        ["c"],
        ["d"],
        ["d"],
        ["b"],
        ["b"],
        ["c"],
        ["a"],
        ["c"],
      ],
    });
    assert.equal(submitRes.status, 200);
    assert.equal(submitRes.json.correctAnswers, 10);
    assert.equal(submitRes.json.score, 100);
    assert.equal(submitRes.json.totalQuestions, 10);

    // Also verify case-insensitive scoring directly
    const scored = scoreExamSubmission(
      [{ question: "Q1", a: "1", b: "2", correct: ["B"] }],
      [["b"]]
    );
    assert.deepEqual(scored, { correctAnswers: 1, scorePercentage: 100, totalQuestions: 1 });
  });
});
