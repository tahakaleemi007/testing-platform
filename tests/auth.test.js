const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");

process.env.JWT_SECRET =
  process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32
    ? process.env.JWT_SECRET
    : "test_jwt_secret_must_be_at_least_32_characters_long_12345";
process.env.LOGIN_RATE_LIMIT_MAX = "5";
process.env.LOGIN_RATE_LIMIT_WINDOW_MS = "60000";

const app = require("../server");
const { getJwtSecret, clearLoginRateLimit } = require("../routes/auth");
const { sanitizeQuestionsForStudent, scoreExamSubmission } = require("../server");
const User = require("../models/User");
const Exam = require("../models/Test");
const AttemptSession = require("../models/AttemptSession");
const StudentResponse = require("../models/StudentResponse");

let server;
let baseUrl;

function request(method, path, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const reqHeaders = { ...headers };
    let payload = null;
    if (body !== undefined) {
      payload = typeof body === "string" ? body : JSON.stringify(body);
      reqHeaders["Content-Type"] = reqHeaders["Content-Type"] || "application/json";
      reqHeaders["Content-Length"] = Buffer.byteLength(payload);
    }

    const req = http.request(url, { method, headers: reqHeaders }, (res) => {
      let data = "";
      res.on("data", (chunk) => {
        data += chunk;
      });
      res.on("end", () => {
        let json = null;
        try {
          json = JSON.parse(data);
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text: data, json });
      });
    });

    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("Admin auth, route protection, and student endpoint sanitization", () => {
  const origUserFindOne = User.findOne;
  const origExamFindOne = Exam.findOne;
  const origExamFind = Exam.find;
  const origExamFindById = Exam.findById;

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
    User.findOne = origUserFindOne;
    Exam.findOne = origExamFindOne;
    Exam.find = origExamFind;
    Exam.findById = origExamFindById;
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect().catch(() => {});
  });

  beforeEach(() => {
    clearLoginRateLimit();
  });

  it("returns 401 for unauthenticated requests to every admin endpoint", async () => {
    const checks = [
      ["POST", "/api/uploadTest"],
      ["POST", "/api/getAllTests"],
      ["PATCH", "/api/updateTest/507f1f77bcf86cd799439011"],
      ["DELETE", "/api/deleteTest/507f1f77bcf86cd799439011"],
      ["PATCH", "/api/toggleLive/507f1f77bcf86cd799439011"],
      ["GET", "/api/exam/admin"],
      ["GET", "/api/auth/verify"],
    ];

    for (const [method, endpoint] of checks) {
      const res = await request(method, endpoint);
      assert.equal(
        res.status,
        401,
        `Expected 401 for ${method} ${endpoint}, got ${res.status}`
      );
    }
  });

  it("returns 401 for invalid or non-admin JWT tokens", async () => {
    const badRes = await request("POST", "/api/getAllTests", {
      headers: { Authorization: "Bearer not.a.valid.jwt" },
    });
    assert.equal(badRes.status, 401);

    const nonAdminToken = jwt.sign(
      { id: "123", username: "student", role: "student" },
      getJwtSecret(),
      { expiresIn: "10h" }
    );
    const roleRes = await request("POST", "/api/getAllTests", {
      headers: { Authorization: `Bearer ${nonAdminToken}` },
    });
    assert.equal(roleRes.status, 401);
  });

  it("removes signup endpoint completely", async () => {
    const res = await request("POST", "/api/auth/signup", {
      body: { username: "attacker", password: "password123" },
    });
    assert.equal(res.status, 404);
  });

  it("validates that username and password are strings on /api/auth/login", async () => {
    const res1 = await request("POST", "/api/auth/login", {
      body: { username: { $ne: "" }, password: "secret" },
    });
    assert.equal(res1.status, 400);

    const res2 = await request("POST", "/api/auth/login", {
      body: { username: "admin", password: ["array"] },
    });
    assert.equal(res2.status, 400);
  });

  it("issues an admin JWT with 8-12h expiry and verifies it", async () => {
    const passwordHash = await bcrypt.hash("StrongTestPass123!", 8);
    User.findOne = async ({ username }) =>
      username === "admin" ? { _id: "admin-id-1", username: "admin", password: passwordHash } : null;

    const loginRes = await request("POST", "/api/auth/login", {
      body: { username: "admin", password: "StrongTestPass123!" },
    });
    assert.equal(loginRes.status, 200);
    assert.ok(loginRes.json.token);
    assert.equal(loginRes.json.username, "admin");

    const decoded = jwt.verify(loginRes.json.token, getJwtSecret());
    assert.equal(decoded.role, "admin");
    assert.equal(decoded.username, "admin");
    const ttlHours = (decoded.exp - decoded.iat) / 3600;
    assert.ok(ttlHours >= 8 && ttlHours <= 12, `Expected 8-12h TTL, got ${ttlHours}h`);

    const verifyRes = await request("GET", "/api/auth/verify", {
      headers: { Authorization: `Bearer ${loginRes.json.token}` },
    });
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.json.valid, true);
  });

  it("rate limits /api/auth/login after exceeding max attempts", async () => {
    User.findOne = async () => null;
    for (let i = 0; i < 5; i++) {
      const r = await request("POST", "/api/auth/login", {
        body: { username: "admin", password: "wrong" },
      });
      assert.equal(r.status, 401);
    }
    const blocked = await request("POST", "/api/auth/login", {
      body: { username: "admin", password: "wrong" },
    });
    assert.equal(blocked.status, 429);
    assert.ok(blocked.headers["retry-after"]);
  });

  it("enforces a strong JWT_SECRET (>= 32 chars)", () => {
    const prev = process.env.JWT_SECRET;
    process.env.JWT_SECRET = "too-short";
    assert.throws(() => getJwtSecret(), /at least 32 characters/);
    process.env.JWT_SECRET = prev;
  });

  it("does not expose correct answers or uniqueCode on student endpoints", async () => {
    const sampleQuestions = [
      { question: "Q1", a: "1", b: "2", c: "3", d: "4", correct: ["b"] },
      { question: "Q2", a: "x", b: "y", c: "z", d: "w", correct: ["a", "c"] },
    ];
    Exam.findOne = async () => ({
      _id: "exam1",
      name: "SQL Fundamentals Quiz",
      description: "SQL test",
      date: new Date(),
      overallDuration: 20,
      perQuestionDuration: null,
      Rules: "Rules",
      cheatCount: 3,
      AllowingKeyboard: true,
      isLive: true,
      uniqueCode: "SECRET_CODE",
      json: JSON.stringify(sampleQuestions),
    });

    const res = await request("GET", "/api/examByName/SQL%20Fundamentals%20Quiz");
    assert.equal(res.status, 200);
    assert.equal(res.json.uniqueCode, undefined);
    assert.equal(res.json.json, undefined);
    assert.equal(res.json.questions.length, 2);
    assert.equal(res.json.questions[0].correct, undefined);
    assert.equal(res.json.questions[0].isMultiple, false);
    assert.equal(res.json.questions[1].correct, undefined);
    assert.equal(res.json.questions[1].isMultiple, true);
    assert.equal(res.text.includes("SECRET_CODE"), false);
    assert.equal(res.text.includes('"correct"'), false);
  });

  it("sanitizes questions and scores submissions accurately server-side", () => {
    const bank = [
      { question: "1", a: "A", b: "B", c: "C", d: "D", correct: ["b"] },
      { question: "2", a: "A", b: "B", c: "C", d: "D", correct: ["a", "c"] },
    ];
    const sanitized = sanitizeQuestionsForStudent(bank);
    assert.equal("correct" in sanitized[0], false);
    assert.equal(sanitized[1].isMultiple, true);

    const graded = scoreExamSubmission(bank, [["b"], ["c", "a"]]);
    assert.deepEqual(graded, { correctAnswers: 2, scorePercentage: 100, totalQuestions: 2 });
  });

  it("updates test metadata via PATCH /api/updateTest/:id and cascades examName rename", async () => {
    const adminToken = jwt.sign(
      { id: "admin-1", username: "admin", role: "admin" },
      getJwtSecret(),
      { expiresIn: "8h" }
    );
    const mockExam = {
      _id: "507f1f77bcf86cd799439011",
      name: "Old Name",
      description: "Old desc",
      uniqueCode: "OLD123",
      overallDuration: 15,
      perQuestionDuration: null,
      cheatCount: 3,
      AllowingKeyboard: false,
      Rules: "",
      isLive: true,
      async save() { return this; },
    };
    Exam.findById = async (id) => (id === mockExam._id ? mockExam : null);

    const origSessionUpdateMany = AttemptSession.updateMany;
    const origRespUpdateMany = StudentResponse.updateMany;
    const cascadeCalls = [];
    AttemptSession.updateMany = async (filter, update) => {
      cascadeCalls.push({ model: "AttemptSession", filter, update });
      return { modifiedCount: 1 };
    };
    StudentResponse.updateMany = async (filter, update) => {
      cascadeCalls.push({ model: "StudentResponse", filter, update });
      return { modifiedCount: 2 };
    };

    try {
      const badRes = await request("PATCH", `/api/updateTest/${mockExam._id}`, {
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { name: "", uniqueCode: "NEW123" },
      });
      assert.equal(badRes.status, 400);

      const notFoundRes = await request("PATCH", "/api/updateTest/507f1f77bcf86cd799439099", {
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { name: "New Name", uniqueCode: "NEW123" },
      });
      assert.equal(notFoundRes.status, 404);

      const okRes = await request("PATCH", `/api/updateTest/${mockExam._id}`, {
        headers: { Authorization: `Bearer ${adminToken}` },
        body: {
          name: "Updated Quiz",
          description: "Updated desc",
          uniqueCode: "NEW2026",
          overallDuration: null,
          perQuestionDuration: 45,
          cheatCount: 5,
          AllowingKeyboard: true,
          Rules: "Stay focused",
          isLive: false,
        },
      });
      assert.equal(okRes.status, 200);
      assert.equal(okRes.json.success, true);
      assert.equal(mockExam.name, "Updated Quiz");
      assert.equal(mockExam.uniqueCode, "NEW2026");
      assert.equal(mockExam.overallDuration, null);
      assert.equal(mockExam.perQuestionDuration, 45);
      assert.equal(mockExam.cheatCount, 5);
      assert.equal(mockExam.AllowingKeyboard, true);
      assert.equal(mockExam.isLive, false);

      assert.equal(cascadeCalls.length, 2);
      assert.equal(cascadeCalls[0].update.$set.examName, "Updated Quiz");
      assert.equal(cascadeCalls[1].update.$set.examName, "Updated Quiz");
    } finally {
      AttemptSession.updateMany = origSessionUpdateMany;
      StudentResponse.updateMany = origRespUpdateMany;
    }
  });

  it("supports partial keyword search on GET /api/tests/live?q=... without leaking secrets", async () => {
    Exam.find = async () => [
      {
        _id: "e1",
        name: "SQL Fundamentals Quiz",
        description: "Joins and indexes",
        uniqueCode: "SECRET1",
        json: JSON.stringify([{ question: "Q1", a: "1", b: "2", correct: ["a"] }]),
        isLive: true,
      },
      {
        _id: "e2",
        name: "Python Basics",
        description: "Lists and dicts",
        uniqueCode: "SECRET2",
        json: JSON.stringify([{ question: "Q2", a: "1", b: "2", correct: ["b"] }]),
        isLive: true,
      },
    ];

    const res = await request("GET", "/api/tests/live?q=sql");
    assert.equal(res.status, 200);
    assert.equal(Array.isArray(res.json), true);
    assert.equal(res.json.length, 1);
    assert.equal(res.json[0].name, "SQL Fundamentals Quiz");
    assert.equal(res.json[0].uniqueCode, undefined);
    assert.equal(res.json[0].json, undefined);
  });

  it("returns 503 on DB-backed API routes when DB connection fails while keeping /api/health and / responsive", async () => {
    const prevMongoUri = process.env.MONGO_URI;
    const origConnect = mongoose.connect;

    process.env.MONGO_URI = "mongodb://127.0.0.1:27017/unavailable_db";
    mongoose.connect = async () => {
      throw new Error("Connection refused");
    };

    try {
      const healthRes = await request("GET", "/api/health");
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.json.status, "ok");
      assert.equal(healthRes.json.dbConnected, false);

      const pageRes = await request("GET", "/");
      assert.equal(pageRes.status, 200);

      const apiRes = await request("GET", "/api/tests/live");
      assert.equal(apiRes.status, 503);
      assert.equal(apiRes.json.error, "Database unavailable");

      const submitRes = await request("POST", "/submit", { body: {} });
      assert.equal(submitRes.status, 503);
      assert.equal(submitRes.json.error, "Database unavailable");
    } finally {
      mongoose.connect = origConnect;
      if (prevMongoUri === undefined) {
        delete process.env.MONGO_URI;
      } else {
        process.env.MONGO_URI = prevMongoUri;
      }
    }
  });
});
