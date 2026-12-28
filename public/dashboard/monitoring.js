function getToken() {
  return localStorage.getItem("token");
}

function redirectToLogin() {
  localStorage.removeItem("token");
  localStorage.removeItem("username");
  window.location.href = "/login.html";
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatTime(iso) {
  if (!iso) return "N/A";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "N/A";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function formatDuration(totalSeconds) {
  const secs = Math.max(0, Math.round(Number(totalSeconds) || 0));
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

function badgeClassForStatus(statusBadge) {
  if (statusBadge === "Live") return "badge-green";
  if (statusBadge === "Disconnected") return "badge-red";
  if (statusBadge === "Flagged") return "badge-amber";
  return "badge-blue";
}

const adminViewerBase = `adm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
let offerSeq = 0;

const state = {
  filter: "all",
  search: "",
  test: "",
  sessions: [],
  focusAttemptId: null,
  pendingFlagId: null,
  pendingWarnId: null,
  pendingTerminateId: null,
  pollTimer: null,
  pollActive: false,
  fastFrameTimer: null,
  fastFrameActive: false,
  isFetching: false,
  lastAlertType: "",
  searchTimer: null,
  cachedIceServers: null,
};

// Persistent per-candidate card DOM, WebRTC peers & continuous HTTP MSE relays (prevents video flicker on refresh)
const cardEntries = new Map(); // attemptId -> { cardEl, videoEl, snapImgEl, placeholderEl, badgeEl, metaEl, feedLabelEl, warnBtn, endBtn, session }
const peerEntries = new Map(); // attemptId -> { pc, stream, viewerId, offerId, startedAt, signalPoll, appliedCandidateCount, connecting, failed }
const mseEntries = new Map(); // attemptId -> { streamId, mediaSource, objectUrl, sourceBuffer, mimeType, expectedSeq, queue, flushing, trimming, pollTimer, ready, stopped, startedAt }
const webrtcCooldowns = new Map(); // attemptId -> { failures, nextRetryAt }

async function fetchWithTimeout(url, options = {}, timeoutMs = 5000) {
  if (typeof AbortController === "undefined" || options.keepalive) {
    return fetch(url, options);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function showAlert(msg, type = "error") {
  const box = document.getElementById("monitor-alert");
  if (!box) return;
  if (!msg) {
    box.className = "alert";
    box.textContent = "";
    state.lastAlertType = "";
    return;
  }
  state.lastAlertType = type;
  box.textContent = msg;
  box.className = `alert show ${type === "success" ? "alert-success" : "alert-error"}`;
}

function updateFilterCounts(counts) {
  document.getElementById("count-all").textContent = String(counts?.all ?? 0);
  document.getElementById("count-live").textContent = String(counts?.live ?? 0);
  document.getElementById("count-disconnected").textContent = String(counts?.disconnected ?? 0);
  document.getElementById("count-flagged").textContent = String(counts?.flagged ?? 0);
}

function populateTestFilter(tests) {
  const select = document.getElementById("monitor-test-filter");
  if (!select || !Array.isArray(tests)) return;
  const current = state.test;
  select.innerHTML = '<option value="">All Active Tests</option>';
  tests.forEach((t) => {
    const opt = document.createElement("option");
    opt.value = t;
    opt.textContent = t;
    if (t.toLowerCase() === current.toLowerCase()) opt.selected = true;
    select.appendChild(opt);
  });
}

async function getIceServers() {
  if (state.cachedIceServers) return state.cachedIceServers;
  const token = getToken();
  try {
    const res = await fetch("/api/proctor/ice-config", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await res.json().catch(() => ({}));
    if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
      state.cachedIceServers = data.iceServers;
      return state.cachedIceServers;
    }
  } catch {}
  return [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
  ];
}

function base64ToUint8Array(base64) {
  const bin = atob(base64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function canUseMseVideo() {
  return (
    typeof MediaSource !== "undefined" &&
    (MediaSource.isTypeSupported("video/webm;codecs=vp8") ||
      MediaSource.isTypeSupported("video/webm"))
  );
}

function syncFocusStreamFromCard(attemptId) {
  if (state.focusAttemptId !== attemptId) return;
  const focusSession = state.sessions.find((s) => s._id === attemptId);
  if (focusSession) updateFocusFeedDisplay(focusSession);
}

function closeMseForAttempt(attemptId, { notifyServer = false } = {}) {
  const entry = mseEntries.get(attemptId);
  if (!entry) return;
  entry.stopped = true;
  if (entry.pollTimer) {
    clearTimeout(entry.pollTimer);
    entry.pollTimer = null;
  }
  if (entry.mediaSource && entry.mediaSource.readyState === "open") {
    try {
      entry.mediaSource.endOfStream();
    } catch {}
  }
  if (entry.captureStream) {
    try {
      entry.captureStream.getTracks().forEach((t) => t.stop());
    } catch {}
    entry.captureStream = null;
  }
  const card = cardEntries.get(attemptId);
  if (card && card.videoEl && card.videoEl.getAttribute("src") === entry.objectUrl) {
    card.videoEl.removeAttribute("src");
    card.videoEl.load();
  }
  if (entry.objectUrl) {
    try {
      URL.revokeObjectURL(entry.objectUrl);
    } catch {}
  }
  mseEntries.delete(attemptId);

  if (notifyServer) {
    const token = getToken();
    if (token) {
      fetch(`/api/proctor/sessions/${encodeURIComponent(attemptId)}/video-mode`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        keepalive: true,
        body: JSON.stringify({ enabled: false }),
      }).catch(() => {});
    }
  }
}

async function ensureMseRelayForSession(session, { forceRestart = false } = {}) {
  const attemptId = session._id;
  if (!canUseMseVideo()) return;
  const canStream = session.sessionStatus === "in_progress" && session.cameraStatus === "live";
  if (!canStream) {
    closeMseForAttempt(attemptId);
    return;
  }

  const peer = peerEntries.get(attemptId);
  const webrtcConnected =
    peer &&
    peer.stream &&
    (peer.pc?.connectionState === "connected" ||
      peer.pc?.iceConnectionState === "connected" ||
      peer.pc?.iceConnectionState === "completed");
  if (webrtcConnected) {
    closeMseForAttempt(attemptId, { notifyServer: true });
    return;
  }

  // Wait briefly for fast local/STUN WebRTC first; start relay automatically once failed or >2.2s
  const ageMs = peer ? Date.now() - (peer.startedAt || 0) : 3000;
  if (peer && !peer.failed && ageMs < 2200) {
    return;
  }

  const existing = mseEntries.get(attemptId);
  if (existing && !existing.stopped) return;

  const token = getToken();
  if (!token) return;

  const streamId = `vs_${Date.now()}_${++offerSeq}`;
  const entry = {
    streamId,
    mediaSource: null,
    objectUrl: "",
    sourceBuffer: null,
    mimeType: "video/webm;codecs=vp8",
    expectedSeq: 0,
    queue: [],
    flushing: false,
    trimming: false,
    pollTimer: null,
    ready: false,
    stopped: false,
    restarting: false,
    startedAt: Date.now(),
    lastChunkAt: Date.now(),
  };
  mseEntries.set(attemptId, entry);

  const flushQueue = () => {
    if (entry.stopped || entry.flushing || entry.trimming) return;
    const sb = entry.sourceBuffer;
    const ms = entry.mediaSource;
    if (!sb || !ms || ms.readyState !== "open" || sb.updating) return;

    if (entry.queue.length === 0) {
      // Periodically trim buffer older than 20s so memory stays tiny
      try {
        if (sb.buffered.length > 0) {
          const start = sb.buffered.start(0);
          const end = sb.buffered.end(sb.buffered.length - 1);
          if (end - start > 20) {
            entry.trimming = true;
            sb.remove(0, end - 8);
          }
        }
      } catch {}
      return;
    }

    const nextBytes = entry.queue.shift();
    entry.flushing = true;
    try {
      sb.appendBuffer(nextBytes);
    } catch {
      entry.flushing = false;
      closeMseForAttempt(attemptId);
    }
  };

  const attachMediaSource = (mimeType) => {
    const ms = new MediaSource();
    entry.mediaSource = ms;
    entry.mimeType =
      mimeType && MediaSource.isTypeSupported(mimeType)
        ? mimeType
        : MediaSource.isTypeSupported("video/webm;codecs=vp8")
        ? "video/webm;codecs=vp8"
        : "video/webm";
    entry.objectUrl = URL.createObjectURL(ms);

    ms.addEventListener("sourceopen", () => {
      if (entry.stopped || entry.mediaSource !== ms) return;
      try {
        const sb = ms.addSourceBuffer(entry.mimeType);
        sb.mode = "segments";
        entry.sourceBuffer = sb;
        sb.addEventListener("updateend", () => {
          entry.flushing = false;
          entry.trimming = false;
          if (entry.stopped) return;

          const card = cardEntries.get(attemptId);
          if (card && card.videoEl) {
            if (sb.buffered.length > 0) {
              const bStart = sb.buffered.start(0);
              const bEnd = sb.buffered.end(sb.buffered.length - 1);
              if (card.videoEl.currentTime < bStart || bEnd - card.videoEl.currentTime > 1.8) {
                card.videoEl.currentTime = Math.max(bStart, bEnd - 0.2);
              }
            }
            if (!entry.ready) {
              entry.ready = true;
              updateCardFeedVisual(card, card.session, peerEntries.get(attemptId), entry);
            } else if (card.videoEl.paused) {
              card.videoEl.play().catch(() => {});
            }
            syncFocusStreamFromCard(attemptId);
          }
          flushQueue();
        });
        flushQueue();
      } catch {
        closeMseForAttempt(attemptId);
      }
    });

    const card = cardEntries.get(attemptId);
    if (card && card.videoEl && !peerEntries.get(attemptId)?.stream) {
      if (card.videoEl.srcObject) {
        card.videoEl.srcObject = null;
      }
      card.videoEl.muted = true;
      card.videoEl.playsInline = true;
      card.videoEl.src = entry.objectUrl;
      updateCardFeedVisual(card, card.session, peerEntries.get(attemptId), entry);
    }
  };

  try {
    const startRes = await fetchWithTimeout(
      `/api/proctor/sessions/${encodeURIComponent(attemptId)}/video-mode`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ enabled: true, streamId, forceRestart }),
      },
      5000
    );
    const startData = await startRes.json().catch(() => ({}));
    if (!startRes.ok || entry.stopped || mseEntries.get(attemptId) !== entry) {
      closeMseForAttempt(attemptId);
      return;
    }
    // Adopt active shared streamId if server reused an active stream for multi-admin stability
    if (startData.streamId) {
      entry.streamId = startData.streamId;
    }

    const pollChunks = async () => {
      if (entry.stopped || mseEntries.get(attemptId) !== entry) return;
      const p = peerEntries.get(attemptId);
      if (
        p &&
        p.stream &&
        (p.pc?.connectionState === "connected" ||
          p.pc?.iceConnectionState === "connected" ||
          p.pc?.iceConnectionState === "completed")
      ) {
        closeMseForAttempt(attemptId, { notifyServer: true });
        return;
      }

      // If relay failed to receive chunks within 5s or stalled >6s, reset cleanly so Tier 3 frames & fresh relay take over
      const nowMs = Date.now();
      if ((!entry.ready && nowMs - entry.startedAt > 5500) || (entry.ready && nowMs - entry.lastChunkAt > 6000)) {
        closeMseForAttempt(attemptId);
        return;
      }

      try {
        const afterSeq = entry.expectedSeq - 1;
        const vidRes = await fetchWithTimeout(
          `/api/proctor/sessions/${encodeURIComponent(attemptId)}/video?streamId=${encodeURIComponent(
            entry.streamId
          )}&afterSeq=${afterSeq}`,
          { headers: { Authorization: `Bearer ${token}` } },
          4500
        );
        if (vidRes.status === 401) {
          redirectToLogin();
          return;
        }
        if (vidRes.ok) {
          const vidData = await vidRes.json().catch(() => ({}));
          if (!vidData.active) {
            if (vidData.streamId && vidData.streamId !== entry.streamId) {
              closeMseForAttempt(attemptId);
              return;
            }
          } else {
            const chunks = Array.isArray(vidData.chunks) ? vidData.chunks : [];
            const missingExpected =
              entry.expectedSeq > 0 &&
              chunks.length > 0 &&
              chunks[0].seq > entry.expectedSeq;

            if (
              ((entry.expectedSeq > 0 &&
                typeof vidData.firstStoredSeq === "number" &&
                vidData.firstStoredSeq > entry.expectedSeq) ||
                missingExpected) &&
              !entry.restarting
            ) {
              entry.restarting = true;
              closeMseForAttempt(attemptId);
              ensureMseRelayForSession(session, { forceRestart: true });
              return;
            }

            if (!entry.mediaSource && vidData.initChunk?.data) {
              attachMediaSource(vidData.mimeType);
              entry.queue.push(base64ToUint8Array(vidData.initChunk.data));
              entry.expectedSeq = 1;
              entry.lastChunkAt = Date.now();
            }

            if (chunks.length > 0) {
              for (const c of chunks) {
                if (c.seq === entry.expectedSeq) {
                  entry.queue.push(base64ToUint8Array(c.data));
                  entry.expectedSeq++;
                  entry.lastChunkAt = Date.now();
                }
              }
            }
            flushQueue();
          }
        }
      } catch {}

      if (!entry.stopped && mseEntries.get(attemptId) === entry) {
        entry.pollTimer = setTimeout(pollChunks, 400);
      }
    };

    entry.pollTimer = setTimeout(pollChunks, 350);
  } catch {
    closeMseForAttempt(attemptId);
  }
}

function closePeerForAttempt(attemptId, { notifyServer = false } = {}) {
  const entry = peerEntries.get(attemptId);
  if (!entry) return;
  if (entry.signalPoll) clearInterval(entry.signalPoll);
  if (entry.pc) {
    try {
      entry.pc.close();
    } catch {}
  }
  peerEntries.delete(attemptId);

  const mse = mseEntries.get(attemptId);
  const card = cardEntries.get(attemptId);
  if (card && card.videoEl && (!mse || !mse.ready)) {
    card.videoEl.srcObject = null;
    card.videoEl.style.display = "none";
  }

  if (notifyServer) {
    const token = getToken();
    if (token) {
      fetch(`/api/proctor/sessions/${encodeURIComponent(attemptId)}/signal`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        keepalive: true,
        body: JSON.stringify({ close: true }),
      }).catch(() => {});
    }
  }
}

async function ensureLiveWebRtcForSession(session) {
  const attemptId = session._id;
  if (typeof RTCPeerConnection === "undefined") {
    ensureMseRelayForSession(session);
    return;
  }

  const canStream = session.sessionStatus === "in_progress" && session.cameraStatus === "live";
  if (!canStream) {
    closePeerForAttempt(attemptId);
    closeMseForAttempt(attemptId);
    webrtcCooldowns.delete(attemptId);
    return;
  }

  const existing = peerEntries.get(attemptId);
  if (existing && !existing.failed) {
    const cState = existing.pc?.connectionState;
    const iceState = existing.pc?.iceConnectionState;
    const isConnected =
      cState === "connected" || iceState === "connected" || iceState === "completed";
    const ageMs = Date.now() - (existing.startedAt || 0);
    const timedOutConnecting = !isConnected && ageMs > 12000;
    const stuckDisconnected = cState === "disconnected" || iceState === "disconnected";
    const isActiveState =
      cState === "new" ||
      cState === "connecting" ||
      cState === "connected" ||
      iceState === "checking" ||
      iceState === "connected" ||
      iceState === "completed" ||
      existing.connecting;

    if (!timedOutConnecting && !stuckDisconnected && isActiveState) {
      ensureMseRelayForSession(session);
      return;
    }
  }

  // Respect WebRTC failure cooldown so relay stays uninterrupted on strict NATs without TURN
  const cooldown = webrtcCooldowns.get(attemptId);
  if (cooldown && Date.now() < cooldown.nextRetryAt) {
    ensureMseRelayForSession(session);
    return;
  }

  closePeerForAttempt(attemptId);
  const token = getToken();
  if (!token) return;

  const currentViewerId = `${adminViewerBase}_${++offerSeq}`;
  const currentOfferId = `off_${Date.now()}_${offerSeq}`;
  const peerEntry = {
    pc: null,
    stream: null,
    viewerId: currentViewerId,
    offerId: currentOfferId,
    startedAt: Date.now(),
    signalPoll: null,
    appliedCandidateCount: 0,
    connecting: true,
    failed: false,
  };
  peerEntries.set(attemptId, peerEntry);

  try {
    const iceServers = await getIceServers();
    if (peerEntries.get(attemptId) !== peerEntry) return;

    const pc = new RTCPeerConnection({ iceServers, iceCandidatePoolSize: 6 });
    peerEntry.pc = pc;
    pc.addTransceiver("video", { direction: "recvonly" });

    const initialCandidates = [];
    let offerPosted = false;

    pc.ontrack = (event) => {
      const stream = event.streams && event.streams[0];
      if (!stream || peerEntries.get(attemptId) !== peerEntry) return;
      peerEntry.stream = stream;

      const card = cardEntries.get(attemptId);
      if (card) {
        updateCardFeedVisual(card, card.session, peerEntry, mseEntries.get(attemptId));
      }
      syncFocusStreamFromCard(attemptId);
    };

    pc.onicecandidate = (event) => {
      if (!event.candidate || peerEntries.get(attemptId) !== peerEntry) return;
      const candJson = event.candidate.toJSON();
      if (!offerPosted) {
        initialCandidates.push(candJson);
      } else {
        fetch(`/api/proctor/sessions/${encodeURIComponent(attemptId)}/signal`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            viewerId: currentViewerId,
            offerId: currentOfferId,
            candidate: candJson,
          }),
        }).catch(() => {});
      }
    };

    const markWebRtcFailed = () => {
      if (peerEntries.get(attemptId) !== peerEntry) return;
      peerEntry.failed = true;
      peerEntry.connecting = false;
      const prevFails = (webrtcCooldowns.get(attemptId)?.failures || 0) + 1;
      const waitMs = Math.min(60000, 15000 * Math.pow(2, prevFails - 1));
      webrtcCooldowns.set(attemptId, { failures: prevFails, nextRetryAt: Date.now() + waitMs });
      if (peerEntry.signalPoll) {
        clearInterval(peerEntry.signalPoll);
        peerEntry.signalPoll = null;
      }
      ensureMseRelayForSession(session);
    };

    pc.onconnectionstatechange = () => {
      if (peerEntries.get(attemptId) !== peerEntry) return;
      if (pc.connectionState === "connected") {
        peerEntry.connecting = false;
        webrtcCooldowns.delete(attemptId);
        closeMseForAttempt(attemptId, { notifyServer: true });
        if (peerEntry.signalPoll) {
          clearInterval(peerEntry.signalPoll);
          peerEntry.signalPoll = null;
        }
        const card = cardEntries.get(attemptId);
        if (card) updateCardFeedVisual(card, card.session, peerEntry, null);
        syncFocusStreamFromCard(attemptId);
      } else if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        markWebRtcFailed();
      }
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    // Gather initial ICE candidates up to 450ms; trickle delivery handles additional candidates
    await new Promise((resolve) => {
      if (pc.iceGatheringState === "complete") {
        resolve();
        return;
      }
      const t = setTimeout(resolve, 450);
      pc.addEventListener(
        "icegatheringstatechange",
        () => {
          if (pc.iceGatheringState === "complete") {
            clearTimeout(t);
            resolve();
          }
        },
        { once: true }
      );
    });

    if (peerEntries.get(attemptId) !== peerEntry) return;
    offerPosted = true;

    await fetchWithTimeout(
      `/api/proctor/sessions/${encodeURIComponent(attemptId)}/signal`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          viewerId: currentViewerId,
          offerId: currentOfferId,
          offer: pc.localDescription.toJSON(),
          candidates: initialCandidates,
        }),
      },
      5000
    );

    // Poll student answer + ICE candidates quickly until WebRTC connects or times out
    const pollAnswer = async () => {
      if (peerEntries.get(attemptId) !== peerEntry) return;
      const cState = pc.connectionState;
      const timedOut = Date.now() - peerEntry.startedAt > 12000 && !peerEntry.stream;
      if (cState === "closed" || cState === "failed" || timedOut) {
        markWebRtcFailed();
        return;
      }
      try {
        const sigRes = await fetchWithTimeout(
          `/api/proctor/sessions/${encodeURIComponent(attemptId)}/signal?viewerId=${encodeURIComponent(
            currentViewerId
          )}`,
          { headers: { Authorization: `Bearer ${token}` } },
          4500
        );
        if (sigRes.status === 401) {
          redirectToLogin();
          return;
        }
        if (!sigRes.ok) {
          if (sigRes.status === 404 && peerEntry.signalPoll) {
            clearInterval(peerEntry.signalPoll);
            peerEntry.signalPoll = null;
          }
          return;
        }
        const sigData = await sigRes.json().catch(() => ({}));
        if (sigData.answer && !pc.currentRemoteDescription) {
          await pc.setRemoteDescription(new RTCSessionDescription(sigData.answer)).catch(() => {});
        }
        if (Array.isArray(sigData.studentCandidates)) {
          const news = sigData.studentCandidates.slice(peerEntry.appliedCandidateCount);
          peerEntry.appliedCandidateCount = sigData.studentCandidates.length;
          for (const c of news) {
            await pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
          }
        }
      } catch {}
    };

    pollAnswer();
    peerEntry.signalPoll = setInterval(pollAnswer, 700);
  } catch {
    peerEntry.failed = true;
    peerEntry.connecting = false;
    ensureMseRelayForSession(session);
  }
}

function updateCardFeedVisual(card, s, peerEntry, mseEntry) {
  const { videoEl, snapImgEl, placeholderEl, feedLabelEl } = card;
  const activeMse = mseEntry || mseEntries.get(s._id);

  if (s.statusBadge === "Submitted") {
    videoEl.style.display = "none";
    snapImgEl.style.display = "none";
    feedLabelEl.style.display = "none";
    placeholderEl.style.display = "block";
    placeholderEl.style.color = "#94a3b8";
    placeholderEl.textContent = "Exam submitted · Stream closed";
    return;
  }

  if (s.statusBadge === "Disconnected") {
    videoEl.style.display = "none";
    snapImgEl.style.display = "none";
    feedLabelEl.style.display = "none";
    placeholderEl.style.display = "block";
    placeholderEl.style.color = "#fecaca";
    placeholderEl.textContent = "Camera Disconnected";
    return;
  }

  if (peerEntry && peerEntry.stream) {
    if (videoEl.hasAttribute("src")) {
      videoEl.removeAttribute("src");
    }
    videoEl.muted = true;
    videoEl.playsInline = true;
    videoEl.style.display = "block";
    if (videoEl.srcObject !== peerEntry.stream) {
      videoEl.srcObject = peerEntry.stream;
    }
    if (videoEl.paused) {
      videoEl.play().catch(() => {});
    }
    snapImgEl.style.display = "none";
    placeholderEl.style.display = "none";
    feedLabelEl.style.display = "block";
    feedLabelEl.textContent = "LIVE VIDEO";
    return;
  }

  if (activeMse && activeMse.objectUrl && activeMse.ready) {
    if (videoEl.srcObject) {
      videoEl.srcObject = null;
    }
    videoEl.muted = true;
    videoEl.playsInline = true;
    videoEl.style.display = "block";
    if (videoEl.getAttribute("src") !== activeMse.objectUrl) {
      videoEl.src = activeMse.objectUrl;
    }
    if (videoEl.paused) {
      videoEl.play().catch(() => {});
    }
    snapImgEl.style.display = "none";
    placeholderEl.style.display = "none";
    feedLabelEl.style.display = "block";
    feedLabelEl.textContent = "LIVE VIDEO";
    return;
  }

  videoEl.style.display = "none";
  if (s.latestFrame) {
    snapImgEl.src = s.latestFrame;
    snapImgEl.style.display = "block";
    placeholderEl.style.display = "none";
    feedLabelEl.style.display = "block";
    feedLabelEl.textContent =
      s.frameAgeSeconds !== null && s.frameAgeSeconds > 10 ? `Live (${s.frameAgeSeconds}s ago)` : "LIVE";
  } else {
    snapImgEl.style.display = "none";
    feedLabelEl.style.display = "none";
    placeholderEl.style.display = "block";
    placeholderEl.style.color = "#94a3b8";
    placeholderEl.textContent = "Connecting live video...";
  }
}

function createCardEntry(s) {
  const cardEl = document.createElement("div");
  const idLine = s.candidateId
    ? `${escapeHtml(s.email)} · ID: ${escapeHtml(s.candidateId)}`
    : escapeHtml(s.email);

  cardEl.innerHTML = `
    <div class="monitor-feed-box" title="Click to inspect in Focus View">
      <video autoplay muted playsinline style="display: none"></video>
      <img alt="Candidate camera feed" style="display: none" />
      <div class="monitor-feed-placeholder">Connecting live video...</div>
      <span class="monitor-feed-time" style="display: none">LIVE VIDEO</span>
    </div>
    <div style="padding: 14px 16px; display: grid; gap: 10px; flex: 1">
      <div style="display: flex; justify-content: space-between; align-items: flex-start; gap: 8px">
        <div>
          <div style="font-weight: 700; font-size: 1rem; color: var(--text)">${escapeHtml(s.name)}</div>
          <div style="font-size: 0.78rem; color: var(--text-subtle)">${idLine}</div>
        </div>
        <span class="badge status-badge">Live</span>
      </div>

      <div class="card-meta" style="font-size: 0.82rem; color: var(--text-muted)"></div>

      <div style="display: flex; gap: 6px; flex-wrap: wrap; margin-top: auto">
        <button type="button" class="btn btn-primary btn-sm btn-inspect" style="flex: 1">Inspect</button>
        <button type="button" class="btn btn-secondary btn-sm btn-quick-flag">Flag</button>
        <button type="button" class="btn btn-secondary btn-sm btn-quick-warn">Warn</button>
        <button type="button" class="btn btn-danger btn-sm btn-quick-end">End</button>
      </div>
    </div>
  `;

  const entry = {
    cardEl,
    videoEl: cardEl.querySelector("video"),
    snapImgEl: cardEl.querySelector("img"),
    placeholderEl: cardEl.querySelector(".monitor-feed-placeholder"),
    feedLabelEl: cardEl.querySelector(".monitor-feed-time"),
    badgeEl: cardEl.querySelector(".status-badge"),
    metaEl: cardEl.querySelector(".card-meta"),
    warnBtn: cardEl.querySelector(".btn-quick-warn"),
    endBtn: cardEl.querySelector(".btn-quick-end"),
    session: s,
  };

  cardEl.querySelector(".monitor-feed-box").addEventListener("click", () => {
    openFocusView(entry.session._id);
  });
  cardEl.querySelector(".btn-inspect").addEventListener("click", () => {
    openFocusView(entry.session._id);
  });
  cardEl.querySelector(".btn-quick-flag").addEventListener("click", (e) => {
    e.stopPropagation();
    openQuickFlagModal(entry.session);
  });
  entry.warnBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    openQuickWarnModal(entry.session);
  });
  entry.endBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    openTerminateConfirm(entry.session);
  });

  return entry;
}

function updateCardContent(entry, s) {
  entry.session = s;
  entry.cardEl.className = `monitor-card${s.flagged ? " is-flagged" : ""}`;
  entry.badgeEl.textContent = s.statusBadge;
  entry.badgeEl.className = `badge status-badge ${badgeClassForStatus(s.statusBadge)}`;

  const healthText =
    s.connectionHealth === "good"
      ? "Good"
      : s.connectionHealth === "degraded"
      ? "Degraded"
      : "Offline";

  entry.metaEl.innerHTML = `
    <div><strong>Test:</strong> ${escapeHtml(s.examName)}</div>
    <div><strong>Started:</strong> ${escapeHtml(formatTime(s.startedAt))} · <strong>Elapsed:</strong> <span class="mono">${formatDuration(s.elapsedSeconds)}</span></div>
    <div><strong>Health:</strong> ${healthText} · <strong>Progress:</strong> Q${s.currentQuestion}/${s.totalQuestions} (${s.answeredCount} answered)</div>
    <div><strong>Tab/Cheat Warnings:</strong> ${s.cheatCount ?? 0} · <strong>Flags:</strong> ${s.flagCount ?? 0}</div>
  `;

  const ended = s.sessionStatus === "submitted";
  entry.warnBtn.disabled = ended;
  entry.endBtn.disabled = ended;

  const peerEntry = peerEntries.get(s._id);
  const mseEntry = mseEntries.get(s._id);
  updateCardFeedVisual(entry, s, peerEntry, mseEntry);
}

function renderGrid() {
  const loadingEl = document.getElementById("monitor-loading");
  const emptyEl = document.getElementById("monitor-empty");
  const gridEl = document.getElementById("monitor-grid");

  loadingEl.style.display = "none";

  const activeIds = new Set(state.sessions.map((s) => s._id));

  // Remove cards, WebRTC peers, & MSE relays no longer in current list
  for (const [id, entry] of cardEntries.entries()) {
    if (!activeIds.has(id)) {
      entry.cardEl.remove();
      cardEntries.delete(id);
      closePeerForAttempt(id);
      closeMseForAttempt(id);
    }
  }

  if (!state.sessions.length) {
    gridEl.style.display = "none";
    emptyEl.style.display = "block";
    document.getElementById("monitor-empty-msg").textContent =
      state.filter !== "all" || state.search || state.test
        ? "No active sessions match the current filter or search."
        : "When candidates start an exam and grant camera access, their live feeds will appear here.";
    return;
  }

  emptyEl.style.display = "none";
  gridEl.style.display = "grid";

  // Update existing cards in-place and append new ones in order without tearing down live <video> elements
  state.sessions.forEach((s) => {
    let entry = cardEntries.get(s._id);
    if (!entry) {
      entry = createCardEntry(s);
      cardEntries.set(s._id, entry);
      gridEl.appendChild(entry.cardEl);
    } else if (entry.cardEl.parentElement !== gridEl) {
      gridEl.appendChild(entry.cardEl);
    }
    updateCardContent(entry, s);
    ensureLiveWebRtcForSession(s);
  });
}

async function fetchSessions() {
  if (state.isFetching) return;
  const token = getToken();
  if (!token) {
    redirectToLogin();
    return;
  }

  state.isFetching = true;
  try {
    const params = new URLSearchParams();
    params.set("filter", state.filter);
    if (state.search.trim()) params.set("search", state.search.trim());
    if (state.test) params.set("test", state.test);

    const res = await fetchWithTimeout(
      `/api/proctor/sessions?${params.toString()}`,
      { headers: { Authorization: `Bearer ${token}` } },
      6000
    );
    if (res.status === 401) {
      redirectToLogin();
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || "Failed to load sessions");
    }

    if (state.lastAlertType === "error") {
      showAlert("");
    }
    state.sessions = Array.isArray(data.sessions) ? data.sessions : [];
    updateFilterCounts(data.counts);
    populateTestFilter(data.tests);
    renderGrid();

    if (state.focusAttemptId) {
      const updated = state.sessions.find((x) => x._id === state.focusAttemptId);
      if (updated) {
        updateFocusFeedDisplay(updated);
      }
    }
  } catch (err) {
    document.getElementById("monitor-loading").style.display = "none";
    showAlert(err.message || "Unable to fetch live monitoring sessions.");
  } finally {
    state.isFetching = false;
  }
}

function updateFocusFeedDisplay(session) {
  const badgeEl = document.getElementById("focus-status-badge");
  badgeEl.textContent = session.statusBadge;
  badgeEl.className = `badge ${badgeClassForStatus(session.statusBadge)}`;

  const idPart = session.candidateId ? ` · ID: ${session.candidateId}` : "";
  document.getElementById("focus-title").textContent = session.name;
  document.getElementById("focus-subtitle").textContent =
    `${session.email}${idPart} · ${session.examName}`;

  const webrtcVideo = document.getElementById("focus-webrtc-video");
  const snapImg = document.getElementById("focus-snapshot-img");
  const placeholder = document.getElementById("focus-feed-placeholder");
  const tsBadge = document.getElementById("focus-feed-timestamp");
  const modeBadge = document.getElementById("focus-stream-mode");

  const peerEntry = peerEntries.get(session._id);
  const mseEntry = mseEntries.get(session._id);
  const cardEntry = cardEntries.get(session._id);
  const isLiveSession = session.statusBadge !== "Submitted" && session.statusBadge !== "Disconnected";
  let relayStream = null;
  if (!peerEntry?.stream && mseEntry?.ready && cardEntry?.videoEl && isLiveSession) {
    if (!mseEntry.captureStream) {
      mseEntry.captureStream =
        typeof cardEntry.videoEl.captureStream === "function"
          ? cardEntry.videoEl.captureStream()
          : typeof cardEntry.videoEl.mozCaptureStream === "function"
          ? cardEntry.videoEl.mozCaptureStream()
          : null;
    }
    relayStream = mseEntry.captureStream;
  }

  if (peerEntry && peerEntry.stream && isLiveSession) {
    webrtcVideo.muted = true;
    webrtcVideo.playsInline = true;
    webrtcVideo.style.display = "block";
    if (webrtcVideo.srcObject !== peerEntry.stream) {
      webrtcVideo.srcObject = peerEntry.stream;
    }
    if (webrtcVideo.paused) {
      webrtcVideo.play().catch(() => {});
    }
    snapImg.style.display = "none";
    placeholder.style.display = "none";
    tsBadge.style.display = "none";
    if (modeBadge) {
      modeBadge.textContent = "Live WebRTC Video";
      modeBadge.className = "badge badge-green";
    }
  } else if (relayStream) {
    webrtcVideo.muted = true;
    webrtcVideo.playsInline = true;
    webrtcVideo.style.display = "block";
    if (webrtcVideo.srcObject !== relayStream) {
      webrtcVideo.srcObject = relayStream;
    }
    if (webrtcVideo.paused) {
      webrtcVideo.play().catch(() => {});
    }
    snapImg.style.display = "none";
    placeholder.style.display = "none";
    tsBadge.style.display = "none";
    if (modeBadge) {
      modeBadge.textContent = "Live Continuous Video (Relay)";
      modeBadge.className = "badge badge-green";
    }
  } else {
    webrtcVideo.srcObject = null;
    webrtcVideo.style.display = "none";
    if (modeBadge) {
      modeBadge.textContent =
        session.statusBadge === "Submitted"
          ? "Session Ended"
          : session.statusBadge === "Disconnected"
          ? "Camera Offline"
          : "Connecting Live Video...";
      modeBadge.className = `badge ${session.statusBadge === "Disconnected" ? "badge-red" : "badge-blue"}`;
    }

    if (session.latestFrame && session.statusBadge !== "Submitted") {
      snapImg.src = session.latestFrame;
      snapImg.style.display = "block";
      placeholder.style.display = "none";
      tsBadge.style.display = "none";
      if (modeBadge) {
        modeBadge.textContent = "Live Stream";
        modeBadge.className = "badge badge-green";
      }
    } else {
      snapImg.style.display = "none";
      tsBadge.style.display = "none";
      placeholder.style.display = "block";
      placeholder.textContent =
        session.statusBadge === "Submitted"
          ? "Session ended — camera stream closed."
          : session.statusBadge === "Disconnected"
          ? "Candidate camera disconnected."
          : "Connecting live video stream...";
    }
  }

  document.getElementById("focus-meta").innerHTML = `
    <div><strong>Started:</strong> ${escapeHtml(formatTime(session.startedAt))} · <strong>Elapsed:</strong> <span class="mono">${formatDuration(session.elapsedSeconds)}</span></div>
    <div><strong>Camera Status:</strong> ${escapeHtml(session.cameraStatus)} · <strong>Connection Health:</strong> ${escapeHtml(session.connectionHealth)}</div>
    <div><strong>Progress:</strong> Q${session.currentQuestion}/${session.totalQuestions} (${session.answeredCount} answered) · <strong>Tab/Cheat Count:</strong> ${session.cheatCount ?? 0}</div>
    <div><strong>Camera Disconnects:</strong> ${session.cameraDisconnectCount ?? 0} · <strong>Flags:</strong> ${session.flagCount ?? 0}</div>
  `;

  const isEnded = session.sessionStatus === "submitted";
  document.getElementById("focus-warn-btn").disabled = isEnded;
  document.getElementById("focus-terminate-btn").disabled = isEnded;
}

function renderFocusFlags(flags) {
  const box = document.getElementById("focus-flags-history");
  if (!box) return;
  if (!Array.isArray(flags) || flags.length === 0) {
    box.style.display = "none";
    box.innerHTML = "";
    return;
  }
  box.style.display = "block";
  box.innerHTML = `
    <h3 style="margin: 0 0 8px; font-size: 0.95rem">Saved Flags (${flags.length})</h3>
    <div style="display: grid; gap: 6px; font-size: 0.82rem">
      ${flags
        .map(
          (f) => `
        <div style="padding: 8px; border-radius: 8px; background: var(--surface); border: 1px solid var(--border)">
          <div style="color: var(--text-subtle); font-size: 0.76rem">${escapeHtml(formatTime(f.flaggedAt))} · by ${escapeHtml(f.flaggedBy || "admin")}</div>
          <div style="color: var(--text)">${escapeHtml(f.note || "Flagged")}</div>
        </div>
      `
        )
        .join("")}
    </div>
  `;
}

async function openFocusView(attemptId) {
  const token = getToken();
  if (!token) {
    redirectToLogin();
    return;
  }

  state.focusAttemptId = attemptId;
  document.getElementById("focus-flag-note").value = "";
  document.getElementById("focus-warn-input").value = "";
  document.getElementById("focus-modal").classList.add("open");

  const localSession = state.sessions.find((x) => x._id === attemptId);
  if (localSession) updateFocusFeedDisplay(localSession);

  try {
    const res = await fetch(`/api/proctor/sessions/${encodeURIComponent(attemptId)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 401) {
      redirectToLogin();
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.session) {
      updateFocusFeedDisplay(data.session);
      renderFocusFlags(data.session.flags);
      ensureLiveWebRtcForSession(data.session);
    }
  } catch {}
}

function closeFocusView() {
  state.focusAttemptId = null;
  const videoEl = document.getElementById("focus-webrtc-video");
  if (videoEl) {
    videoEl.srcObject = null;
    videoEl.style.display = "none";
  }
  document.getElementById("focus-modal").classList.remove("open");
}

async function flagSession(attemptId, note) {
  const token = getToken();
  if (!token) return;
  try {
    const res = await fetch(`/api/proctor/sessions/${encodeURIComponent(attemptId)}/flag`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ note }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Failed to flag session.");
    showAlert("Malpractice flag saved.", "success");
    if (state.focusAttemptId === attemptId) {
      renderFocusFlags(data.flags);
    }
    await fetchSessions();
  } catch (err) {
    showAlert(err.message || "Failed to flag session.");
  }
}

async function warnSession(attemptId, message) {
  const token = getToken();
  if (!token) return;
  try {
    const res = await fetch(`/api/proctor/sessions/${encodeURIComponent(attemptId)}/warn`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ message }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Failed to send warning.");
    showAlert("Real-time warning sent to candidate.", "success");
  } catch (err) {
    showAlert(err.message || "Failed to send warning.");
  }
}

function openQuickFlagModal(session) {
  state.pendingFlagId = session._id;
  document.getElementById("quick-flag-desc").textContent =
    `Flag ${session.name} (${session.examName}) for malpractice review.`;
  document.getElementById("quick-flag-note").value = "";
  document.getElementById("quick-flag-modal").classList.add("open");
}

function closeQuickFlagModal() {
  state.pendingFlagId = null;
  document.getElementById("quick-flag-modal").classList.remove("open");
}

function openQuickWarnModal(session) {
  state.pendingWarnId = session._id;
  document.getElementById("quick-warn-desc").textContent =
    `Send a live popup alert to ${session.name} (${session.examName}).`;
  document.getElementById("quick-warn-message").value =
    "Please keep your face visible in front of the camera and avoid switching tabs.";
  document.getElementById("quick-warn-modal").classList.add("open");
}

function closeQuickWarnModal() {
  state.pendingWarnId = null;
  document.getElementById("quick-warn-modal").classList.remove("open");
}

function openTerminateConfirm(session) {
  state.pendingTerminateId = session._id;
  document.getElementById("confirm-terminate-desc").textContent =
    `End "${session.name}" (${session.examName}) immediately and submit their saved answers?`;
  document.getElementById("terminate-reason-input").value = "";
  document.getElementById("confirm-terminate-modal").classList.add("open");
}

function closeTerminateConfirm() {
  state.pendingTerminateId = null;
  document.getElementById("confirm-terminate-modal").classList.remove("open");
}

async function confirmTerminateSession() {
  const attemptId = state.pendingTerminateId;
  if (!attemptId) return;
  const token = getToken();
  if (!token) return;

  const reason = document.getElementById("terminate-reason-input").value.trim();
  const btn = document.getElementById("confirm-terminate-btn");
  btn.disabled = true;
  btn.textContent = "Ending...";

  try {
    const res = await fetch(`/api/proctor/sessions/${encodeURIComponent(attemptId)}/terminate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ reason }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Failed to terminate session.");

    closePeerForAttempt(attemptId);
    closeMseForAttempt(attemptId);
    closeTerminateConfirm();
    if (state.focusAttemptId === attemptId) {
      closeFocusView();
    }
    showAlert("Candidate session terminated and graded.", "success");
    await fetchSessions();
  } catch (err) {
    showAlert(err.message || "Failed to terminate session.");
  } finally {
    btn.disabled = false;
    btn.textContent = "End Session";
  }
}

function stopPolling() {
  state.pollActive = false;
  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
  stopFastFramePolling();
}

function stopFastFramePolling() {
  state.fastFrameActive = false;
  if (state.fastFrameTimer) {
    clearTimeout(state.fastFrameTimer);
    state.fastFrameTimer = null;
  }
}

async function pollFastFramesOnce() {
  const token = getToken();
  if (!token) return;

  const needIds = state.sessions
    .filter((s) => {
      if (s.sessionStatus !== "in_progress" || s.cameraStatus !== "live") return false;
      const peer = peerEntries.get(s._id);
      const mse = mseEntries.get(s._id);
      return !(peer && peer.stream) && !(mse && mse.ready);
    })
    .map((s) => s._id);

  if (needIds.length === 0) return;

  const t0 = Date.now();
  try {
    const res = await fetchWithTimeout(
      `/api/proctor/live-frames?ids=${encodeURIComponent(needIds.join(","))}`,
      { headers: { Authorization: `Bearer ${token}` } },
      4500
    );
    if (res.status === 401) {
      redirectToLogin();
      return Math.max(240, Date.now() - t0);
    }
    if (!res.ok) return 600;
    const data = await res.json().catch(() => ({}));
    const frames = data.frames || {};

    for (const [id, info] of Object.entries(frames)) {
      if (!info) continue;
      const card = cardEntries.get(id);
      if (!card) continue;

      if (info.statusBadge && card.session.statusBadge !== info.statusBadge) {
        card.session.statusBadge = info.statusBadge;
        card.badgeEl.textContent = info.statusBadge;
        card.badgeEl.className = `badge status-badge ${badgeClassForStatus(info.statusBadge)}`;
        if (info.statusBadge === "Disconnected") {
          updateCardFeedVisual(card, card.session, peerEntries.get(id), mseEntries.get(id));
          continue;
        }
      }
      if (!info.frame) continue;

      card.session.latestFrame = info.frame;
      card.session.frameUpdatedAt = info.frameUpdatedAt || card.session.frameUpdatedAt;
      card.session.frameAgeSeconds = 0;

      const peer = peerEntries.get(id);
      const mse = mseEntries.get(id);
      if (!(peer && peer.stream) && !(mse && mse.ready) && card.session.statusBadge !== "Disconnected") {
        card.snapImgEl.src = info.frame;
        card.snapImgEl.style.display = "block";
        card.placeholderEl.style.display = "none";
        card.feedLabelEl.style.display = "block";
        card.feedLabelEl.textContent = "LIVE";

        if (state.focusAttemptId === id) {
          const snapImg = document.getElementById("focus-snapshot-img");
          const placeholder = document.getElementById("focus-feed-placeholder");
          const tsBadge = document.getElementById("focus-feed-timestamp");
          const modeBadge = document.getElementById("focus-stream-mode");
          if (snapImg) {
            snapImg.src = info.frame;
            snapImg.style.display = "block";
          }
          if (placeholder) placeholder.style.display = "none";
          if (tsBadge) tsBadge.style.display = "none";
          if (modeBadge) {
            modeBadge.textContent = "Live Stream";
            modeBadge.className = "badge badge-green";
          }
        }
      }
    }
    return Math.min(700, Math.max(240, Math.round((Date.now() - t0) * 0.8 + 180)));
  } catch {
    return 650;
  }
}

function startFastFramePolling() {
  stopFastFramePolling();
  const auto = document.getElementById("monitor-auto-refresh");
  if (!auto || !auto.checked) return;
  state.fastFrameActive = true;
  const tick = async () => {
    if (!state.fastFrameActive) return;
    const nextDelay = (await pollFastFramesOnce()) || 250;
    if (!state.fastFrameActive) return;
    state.fastFrameTimer = setTimeout(tick, nextDelay);
  };
  state.fastFrameTimer = setTimeout(tick, 240);
}

function startPolling() {
  stopPolling();
  const auto = document.getElementById("monitor-auto-refresh");
  if (!auto || !auto.checked) return;
  state.pollActive = true;
  const tick = async () => {
    if (!state.pollActive) return;
    await fetchSessions();
    if (!state.pollActive) return;
    state.pollTimer = setTimeout(tick, 2500);
  };
  state.pollTimer = setTimeout(tick, 2500);
  startFastFramePolling();
}

function bindEvents() {
  document.querySelectorAll("#filter-pills .filter-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("#filter-pills .filter-pill").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.filter = btn.dataset.filter || "all";
      fetchSessions();
    });
  });

  document.getElementById("monitor-search").addEventListener("input", (e) => {
    state.search = e.target.value;
    clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(fetchSessions, 220);
  });

  document.getElementById("monitor-test-filter").addEventListener("change", (e) => {
    state.test = e.target.value;
    fetchSessions();
  });

  document.getElementById("monitor-refresh-btn").addEventListener("click", fetchSessions);
  document.getElementById("monitor-auto-refresh").addEventListener("change", (e) => {
    if (e.target.checked) {
      fetchSessions();
      startPolling();
    } else {
      stopPolling();
    }
  });

  document.getElementById("monitor-clear-btn").addEventListener("click", () => {
    state.filter = "all";
    state.search = "";
    state.test = "";
    document.getElementById("monitor-search").value = "";
    document.getElementById("monitor-test-filter").value = "";
    document.querySelectorAll("#filter-pills .filter-pill").forEach((b) => {
      b.classList.toggle("active", b.dataset.filter === "all");
    });
    fetchSessions();
  });

  document.getElementById("close-focus-btn").addEventListener("click", closeFocusView);
  document.getElementById("focus-modal").addEventListener("click", (e) => {
    if (e.target.id === "focus-modal") closeFocusView();
  });

  document.getElementById("focus-flag-btn").addEventListener("click", () => {
    if (!state.focusAttemptId) return;
    const note = document.getElementById("focus-flag-note").value.trim();
    flagSession(state.focusAttemptId, note).then(() => {
      document.getElementById("focus-flag-note").value = "";
    });
  });

  document.getElementById("focus-warn-btn").addEventListener("click", () => {
    if (!state.focusAttemptId) return;
    const msg = document.getElementById("focus-warn-input").value.trim();
    if (!msg) return showAlert("Please enter a warning message.");
    warnSession(state.focusAttemptId, msg).then(() => {
      document.getElementById("focus-warn-input").value = "";
    });
  });

  document.getElementById("focus-terminate-btn").addEventListener("click", () => {
    const s = state.sessions.find((x) => x._id === state.focusAttemptId);
    if (s) openTerminateConfirm(s);
  });

  document.getElementById("cancel-quick-flag-btn").addEventListener("click", closeQuickFlagModal);
  document.getElementById("confirm-quick-flag-btn").addEventListener("click", async () => {
    if (!state.pendingFlagId) return;
    const id = state.pendingFlagId;
    const note = document.getElementById("quick-flag-note").value.trim();
    closeQuickFlagModal();
    await flagSession(id, note);
  });
  document.getElementById("quick-flag-modal").addEventListener("click", (e) => {
    if (e.target.id === "quick-flag-modal") closeQuickFlagModal();
  });

  document.getElementById("cancel-quick-warn-btn").addEventListener("click", closeQuickWarnModal);
  document.getElementById("confirm-quick-warn-btn").addEventListener("click", async () => {
    if (!state.pendingWarnId) return;
    const msg = document.getElementById("quick-warn-message").value.trim();
    if (!msg) return showAlert("Warning message is required.");
    const id = state.pendingWarnId;
    closeQuickWarnModal();
    await warnSession(id, msg);
  });
  document.getElementById("quick-warn-modal").addEventListener("click", (e) => {
    if (e.target.id === "quick-warn-modal") closeQuickWarnModal();
  });

  document.getElementById("cancel-terminate-btn").addEventListener("click", closeTerminateConfirm);
  document.getElementById("confirm-terminate-btn").addEventListener("click", confirmTerminateSession);
  document.getElementById("confirm-terminate-modal").addEventListener("click", (e) => {
    if (e.target.id === "confirm-terminate-modal") closeTerminateConfirm();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeQuickFlagModal();
      closeQuickWarnModal();
      closeTerminateConfirm();
      closeFocusView();
    }
  });

  window.addEventListener("pagehide", () => {
    for (const id of Array.from(peerEntries.keys())) {
      closePeerForAttempt(id, { notifyServer: true });
    }
    for (const id of Array.from(mseEntries.keys())) {
      closeMseForAttempt(id, { notifyServer: true });
    }
  });
}

document.addEventListener("DOMContentLoaded", async () => {
  const token = getToken();
  if (!token) {
    redirectToLogin();
    return;
  }

  const username = localStorage.getItem("username") || "admin";
  document.getElementById("user-badge").textContent = `@${username}`;
  document.getElementById("logout-btn").addEventListener("click", redirectToLogin);

  try {
    const verifyRes = await fetch("/api/auth/verify", {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!verifyRes.ok) {
      redirectToLogin();
      return;
    }
  } catch {
    redirectToLogin();
    return;
  }

  getIceServers();
  bindEvents();
  fetchSessions();
  startPolling();
});
