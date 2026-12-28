const express = require("express");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const Exam = require("../models/Test");
const AttemptSession = require("../models/AttemptSession");
const { requireAdmin, getJwtSecret } = require("./auth");
const { completeAttemptSession } = require("./attempts");

const router = express.Router();

const MAX_FRAME_BYTES = 95000; // ~70 KB compressed JPEG/WebP
const MAX_VIDEO_CHUNK_BYTES = 350000; // ~250 KB base64 WebM chunk (~400ms)
const MAX_VIDEO_CHUNKS_STORED = 12;
const VIDEO_REQUEST_TTL_MS = 15000;
const FAST_FRAME_REQUEST_TTL_MS = 12000;
const RECENT_SUBMITTED_WINDOW_MS = 15 * 60 * 1000;

function isValidImageDataUrl(val) {
  return (
    typeof val === "string" &&
    val.length > 0 &&
    val.length <= MAX_FRAME_BYTES &&
    (val.startsWith("data:image/jpeg;base64,") || val.startsWith("data:image/webp;base64,"))
  );
}

function getIceServers() {
  const servers = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
    { urls: "stun:stun2.l.google.com:19302" },
    { urls: "stun:stun3.l.google.com:19302" },
    { urls: "stun:stun4.l.google.com:19302" },
  ];
  // Support TURN_URL (single or comma-separated) and TURN_URLS for strict NAT/firewall traversal
  const rawTurn = process.env.TURN_URLS || process.env.TURN_URL || "";
  if (String(rawTurn).trim()) {
    const urls = String(rawTurn)
      .split(",")
      .map((u) => u.trim())
      .filter(Boolean);
    if (urls.length > 0) {
      const turnConfig = { urls: urls.length === 1 ? urls[0] : urls };
      if (process.env.TURN_USERNAME) turnConfig.username = process.env.TURN_USERNAME;
      if (process.env.TURN_CREDENTIAL) turnConfig.credential = process.env.TURN_CREDENTIAL;
      servers.push(turnConfig);
    }
  }
  return servers;
}

function isValidAdminRequest(req) {
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== "string" || !authHeader.trim()) return false;
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : authHeader.trim();
  try {
    const decoded = jwt.verify(token, getJwtSecret());
    return Boolean(decoded && decoded.role === "admin" && decoded.username === "admin");
  } catch {
    return false;
  }
}

async function verifyStudentSession(attemptId, attemptToken) {
  if (!attemptId || !attemptToken) return null;
  const session = await AttemptSession.findById(attemptId);
  if (!session || session.attemptToken !== attemptToken) return null;
  return session;
}

function getPendingWarnings(proctor) {
  if (!proctor || !Array.isArray(proctor.warnings)) return [];
  return proctor.warnings
    .filter((w) => w && !w.acknowledgedAt)
    .map((w) => ({ id: w.id, message: w.message, sentAt: w.sentAt }));
}

function deriveStatusBadge(doc, nowMs = Date.now()) {
  const proctor = doc.proctor || {};
  if (proctor.terminated || doc.status === "submitted") {
    return "Submitted";
  }
  if (proctor.flagged) {
    return "Flagged";
  }
  if (proctor.cameraStatus === "disconnected") {
    return "Disconnected";
  }
  const lastSavedMs = doc.lastSavedAt ? new Date(doc.lastSavedAt).getTime() : 0;
  const frameMs = proctor.frameUpdatedAt ? new Date(proctor.frameUpdatedAt).getTime() : 0;
  const camMs = proctor.cameraUpdatedAt ? new Date(proctor.cameraUpdatedAt).getTime() : 0;
  const latestActivity = Math.max(lastSavedMs, frameMs, camMs);
  if (latestActivity > 0 && nowMs - latestActivity > 20000) {
    return "Disconnected";
  }
  return "Live";
}

