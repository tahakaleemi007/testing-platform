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

const state = {
  filter: "all",
  search: "",
  test: "",
  sessions: [],
  focusAttemptId: null,
  pendingTerminateId: null,
  pollTimer: null,
  searchTimer: null,
};

// Focus View WebRTC state
let focusPeer = null;
let focusId = null;
let focusSignalPoll = null;
let sentCandidateCount = 0;
let appliedStudentCandidateCount = 0;

function showAlert(msg, type = "error") {
  const box = document.getElementById("monitor-alert");
  if (!box) return;
  if (!msg) {
    box.className = "alert";
    box.textContent = "";
    return;
  }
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

function renderGrid() {
  const loadingEl = document.getElementById("monitor-loading");
  const emptyEl = document.getElementById("monitor-empty");
  const gridEl = document.getElementById("monitor-grid");

  loadingEl.style.display = "none";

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
  gridEl.innerHTML = "";

  state.sessions.forEach((s) => {
    const card = document.createElement("div");
    card.className = `monitor-card${s.flagged ? " is-flagged" : ""}`;

    const badgeCls = badgeClassForStatus(s.statusBadge);
    const idLine = s.candidateId
      ? `${escapeHtml(s.email)} · ID: ${escapeHtml(s.candidateId)}`
      : escapeHtml(s.email);

    let feedInner = "";
    if (s.statusBadge === "Submitted") {
      feedInner = `<div class="monitor-feed-placeholder">Exam submitted · Stream closed</div>`;
    } else if (s.statusBadge === "Disconnected") {
      feedInner = s.latestFrame
        ? `<img src="${s.latestFrame}" alt="Last frame" style="opacity: 0.4" /><div class="monitor-feed-placeholder" style="position:absolute; color:#fecaca; font-weight:700">Camera Disconnected</div>`
        : `<div class="monitor-feed-placeholder" style="color:#fecaca; font-weight:700">Camera Disconnected</div>`;
    } else if (s.latestFrame) {
      const ageLabel =
        s.frameAgeSeconds !== null ? `Updated ${s.frameAgeSeconds}s ago` : "Live frame";
      feedInner = `<img src="${s.latestFrame}" alt="Webcam feed for ${escapeHtml(s.name)}" /><span class="monitor-feed-time">${escapeHtml(ageLabel)}</span>`;
    } else {
      feedInner = `<div class="monitor-feed-placeholder">Stream loading...</div>`;
    }

    const healthText =
      s.connectionHealth === "good"
        ? "Good"
        : s.connectionHealth === "degraded"
        ? "Degraded"
        : "Offline";

    card.innerHTML = `
      <div class="monitor-feed-box" title="Click to inspect in Focus View">
        ${feedInner}
      </div>
      <div style="padding: 14px 16px; display: grid; gap: 10px; flex: 1">
        <div style="display: flex; justify-content: space-between; align-items: flex-start; gap: 8px">
          <div>
            <div style="font-weight: 700; font-size: 1rem; color: var(--text)">${escapeHtml(s.name)}</div>
            <div style="font-size: 0.78rem; color: var(--text-subtle)">${idLine}</div>
          </div>
          <span class="badge ${badgeCls}">${escapeHtml(s.statusBadge)}</span>
        </div>

        <div style="font-size: 0.82rem; color: var(--text-muted)">
          <div><strong>Test:</strong> ${escapeHtml(s.examName)}</div>
          <div><strong>Started:</strong> ${escapeHtml(formatTime(s.startedAt))} · <strong>Elapsed:</strong> <span class="mono">${formatDuration(s.elapsedSeconds)}</span></div>
          <div><strong>Health:</strong> ${healthText} · <strong>Progress:</strong> Q${s.currentQuestion}/${s.totalQuestions} (${s.answeredCount} answered)</div>
          <div><strong>Tab/Cheat Warnings:</strong> ${s.cheatCount ?? 0} · <strong>Flags:</strong> ${s.flagCount ?? 0}</div>
        </div>

        <div style="display: flex; gap: 6px; flex-wrap: wrap; margin-top: auto">
          <button type="button" class="btn btn-primary btn-sm btn-inspect" style="flex: 1">Inspect</button>
          <button type="button" class="btn btn-secondary btn-sm btn-quick-flag">Flag</button>
          <button type="button" class="btn btn-secondary btn-sm btn-quick-warn" ${s.sessionStatus === "submitted" ? "disabled" : ""}>Warn</button>
          <button type="button" class="btn btn-danger btn-sm btn-quick-end" ${s.sessionStatus === "submitted" ? "disabled" : ""}>End</button>
        </div>
      </div>
    `;

    card.querySelector(".monitor-feed-box").addEventListener("click", () => openFocusView(s._id));
    card.querySelector(".btn-inspect").addEventListener("click", () => openFocusView(s._id));
    card.querySelector(".btn-quick-flag").addEventListener("click", async (e) => {
      e.stopPropagation();
      const note = prompt(`Flag ${s.name} for malpractice? Enter optional note:`, "");
      if (note === null) return;
      await flagSession(s._id, note);
    });
    card.querySelector(".btn-quick-warn").addEventListener("click", async (e) => {
      e.stopPropagation();
      const msg = prompt(
        `Send a real-time warning popup to ${s.name}:`,
        "Please keep your face visible in front of the camera and avoid switching tabs."
      );
      if (!msg || !msg.trim()) return;
      await warnSession(s._id, msg.trim());
    });
    card.querySelector(".btn-quick-end").addEventListener("click", (e) => {
      e.stopPropagation();
      openTerminateConfirm(s);
    });

    gridEl.appendChild(card);
  });
}

async function fetchSessions() {
  const token = getToken();
  if (!token) {
    redirectToLogin();
    return;
  }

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
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || "Failed to load sessions");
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

  const hasWebRtcStream =
    webrtcVideo.srcObject &&
    webrtcVideo.style.display !== "none" &&
    webrtcVideo.readyState >= 2;

  if (!hasWebRtcStream) {
    if (session.latestFrame && session.statusBadge !== "Submitted") {
      snapImg.src = session.latestFrame;
      snapImg.style.display = "block";
      placeholder.style.display = "none";
      tsBadge.style.display = "block";
      tsBadge.textContent =
        session.frameAgeSeconds !== null
          ? `Snapshot (${session.frameAgeSeconds}s ago)`
          : "Snapshot";
    } else {
      snapImg.style.display = "none";
      tsBadge.style.display = "none";
      placeholder.style.display = "block";
      placeholder.textContent =
        session.statusBadge === "Submitted"
          ? "Session ended — camera stream closed."
          : session.statusBadge === "Disconnected"
          ? "Candidate camera disconnected."
          : "Waiting for camera frame...";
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

async function startFocusWebRtc(attemptId) {
  stopFocusWebRtc();
  if (typeof RTCPeerConnection === "undefined") return;

  const token = getToken();
  if (!token) return;

  focusId = `focus_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  sentCandidateCount = 0;
  appliedStudentCandidateCount = 0;

  try {
    const iceRes = await fetch("/api/proctor/ice-config", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const iceData = await iceRes.json().catch(() => ({}));
    const iceServers = Array.isArray(iceData.iceServers)
      ? iceData.iceServers
      : [{ urls: "stun:stun.l.google.com:19302" }];

    const pc = new RTCPeerConnection({ iceServers });
    focusPeer = pc;
    pc.addTransceiver("video", { direction: "recvonly" });

    pc.ontrack = (event) => {
      const stream = event.streams && event.streams[0];
      if (!stream || state.focusAttemptId !== attemptId) return;
      const videoEl = document.getElementById("focus-webrtc-video");
      const snapImg = document.getElementById("focus-snapshot-img");
      const placeholder = document.getElementById("focus-feed-placeholder");
      const modeBadge = document.getElementById("focus-stream-mode");

      videoEl.srcObject = stream;
      videoEl.style.display = "block";
      snapImg.style.display = "none";
      placeholder.style.display = "none";
      if (modeBadge) {
        modeBadge.textContent = "WebRTC Live";
        modeBadge.className = "badge badge-green";
      }
      videoEl.play().catch(() => {});
    };

    pc.onicecandidate = (event) => {
      if (event.candidate && focusPeer === pc && state.focusAttemptId === attemptId) {
        sentCandidateCount++;
        fetch(`/api/proctor/sessions/${encodeURIComponent(attemptId)}/signal`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            focusId,
            candidate: event.candidate.toJSON(),
          }),
        }).catch(() => {});
      }
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    await fetch(`/api/proctor/sessions/${encodeURIComponent(attemptId)}/signal`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        focusId,
        offer: pc.localDescription.toJSON(),
      }),
    });

    focusSignalPoll = setInterval(async () => {
      if (!focusPeer || state.focusAttemptId !== attemptId) return;
      try {
        const sigRes = await fetch(
          `/api/proctor/sessions/${encodeURIComponent(attemptId)}/signal?focusId=${encodeURIComponent(
            focusId
          )}`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        if (!sigRes.ok) return;
        const sigData = await sigRes.json();
        if (sigData.answer && !pc.currentRemoteDescription) {
          await pc.setRemoteDescription(new RTCSessionDescription(sigData.answer)).catch(() => {});
        }
        if (Array.isArray(sigData.studentCandidates)) {
          const news = sigData.studentCandidates.slice(appliedStudentCandidateCount);
          appliedStudentCandidateCount = sigData.studentCandidates.length;
          for (const c of news) {
            await pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
          }
        }
      } catch {}
    }, 1500);
  } catch {
    stopFocusWebRtc();
  }
}

function stopFocusWebRtc() {
  if (focusSignalPoll) {
    clearInterval(focusSignalPoll);
    focusSignalPoll = null;
  }
  const prevAttemptId = state.focusAttemptId;
  if (focusPeer) {
    try {
      focusPeer.close();
    } catch {}
    focusPeer = null;
  }
  if (prevAttemptId && focusId) {
    const token = getToken();
    if (token) {
      fetch(`/api/proctor/sessions/${encodeURIComponent(prevAttemptId)}/signal`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ close: true }),
      }).catch(() => {});
    }
  }
  focusId = null;

  const videoEl = document.getElementById("focus-webrtc-video");
  if (videoEl) {
    videoEl.srcObject = null;
    videoEl.style.display = "none";
  }
  const modeBadge = document.getElementById("focus-stream-mode");
  if (modeBadge) {
    modeBadge.textContent = "Snapshot Stream";
    modeBadge.className = "badge badge-blue";
  }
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
    const data = await res.json();
    if (res.ok && data.session) {
      updateFocusFeedDisplay(data.session);
      renderFocusFlags(data.session.flags);
      if (data.session.sessionStatus === "in_progress" && data.session.cameraStatus === "live") {
        startFocusWebRtc(attemptId);
      }
    }
  } catch {}
}

function closeFocusView() {
  stopFocusWebRtc();
  state.focusAttemptId = null;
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

function startPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  const auto = document.getElementById("monitor-auto-refresh");
  if (!auto || !auto.checked) return;
  state.pollTimer = setInterval(fetchSessions, 2500);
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
    } else if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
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

  document.getElementById("cancel-terminate-btn").addEventListener("click", closeTerminateConfirm);
  document.getElementById("confirm-terminate-btn").addEventListener("click", confirmTerminateSession);
  document.getElementById("confirm-terminate-modal").addEventListener("click", (e) => {
    if (e.target.id === "confirm-terminate-modal") closeTerminateConfirm();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeTerminateConfirm();
      closeFocusView();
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

  bindEvents();
  fetchSessions();
  startPolling();
});
