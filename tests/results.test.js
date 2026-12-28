const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const jwt = require("jsonwebtoken");

process.env.JWT_SECRET =
  process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32
    ? process.env.JWT_SECRET
    : "test_jwt_secret_must_be_at_least_32_characters_long_12345";

const app = require("../server");
const { getJwtSecret } = require("../routes/auth");
const { gradeAttempt } = require("../utils/attemptScoring");
const { normalizeAttemptRecord, queryAttempts } = require("../utils/resultsQuery");
const Exam = require("../models/Test");
const AttemptSession = require("../models/AttemptSession");
const StudentResponse = require("../models/StudentResponse");
const CheatEvent = require("../models/CheatEvent");

function getPathValue(obj, dotPath) {
  return dotPath.split(".").reduce((acc, part) => (acc == null ? undefined : acc[part]), obj);
}

function setPathValue(obj, dotPath, value) {
  const parts = dotPath.split(".");
  let curr = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    if (curr[key] == null || typeof curr[key] !== "object") {
      curr[key] = /^\d+$/.test(parts[i + 1]) ? [] : {};
    }
    curr = curr[key];
  }
  curr[parts[parts.length - 1]] = value;
}

function matchesSessionFilter(doc, filter = {}) {
  for (const [k, cond] of Object.entries(filter)) {
    const val = getPathValue(doc, k);
    if (cond && typeof cond === "object" && !Array.isArray(cond) && !(cond instanceof Date)) {
      if ("$ne" in cond && val === cond.$ne) return false;
      continue;
    }
    if (k === "_id") {
      if (String(val) !== String(cond)) return false;
    } else if (val !== cond) {
      return false;
    }
  }
  return true;
}

function applyAtomicUpdate(doc, update = {}) {
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) {
      setPathValue(doc, k, v);
    }
  }
  if (update.$inc) {
    for (const [k, v] of Object.entries(update.$inc)) {
      const prev = Number(getPathValue(doc, k)) || 0;
      setPathValue(doc, k, prev + v);
    }
  }
  if (update.$max) {
    for (const [k, v] of Object.entries(update.$max)) {
      const prev = Number(getPathValue(doc, k)) || 0;
      setPathValue(doc, k, Math.max(prev, v));
    }
  }
  if (update.$push) {
    for (const [k, v] of Object.entries(update.$push)) {
      let arr = getPathValue(doc, k);
      if (!Array.isArray(arr)) {
        arr = [];
        setPathValue(doc, k, arr);
      }
      if (v && typeof v === "object" && Array.isArray(v.$each)) {
        arr.push(...v.$each);
      } else {
        arr.push(v);
      }
    }
  }
  return doc;
}

let server;
let baseUrl;