function formatSessionForAdmin(rawDoc, { includeFrame = true, includeDetail = false } = {}) {
  const doc =
    rawDoc && typeof rawDoc.toObject === "function" ? rawDoc.toObject() : { ...rawDoc };
  const proctor = doc.proctor || {};
  const nowMs = Date.now();
  const answers = Array.isArray(doc.answers) ? doc.answers : [];
  const totalQuestions = Array.isArray(doc.questionTimeMs)
    ? doc.questionTimeMs.length
    : answers.length;
  const answeredCount = answers.filter((a) => Array.isArray(a) && a.length > 0).length;
  const startedAtMs = doc.startedAt ? new Date(doc.startedAt).getTime() : nowMs;
  const elapsedSeconds = Math.max(0, Math.round((nowMs - startedAtMs) / 1000));
  const frameAgeSeconds = proctor.frameUpdatedAt
    ? Math.max(0, Math.round((nowMs - new Date(proctor.frameUpdatedAt).getTime()) / 1000))
    : null;

  const statusBadge = deriveStatusBadge(doc, nowMs);

  let connectionHealth = proctor.connectionHealth || "good";
  if (doc.status === "submitted" || proctor.terminated) {
    connectionHealth = "offline";
  } else if (statusBadge === "Disconnected" || proctor.cameraStatus === "disconnected") {
    connectionHealth = "offline";
  } else if (frameAgeSeconds !== null && frameAgeSeconds > 12) {
    connectionHealth = "degraded";
  }

  const summary = {
    _id: String(doc._id || ""),
    name: doc.name || "Unknown",
    candidateId: doc.candidateId || "",
    email: doc.email || "",
    branch: doc.branch || "",
    year: doc.year ?? null,
    examName: doc.examName || "Unknown Test",
    sessionStatus: doc.status || "in_progress",
    statusBadge,
    cameraStatus: proctor.cameraStatus || "pending",
    connectionHealth,
    startedAt: doc.startedAt || null,
    submittedAt: doc.submittedAt || null,
    lastSavedAt: doc.lastSavedAt || doc.startedAt || null,
    frameUpdatedAt: proctor.frameUpdatedAt || null,
    frameAgeSeconds,
    elapsedSeconds,
    currentQuestion: (Number.isInteger(doc.activeQuestionIndex) ? doc.activeQuestionIndex : 0) + 1,
    answeredCount,
    totalQuestions,
    cheatCount: doc.cheatCount ?? 0,
    cameraDisconnectCount: proctor.cameraDisconnectCount ?? 0,
    flagged: Boolean(proctor.flagged),
    flagCount: Array.isArray(proctor.flags) ? proctor.flags.length : 0,
    terminated: Boolean(proctor.terminated),
    terminationReason: proctor.terminationReason || "",
    latestFrame: includeFrame ? proctor.latestFrame || null : null,
  };

  if (includeDetail) {
    summary.flags = Array.isArray(proctor.flags) ? proctor.flags : [];
    summary.warnings = Array.isArray(proctor.warnings) ? proctor.warnings : [];
  }

  return summary;
}

// ---------- Student & Shared ICE Config Endpoint ----------

router.get("/ice-config", async (req, res) => {
  try {
    if (isValidAdminRequest(req)) {
      return res.json({ iceServers: getIceServers() });
    }
    const attemptId = req.query.attemptId || req.headers["x-attempt-id"];
    const attemptToken = req.query.attemptToken || req.headers["x-attempt-token"];
    const session = await verifyStudentSession(attemptId, attemptToken);
    if (!session || session.status !== "in_progress") {
      return res.status(401).json({ error: "Authorization required for ICE configuration." });
    }
    return res.json({ iceServers: getIceServers() });
  } catch (err) {
    return res.status(500).json({ error: "Failed to load ICE config." });
  }
});

// ---------- Student Proctor Endpoints (scoped strictly to own attemptToken) ----------

function buildWebRtcRequest(proctor) {
  const webrtc = proctor?.webrtc || {};
  const id = webrtc.viewerId || webrtc.focusId;
  if (!id || !webrtc.offer) return null;
  return {
    viewerId: id,
    focusId: id,
    offerId: webrtc.offerId || "",
    offer: webrtc.offer,
    adminCandidates: Array.isArray(webrtc.adminCandidates) ? webrtc.adminCandidates : [],
    hasAnswer: Boolean(webrtc.answer),
  };
}

function buildVideoStreamRequest(proctor, nowMs = Date.now()) {
  const vs = proctor?.videoStream;
  if (!vs || !vs.streamId || !vs.requestedAt) return null;
  const ageMs = nowMs - new Date(vs.requestedAt).getTime();
  if (ageMs > VIDEO_REQUEST_TTL_MS) return null;
  return {
    active: true,
    streamId: vs.streamId,
  };
}

function buildFastFrameRequest(proctor, nowMs = Date.now()) {
  const ts = proctor?.fastFrameRequestedAt;
  if (!ts) return null;
  const ageMs = nowMs - new Date(ts).getTime();
  if (ageMs > FAST_FRAME_REQUEST_TTL_MS) return null;
  return { active: true };
}

