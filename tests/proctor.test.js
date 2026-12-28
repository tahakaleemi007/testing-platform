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

describe("Live manual camera proctoring, WebRTC signaling, and admin moderation", () => {
  const origExamFindOne = Exam.findOne;
  const origExamFindById = Exam.findById;
  const origExamFind = Exam.find;
  const origSessionFindOne = AttemptSession.findOne;
  const origSessionFind = AttemptSession.find;
  const origSessionFindById = AttemptSession.findById;
  const origSessionSave = AttemptSession.prototype.save;
  const origRespFind = StudentResponse.find;
  const origRespFindById = StudentResponse.findById;
  const origRespSave = StudentResponse.prototype.save;

  const sampleExam = {
    _id: "507f1f77bcf86cd799439055",
    username: "admin",
    name: "Proctored Live Exam",
    overallDuration: 20,
    uniqueCode: "LIVE2026",
    isLive: true,
    json: JSON.stringify([
      { question: "Q1?", a: "A", b: "B", c: "C", d: "D", correct: ["b"] },
      { question: "Q2?", a: "1", b: "2", c: "3", d: "4", correct: ["c"] },
    ]),
  };

  let sessionsStore;
  let responsesStore;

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
    AttemptSession.prototype.save = origSessionSave;
    StudentResponse.find = origRespFind;
    StudentResponse.findById = origRespFindById;
    StudentResponse.prototype.save = origRespSave;
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    sessionsStore = new Map();
    responsesStore = new Map();

    Exam.findOne = async () => sampleExam;
    Exam.findById = async (id) => (String(id) === sampleExam._id ? sampleExam : null);
    Exam.find = async () => [sampleExam];

    AttemptSession.findOne = async () => null;
    AttemptSession.find = async () => Array.from(sessionsStore.values());
    AttemptSession.findById = async (id) => sessionsStore.get(String(id)) || null;
    AttemptSession.prototype.save = async function () {
      if (!this._id) this._id = `proc-sess-${sessionsStore.size + 1}`;
      sessionsStore.set(String(this._id), this);
      return this;
    };

    StudentResponse.find = async () => Array.from(responsesStore.values());
    StudentResponse.findById = async (id) => responsesStore.get(String(id)) || null;
    StudentResponse.prototype.save = async function () {
      if (!this._id) this._id = `proc-resp-${responsesStore.size + 1}`;
      responsesStore.set(String(this._id), this);
      return this;
    };
  });

  it("enforces admin auth on all monitoring, signaling, and moderation endpoints", async () => {
    const checks = [
      ["GET", "/api/proctor/ice-config"],
      ["GET", "/api/proctor/sessions"],
      ["GET", "/api/proctor/sessions/s1"],
      ["POST", "/api/proctor/sessions/s1/flag"],
      ["POST", "/api/proctor/sessions/s1/warn"],
      ["POST", "/api/proctor/sessions/s1/terminate"],
      ["POST", "/api/proctor/sessions/s1/signal"],
      ["GET", "/api/proctor/sessions/s1/signal"],
    ];

    for (const [method, ep] of checks) {
      const res = await requestJson(method, ep);
      assert.equal(res.status, 401, `Expected 401 on ${method} ${ep}, got ${res.status}`);
    }

    const studentToken = jwt.sign({ id: "u1", username: "student", role: "student" }, getJwtSecret(), {
      expiresIn: "1h",
    });
    const nonAdmin = await requestJson("GET", "/api/proctor/sessions", {
      headers: { Authorization: `Bearer ${studentToken}` },
    });
    assert.equal(nonAdmin.status, 401);
  });

  it("blocks exam start if cameraGranted is false, and clears transient frames upon submission", async () => {
    const denied = await requestJson("POST", "/api/attempts/start", {
      body: {
        name: "Maya",
        branch: "CSE",
        year: 2,
        email: "maya@example.com",
        uniqueCode: "LIVE2026",
        examName: "Proctored Live Exam",
        cameraGranted: false,
      },
    });
    assert.equal(denied.status, 403);

    const started = await requestJson("POST", "/api/attempts/start", {
      body: {
        name: "Maya",
        candidateId: "24BCS200",
        branch: "CSE",
        year: 2,
        email: "maya@example.com",
        uniqueCode: "LIVE2026",
        examName: "Proctored Live Exam",
        cameraGranted: true,
      },
    });
    assert.equal(started.status, 201);
    const { attemptId, attemptToken } = started.json;

    // Reject wrong attemptToken or invalid frame format
    const badAuthFrame = await requestJson("POST", "/api/proctor/frame", {
      body: { attemptId, attemptToken: "bad-token", frameDataUrl: "data:image/jpeg;base64,abc" },
    });
    assert.equal(badAuthFrame.status, 404);

    const badFormat = await requestJson("POST", "/api/proctor/frame", {
      body: { attemptId, attemptToken, frameDataUrl: "data:text/plain;base64,abc" },
    });
    assert.equal(badFormat.status, 400);

    // Upload frame 1 then overwrite with frame 2
    const frame1 = "data:image/jpeg;base64,/9j/frame1";
    const frame2 = "data:image/jpeg;base64,/9j/frame2";
    const up1 = await requestJson("POST", "/api/proctor/frame", {
      body: { attemptId, attemptToken, frameDataUrl: frame1, cameraStatus: "live" },
    });
    assert.equal(up1.status, 200);
    const up2 = await requestJson("POST", "/api/proctor/frame", {
      body: { attemptId, attemptToken, frameDataUrl: frame2, cameraStatus: "live" },
    });
    assert.equal(up2.status, 200);
    assert.equal(sessionsStore.get(String(attemptId)).proctor.latestFrame, frame2);

    // Submit exam -> frame must be wiped to null for privacy
    const sub = await requestJson("POST", "/api/attempts/submit", {
      body: { attemptId, attemptToken, answers: [["b"], ["c"]] },
    });
    assert.equal(sub.status, 200);
    assert.equal(sessionsStore.get(String(attemptId)).proctor.latestFrame, null);
    assert.equal(sessionsStore.get(String(attemptId)).proctor.cameraStatus, "stopped");
  });

  it("handles disconnect status, admin filters/search, flagging, warnings, WebRTC signaling, and termination", async () => {
    const startRes = await requestJson("POST", "/api/attempts/start", {
      body: {
        name: "Kiran Roy",
        candidateId: "ID-777",
        branch: "IT",
        year: 3,
        email: "kiran@example.com",
        uniqueCode: "LIVE2026",
        examName: "Proctored Live Exam",
        cameraGranted: true,
      },
    });
    const { attemptId, attemptToken } = startRes.json;
    const adminToken = makeAdminToken();

    // Candidate camera disconnects mid-exam
    const discRes = await requestJson("POST", "/api/proctor/status", {
      body: { attemptId, attemptToken, cameraStatus: "disconnected", connectionHealth: "offline" },
    });
    assert.equal(discRes.status, 200);

    // Admin filters for disconnected
    const discList = await requestJson("GET", "/api/proctor/sessions?filter=disconnected&search=ID-777", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(discList.status, 200);
    assert.equal(discList.json.sessions.length, 1);
    assert.equal(discList.json.sessions[0].statusBadge, "Disconnected");
    assert.equal(discList.json.sessions[0].cameraDisconnectCount, 1);

    // Camera reconnects
    await requestJson("POST", "/api/proctor/status", {
      body: { attemptId, attemptToken, cameraStatus: "live", connectionHealth: "good" },
    });

    // Admin flags candidate with note
    const flagRes = await requestJson("POST", `/api/proctor/sessions/${attemptId}/flag`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { note: "Looking repeatedly off-screen" },
    });
    assert.equal(flagRes.status, 200);
    assert.equal(flagRes.json.flagged, true);

    const flaggedList = await requestJson("GET", "/api/proctor/sessions?filter=flagged", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(flaggedList.json.sessions.length, 1);
    assert.equal(flaggedList.json.sessions[0].statusBadge, "Flagged");

    // Admin sends warning -> candidate receives in /frame poll and acknowledges
    const warnRes = await requestJson("POST", `/api/proctor/sessions/${attemptId}/warn`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { message: "Keep your face centered on camera." },
    });
    assert.equal(warnRes.status, 200);

    const pollRes = await requestJson("POST", "/api/proctor/frame", {
      body: {
        attemptId,
        attemptToken,
        frameDataUrl: "data:image/jpeg;base64,/9j/frame3",
        cameraStatus: "live",
      },
    });
    assert.equal(pollRes.json.pendingWarnings.length, 1);
    assert.equal(pollRes.json.pendingWarnings[0].message, "Keep your face centered on camera.");

    const ackRes = await requestJson("POST", "/api/proctor/warning-ack", {
      body: { attemptId, attemptToken, warningIds: [pollRes.json.pendingWarnings[0].id] },
    });
    assert.equal(ackRes.status, 200);

    const pollAfterAck = await requestJson("POST", "/api/proctor/frame", {
      body: { attemptId, attemptToken, cameraStatus: "live" },
    });
    assert.equal(pollAfterAck.json.pendingWarnings.length, 0);

    // WebRTC multi-card grid signaling roundtrip (via lightweight /status heartbeat + batch ICE)
    const iceRes = await requestJson(
      "GET",
      `/api/proctor/ice-config?attemptId=${attemptId}&attemptToken=${attemptToken}`
    );
    assert.equal(iceRes.status, 200);
    assert.ok(Array.isArray(iceRes.json.iceServers));

    const offerRes = await requestJson("POST", `/api/proctor/sessions/${attemptId}/signal`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        viewerId: "viewer-1",
        offer: { type: "offer", sdp: "v=0..." },
        candidates: [{ candidate: "cand-admin-1", sdpMid: "0", sdpMLineIndex: 0 }],
      },
    });
    assert.equal(offerRes.status, 200);

    const studentPollOffer = await requestJson("POST", "/api/proctor/status", {
      body: { attemptId, attemptToken, cameraStatus: "live" },
    });
    assert.equal(studentPollOffer.json.webrtcRequest.viewerId, "viewer-1");
    assert.equal(studentPollOffer.json.webrtcRequest.adminCandidates.length, 1);

    const studentAns = await requestJson("POST", "/api/proctor/student-signal", {
      body: {
        attemptId,
        attemptToken,
        viewerId: "viewer-1",
        answer: { type: "answer", sdp: "v=0..." },
        candidates: [{ candidate: "cand-student-1", sdpMid: "0", sdpMLineIndex: 0 }],
      },
    });
    assert.equal(studentAns.status, 200);

    const adminReadAns = await requestJson(
      "GET",
      `/api/proctor/sessions/${attemptId}/signal?viewerId=viewer-1`,
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    assert.equal(adminReadAns.json.answer.type, "answer");
    assert.equal(adminReadAns.json.studentCandidates.length, 1);

    // Admin terminates session -> grades into StudentResponse, clears latestFrame, notifies student
    const termRes = await requestJson("POST", `/api/proctor/sessions/${attemptId}/terminate`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: "Phone seen on webcam" },
    });
    assert.equal(termRes.status, 200);
    assert.equal(sessionsStore.get(String(attemptId)).proctor.latestFrame, null);
    assert.equal(responsesStore.size, 1);

    const savedResp = Array.from(responsesStore.values())[0];
    assert.equal(savedResp.proctorSummary.flagged, true);
    assert.equal(savedResp.proctorSummary.terminatedByAdmin, true);
    assert.equal(savedResp.proctorSummary.terminationReason, "Phone seen on webcam");

    const studentPollTerm = await requestJson("POST", "/api/proctor/frame", {
      body: { attemptId, attemptToken, cameraStatus: "live" },
    });
    assert.equal(studentPollTerm.json.terminated, true);
    assert.equal(studentPollTerm.json.terminationReason, "Phone seen on webcam");
  });

  it("accepts fallback frameDataUrl on /status and resets stale WebRTC signaling on /resume", async () => {
    const startRes = await requestJson("POST", "/api/attempts/start", {
      body: {
        name: "NAT User",
        branch: "CSE",
        year: 2,
        email: "nat@example.com",
        uniqueCode: "LIVE2026",
        examName: "Proctored Live Exam",
        cameraGranted: true,
      },
    });
    const { attemptId, attemptToken } = startRes.json;
    const adminToken = makeAdminToken();

    await requestJson("POST", `/api/proctor/sessions/${attemptId}/signal`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { viewerId: "adm-old", offer: { type: "offer", sdp: "v=0..." } },
    });

    const fallbackFrame = "data:image/jpeg;base64,/9j/fallback";
    const statusRes = await requestJson("POST", "/api/proctor/status", {
      body: {
        attemptId,
        attemptToken,
        cameraStatus: "live",
        connectionHealth: "good",
        frameDataUrl: fallbackFrame,
      },
    });
    assert.equal(statusRes.status, 200);
    assert.equal(sessionsStore.get(String(attemptId)).proctor.latestFrame, fallbackFrame);

    const resumeRes = await requestJson("POST", "/api/attempts/resume", {
      body: { attemptId, attemptToken },
    });
    assert.equal(resumeRes.status, 200);
    assert.equal(sessionsStore.get(String(attemptId)).proctor.webrtc.viewerId, "");
  });
});
