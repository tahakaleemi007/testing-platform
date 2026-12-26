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
const Exam = require("../models/Test");
const AttemptSession = require("../models/AttemptSession");
const StudentResponse = require("../models/StudentResponse");
const CheatEvent = require("../models/CheatEvent");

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

describe("Camera proctoring, phone detection events, and admin toggles", () => {
  const origExamFindOne = Exam.findOne;
  const origExamFindById = Exam.findById;
  const origExamFind = Exam.find;
  const origSessionFindOne = AttemptSession.findOne;
  const origSessionSave = AttemptSession.prototype.save;
  const origCheatFind = CheatEvent.find;
  const origCheatSave = CheatEvent.prototype.save;
  const origRespFindById = StudentResponse.findById;

  let examDoc;
  let cheatStore;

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
    AttemptSession.prototype.save = origSessionSave;
    CheatEvent.find = origCheatFind;
    CheatEvent.prototype.save = origCheatSave;
    StudentResponse.findById = origRespFindById;
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    cheatStore = [];
    examDoc = {
      _id: "507f1f77bcf86cd799439099",
      username: "admin",
      name: "Proctored Quiz",
      overallDuration: 15,
      uniqueCode: "CAM2026",
      requireCamera: true,
      isLive: true,
      json: JSON.stringify([
        { question: "Q1?", a: "1", b: "2", c: "3", d: "4", correct: ["a"] },
      ]),
      save: async function () {
        return this;
      },
    };

    Exam.findOne = async () => examDoc;
    Exam.findById = async (id) => (String(id) === examDoc._id ? examDoc : null);
    Exam.find = async () => [examDoc];

    AttemptSession.findOne = async () => null;
    AttemptSession.prototype.save = async function () {
      if (!this._id) this._id = "sess-cam-1";
      return this;
    };

    CheatEvent.prototype.save = async function () {
      cheatStore.push(this);
      return this;
    };
    CheatEvent.find = async () => cheatStore;
  });

  it("exposes requireCamera on /api/examByName (including legacy tests) and enforces it on /api/attempts/start", async () => {
    const infoRes = await requestJson("GET", "/api/examByName/Proctored%20Quiz");
    assert.equal(infoRes.status, 200);
    assert.equal(infoRes.json.requireCamera, true);

    // Simulate legacy DB test where requireCamera was unset (undefined)
    delete examDoc.requireCamera;
    const legacyInfoRes = await requestJson("GET", "/api/examByName/Proctored%20Quiz");
    assert.equal(legacyInfoRes.status, 200);
    assert.equal(legacyInfoRes.json.requireCamera, true);

    const deniedRes = await requestJson("POST", "/api/attempts/start", {
      body: {
        name: "Student A",
        branch: "CSE",
        year: 2,
        email: "stud@example.com",
        uniqueCode: "CAM2026",
        examName: "Proctored Quiz",
        cameraActive: false,
      },
    });
    assert.equal(deniedRes.status, 403);
    assert.match(deniedRes.json.error, /camera access is required/i);

    const allowedRes = await requestJson("POST", "/api/attempts/start", {
      body: {
        name: "Student A",
        branch: "CSE",
        year: 2,
        email: "stud@example.com",
        uniqueCode: "CAM2026",
        examName: "Proctored Quiz",
        cameraActive: true,
      },
    });
    assert.equal(allowedRes.status, 201);
    assert.ok(allowedRes.json.attemptId);
  });

  it("requires admin auth to toggle camera proctoring on an exam", async () => {
    const unauth = await requestJson("PATCH", `/api/toggleCamera/${examDoc._id}`);
    assert.equal(unauth.status, 401);

    const adminToken = makeAdminToken();
    const res1 = await requestJson("PATCH", `/api/toggleCamera/${examDoc._id}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(res1.status, 200);
    assert.equal(res1.json.requireCamera, false);
  });

  it("persists phone_detected CheatEvents with evidence snapshots and returns them in /api/results/:id", async () => {
    const snapshot = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/";
    const cheatRes = await requestJson("POST", "/cheat", {
      body: {
        studentEmail: "stud@example.com",
        examId: examDoc._id,
        questionIndex: 0,
        eventType: "phone_detected",
        description: "Phone detected in camera view (88% confidence)",
        evidenceSnapshot: snapshot,
      },
    });
    assert.equal(cheatRes.status, 200);
    assert.equal(cheatStore.length, 1);
    assert.equal(cheatStore[0].eventType, "phone_detected");
    assert.equal(cheatStore[0].evidenceSnapshot, snapshot);

    StudentResponse.findById = async () => ({
      _id: "resp-cam-1",
      name: "Student A",
      email: "stud@example.com",
      branch: "CSE",
      year: 2,
      examId: examDoc._id,
      examName: "Proctored Quiz",
      totalTimeSeconds: 60,
      totalQuestions: 1,
      attemptedCount: 1,
      correctCount: 1,
      wrongCount: 0,
      skippedCount: 0,
      marksScored: 1,
      totalMarks: 1,
      percentage: 100,
      questionBreakdown: [
        {
          questionIndex: 0,
          question: "Q1?",
          options: { a: "1", b: "2", c: "3", d: "4" },
          selectedAnswer: ["a"],
          correctAnswer: ["a"],
          status: "correct",
          marksAwarded: 1,
          maxMarks: 1,
          timeSpentSeconds: 60,
        },
      ],
    });

    const adminToken = makeAdminToken();
    const detailRes = await requestJson("GET", "/api/results/resp-cam-1", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.json.attempt.cheatEvents.length, 1);
    assert.equal(detailRes.json.attempt.cheatEvents[0].eventType, "phone_detected");
    assert.equal(detailRes.json.attempt.cheatEvents[0].evidenceSnapshot, snapshot);
  });

  it("persists hand_movement and camera_in_front events accurately", async () => {
    const r1 = await requestJson("POST", "/cheat", {
      body: {
        studentEmail: "stud@example.com",
        examId: examDoc._id,
        questionIndex: 0,
        eventType: "hand_movement",
        description: "Suspicious hand movement detected (29% motion)",
      },
    });
    const r2 = await requestJson("POST", "/cheat", {
      body: {
        studentEmail: "stud@example.com",
        examId: examDoc._id,
        questionIndex: 0,
        eventType: "camera_in_front",
        description: "Suspected camera or bright screen held in front of display",
      },
    });
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(cheatStore.length, 2);
    assert.equal(cheatStore[0].eventType, "hand_movement");
    assert.equal(cheatStore[1].eventType, "camera_in_front");
  });
});