// Upload compressed periodic JPEG snapshot (overwrites latest frame in-place)
router.post("/frame", async (req, res) => {
  try {
    const { attemptId, attemptToken, frameDataUrl, cameraStatus, connectionHealth } = req.body || {};
    const session = await verifyStudentSession(attemptId, attemptToken);
    if (!session) {
      return res.status(404).json({ error: "Attempt session not found." });
    }

    if (!session.proctor) session.proctor = {};
    if (session.proctor.terminated || session.status !== "in_progress") {
      return res.json({
        ok: false,
        terminated: Boolean(session.proctor.terminated),
        terminationReason: session.proctor.terminationReason || "Session ended.",
        pendingWarnings: [],
      });
    }

    const now = new Date();
    const $set = { lastSavedAt: now };

    if (typeof frameDataUrl === "string" && frameDataUrl.length > 0) {
      if (!isValidImageDataUrl(frameDataUrl)) {
        return res.status(400).json({ error: "Invalid or oversized image frame." });
      }
      $set["proctor.latestFrame"] = frameDataUrl;
      $set["proctor.frameUpdatedAt"] = now;
    }

    if (cameraStatus === "live" || cameraStatus === "disconnected") {
      $set["proctor.cameraStatus"] = cameraStatus;
      $set["proctor.cameraUpdatedAt"] = now;
    }
    if (["good", "degraded", "offline"].includes(connectionHealth)) {
      $set["proctor.connectionHealth"] = connectionHealth;
    } else if (cameraStatus === "live") {
      $set["proctor.connectionHealth"] = "good";
    }

    const updated = await AttemptSession.findOneAndUpdate(
      { _id: session._id, attemptToken, status: "in_progress", "proctor.terminated": { $ne: true } },
      { $set },
      { new: true }
    );
    if (!updated) {
      const latest = await AttemptSession.findById(session._id);
      return res.json({
        ok: false,
        terminated: Boolean(latest?.proctor?.terminated),
        terminationReason: latest?.proctor?.terminationReason || "Session ended.",
        pendingWarnings: [],
      });
    }

    return res.json({
      ok: true,
      terminated: false,
      pendingWarnings: getPendingWarnings(updated.proctor),
      webrtcRequest: buildWebRtcRequest(updated.proctor),
      videoStreamRequest: buildVideoStreamRequest(updated.proctor),
      fastFrameRequest: buildFastFrameRequest(updated.proctor),
    });
  } catch (err) {
    if (err.name === "CastError") {
      return res.status(404).json({ error: "Attempt session not found." });
    }
    console.error("Proctor frame error:", err.message);
    return res.status(500).json({ error: "Failed to process proctor frame." });
  }
});

// Lightweight student heartbeat + camera status + optional fallback frame + WebRTC offer polling
router.post("/status", async (req, res) => {
  try {
    const { attemptId, attemptToken, cameraStatus, connectionHealth, frameDataUrl } =
      req.body || {};
    const session = await verifyStudentSession(attemptId, attemptToken);
    if (!session) {
      return res.status(404).json({ error: "Attempt session not found." });
    }

    if (!session.proctor) session.proctor = {};
    if (session.proctor.terminated || session.status !== "in_progress") {
      return res.json({
        ok: false,
        terminated: Boolean(session.proctor.terminated),
        terminationReason: session.proctor.terminationReason || "Session ended.",
        pendingWarnings: [],
      });
    }

    const now = new Date();
    const prevStatus = session.proctor.cameraStatus;
    const $set = { lastSavedAt: now };
    const updateOps = { $set };

    if (["live", "disconnected", "stopped"].includes(cameraStatus)) {
      $set["proctor.cameraStatus"] = cameraStatus;
      $set["proctor.cameraUpdatedAt"] = now;
      if (cameraStatus === "disconnected" && prevStatus !== "disconnected") {
        updateOps.$inc = { "proctor.cameraDisconnectCount": 1 };
        $set["proctor.connectionHealth"] = "offline";
      } else if (cameraStatus === "live") {
        $set["proctor.connectionHealth"] = "good";
      }
    }
    if (["good", "degraded", "offline"].includes(connectionHealth)) {
      $set["proctor.connectionHealth"] = connectionHealth;
    }
    if (isValidImageDataUrl(frameDataUrl)) {
      $set["proctor.latestFrame"] = frameDataUrl;
      $set["proctor.frameUpdatedAt"] = now;
    }

    const updated = await AttemptSession.findOneAndUpdate(
      { _id: session._id, attemptToken, status: "in_progress", "proctor.terminated": { $ne: true } },
      updateOps,
      { new: true }
    );
    if (!updated) {
      const latest = await AttemptSession.findById(session._id);
      return res.json({
        ok: false,
        terminated: Boolean(latest?.proctor?.terminated),
        terminationReason: latest?.proctor?.terminationReason || "Session ended.",
        pendingWarnings: [],
      });
    }

    return res.json({
      ok: true,
      terminated: false,
      pendingWarnings: getPendingWarnings(updated.proctor),
      webrtcRequest: buildWebRtcRequest(updated.proctor),
      videoStreamRequest: buildVideoStreamRequest(updated.proctor),
      fastFrameRequest: buildFastFrameRequest(updated.proctor),
    });
  } catch (err) {
    if (err.name === "CastError") {
      return res.status(404).json({ error: "Attempt session not found." });
    }
    return res.status(500).json({ error: "Failed to update camera status." });
  }
});

