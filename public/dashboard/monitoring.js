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
  isFetching: false,
  lastAlertType: "",
  searchTimer: null,
  cachedIceServers: null,
};

// Persistent per-candidate card DOM & WebRTC peer connections (prevents video flicker on refresh)
const cardEntries = new Map(); // attemptId -> { cardEl, videoEl, snapImgEl, placeholderEl, badgeEl, metaEl, feedLabelEl, warnBtn, endBtn, session }
const peerEntries = new Map(); // attemptId -> { pc, stream, signalPoll, appliedCandidateCount, connecting, failed }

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

  const card = cardEntries.get(attemptId);
  if (card && card.videoEl) {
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
        body: JSON.stringify({ close: true }),
      }).catch(() => {});
    }
  }
}

async function ensureLiveWebRtcForSession(session) {
  const attemptId = session._id;
  if (typeof RTCPeerConnection === "undefined") return;

  const canStream = session.sessionStatus === "in_progress" && session.cameraStatus === "live";
  if (!canStream) {
    closePeerForAttempt(attemptId);
    return;
  }

  const existing = peerEntries.get(attemptId);
  if (existing && !existing.failed) {
    const cState = existing.pc?.connectionState;
    const iceState = existing.pc?.iceConnectionState;
    const ageMs = Date.now() - (existing.startedAt || 0);
    const timedOutConnecting = existing.connecting && !existing.stream && ageMs > 9000;
    const stuckDisconnected = cState === "disconnected" || iceState === "disconnected";
    if (!timedOutConnecting && !stuckDisconnected && (cState === "connected" || cState === "connecting" || existing.connecting)) {
      return;
    }
  }

  closePeerForAttempt(attemptId);
  const token = getToken();
  if (!token) return;

  const currentViewerId = `${adminViewerBase}_${++offerSeq}`;
  const peerEntry = {
    pc: null,
    stream: null,
    viewerId: currentViewerId,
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

    const pc = new RTCPeerConnection({ iceServers });
    peerEntry.pc = pc;
    pc.addTransceiver("video", { direction: "recvonly" });

    const initialCandidates = [];
    let offerPosted = false;

    pc.ontrack = (event) => {
      const stream = event.streams && event.streams[0];
      if (!stream || peerEntries.get(attemptId) !== peerEntry) return;
      peerEntry.stream = stream;
      peerEntry.connecting = false;

      const card = cardEntries.get(attemptId);
      if (card) {
        updateCardFeedVisual(card, card.session, peerEntry);
      }
      if (state.focusAttemptId === attemptId) {
        const focusSession = state.sessions.find((s) => s._id === attemptId);
        if (focusSession) updateFocusFeedDisplay(focusSession);
      }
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
          body: JSON.stringify({ viewerId: currentViewerId, candidate: candJson }),
        }).catch(() => {});
      }
    };

    pc.onconnectionstatechange = () => {
      if (peerEntries.get(attemptId) !== peerEntry) return;
      if (pc.connectionState === "connected") {
        peerEntry.connecting = false;
        if (peerEntry.signalPoll) {
          clearInterval(peerEntry.signalPoll);
          peerEntry.signalPoll = null;
        }
        const card = cardEntries.get(attemptId);
        if (card) updateCardFeedVisual(card, card.session, peerEntry);
        if (state.focusAttemptId === attemptId) {
          const focusSession = state.sessions.find((s) => s._id === attemptId);
          if (focusSession) updateFocusFeedDisplay(focusSession);
        }
      } else if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        peerEntry.failed = true;
        peerEntry.connecting = false;
        if (peerEntry.signalPoll) {
          clearInterval(peerEntry.signalPoll);
          peerEntry.signalPoll = null;
        }
      }
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    // Gather initial ICE candidates up to 350ms so student receives offer + candidates together
    await new Promise((resolve) => {
      if (pc.iceGatheringState === "complete") {
        resolve();
        return;
      }
      const t = setTimeout(resolve, 350);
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

    await fetch(`/api/proctor/sessions/${encodeURIComponent(attemptId)}/signal`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        viewerId: currentViewerId,
        offer: pc.localDescription.toJSON(),
        candidates: initialCandidates,
      }),
    });

    // Poll student answer + ICE candidates quickly until WebRTC connects or times out
    const pollAnswer = async () => {
      if (peerEntries.get(attemptId) !== peerEntry) return;
      const cState = pc.connectionState;
      const timedOut = Date.now() - peerEntry.startedAt > 25000 && !peerEntry.stream;
      if (cState === "closed" || cState === "failed" || timedOut) {
        if (peerEntry.signalPoll) {
          clearInterval(peerEntry.signalPoll);
          peerEntry.signalPoll = null;
        }
        if (timedOut) {
          peerEntry.failed = true;
          peerEntry.connecting = false;
        }
        return;
      }
      try {
        const sigRes = await fetch(
          `/api/proctor/sessions/${encodeURIComponent(attemptId)}/signal?viewerId=${encodeURIComponent(
            currentViewerId
          )}`,
          { headers: { Authorization: `Bearer ${token}` } }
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
  }
}

function updateCardFeedVisual(card, s, peerEntry) {
  const { videoEl, snapImgEl, placeholderEl, feedLabelEl } = card;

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

  videoEl.style.display = "none";
  if (s.latestFrame) {
    snapImgEl.src = s.latestFrame;
    snapImgEl.style.display = "block";
    placeholderEl.style.display = "none";
    feedLabelEl.style.display = "block";
    feedLabelEl.textContent =
      s.frameAgeSeconds !== null ? `Live (${s.frameAgeSeconds}s ago)` : "Live feed";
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
  updateCardFeedVisual(entry, s, peerEntry);
}

function renderGrid() {
  const loadingEl = document.getElementById("monitor-loading");
  const emptyEl = document.getElementById("monitor-empty");
  const gridEl = document.getElementById("monitor-grid");

  loadingEl.style.display = "none";

  const activeIds = new Set(state.sessions.map((s) => s._id));

  // Remove cards & close WebRTC peers no longer in current list
  for (const [id, entry] of cardEntries.entries()) {
    if (!activeIds.has(id)) {
      entry.cardEl.remove();
      cardEntries.delete(id);
      closePeerForAttempt(id);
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

    const res = await fetch(`/api/proctor/sessions?${params.toString()}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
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
  if (peerEntry && peerEntry.stream && session.statusBadge !== "Submitted" && session.statusBadge !== "Disconnected") {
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
      tsBadge.style.display = "block";
      tsBadge.textContent = "Connecting live video...";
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