function requestJson(method, endpoint, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { ...headers };
    let payload = null;
    if (body !== undefined) {
      payload = JSON.stringify(body);
      reqHeaders["Content-Type"] = "application/json";
      reqHeaders["Content-Length"] = Buffer.byteLength(payload);
    }
    const url = new URL(endpoint, baseUrl);
    const req = http.request(url, { method, headers: reqHeaders }, (res) => {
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

function makeAdminToken() {
  return jwt.sign({ id: "admin-1", username: "admin", role: "admin" }, getJwtSecret(), {
    expiresIn: "8h",
  });
}

describe("Test results module, server-side attempt tracking, and admin dashboard APIs", () => {
  const origExamFindOne = Exam.findOne;
  const origExamFindById = Exam.findById;
  const origExamFind = Exam.find;
  const origSessionFindOne = AttemptSession.findOne;
  const origSessionFind = AttemptSession.find;
  const origSessionFindById = AttemptSession.findById;
  const origSessionFindOneAndUpdate = AttemptSession.findOneAndUpdate;
  const origSessionSave = AttemptSession.prototype.save;
  const origRespFind = StudentResponse.find;
  const origRespFindById = StudentResponse.findById;
  const origRespSave = StudentResponse.prototype.save;
  const origRespDeleteMany = StudentResponse.deleteMany;
  const origRespFindByIdAndDelete = StudentResponse.findByIdAndDelete;
  const origSessionDeleteMany = AttemptSession.deleteMany;
  const origCheatDeleteMany = CheatEvent.deleteMany;
  const origCheatSave = CheatEvent.prototype.save;

  const sampleQuestions = [
    { question: "Q1?", a: "One", b: "Two", c: "Three", d: "Four", correct: ["b"] },
    { question: "Q2?", a: "Red", b: "Blue", c: "Green", d: "Yellow", correct: ["a", "c"] },
    { question: "Q3?", a: "Cat", b: "Dog", c: "Bird", d: "Fish", correct: ["d"] },
  ];

  const sampleExam = {
    _id: "507f1f77bcf86cd799439011",
    username: "admin",
    name: "Sample Science Quiz",
    overallDuration: 15,
    uniqueCode: "SCI2026",
    isLive: true,
    json: JSON.stringify(sampleQuestions),
  };

  let sessionsStore;
  let responsesStore;
  let cheatEventsStore;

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
    Exam.findOne = origExamFindOne;
    Exam.findById = origExamFindById;
    Exam.find = origExamFind;
    AttemptSession.findOne = origSessionFindOne;
    AttemptSession.find = origSessionFind;
    AttemptSession.findById = origSessionFindById;
    AttemptSession.findOneAndUpdate = origSessionFindOneAndUpdate;
    AttemptSession.prototype.save = origSessionSave;
    StudentResponse.find = origRespFind;
    StudentResponse.findById = origRespFindById;
    StudentResponse.prototype.save = origRespSave;
    StudentResponse.deleteMany = origRespDeleteMany;
    StudentResponse.findByIdAndDelete = origRespFindByIdAndDelete;
    AttemptSession.deleteMany = origSessionDeleteMany;
    CheatEvent.deleteMany = origCheatDeleteMany;
    CheatEvent.prototype.save = origCheatSave;
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    sessionsStore = new Map();
    responsesStore = new Map();
    cheatEventsStore = [];

    Exam.findOne = async () => sampleExam;
    Exam.findById = async (id) => (String(id) === sampleExam._id ? sampleExam : null);
    Exam.find = async () => [sampleExam];

    AttemptSession.findOne = async () => null;
    AttemptSession.find = async () => Array.from(sessionsStore.values());
    AttemptSession.findById = async (id) => sessionsStore.get(String(id)) || null;
    AttemptSession.findOneAndUpdate = async (filter, update) => {
      for (const doc of sessionsStore.values()) {
        if (matchesSessionFilter(doc, filter)) {
          applyAtomicUpdate(doc, update);
          return doc;
        }
      }
      return null;
    };
    AttemptSession.prototype.save = async function () {
      if (!this._id) this._id = `sess-${sessionsStore.size + 1}`;
      const record = this;
      sessionsStore.set(String(this._id), record);
      return record;
    };

    StudentResponse.find = async (filter, projection) => {
      const list = Array.from(responsesStore.values());
      if (projection === "-questionBreakdown") {
        return list.map((doc) => {
          const copy = { ...(typeof doc.toObject === "function" ? doc.toObject() : doc) };
          delete copy.questionBreakdown;
          return copy;
        });
      }
      return list;
    };
    CheatEvent.prototype.save = async function () {
      cheatEventsStore.push(this);
      return this;
    };
    StudentResponse.findById = async (id) => responsesStore.get(String(id)) || null;
    StudentResponse.prototype.save = async function () {
      if (!this._id) this._id = `resp-${responsesStore.size + 1}`;
      const record = this;
      responsesStore.set(String(this._id), record);
      return record;
    };
    StudentResponse.deleteMany = async () => {
      const count = responsesStore.size;
      responsesStore.clear();
      return { deletedCount: count };
    };
    StudentResponse.findByIdAndDelete = async (id) => {
      const existing = responsesStore.get(String(id)) || null;
      if (existing) responsesStore.delete(String(id));
      return existing;
    };
    AttemptSession.deleteMany = async (filter = {}) => {
      if (filter && filter.studentResponseId) {
        let count = 0;
        for (const [k, v] of sessionsStore.entries()) {
          if (String(v.studentResponseId) === String(filter.studentResponseId)) {
            sessionsStore.delete(k);
            count++;
          }
        }
        return { deletedCount: count };
      }
      const count = sessionsStore.size;
      sessionsStore.clear();
      return { deletedCount: count };
    };
    CheatEvent.deleteMany = async () => ({ deletedCount: 0 });
  });

  it("blocks unauthenticated and non-admin requests to /api/results endpoints", async () => {
    const r1 = await requestJson("GET", "/api/results");
    assert.equal(r1.status, 401);

    const r2 = await requestJson("GET", "/api/results/resp-1");
    assert.equal(r2.status, 401);

    const studentToken = jwt.sign({ id: "u1", username: "student", role: "student" }, getJwtSecret(), {
      expiresIn: "1h",
    });
    const r3 = await requestJson("GET", "/api/results", {
      headers: { Authorization: `Bearer ${studentToken}` },
    });
    assert.equal(r3.status, 401);
  });

  it("tracks attempt start, progress saving, refresh resume, and server-side grading/timing", async () => {
    // 1. Start attempt
    const startRes = await requestJson("POST", "/api/attempts/start", {
      body: {
        name: "Asha Verma",
        candidateId: "24BCS101",
        branch: "CSE",
        year: 2,
        email: "asha@example.com",
        uniqueCode: "SCI2026",
        examName: "Sample Science Quiz",
      },
    });

    assert.equal(startRes.status, 201);
    assert.ok(startRes.json.attemptId);
    assert.ok(startRes.json.attemptToken);
    assert.equal(startRes.text.includes('"correct"'), false);

    const { attemptId, attemptToken } = startRes.json;

    // Backdate startedAt & activeQuestionEnteredAt in store to verify server-side timing
    const storedSess = sessionsStore.get(String(attemptId));
    storedSess.startedAt = new Date(Date.now() - 45_000);
    storedSess.activeQuestionEnteredAt = new Date(Date.now() - 12_000);

    // 2. Save progress (answer Q0 correctly, move to Q1)
    const progRes = await requestJson("PATCH", `/api/attempts/${attemptId}/progress`, {
      body: {
        attemptToken,
        answers: [["b"], [], []],
        currentQuestionIndex: 1,
        cheatCount: 1,
      },
    });
    assert.equal(progRes.status, 200);
    assert.equal(progRes.json.saved, true);
    assert.equal(progRes.json.currentQuestionIndex, 1);
    assert.ok(storedSess.questionTimeMs[0] >= 11_000);

    // Reject invalid token on progress
    const badProg = await requestJson("PATCH", `/api/attempts/${attemptId}/progress`, {
      body: { attemptToken: "wrong-token", answers: [["a"]], currentQuestionIndex: 0 },
    });
    assert.equal(badProg.status, 404);

    // 3. Resume after simulated browser refresh
    const resumeRes = await requestJson("POST", "/api/attempts/resume", {
      body: { attemptId, attemptToken },
    });
    assert.equal(resumeRes.status, 200);
    assert.equal(resumeRes.json.valid, true);
    assert.equal(resumeRes.json.currentQuestionIndex, 1);
    assert.deepEqual(resumeRes.json.answers[0], ["b"]);
    assert.equal(resumeRes.json.cheatCount, 1);
    assert.equal(resumeRes.json.candidate.candidateId, "24BCS101");
    assert.equal(resumeRes.text.includes('"correct"'), false);

    // Simulate time spent on Q1 before submit (Q1 wrong, Q2 skipped)
    storedSess.activeQuestionEnteredAt = new Date(Date.now() - 8_000);

    // 4. Submit attempt (even if client sends tampered score/time, server ignores it)
    const submitRes = await requestJson("POST", "/api/attempts/submit", {
      body: {
        attemptId,
        attemptToken,
        answers: [["b"], ["b"], []],
        cheatCount: 0, // attempt to lower cheatCount should be ignored
        score: 999,
        totalTimeSeconds: 1,
      },
    });

    assert.equal(submitRes.status, 200);
    assert.equal(submitRes.json.marksScored, 1);
    assert.equal(submitRes.json.totalMarks, 3);
    assert.equal(submitRes.json.percentage, 33);
    assert.ok(submitRes.json.totalTimeSeconds >= 44);

    // Idempotent re-submit does not duplicate StudentResponse
    const dupSubmit = await requestJson("POST", "/api/attempts/submit", {
      body: { attemptId, attemptToken },
    });
    assert.equal(dupSubmit.status, 200);
    assert.equal(responsesStore.size, 1);

    // 5. Inspect via admin detail endpoint
    const adminToken = makeAdminToken();
    const savedResp = Array.from(responsesStore.values())[0];
    const detailRes = await requestJson("GET", `/api/results/${savedResp._id}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(detailRes.status, 200);
    const attempt = detailRes.json.attempt;
    assert.equal(attempt.name, "Asha Verma");
    assert.equal(attempt.candidateId, "24BCS101");
    assert.ok(attempt.timestamp);
    assert.ok(attempt.startedAt);
    assert.ok(attempt.submittedAt);
    assert.ok(attempt.totalTimeSeconds >= 44);
    assert.equal(attempt.cheatCount, 1); // monotonic, not lowered to 0
    assert.equal(attempt.totalQuestions, 3);
    assert.equal(attempt.attemptedCount, 2);
    assert.equal(attempt.correctCount, 1);
    assert.equal(attempt.wrongCount, 1);
    assert.equal(attempt.skippedCount, 1);
    assert.equal(attempt.marksScored, 1);
    assert.equal(attempt.totalMarks, 3);
    assert.equal(attempt.percentage, 33);
    assert.equal(attempt.questionBreakdown.length, 3);
    assert.equal(attempt.questionBreakdown[0].status, "correct");
    assert.ok(attempt.questionBreakdown[0].timeSpentSeconds >= 11);
    assert.equal(attempt.questionBreakdown[1].status, "wrong");
    assert.ok(attempt.questionBreakdown[1].timeSpentSeconds >= 8);
    assert.equal(attempt.questionBreakdown[2].status, "skipped");
    assert.deepEqual(attempt.questionBreakdown[2].correctAnswer, ["d"]);
  });

  it("supports admin summary, search, filters, sorting, pagination, and legacy record reconstruction", async () => {
    const adminToken = makeAdminToken();

    // Seed 3 diverse attempts (including 1 legacy record without questionBreakdown)
    responsesStore.set("r1", {
      _id: "r1",
      name: "Alice Johnson",
      candidateId: "ID-101",
      email: "alice@example.com",
      branch: "CSE",
      year: 3,
      examName: "Sample Science Quiz",
      attemptDate: new Date("2026-12-20T10:00:00.000Z"),
      startedAt: new Date("2026-12-20T10:00:00.000Z"),
      submittedAt: new Date("2026-12-20T10:05:00.000Z"),
      totalTimeSeconds: 300,
      totalQuestions: 3,
      attemptedCount: 3,
      correctCount: 3,
      wrongCount: 0,
      skippedCount: 0,
      marksScored: 3,
      totalMarks: 3,
      percentage: 100,
      score: 100,
      questionBreakdown: gradeAttempt({
        questions: sampleQuestions,
        answers: [["b"], ["a", "c"], ["d"]],
        questionTimeMs: [100000, 100000, 100000],
      }).questionBreakdown,
    });

    responsesStore.set("r2", {
      _id: "r2",
      name: "Bob Patel",
      candidateId: "ID-202",
      email: "bob@example.com",
      branch: "IT",
      year: 2,
      examName: "Math Quiz",
      attemptDate: new Date("2026-12-22T12:00:00.000Z"),
      startedAt: new Date("2026-12-22T12:00:00.000Z"),
      submittedAt: new Date("2026-12-22T12:02:00.000Z"),
      totalTimeSeconds: 120,
      totalQuestions: 3,
      attemptedCount: 2,
      correctCount: 1,
      wrongCount: 1,
      skippedCount: 1,
      marksScored: 1,
      totalMarks: 3,
      percentage: 33,
      score: 33,
      questionBreakdown: gradeAttempt({
        questions: sampleQuestions,
        answers: [["b"], ["a"], []],
        questionTimeMs: [60000, 60000, 0],
      }).questionBreakdown,
    });

    // Legacy record (only answers & score, no questionBreakdown)
    responsesStore.set("r3", {
      _id: "r3",
      name: "Charlie Rao",
      email: "charlie@example.com",
      branch: "ECE",
      year: 4,
      examName: "Sample Science Quiz",
      createdAt: new Date("2026-12-24T09:00:00.000Z"),
      totalTimeSeconds: 180,
      score: 67,
      answers: [["b"], ["a", "c"], ["a"]],
    });

    // 1. All results + summary
    const allRes = await requestJson("GET", "/api/results?limit=2&page=1&sortBy=marks&sortOrder=desc", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(allRes.status, 200);
    assert.equal(allRes.json.summary.totalAttempts, 3);
    assert.equal(allRes.json.summary.highestMarks, 3);
    assert.equal(allRes.json.summary.averageMarks, 2); // (3 + 1 + 2) / 3 = 2
    assert.equal(allRes.json.summary.averageTimeSeconds, 200); // (300 + 120 + 180) / 3 = 200
    assert.equal(allRes.json.pagination.totalPages, 2);
    assert.equal(allRes.json.attempts.length, 2);
    assert.equal(allRes.json.attempts[0].name, "Alice Johnson");
    assert.equal(allRes.json.attempts[1].name, "Charlie Rao");

    // 2. Search by candidateId
    const idSearch = await requestJson("GET", "/api/results?search=ID-202", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(idSearch.json.attempts.length, 1);
    assert.equal(idSearch.json.attempts[0].name, "Bob Patel");

    // 3. Filter by test + date range + marks range + time range + sort time asc
    const filtered = await requestJson(
      "GET",
      "/api/results?test=Sample%20Science%20Quiz&dateFrom=2026-12-21&minMarks=2&maxTime=250&sortBy=time&sortOrder=asc",
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    assert.equal(filtered.status, 200);
    assert.equal(filtered.json.attempts.length, 1);
    assert.equal(filtered.json.attempts[0].name, "Charlie Rao");

    // 4. Legacy detail reconstruction
    const legacyDetail = await requestJson("GET", "/api/results/r3", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(legacyDetail.status, 200);
    assert.equal(legacyDetail.json.attempt.questionBreakdown.length, 3);
    assert.equal(legacyDetail.json.attempt.correctCount, 2);
    assert.equal(legacyDetail.json.attempt.wrongCount, 1);
  });

  it("handles empty results gracefully in queryAttempts", () => {
    const res = queryAttempts([], { search: "nobody" });
    assert.deepEqual(res.summary, {
      totalAttempts: 0,
      averageMarks: 0,
      highestMarks: 0,
      averageTimeSeconds: 0,
    });
    assert.equal(res.attempts.length, 0);
    assert.equal(res.pagination.totalCount, 0);
    assert.equal(res.pagination.totalPages, 1);

    const normalized = normalizeAttemptRecord({
      _id: "x",
      name: "Deleted Exam User",
      email: "x@example.com",
      examName: "Deleted Exam",
      score: 50,
      answers: [["a"], []],
    });
    assert.equal(normalized.totalQuestions, 2);
    assert.equal(normalized.attemptedCount, 1);
    assert.equal(normalized.skippedCount, 1);
  });

  it("enforces admin auth and deletes single or all previous records", async () => {
    const unauthAll = await requestJson("DELETE", "/api/results");
    assert.equal(unauthAll.status, 401);
    const unauthOne = await requestJson("DELETE", "/api/results/r1");
    assert.equal(unauthOne.status, 401);

    responsesStore.set("r1", { _id: "r1", name: "User 1", email: "u1@example.com", examName: "Sample Science Quiz" });
    responsesStore.set("r2", { _id: "r2", name: "User 2", email: "u2@example.com", examName: "Sample Science Quiz" });
    sessionsStore.set("s1", { _id: "s1", status: "submitted" });

    const adminToken = makeAdminToken();

    const delOne = await requestJson("DELETE", "/api/results/r1", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(delOne.status, 200);
    assert.equal(delOne.json.success, true);
    assert.equal(responsesStore.size, 1);

    const missingDel = await requestJson("DELETE", "/api/results/nonexistent", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(missingDel.status, 404);

    const delAll = await requestJson("DELETE", "/api/results", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(delAll.status, 200);
    assert.equal(delAll.json.success, true);
    assert.equal(delAll.json.deletedResponses, 1);
    assert.equal(delAll.json.deletedSessions, 1);
    assert.equal(responsesStore.size, 0);
    assert.equal(sessionsStore.size, 0);
  });

  it("lists currently active in-progress attempts via GET /api/results/live without exposing tokens", async () => {
    const unauth = await requestJson("GET", "/api/results/live");
    assert.equal(unauth.status, 401);

    sessionsStore.set("live-1", {
      _id: "live-1",
      attemptToken: "secret-token-123",
      name: "Live Student",
      candidateId: "ID-555",
      email: "live@example.com",
      branch: "CSE",
      year: 3,
      examName: "Sample Science Quiz",
      startedAt: new Date(Date.now() - 30_000),
      lastSavedAt: new Date(Date.now() - 5_000),
      activeQuestionIndex: 1,
      questionTimeMs: [15000, 15000, 0],
      answers: [["b"], [], []],
      cheatCount: 1,
      status: "in_progress",
    });

    sessionsStore.set("done-1", {
      _id: "done-1",
      attemptToken: "secret-token-456",
      name: "Finished Student",
      email: "done@example.com",
      examName: "Sample Science Quiz",
      status: "submitted",
    });

    const adminToken = makeAdminToken();
    const res = await requestJson("GET", "/api/results/live", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.count, 1);
    assert.equal(res.json.activeAttempts.length, 1);
    assert.equal(res.json.activeAttempts[0].name, "Live Student");
    assert.equal(res.json.activeAttempts[0].currentQuestion, 2);
    assert.equal(res.json.activeAttempts[0].answeredCount, 1);
    assert.equal(res.json.activeAttempts[0].totalQuestions, 3);
    assert.equal(res.json.activeAttempts[0].isActiveRecently, true);
    assert.equal(res.json.activeAttempts[0].attemptToken, undefined);
    assert.equal(res.text.includes("secret-token-123"), false);
  });

  it("recovers from Mongoose VersionError on auto-submit after cheating attempt", async () => {
    const startRes = await requestJson("POST", "/api/attempts/start", {
      body: {
        name: "Cheat Auto User",
        branch: "CSE",
        year: 2,
        email: "cheatauto@example.com",
        uniqueCode: "SCI2026",
        examName: "Sample Science Quiz",
        cameraActive: true,
      },
    });
    const { attemptId, attemptToken } = startRes.json;

    const origSave = AttemptSession.prototype.save;
    let firstSave = true;
    AttemptSession.prototype.save = async function () {
      if (firstSave && this.status === "submitted") {
        firstSave = false;
        const err = new Error("Version mismatch");
        err.name = "VersionError";
        throw err;
      }
      return origSave.call(this);
    };

    try {
      const subRes = await requestJson("POST", "/api/attempts/submit", {
        body: {
          attemptId,
          attemptToken,
          answers: [["b"], [], []],
          cheatCount: 3,
          reason: "Auto-submitted (Exited fullscreen)",
        },
      });
      assert.equal(subRes.status, 200);
      assert.equal(subRes.json.marksScored, 1);
      assert.equal(responsesStore.size, 1);
      const saved = Array.from(responsesStore.values())[0];
      assert.equal(saved.cheatCount, 3);
      assert.equal(saved.submissionReason, "Auto-submitted (Exited fullscreen)");
    } finally {
      AttemptSession.prototype.save = origSave;
    }
  });

  it("falls back cleanly to verified direct submission if AttemptSession is missing during auto-submit", async () => {
    const res = await requestJson("POST", "/api/attempts/submit", {
      body: {
        attemptId: "missing-sess-id",
        attemptToken: "missing-tok",
        name: "Fallback Student",
        branch: "CSE",
        year: 2,
        email: "fallback@example.com",
        uniqueCode: "SCI2026",
        examName: "Sample Science Quiz",
        answers: [["b"], ["a", "c"], ["d"]],
        cheatCount: 3,
        reason: "Auto-submitted (Exited fullscreen)",
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.marksScored, 3);
    assert.equal(res.json.percentage, 100);
  });

  it("persists CheatEvent and increments AttemptSession.cheatCount atomically on POST /cheat", async () => {
    const startRes = await requestJson("POST", "/api/attempts/start", {
      body: {
        name: "Cheat Tracker",
        branch: "IT",
        year: 2,
        email: "cheattrack@example.com",
        uniqueCode: "SCI2026",
        examName: "Sample Science Quiz",
        cameraGranted: true,
      },
    });
    const { attemptId, attemptToken } = startRes.json;

    const cheatRes = await requestJson("POST", "/cheat", {
      body: {
        attemptId,
        attemptToken,
        studentEmail: "cheattrack@example.com",
        examId: sampleExam._id,
        eventType: "Exited fullscreen",
        description: "Exited fullscreen",
        questionIndex: 0,
      },
    });
    assert.equal(cheatRes.status, 200);
    assert.equal(cheatRes.json.ok, true);
    assert.equal(cheatRes.json.cheatCount, 1);
    assert.equal(sessionsStore.get(String(attemptId)).cheatCount, 1);
    assert.equal(cheatEventsStore.length, 1);
    assert.equal(cheatEventsStore[0].eventType, "fullscreen_exit");

    // Client claiming cheatCount: 0 on submit cannot lower server-recorded violation count
    const subRes = await requestJson("POST", "/api/attempts/submit", {
      body: {
        attemptId,
        attemptToken,
        answers: [["b"], [], []],
        cheatCount: 0,
      },
    });
    assert.equal(subRes.status, 200);
    const saved = Array.from(responsesStore.values())[0];
    assert.equal(saved.cheatCount, 1);
  });

  it("preserves server-saved answers when submit receives an empty answers array", async () => {
    const startRes = await requestJson("POST", "/api/attempts/start", {
      body: {
        name: "Empty Array Preserve",
        branch: "CSE",
        year: 2,
        email: "preserve@example.com",
        uniqueCode: "SCI2026",
        examName: "Sample Science Quiz",
        cameraGranted: true,
      },
    });
    const { attemptId, attemptToken } = startRes.json;

    await requestJson("PATCH", `/api/attempts/${attemptId}/progress`, {
      body: { attemptToken, answers: [["b"], ["a", "c"], []], currentQuestionIndex: 1 },
    });

    const subRes = await requestJson("POST", "/api/attempts/submit", {
      body: { attemptId, attemptToken, answers: [], reason: "Time expired" },
    });
    assert.equal(subRes.status, 200);
    assert.equal(subRes.json.marksScored, 2);
  });
});