// Acknowledge delivered admin warning popups
router.post("/warning-ack", async (req, res) => {
  try {
    const { attemptId, attemptToken, warningIds } = req.body || {};
    const session = await verifyStudentSession(attemptId, attemptToken);
    if (!session) {
      return res.status(404).json({ error: "Attempt session not found." });
    }

    if (session.proctor && Array.isArray(session.proctor.warnings) && Array.isArray(warningIds)) {
      const idSet = new Set(warningIds.map(String));
      const now = new Date();
      const $set = {};
      session.proctor.warnings.forEach((w, i) => {
        if (w && idSet.has(String(w.id)) && !w.acknowledgedAt) {
          $set[`proctor.warnings.${i}.acknowledgedAt`] = now;
        }
      });
      if (Object.keys($set).length > 0) {
        await AttemptSession.findOneAndUpdate(
          { _id: session._id, attemptToken },
          { $set },
          { new: true }
        );
      }
    }

    return res.json({ ok: true });
  } catch (err) {
    if (err.name === "CastError") {
      return res.status(404).json({ error: "Attempt session not found." });
    }
    return res.status(500).json({ error: "Failed to acknowledge warnings." });
  }
});

// Student WebRTC signaling response (answer + ICE candidates for admin live video)
router.post("/student-signal", async (req, res) => {
  try {
    const { attemptId, attemptToken, viewerId, focusId, offerId, answer, candidate, candidates } =
      req.body || {};
    const targetViewerId = viewerId || focusId;
    const session = await verifyStudentSession(attemptId, attemptToken);
    if (!session || session.status !== "in_progress") {
      return res.status(404).json({ error: "Active attempt session not found." });
    }
    const currentViewerId =
      session.proctor?.webrtc?.viewerId || session.proctor?.webrtc?.focusId;
    if (!targetViewerId || currentViewerId !== targetViewerId) {
      return res.status(409).json({ error: "Viewer session is no longer active." });
    }
    const currentOfferId = session.proctor?.webrtc?.offerId || "";
    if (offerId && currentOfferId && String(offerId) !== String(currentOfferId)) {
      return res.status(409).json({ error: "Superseded by newer WebRTC offer." });
    }

    const incomingCandidates = [];
    if (Array.isArray(candidates)) {
      candidates.forEach((c) => {
        if (c) incomingCandidates.push(c);
      });
    }
    if (candidate) {
      incomingCandidates.push(candidate);
    }

    const $set = { "proctor.webrtc.updatedAt": new Date() };
    if (answer) {
      $set["proctor.webrtc.answer"] = answer;
    }
    const updateOps = { $set };
    if (incomingCandidates.length > 0) {
      updateOps.$push = {
        "proctor.webrtc.studentCandidates": { $each: incomingCandidates },
      };
    }

    await AttemptSession.findOneAndUpdate(
      { _id: session._id, attemptToken, status: "in_progress" },
      updateOps,
      { new: true }
    );

    return res.json({ ok: true });
  } catch (err) {
    if (err.name === "CastError") {
      return res.status(404).json({ error: "Active attempt session not found." });
    }
    return res.status(500).json({ error: "Failed to save student WebRTC signal." });
  }
});

// Upload continuous MediaRecorder WebM video chunk (only while admin actively requests relay stream)
router.post("/video-chunk", async (req, res) => {
  try {
    const { attemptId, attemptToken, streamId, seq, mimeType, data } = req.body || {};
    const session = await verifyStudentSession(attemptId, attemptToken);
    if (!session) {
      return res.status(404).json({ error: "Attempt session not found." });
    }

    if (!session.proctor) session.proctor = {};
    if (session.proctor.terminated || session.status !== "in_progress") {
      return res.json({
        ok: false,
        terminated: Boolean(session.proctor.terminated),
        terminationReason: session.proctor.terminationReason || "Session ended.",
      });
    }

    if (!streamId || typeof streamId !== "string") {
      return res.status(400).json({ error: "streamId is required." });
    }
    if (!Number.isInteger(seq) || seq < 0) {
      return res.status(400).json({ error: "Valid chunk seq is required." });
    }
    if (typeof data !== "string" || !data.length || data.length > MAX_VIDEO_CHUNK_BYTES) {
      return res.status(400).json({ error: "Invalid or oversized video chunk." });
    }

    const activeVs = session.proctor.videoStream || {};
    if (activeVs.streamId && activeVs.streamId !== streamId) {
      return res.status(409).json({
        ok: false,
        error: "Stream superseded.",
        videoStreamRequest: buildVideoStreamRequest(session.proctor),
      });
    }

    const now = new Date();
    const cleanMime =
      typeof mimeType === "string" && mimeType.trim()
        ? mimeType.trim().slice(0, 80)
        : "video/webm;codecs=vp8";

    const updateOps = {
      $set: {
        lastSavedAt: now,
        "proctor.cameraStatus": "live",
        "proctor.cameraUpdatedAt": now,
        "proctor.connectionHealth": "good",
        "proctor.videoStream.streamId": streamId,
        "proctor.videoStream.mimeType": cleanMime,
        "proctor.videoStream.updatedAt": now,
      },
    };

    if (seq === 0) {
      updateOps.$set["proctor.videoStream.initChunk"] = { seq: 0, data };
      updateOps.$set["proctor.videoStream.chunks"] = [];
    } else {
      updateOps.$push = {
        "proctor.videoStream.chunks": {
          $each: [{ seq, data, at: now }],
          $slice: -MAX_VIDEO_CHUNKS_STORED,
        },
      };
    }

    const updated = await AttemptSession.findOneAndUpdate(
      { _id: session._id, attemptToken, status: "in_progress", "proctor.terminated": { $ne: true } },
      updateOps,
      { new: true }
    );

    if (!updated) {
      return res.json({ ok: false, terminated: true });
    }

    return res.json({
      ok: true,
      terminated: false,
      pendingWarnings: getPendingWarnings(updated.proctor),
      webrtcRequest: buildWebRtcRequest(updated.proctor),
      videoStreamRequest: buildVideoStreamRequest(updated.proctor),
      fastFrameRequest: buildFastFrameRequest(updated.proctor),
    });
  } catch (err) {
    if (err.name === "CastError") {
      return res.status(404).json({ error: "Attempt session not found." });
    }
    console.error("Proctor video-chunk error:", err.message);
    return res.status(500).json({ error: "Failed to store video chunk." });
  }
});

