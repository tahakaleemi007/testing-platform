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
const { deriveStatusBadge } = require("../routes/proctor");
const Exam = require("../models/Test");
const AttemptSession = require("../models/AttemptSession");
const StudentResponse = require("../models/StudentResponse");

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
      if (Array.isArray(cond.$in) && !cond.$in.map(String).includes(String(val))) return false;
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
        if (typeof v.$slice === "number" && v.$slice < 0 && arr.length > Math.abs(v.$slice)) {
          arr.splice(0, arr.length + v.$slice);
        }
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

describe("Live manual camera proctoring, WebRTC signaling, and admin moderation", () => {
  const origExamFindOne = Exam.findOne;
  const origExamFindById = Exam.findById;
  const origExamFind = Exam.find;
  const origSessionFindOne = AttemptSession.findOne;
  const origSessionFind = AttemptSession.find;
  const origSessionFindById = AttemptSession.findById;
  const origSessionFindOneAndUpdate = AttemptSession.findOneAndUpdate;
  const origSessionUpdateMany = AttemptSession.updateMany;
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
    AttemptSession.findOneAndUpdate = origSessionFindOneAndUpdate;
    AttemptSession.updateMany = origSessionUpdateMany;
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
    AttemptSession.findOneAndUpdate = async (filter, update) => {
      for (const doc of sessionsStore.values()) {
        if (matchesSessionFilter(doc, filter)) {
          applyAtomicUpdate(doc, update);
          return doc;
        }
      }
      return null;
    };
    AttemptSession.updateMany = async (filter, update) => {
      let modifiedCount = 0;
      for (const doc of sessionsStore.values()) {
        if (matchesSessionFilter(doc, filter)) {
          applyAtomicUpdate(doc, update);
          modifiedCount++;
        }
      }
      return { modifiedCount };
    };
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

  it("resets answer/candidates and rotates offerId when same viewerId sends a new offer", async () => {
    const startRes = await requestJson("POST", "/api/attempts/start", {
      body: {
        name: "Renegotiation User",
        branch: "CSE",
        year: 2,
        email: "reneg@example.com",
        uniqueCode: "LIVE2026",
        examName: "Proctored Live Exam",
        cameraGranted: true,
      },
    });
    const { attemptId, attemptToken } = startRes.json;
    const adminToken = makeAdminToken();

    const offer1 = await requestJson("POST", `/api/proctor/sessions/${attemptId}/signal`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        viewerId: "adm_same_viewer",
        offer: { type: "offer", sdp: "sdp-1" },
        candidates: [{ candidate: "cand-a1" }],
      },
    });
    assert.equal(offer1.status, 200);
    assert.ok(offer1.json.offerId);

    await requestJson("POST", "/api/proctor/student-signal", {
      body: {
        attemptId,
        attemptToken,
        viewerId: "adm_same_viewer",
        offerId: offer1.json.offerId,
        answer: { type: "answer", sdp: "ans-1" },
        candidates: [{ candidate: "cand-s1" }],
      },
    });

    // Send NEW offer with the SAME viewerId
    const offer2 = await requestJson("POST", `/api/proctor/sessions/${attemptId}/signal`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        viewerId: "adm_same_viewer",
        offer: { type: "offer", sdp: "sdp-2" },
        candidates: [{ candidate: "cand-a2" }],
      },
    });
    assert.equal(offer2.status, 200);
    assert.notEqual(offer2.json.offerId, offer1.json.offerId);

    const sess = sessionsStore.get(String(attemptId));
    assert.equal(sess.proctor.webrtc.offer.sdp, "sdp-2");
    assert.equal(sess.proctor.webrtc.answer, null);
    assert.deepEqual(sess.proctor.webrtc.studentCandidates, []);
    assert.equal(sess.proctor.webrtc.adminCandidates.length, 1);
    assert.equal(sess.proctor.webrtc.adminCandidates[0].candidate, "cand-a2");

    // Stale student answer with offer1's offerId should be rejected cleanly with 409
    const staleAns = await requestJson("POST", "/api/proctor/student-signal", {
      body: {
        attemptId,
        attemptToken,
        viewerId: "adm_same_viewer",
        offerId: offer1.json.offerId,
        answer: { type: "answer", sdp: "stale-ans" },
      },
    });
    assert.equal(staleAns.status, 409);
  });

  it("marks stale in_progress sessions as Disconnected even when cameraStatus was still live", async () => {
    const staleTime = new Date(Date.now() - 35_000);
    const staleSession = {
      _id: "stale-sess-1",
      attemptToken: "tok-stale",
      name: "Crashed Browser",
      email: "crashed@example.com",
      examName: "Proctored Live Exam",
      status: "in_progress",
      startedAt: new Date(Date.now() - 120_000),
      lastSavedAt: staleTime,
      proctor: {
        cameraStatus: "live",
        cameraUpdatedAt: staleTime,
        frameUpdatedAt: staleTime,
        connectionHealth: "good",
      },
    };
    sessionsStore.set("stale-sess-1", staleSession);

    assert.equal(deriveStatusBadge(staleSession, Date.now()), "Disconnected");

    const adminToken = makeAdminToken();
    const listRes = await requestJson("GET", "/api/proctor/sessions?filter=disconnected", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.sessions.length, 1);
    assert.equal(listRes.json.sessions[0].statusBadge, "Disconnected");
    assert.equal(listRes.json.sessions[0].connectionHealth, "offline");
  });

  it("preserves answers and proctor flags/warnings under concurrent atomic updates", async () => {
    const startRes = await requestJson("POST", "/api/attempts/start", {
      body: {
        name: "Concurrent Student",
        branch: "CSE",
        year: 2,
        email: "concurrent@example.com",
        uniqueCode: "LIVE2026",
        examName: "Proctored Live Exam",
        cameraGranted: true,
      },
    });
    const { attemptId, attemptToken } = startRes.json;
    const adminToken = makeAdminToken();

    await Promise.all([
      requestJson("PATCH", `/api/attempts/${attemptId}/progress`, {
        body: { attemptToken, answers: [["b"], ["c"]], currentQuestionIndex: 1 },
      }),
      requestJson("POST", `/api/proctor/sessions/${attemptId}/flag`, {
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { note: "Looking aside" },
      }),
      requestJson("POST", `/api/proctor/sessions/${attemptId}/warn`, {
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { message: "Eyes on screen" },
      }),
      requestJson("POST", "/api/proctor/frame", {
        body: {
          attemptId,
          attemptToken,
          frameDataUrl: "data:image/jpeg;base64,/9j/concurrent",
          cameraStatus: "live",
        },
      }),
    ]);

    const sess = sessionsStore.get(String(attemptId));
    assert.deepEqual(sess.answers, [["b"], ["c"]]);
    assert.equal(sess.proctor.flagged, true);
    assert.equal(sess.proctor.flags.length, 1);
    assert.equal(sess.proctor.warnings.length, 1);
    assert.equal(sess.proctor.latestFrame, "data:image/jpeg;base64,/9j/concurrent");
  });

  it("supports TURN_URLS, delivers trickled webrtcRequest via /frame, and relays continuous video chunks", async () => {
    const prevTurnUrls = process.env.TURN_URLS;
    const prevTurnUser = process.env.TURN_USERNAME;
    const prevTurnCred = process.env.TURN_CREDENTIAL;
    process.env.TURN_URLS = "turn:turn1.example.com:3478,turns:turn1.example.com:5349";
    process.env.TURN_USERNAME = "u1";
    process.env.TURN_CREDENTIAL = "p1";

    try {
      const startRes = await requestJson("POST", "/api/attempts/start", {
        body: {
          name: "Relay Student",
          branch: "CSE",
          year: 2,
          email: "relay@example.com",
          uniqueCode: "LIVE2026",
          examName: "Proctored Live Exam",
          cameraGranted: true,
        },
      });
      const { attemptId, attemptToken } = startRes.json;
      const adminToken = makeAdminToken();

      const iceRes = await requestJson(
        "GET",
        `/api/proctor/ice-config?attemptId=${attemptId}&attemptToken=${attemptToken}`
      );
      assert.equal(iceRes.status, 200);
      const turnServer = iceRes.json.iceServers.find((s) => s.username === "u1");
      assert.deepEqual(turnServer.urls, [
        "turn:turn1.example.com:3478",
        "turns:turn1.example.com:5349",
      ]);

      // WebRTC offer + answer + trickled candidate: /frame must still return webrtcRequest so trickle ICE arrives
      const offerRes = await requestJson("POST", `/api/proctor/sessions/${attemptId}/signal`, {
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { viewerId: "adm_r1", offer: { type: "offer", sdp: "sdp-offer" } },
      });
      await requestJson("POST", "/api/proctor/student-signal", {
        body: {
          attemptId,
          attemptToken,
          viewerId: "adm_r1",
          offerId: offerRes.json.offerId,
          answer: { type: "answer", sdp: "sdp-ans" },
        },
      });
      await requestJson("POST", `/api/proctor/sessions/${attemptId}/signal`, {
        headers: { Authorization: `Bearer ${adminToken}` },
        body: {
          viewerId: "adm_r1",
          candidate: { candidate: "trickle-cand-1" },
        },
      });
      const frameTrickle = await requestJson("POST", "/api/proctor/frame", {
        body: { attemptId, attemptToken, cameraStatus: "live" },
      });
      assert.equal(frameTrickle.status, 200);
      assert.ok(frameTrickle.json.webrtcRequest);
      assert.equal(frameTrickle.json.webrtcRequest.adminCandidates.length, 1);

      // Admin starts continuous video relay mode
      const modeRes = await requestJson("POST", `/api/proctor/sessions/${attemptId}/video-mode`, {
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { enabled: true, streamId: "stream_relay_1" },
      });
      assert.equal(modeRes.status, 200);
      assert.equal(modeRes.json.streamId, "stream_relay_1");

      const pollNotice = await requestJson("POST", "/api/proctor/status", {
        body: { attemptId, attemptToken, cameraStatus: "live" },
      });
      assert.equal(pollNotice.json.videoStreamRequest.active, true);
      assert.equal(pollNotice.json.videoStreamRequest.streamId, "stream_relay_1");

      // Upload seq 0 (init segment) + 14 chunks -> capped at 12 chunks
      for (let seq = 0; seq <= 14; seq++) {
        const upChunk = await requestJson("POST", "/api/proctor/video-chunk", {
          body: {
            attemptId,
            attemptToken,
            streamId: "stream_relay_1",
            seq,
            mimeType: "video/webm;codecs=vp8",
            data: `chunk_data_${seq}`,
          },
        });
        assert.equal(upChunk.status, 200);
      }

      const fetchInit = await requestJson(
        "GET",
        `/api/proctor/sessions/${attemptId}/video?streamId=stream_relay_1&afterSeq=-1`,
        { headers: { Authorization: `Bearer ${adminToken}` } }
      );
      assert.equal(fetchInit.status, 200);
      assert.equal(fetchInit.json.active, true);
      assert.equal(fetchInit.json.initChunk.data, "chunk_data_0");
      assert.equal(fetchInit.json.chunks.length, 12);
      assert.equal(fetchInit.json.chunks[0].seq, 3);
      assert.equal(fetchInit.json.chunks[11].seq, 14);

      const fetchDelta = await requestJson(
        "GET",
        `/api/proctor/sessions/${attemptId}/video?streamId=stream_relay_1&afterSeq=12`,
        { headers: { Authorization: `Bearer ${adminToken}` } }
      );
      assert.equal(fetchDelta.json.initChunk, null);
      assert.equal(fetchDelta.json.chunks.length, 2);
      assert.equal(fetchDelta.json.chunks[0].seq, 13);

      // Submit wipes transient video chunks for privacy
      await requestJson("POST", "/api/attempts/submit", {
        body: { attemptId, attemptToken, answers: [["b"], ["c"]] },
      });
      const sess = sessionsStore.get(String(attemptId));
      assert.equal(sess.proctor.videoStream.streamId, "");
      assert.deepEqual(sess.proctor.videoStream.chunks, []);
    } finally {
      if (prevTurnUrls === undefined) delete process.env.TURN_URLS;
      else process.env.TURN_URLS = prevTurnUrls;
      if (prevTurnUser === undefined) delete process.env.TURN_USERNAME;
      else process.env.TURN_USERNAME = prevTurnUser;
      if (prevTurnCred === undefined) delete process.env.TURN_CREDENTIAL;
      else process.env.TURN_CREDENTIAL = prevTurnCred;
    }
  });

  it("supports WebP frames, enforces admin auth on /live-frames, and signals fastFrameRequest to active students", async () => {
    const unauth = await requestJson("GET", "/api/proctor/live-frames?ids=s1");
    assert.equal(unauth.status, 401);

    const startRes = await requestJson("POST", "/api/attempts/start", {
      body: {
        name: "Fast Stream Student",
        branch: "IT",
        year: 2,
        email: "fastframe@example.com",
        uniqueCode: "LIVE2026",
        examName: "Proctored Live Exam",
        cameraGranted: true,
      },
    });
    const { attemptId, attemptToken } = startRes.json;
    const adminToken = makeAdminToken();

    // WebP image data URL accepted
    const webpFrame = "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";
    const upRes = await requestJson("POST", "/api/proctor/frame", {
      body: { attemptId, attemptToken, frameDataUrl: webpFrame, cameraStatus: "live" },
    });
    assert.equal(upRes.status, 200);
    assert.equal(upRes.json.fastFrameRequest, null);

    // Admin polls /live-frames -> returns latest WebP frame AND activates fastFrameRequestedAt
    const liveRes = await requestJson(
      "GET",
      `/api/proctor/live-frames?ids=${encodeURIComponent(attemptId)}`,
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    assert.equal(liveRes.status, 200);
    assert.equal(liveRes.json.frames[String(attemptId)].frame, webpFrame);

    const nextPoll = await requestJson("POST", "/api/proctor/status", {
      body: { attemptId, attemptToken, cameraStatus: "live" },
    });
    assert.equal(nextPoll.status, 200);
    assert.deepEqual(nextPoll.json.fastFrameRequest, { active: true });
  });

  it("reuses active streamId for concurrent admin viewers unless forceRestart is true", async () => {
    const startRes = await requestJson("POST", "/api/attempts/start", {
      body: {
        name: "Multi Admin Student",
        branch: "CSE",
        year: 2,
        email: "multiadmin@example.com",
        uniqueCode: "LIVE2026",
        examName: "Proctored Live Exam",
        cameraGranted: true,
      },
    });
    const { attemptId } = startRes.json;
    const adminToken = makeAdminToken();

    const m1 = await requestJson("POST", `/api/proctor/sessions/${attemptId}/video-mode`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { enabled: true, streamId: "stream_shared_1" },
    });
    assert.equal(m1.status, 200);
    assert.equal(m1.json.streamId, "stream_shared_1");

    const m2 = await requestJson("POST", `/api/proctor/sessions/${attemptId}/video-mode`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { enabled: true, streamId: "stream_second_tab" },
    });
    assert.equal(m2.status, 200);
    assert.equal(m2.json.reused, true);
    assert.equal(m2.json.streamId, "stream_shared_1");

    const m3 = await requestJson("POST", `/api/proctor/sessions/${attemptId}/video-mode`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { enabled: true, streamId: "stream_forced_new", forceRestart: true },
    });
    assert.equal(m3.status, 200);
    assert.equal(m3.json.streamId, "stream_forced_new");
  });
});