// ---------- Admin Live Monitoring & Moderation Endpoints (requireAdmin enforced) ----------

router.use(requireAdmin);

// High-frequency lightweight continuous frame endpoint (used when WebRTC/MSE video is connecting or unsupported)
router.get("/live-frames", async (req, res) => {
  try {
    const rawIds = typeof req.query.ids === "string" ? req.query.ids : "";
    const idList = Array.from(
      new Set(
        rawIds
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      )
    ).slice(0, 30);

    if (idList.length === 0) {
      return res.json({ frames: {} });
    }

    const now = new Date();
    if (typeof AttemptSession.updateMany === "function") {
      await AttemptSession.updateMany(
        { _id: { $in: idList }, status: "in_progress" },
        { $set: { "proctor.fastFrameRequestedAt": now } }
      ).catch(() => {});
    }

    const rawSessions = await AttemptSession.find(
      { _id: { $in: idList }, status: "in_progress" },
      "status lastSavedAt proctor.latestFrame proctor.frameUpdatedAt proctor.cameraStatus proctor.cameraUpdatedAt proctor.terminated proctor.flagged proctor.connectionHealth"
    );
    const idSet = new Set(idList);
    const frames = {};
    for (const s of Array.isArray(rawSessions) ? rawSessions : []) {
      if (!s || !idSet.has(String(s._id))) continue;
      const proctor = s.proctor || {};
      frames[String(s._id)] = {
        frame: proctor.latestFrame || null,
        frameUpdatedAt: proctor.frameUpdatedAt || null,
        statusBadge: deriveStatusBadge(s, now.getTime()),
        cameraStatus: proctor.cameraStatus || "pending",
      };
    }

    return res.json({ frames });
  } catch (err) {
    if (err.name === "CastError") {
      return res.json({ frames: {} });
    }
    return res.status(500).json({ error: "Failed to fetch live frames." });
  }
});

router.get("/sessions", async (req, res) => {
  try {
    const filter = typeof req.query.filter === "string" ? req.query.filter.trim().toLowerCase() : "all";
    const search = typeof req.query.search === "string" ? req.query.search.trim().toLowerCase() : "";
    const testFilter = typeof req.query.test === "string" ? req.query.test.trim().toLowerCase() : "";

    const cutoff = new Date(Date.now() - RECENT_SUBMITTED_WINDOW_MS);
    const rawSessions = await AttemptSession.find({
      $or: [
        { status: "in_progress" },
        { status: "submitted", submittedAt: { $gte: cutoff } },
      ],
    });
    const list = Array.isArray(rawSessions) ? rawSessions : [];
    const nowMs = Date.now();

    const relevant = list
      .filter((s) => {
        if (!s) return false;
        if (s.status === "in_progress") return true;
        const subMs = s.submittedAt ? new Date(s.submittedAt).getTime() : 0;
        return subMs > 0 && nowMs - subMs <= RECENT_SUBMITTED_WINDOW_MS;
      })
      .map((s) => formatSessionForAdmin(s, { includeFrame: true, includeDetail: false }));

    const testNames = Array.from(
      new Set(relevant.map((s) => s.examName).filter(Boolean))
    ).sort((a, b) => a.localeCompare(b));

    const bySearchAndTest = relevant.filter((s) => {
      if (testFilter && String(s.examName || "").toLowerCase() !== testFilter) {
        return false;
      }
      if (search) {
        const hay = [s.name, s.candidateId, s.email, s._id]
          .filter(Boolean)
          .map((v) => String(v).toLowerCase());
        if (!hay.some((h) => h.includes(search))) {
          return false;
        }
      }
      return true;
    });

    const counts = {
      all: bySearchAndTest.length,
      live: bySearchAndTest.filter((s) => s.statusBadge === "Live").length,
      disconnected: bySearchAndTest.filter((s) => s.statusBadge === "Disconnected").length,
      flagged: bySearchAndTest.filter((s) => s.flagged).length,
      submitted: bySearchAndTest.filter((s) => s.statusBadge === "Submitted").length,
    };

    const filtered = bySearchAndTest
      .filter((s) => {
        if (filter === "live") return s.statusBadge === "Live";
        if (filter === "disconnected") return s.statusBadge === "Disconnected";
        if (filter === "flagged") return s.flagged;
        if (filter === "submitted") return s.statusBadge === "Submitted";
        return true;
      })
      .sort((a, b) => {
        const rank = (badge) =>
          badge === "Flagged" ? 0 : badge === "Disconnected" ? 1 : badge === "Live" ? 2 : 3;
        const rDiff = rank(a.statusBadge) - rank(b.statusBadge);
        if (rDiff !== 0) return rDiff;
        const aTime = a.lastSavedAt ? new Date(a.lastSavedAt).getTime() : 0;
        const bTime = b.lastSavedAt ? new Date(b.lastSavedAt).getTime() : 0;
        return bTime - aTime;
      });

    return res.json({
      counts,
      tests: testNames,
      sessions: filtered,
    });
  } catch (err) {
    console.error("Admin proctor sessions error:", err.message);
    return res.status(500).json({ error: "Failed to fetch live monitoring sessions." });
  }
});

router.get("/sessions/:attemptId", async (req, res) => {
  try {
    const session = await AttemptSession.findById(req.params.attemptId);
    if (!session) {
      return res.status(404).json({ error: "Session not found." });
    }
    return res.json({
      session: formatSessionForAdmin(session, { includeFrame: true, includeDetail: true }),
    });
  } catch (err) {
    if (err.name === "CastError") {
      return res.status(404).json({ error: "Session not found." });
    }
    return res.status(500).json({ error: "Failed to fetch session details." });
  }
});

router.post("/sessions/:attemptId/flag", async (req, res) => {
  try {
    const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 500) : "";
    const flagObj = {
      flaggedAt: new Date(),
      note: note || "Flagged by admin during live review",
      flaggedBy: req.admin.username,
    };

    const updated = await AttemptSession.findOneAndUpdate(
      { _id: req.params.attemptId },
      {
        $set: { "proctor.flagged": true },
        $push: { "proctor.flags": flagObj },
      },
      { new: true }
    );
    if (!updated) {
      return res.status(404).json({ error: "Session not found." });
    }

    return res.json({
      success: true,
      flagged: true,
      flags: updated.proctor?.flags || [flagObj],
    });
  } catch (err) {
    if (err.name === "CastError") {
      return res.status(404).json({ error: "Session not found." });
    }
    return res.status(500).json({ error: "Failed to flag session." });
  }
});

router.post("/sessions/:attemptId/warn", async (req, res) => {
  try {
    const message = typeof req.body?.message === "string" ? req.body.message.trim().slice(0, 400) : "";
    if (!message) {
      return res.status(400).json({ error: "Warning message is required." });
    }

    const warning = {
      id: crypto.randomBytes(8).toString("hex"),
      message,
      sentAt: new Date(),
      acknowledgedAt: null,
    };

    const updated = await AttemptSession.findOneAndUpdate(
      { _id: req.params.attemptId, status: "in_progress" },
      { $push: { "proctor.warnings": warning } },
      { new: true }
    );
    if (!updated) {
      return res.status(404).json({ error: "Active attempt session not found." });
    }

    return res.json({ success: true, warning });
  } catch (err) {
    if (err.name === "CastError") {
      return res.status(404).json({ error: "Active attempt session not found." });
    }
    return res.status(500).json({ error: "Failed to send warning." });
  }
});

router.post("/sessions/:attemptId/terminate", async (req, res) => {
  try {
    const reason =
      typeof req.body?.reason === "string" && req.body.reason.trim()
        ? req.body.reason.trim().slice(0, 300)
        : "Session terminated by admin for suspected malpractice.";

    const session = await AttemptSession.findById(req.params.attemptId);
    if (!session) {
      return res.status(404).json({ error: "Session not found." });
    }

    if (session.status === "submitted") {
      await AttemptSession.findOneAndUpdate(
        { _id: session._id },
        {
          $set: {
            "proctor.terminated": true,
            "proctor.terminationReason": reason,
            "proctor.latestFrame": null,
            "proctor.fastFrameRequestedAt": null,
            "proctor.videoStream": {
              streamId: "",
              requestedAt: null,
              mimeType: "",
              initChunk: null,
              chunks: [],
              updatedAt: new Date(),
            },
          },
        },
        { new: true }
      );
      return res.json({ success: true, alreadySubmitted: true });
    }

    const exam = await Exam.findById(session.examId);
    if (!exam) {
      await AttemptSession.findOneAndUpdate(
        { _id: session._id },
        {
          $set: {
            status: "submitted",
            submittedAt: new Date(),
            "proctor.terminated": true,
            "proctor.terminationReason": reason,
            "proctor.latestFrame": null,
            "proctor.fastFrameRequestedAt": null,
            "proctor.videoStream": {
              streamId: "",
              requestedAt: null,
              mimeType: "",
              initChunk: null,
              chunks: [],
              updatedAt: new Date(),
            },
            "proctor.cameraStatus": "stopped",
          },
        },
        { new: true }
      );
      return res.json({ success: true });
    }

    await completeAttemptSession(session, exam, {
      answers: session.answers,
      cheatCount: session.cheatCount,
      reason: `Terminated by admin (${reason})`,
      terminatedByAdmin: true,
      terminationReason: reason,
    });

    return res.json({ success: true });
  } catch (err) {
    if (err.name === "CastError") {
      return res.status(404).json({ error: "Session not found." });
    }
    console.error("Terminate session error:", err.message);
    return res.status(500).json({ error: "Failed to terminate session." });
  }
});

// Admin WebRTC signaling for Live Monitoring Grid & Focus View
router.post("/sessions/:attemptId/signal", async (req, res) => {
  try {
    const { viewerId, focusId, offerId, offer, candidate, candidates, close } = req.body || {};
    const targetViewerId = viewerId || focusId;
    const session = await AttemptSession.findById(req.params.attemptId);
    if (!session) {
      return res.status(404).json({ error: "Session not found." });
    }
    const now = new Date();

    if (close) {
      await AttemptSession.findOneAndUpdate(
        { _id: session._id },
        {
          $set: {
            "proctor.webrtc": {
              viewerId: "",
              focusId: "",
              offerId: "",
              offer: null,
              answer: null,
              adminCandidates: [],
              studentCandidates: [],
              updatedAt: now,
            },
          },
        },
        { new: true }
      );
      return res.json({ ok: true });
    }

    if (!targetViewerId || typeof targetViewerId !== "string") {
      return res.status(400).json({ error: "viewerId is required." });
    }

    const incomingCandidates = [];
    if (Array.isArray(candidates)) {
      candidates.forEach((c) => {
        if (c) incomingCandidates.push(c);
      });
    }
    if (candidate) incomingCandidates.push(candidate);

    const existingViewerId =
      session.proctor?.webrtc?.viewerId || session.proctor?.webrtc?.focusId;

    // Reset full WebRTC exchange whenever viewerId changes OR a new offer is sent (renegotiation by same viewerId)
    if (!session.proctor?.webrtc || existingViewerId !== targetViewerId || offer) {
      const nextOfferId =
        typeof offerId === "string" && offerId.trim()
          ? offerId.trim()
          : crypto.randomBytes(8).toString("hex");
      await AttemptSession.findOneAndUpdate(
        { _id: session._id },
        {
          $set: {
            "proctor.webrtc": {
              viewerId: targetViewerId,
              focusId: targetViewerId,
              offerId: nextOfferId,
              offer: offer || null,
              answer: null,
              adminCandidates: incomingCandidates,
              studentCandidates: [],
              updatedAt: now,
            },
          },
        },
        { new: true }
      );
      return res.json({ ok: true, offerId: nextOfferId });
    }

    const updateOps = {
      $set: { "proctor.webrtc.updatedAt": now },
    };
    if (incomingCandidates.length > 0) {
      updateOps.$push = {
        "proctor.webrtc.adminCandidates": { $each: incomingCandidates },
      };
    }

    await AttemptSession.findOneAndUpdate(
      { _id: session._id },
      updateOps,
      { new: true }
    );
    return res.json({ ok: true, offerId: session.proctor?.webrtc?.offerId || "" });
  } catch (err) {
    if (err.name === "CastError") {
      return res.status(404).json({ error: "Session not found." });
    }
    return res.status(500).json({ error: "Failed to update WebRTC signaling." });
  }
});

router.get("/sessions/:attemptId/signal", async (req, res) => {
  try {
    const session = await AttemptSession.findById(req.params.attemptId);
    if (!session) {
      return res.status(404).json({ error: "Session not found." });
    }
    const webrtc = session.proctor?.webrtc || {};
    const currentViewerId = webrtc.viewerId || webrtc.focusId || "";
    const reqViewerId = req.query.viewerId || req.query.focusId;
    if (reqViewerId && currentViewerId !== reqViewerId) {
      return res.json({ active: false, offerId: "", answer: null, studentCandidates: [] });
    }
    return res.json({
      active: Boolean(currentViewerId),
      viewerId: currentViewerId,
      focusId: currentViewerId,
      offerId: webrtc.offerId || "",
      answer: webrtc.answer || null,
      studentCandidates: Array.isArray(webrtc.studentCandidates) ? webrtc.studentCandidates : [],
    });
  } catch (err) {
    if (err.name === "CastError") {
      return res.status(404).json({ error: "Session not found." });
    }
    return res.status(500).json({ error: "Failed to read WebRTC signaling." });
  }
});

// Admin request to start/stop HTTP continuous MediaRecorder video relay when WebRTC P2P is blocked
router.post("/sessions/:attemptId/video-mode", async (req, res) => {
  try {
    const { enabled = true, streamId, forceRestart = false } = req.body || {};
    const now = new Date();
    if (!enabled) {
      await AttemptSession.findOneAndUpdate(
        { _id: req.params.attemptId },
        {
          $set: {
            "proctor.videoStream": {
              streamId: "",
              requestedAt: null,
              mimeType: "",
              initChunk: null,
              chunks: [],
              updatedAt: now,
            },
          },
        },
        { new: true }
      );
      return res.json({ ok: true, enabled: false });
    }

    const existing = await AttemptSession.findById(req.params.attemptId);
    if (!existing || existing.status !== "in_progress") {
      return res.status(404).json({ error: "Active attempt session not found." });
    }

    // Reuse active fresh streamId so multiple admin tabs or reloads do not reset each other
    const existingVs = existing.proctor?.videoStream;
    const vsAgeMs = existingVs?.requestedAt
      ? now.getTime() - new Date(existingVs.requestedAt).getTime()
      : Infinity;
    const isFreshActive =
      !forceRestart &&
      existingVs &&
      existingVs.streamId &&
      (vsAgeMs <= 3000 || (vsAgeMs <= 8000 && existingVs.initChunk?.data));

    if (isFreshActive) {
      await AttemptSession.findOneAndUpdate(
        { _id: req.params.attemptId, status: "in_progress" },
        { $set: { "proctor.videoStream.requestedAt": now } },
        { new: true }
      );
      return res.json({ ok: true, enabled: true, reused: true, streamId: existingVs.streamId });
    }

    const nextStreamId =
      typeof streamId === "string" && streamId.trim()
        ? streamId.trim().slice(0, 64)
        : `vs_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;

    const updated = await AttemptSession.findOneAndUpdate(
      { _id: req.params.attemptId, status: "in_progress" },
      {
        $set: {
          "proctor.videoStream": {
            streamId: nextStreamId,
            requestedAt: now,
            mimeType: "",
            initChunk: null,
            chunks: [],
            updatedAt: now,
          },
        },
      },
      { new: true }
    );
    if (!updated) {
      return res.status(404).json({ error: "Active attempt session not found." });
    }

    return res.json({ ok: true, enabled: true, streamId: nextStreamId });
  } catch (err) {
    if (err.name === "CastError") {
      return res.status(404).json({ error: "Active attempt session not found." });
    }
    return res.status(500).json({ error: "Failed to update video relay mode." });
  }
});

// Admin poll for continuous MediaRecorder chunks (refreshes requestedAt TTL while watching)
router.get("/sessions/:attemptId/video", async (req, res) => {
  try {
    const afterSeq = req.query.afterSeq !== undefined ? Number(req.query.afterSeq) : -1;
    const reqStreamId = typeof req.query.streamId === "string" ? req.query.streamId.trim() : "";
    const now = new Date();

    const existing = await AttemptSession.findById(req.params.attemptId);
    if (!existing) {
      return res.status(404).json({ error: "Session not found." });
    }

    const existingVs = existing.proctor?.videoStream;
    const isSessionActive = existing.status === "in_progress" && !existing.proctor?.terminated;
    let session = existing;
    if (isSessionActive && existingVs && existingVs.streamId) {
      session =
        (await AttemptSession.findOneAndUpdate(
          { _id: req.params.attemptId },
          { $set: { "proctor.videoStream.requestedAt": now } },
          { new: true }
        )) || existing;
    }

    const vs = session.proctor?.videoStream || {};
    const activeStreamId = vs.streamId || "";
    if (!activeStreamId || (reqStreamId && activeStreamId !== reqStreamId)) {
      return res.json({
        active: false,
        streamId: activeStreamId,
        mimeType: vs.mimeType || "",
        initChunk: null,
        chunks: [],
      });
    }

    const allChunks = Array.isArray(vs.chunks) ? vs.chunks : [];
    const newChunks = allChunks
      .filter((c) => c && typeof c.seq === "number" && c.seq > afterSeq)
      .map((c) => ({ seq: c.seq, data: c.data }));

    return res.json({
      active: session.status === "in_progress" && !session.proctor?.terminated,
      streamId: activeStreamId,
      mimeType: vs.mimeType || "video/webm;codecs=vp8",
      initChunk: afterSeq < 0 && vs.initChunk?.data ? { seq: 0, data: vs.initChunk.data } : null,
      chunks: newChunks,
      firstStoredSeq: allChunks.length > 0 ? allChunks[0].seq : null,
    });
  } catch (err) {
    if (err.name === "CastError") {
      return res.status(404).json({ error: "Session not found." });
    }
    return res.status(500).json({ error: "Failed to read continuous video chunks." });
  }
});

module.exports = router;
module.exports.deriveStatusBadge = deriveStatusBadge;
