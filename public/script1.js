let timeLeft = 0;
let exam = null;
let questions = [];
let testDuration = null;
let perQuestionDuration = null;
let keyboardPermission = false;
let cheatCount = 0;
let totalCheatCount = 3;
let isLocked = false;
let isSubmitting = false;
let keyBlock = false;
let timerInterval = null;
let userAnswers = [];
let index = 0;
let activeAttemptId = null;
let activeAttemptToken = null;
let antiCheatInitialized = false;
let progressSyncTimer = null;
let heartbeatInterval = null;
let inFlightSyncPromise = null;
let progressSyncQueued = false;
let inFlightCheatPromise = null;
let cheatWarningTimer = null;
let lastViolationAt = 0;
let hasEnteredFullscreen = false;
let pendingRetrySubmitReason = null;

const warningSound = new Audio(
  "https://actions.google.com/sounds/v1/alarms/alarm_clock.ogg"
);

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getAttemptStorageKey(examName) {
  return `quiz_studio_active_attempt_${String(examName || "").trim().toLowerCase()}`;
}

function getDraftStorageKey(attemptId) {
  return `quiz_studio_draft_answers_${attemptId}`;
}

function saveLocalAttemptSession(examName, attemptId, attemptToken) {
  try {
    localStorage.setItem(
      getAttemptStorageKey(examName),
      JSON.stringify({ attemptId, attemptToken, examName })
    );
  } catch {}
}

function loadLocalAttemptSession(examName) {
  try {
    const raw = localStorage.getItem(getAttemptStorageKey(examName));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveLocalDraftAnswers() {
  if (!activeAttemptId) return;
  try {
    localStorage.setItem(
      getDraftStorageKey(activeAttemptId),
      JSON.stringify({
        answers: userAnswers,
        currentQuestionIndex: index,
        savedAt: Date.now(),
      })
    );
  } catch {}
}

function loadLocalDraftAnswers(attemptId) {
  try {
    const raw = localStorage.getItem(getDraftStorageKey(attemptId));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function mergeResumedDraftAnswers(serverAnswers, localDraft, serverLastSavedAt) {
  const serverList = Array.isArray(serverAnswers) ? serverAnswers : [];
  const serverMs = serverLastSavedAt ? new Date(serverLastSavedAt).getTime() : 0;
  const localMs = Number(localDraft?.savedAt) || 0;
  const preferLocal = Boolean(localDraft && Array.isArray(localDraft.answers) && localMs > serverMs);

  return questions.map((_, i) => {
    const serverChoice = Array.isArray(serverList[i]) ? serverList[i] : [];
    const localChoice =
      localDraft && Array.isArray(localDraft.answers?.[i]) ? localDraft.answers[i] : [];
    if (preferLocal) return localChoice;
    return serverChoice.length > 0 ? serverChoice : localChoice;
  });
}

function clearLocalAttemptState(examName, attemptId) {
  try {
    if (examName) localStorage.removeItem(getAttemptStorageKey(examName));
    if (attemptId) localStorage.removeItem(getDraftStorageKey(attemptId));
  } catch {}
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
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

async function syncProgressToServer({ keepalive = false } = {}) {
  if (!activeAttemptId || !activeAttemptToken || isSubmitting) return;

  if (keepalive) {
    fetch(`/api/attempts/${encodeURIComponent(activeAttemptId)}/progress`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      keepalive: true,
      body: JSON.stringify({
        attemptToken: activeAttemptToken,
        answers: userAnswers,
        currentQuestionIndex: index,
      }),
    }).catch(() => {});
    return;
  }

  // Serialize progress PATCHes so slower earlier requests never overwrite newer answers/indices
  if (inFlightSyncPromise) {
    progressSyncQueued = true;
    await inFlightSyncPromise.catch(() => {});
    if (isSubmitting) return;
  }

  do {
    progressSyncQueued = false;
    const snapshotAnswers = userAnswers.map((a) => (Array.isArray(a) ? [...a] : []));
    const snapshotIndex = index;
    const req = fetchWithTimeout(
      `/api/attempts/${encodeURIComponent(activeAttemptId)}/progress`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          attemptToken: activeAttemptToken,
          answers: snapshotAnswers,
          currentQuestionIndex: snapshotIndex,
        }),
      },
      7000
    ).catch(() => {});
    inFlightSyncPromise = req;
    try {
      await req;
    } finally {
      if (inFlightSyncPromise === req) inFlightSyncPromise = null;
    }
  } while (progressSyncQueued && !isSubmitting && activeAttemptId && activeAttemptToken);
}

function scheduleProgressSync() {
  saveLocalDraftAnswers();
  if (progressSyncTimer) clearTimeout(progressSyncTimer);
  progressSyncTimer = setTimeout(() => {
    syncProgressToServer();
  }, 200);
}

function isCheatLimitReached(count = cheatCount) {
  if (totalCheatCount === 0) return count >= 1;
  return totalCheatCount > 0 && count >= totalCheatCount;
}

function hideSetupFormForError() {
  const form = document.getElementById("user-form");
  const gate = document.getElementById("camera-consent-card");
  const startBtn = document.getElementById("start-btn");
  if (form) form.style.display = "none";
  if (gate) gate.style.display = "none";
  if (startBtn) startBtn.disabled = true;
}

function showSetupError(msg) {
  const box = document.getElementById("setup-alert");
  if (!box) return alert(msg);
  box.textContent = msg;
  box.className = "alert show alert-error";
}

function clearSetupError() {
  const box = document.getElementById("setup-alert");
  if (box) box.className = "alert";
}

function updateCameraGateButtonState() {
  const startBtn = document.getElementById("start-btn");
  const consentBox = document.getElementById("camera-consent-checkbox");
  if (!startBtn) return;

  const camReady = Boolean(window.ProctorClient?.hasLiveTrack());
  const consented = Boolean(consentBox?.checked);
  if (camReady && consented) {
    startBtn.disabled = false;
    startBtn.textContent = "Start Assessment";
  } else {
    startBtn.disabled = true;
    startBtn.textContent = !camReady
      ? "Allow Camera & Consent to Start"
      : "Check Consent Box to Start";
  }
}

function setupCameraConsentGate() {
  const enableBtn = document.getElementById("enable-camera-btn");
  const consentBox = document.getElementById("camera-consent-checkbox");
  const badge = document.getElementById("camera-gate-badge");
  const errBox = document.getElementById("camera-gate-error");
  const previewVideo = document.getElementById("setup-camera-preview");

  if (consentBox) {
    consentBox.addEventListener("change", updateCameraGateButtonState);
  }

  if (enableBtn && window.ProctorClient) {
    enableBtn.addEventListener("click", async () => {
      if (errBox) {
        errBox.className = "alert alert-error";
        errBox.textContent = "";
      }
      enableBtn.disabled = true;
      enableBtn.textContent = "Requesting Camera...";
      try {
        const stream = await window.ProctorClient.requestCamera(previewVideo);
        const track = stream?.getVideoTracks?.()[0];
        if (track) {
          track.addEventListener(
            "ended",
            () => {
              const quizSec = document.getElementById("quiz-section");
              const inSetup = !quizSec || quizSec.style.display === "none";
              if (!inSetup) return;
              if (badge) {
                badge.textContent = "Camera Disconnected";
                badge.className = "badge badge-red";
              }
              if (errBox) {
                errBox.textContent = "Camera disconnected before start. Please reconnect your camera.";
                errBox.className = "alert alert-error show";
              }
              enableBtn.disabled = false;
              enableBtn.textContent = "Retry Camera Access";
              updateCameraGateButtonState();
            },
            { once: true }
          );
        }
        if (badge) {
          badge.textContent = "Camera Ready";
          badge.className = "badge badge-green";
        }
        enableBtn.textContent = "Camera Enabled";
        updateCameraGateButtonState();
      } catch (err) {
        if (badge) {
          badge.textContent = "Permission Required";
          badge.className = "badge badge-red";
        }
        if (errBox) {
          errBox.textContent = err.message || "Camera access denied.";
          errBox.className = "alert alert-error show";
        }
        enableBtn.disabled = false;
        enableBtn.textContent = "Retry Camera Access";
        updateCameraGateButtonState();
      }
    });
  }

  updateCameraGateButtonState();
}

function handleAdminTermination(reason) {
  if (isSubmitting) return;
  isSubmitting = true;
  isLocked = true;
  clearInterval(timerInterval);
  if (progressSyncTimer) clearTimeout(progressSyncTimer);
  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }
  if (window.ProctorClient) {
    window.ProctorClient.stop();
  }
  const examName = exam?.name || localStorage.getItem("name") || "Quiz";
  clearLocalAttemptState(examName, activeAttemptId);
  sessionStorage.setItem(
    "lastQuizResult",
    JSON.stringify({
      examName,
      terminatedByAdmin: true,
      reason: reason || "Session ended by admin",
    })
  );
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  }
  alert(`Your exam session was ended by the admin.\nReason: ${reason || "Admin moderation"}`);
  window.location.href = "/thankyou.html";
}

function showAdminWarningsPopup(warnings) {
  const modal = document.getElementById("admin-warning-modal");
  const textEl = document.getElementById("admin-warning-text");
  if (!modal || !textEl || !Array.isArray(warnings) || warnings.length === 0) return;

  textEl.textContent = warnings.map((w) => w.message).join(" · ");
  modal.classList.add("open");
  warningSound.play().catch(() => {});
}

function startProctorClientSession() {
  if (!window.ProctorClient || !activeAttemptId || !activeAttemptToken) return;
  const pip = document.getElementById("proctor-self-preview");
  const videoEl = document.getElementById("self-preview-video");
  const statusEl = document.getElementById("self-preview-status");
  const banner = document.getElementById("camera-disconnect-banner");
  const bannerText = document.getElementById("camera-disconnect-text");

  if (pip) pip.style.display = "block";

  window.ProctorClient.startSession({
    attemptId: activeAttemptId,
    attemptToken: activeAttemptToken,
    previewVideoEl: videoEl,
    onWarning: (warnings) => {
      showAdminWarningsPopup(warnings);
    },
    onTerminate: (reason) => {
      handleAdminTermination(reason);
    },
    onStatusUI: (state, msg) => {
      if (statusEl) {
        statusEl.textContent = state === "live" ? "Camera Live" : state === "disconnected" ? "Disconnected" : "Network Slow";
        statusEl.className = `camera-pip-status${
          state === "disconnected" ? " danger" : state === "degraded" ? " warning" : ""
        }`;
      }
      if (banner) {
        if (state === "disconnected") {
          if (bannerText) bannerText.textContent = msg || "Camera disconnected! Attempting automatic reconnection...";
          banner.className = "alert alert-error show";
        } else {
          banner.className = "alert alert-error";
        }
      }
    },
  });
}

function startActiveQuizUI({ remainingOverallSeconds, activeQuestionElapsedSeconds } = {}) {
  keyBlock = true;
  document.getElementById("setup-container").style.display = "none";
  document.getElementById("quiz-topbar").style.display = "none";
  document.getElementById("quiz-section").style.display = "block";
  document.getElementById("quiz-title").textContent = exam.name;

  updateCheatCounter();
  showQuestion();
  setupAntiCheat();
  startProctorClientSession();

  hasEnteredFullscreen = Boolean(document.fullscreenElement);
  requestFullscreen()
    .then(() => {
      hasEnteredFullscreen = true;
      const overlay = document.getElementById("fs-exit-overlay");
      if (overlay) overlay.style.display = "none";
    })
    .catch(() => {
      if (!isLocked && !isSubmitting) {
        const overlay = document.getElementById("fs-exit-overlay");
        if (overlay) overlay.style.display = "flex";
      }
    });

  if (heartbeatInterval) clearInterval(heartbeatInterval);
  heartbeatInterval = setInterval(() => {
    syncProgressToServer();
  }, 15000);

  const timerLabel = document.getElementById("timer-label");
  if (perQuestionDuration) {
    timerLabel.textContent = "Question Time Left";
    const remainingForQ = Math.max(
      1,
      perQuestionDuration - (Number(activeQuestionElapsedSeconds) || 0)
    );
    perQuestionTimer(remainingForQ);
  } else if (testDuration) {
    timerLabel.textContent = "Total Time Left";
    const initialSeconds =
      typeof remainingOverallSeconds === "number"
        ? remainingOverallSeconds
        : testDuration * 60;
    overallTimer(initialSeconds);
  } else {
    timerLabel.textContent = "Timer";
    document.getElementById("timer-text").textContent = "Untimed";
  }
}

async function tryResumeExistingAttempt() {
  if (!exam || !questions.length) return false;
  const savedSession = loadLocalAttemptSession(exam.name);
  if (!savedSession || !savedSession.attemptId || !savedSession.attemptToken) {
    return false;
  }

  try {
    const res = await fetch("/api/attempts/resume", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        attemptId: savedSession.attemptId,
        attemptToken: savedSession.attemptToken,
      }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.valid) {
      clearLocalAttemptState(exam.name, savedSession.attemptId);
      return false;
    }

    activeAttemptId = savedSession.attemptId;
    activeAttemptToken = savedSession.attemptToken;

    if (data.candidate) {
      document.getElementById("name").value = data.candidate.name || "";
      document.getElementById("branch").value = data.candidate.branch || "";
      document.getElementById("email").value = data.candidate.email || "";
      if (data.candidate.year) document.getElementById("year").value = String(data.candidate.year);
      const cidEl = document.getElementById("candidate-id");
      if (cidEl) cidEl.value = data.candidate.candidateId || "";
    }

    const localDraft = loadLocalDraftAnswers(activeAttemptId);
    userAnswers = mergeResumedDraftAnswers(data.answers, localDraft, data.lastSavedAt);

    const candidateIndex =
      typeof localDraft?.currentQuestionIndex === "number"
        ? localDraft.currentQuestionIndex
        : data.currentQuestionIndex;
    index =
      Number.isInteger(candidateIndex) && candidateIndex >= 0 && candidateIndex < questions.length
        ? candidateIndex
        : 0;

    cheatCount = typeof data.cheatCount === "number" ? data.cheatCount : 0;

    if (data.expired) {
      await submitAnswers("Time expired");
      return true;
    }

    if (isCheatLimitReached(cheatCount)) {
      await submitAnswers("Auto-submitted (cheat limit exceeded)");
      return true;
    }

    if (window.ProctorClient && !window.ProctorClient.hasLiveTrack()) {
      await window.ProctorClient
        .requestCamera(document.getElementById("self-preview-video"))
        .catch(() => {});
    }

    startActiveQuizUI({
      remainingOverallSeconds: data.remainingOverallSeconds,
      activeQuestionElapsedSeconds: data.activeQuestionElapsedSeconds,
    });
    syncProgressToServer();
    return true;
  } catch {
    return false;
  }
}

async function preloadExamMetadata() {
  const params = new URLSearchParams(window.location.search);
  const queryName = params.get("name")?.trim() || "";
  const queryId = params.get("id")?.trim() || "";

  let endpoint = null;
  if (queryName) {
    localStorage.setItem("name", queryName);
    endpoint = `/api/examByName/${encodeURIComponent(queryName)}`;
  } else if (queryId) {
    localStorage.removeItem("name");
    endpoint = `/api/examById/${encodeURIComponent(queryId)}`;
  } else {
    const savedName = localStorage.getItem("name")?.trim() || "";
    if (savedName) {
      endpoint = `/api/examByName/${encodeURIComponent(savedName)}`;
    }
  }

  const titleEl = document.getElementById("exam-title");
  const descEl = document.getElementById("exam-description");
  const badgesEl = document.getElementById("exam-badges");
  const rulesEl = document.getElementById("exam-custom-rules");

  if (!endpoint) {
    titleEl.textContent = "No Quiz Selected";
    descEl.textContent = "Please choose a live quiz from the Browse Tests page first.";
    hideSetupFormForError();
    showSetupError("No quiz selected. Go to Browse Tests to pick a quiz.");
    return;
  }

  try {
    const res = await fetch(endpoint);
    const data = await res.json().catch(() => ({}));

    if (res.status === 404) {
      localStorage.removeItem("name");
      titleEl.textContent = "Quiz Not Found";
      descEl.textContent = "This quiz does not exist or may have been removed.";
      hideSetupFormForError();
      showSetupError("Quiz not found. Please pick a live test from Browse Tests.");
      return;
    }

    if (!res.ok) {
      titleEl.textContent = "Server Unavailable";
      descEl.textContent = "";
      hideSetupFormForError();
      showSetupError(
        data.error || "Server or database error while loading this quiz. Please try again."
      );
      return;
    }

    if (data.isLive === false) {
      titleEl.textContent = data.name || "Quiz Paused";
      descEl.textContent = "This quiz is currently paused.";
      hideSetupFormForError();
      showSetupError("This quiz is currently paused and not accepting attempts.");
      return;
    }

    exam = data;
    if (data.name) localStorage.setItem("name", data.name);
    questions = Array.isArray(data.questions)
      ? data.questions
      : typeof data.json === "string"
      ? JSON.parse(data.json)
      : data.json || [];
    testDuration = data.overallDuration || null;
    perQuestionDuration = data.perQuestionDuration || null;
    keyboardPermission = Boolean(data.AllowingKeyboard);
    totalCheatCount = typeof data.cheatCount === "number" ? data.cheatCount : 3;

    const form = document.getElementById("user-form");
    const gate = document.getElementById("camera-consent-card");
    if (form) form.style.display = "block";
    if (gate) gate.style.display = "block";

    titleEl.textContent = data.name;
    document.getElementById("header-exam-name").textContent = data.name;
    descEl.textContent = data.description || "Complete all questions before the timer expires.";

    const timingBadge = perQuestionDuration
      ? `${perQuestionDuration}s / question`
      : testDuration
      ? `${testDuration} min total`
      : "Untimed";

    badgesEl.innerHTML = `
      <span class="badge badge-green">Live</span>
      <span class="badge badge-blue">${questions.length} Questions</span>
      <span class="badge badge-blue">${timingBadge}</span>
      <span class="badge badge-amber">Max Cheat Warnings: ${totalCheatCount}</span>
      <span class="badge ${keyboardPermission ? "badge-blue" : "badge-amber"}">Keyboard: ${keyboardPermission ? "Allowed" : "Restricted"}</span>
    `;

    if (data.Rules && data.Rules.trim()) {
      rulesEl.textContent = data.Rules;
      rulesEl.style.display = "block";
    }

    await tryResumeExistingAttempt();
  } catch (err) {
    titleEl.textContent = "Unable to Load Quiz";
    descEl.textContent = "";
    hideSetupFormForError();
    showSetupError("Network error while connecting to the quiz server. Please check your connection and retry.");
  }
}

function showQuestion() {
  if (!questions || !questions[index]) return;

  const q = questions[index];
  const isMulti =
    typeof q.isMultiple === "boolean"
      ? q.isMultiple
      : Array.isArray(q.correct) && q.correct.length > 1;
  const inputType = isMulti ? "checkbox" : "radio";
  const categoryLabel = isMulti ? "MSQ · Select all that apply" : "MCQ · Single choice";
  const savedAnswers = Array.isArray(userAnswers[index]) ? userAnswers[index] : [];

  document.getElementById("current-question").textContent = index + 1;
  document.getElementById("total-questions").textContent = questions.length;

  const questionSpace = document.querySelector(".question");
  const options = ["a", "b", "c", "d"].filter((k) => q[k] !== undefined && q[k] !== null);

  questionSpace.innerHTML = `
    <div class="question-meta">
      <span class="badge badge-blue">Question ${index + 1}</span>
      <span class="badge ${isMulti ? "badge-amber" : "badge-green"}">${categoryLabel}</span>
    </div>
    <p class="question-title">${escapeHtml(q.question)}</p>
    <div class="option-list">
      ${options
        .map((opt) => {
          const checked = savedAnswers.includes(opt) ? "checked" : "";
          return `
            <label class="option-card ${checked ? "selected" : ""}">
              <input type="${inputType}" name="q${index}" value="${opt}" ${checked} />
              <span><strong>${opt.toUpperCase()}.</strong> ${escapeHtml(q[opt])}</span>
            </label>
          `;
        })
        .join("")}
    </div>
  `;

  questionSpace.querySelectorAll("input").forEach((input) => {
    input.addEventListener("change", () => {
      questionSpace.querySelectorAll(".option-card").forEach((card) => {
        const inp = card.querySelector("input");
        card.classList.toggle("selected", inp.checked);
      });
      getUserAnswer();
      scheduleProgressSync();
    });
  });

  const progressPercent = ((index + 1) / questions.length) * 100;
  document.getElementById("progress-bar").style.width = `${progressPercent}%`;

  const prevBtn = document.getElementById("prevBtn");
  const nextBtn = document.getElementById("nextBtn");
  const submitBtn = document.getElementById("submitBtn");

  if (perQuestionDuration) {
    prevBtn.style.display = "none";
  } else {
    prevBtn.style.display = index > 0 ? "inline-flex" : "none";
  }

  if (index === questions.length - 1) {
    nextBtn.style.display = "none";
    submitBtn.classList.remove("hide");
  } else {
    nextBtn.style.display = "inline-flex";
    submitBtn.classList.add("hide");
  }
}

function getUserAnswer() {
  if (!questions || !questions[index]) return;
  const quizSection = document.getElementById("quiz-section");
  if (!quizSection || quizSection.style.display === "none") return;
  const inputs = document.querySelectorAll(`input[name="q${index}"]`);
  if (!inputs || inputs.length === 0) return;
  const selected = [];
  inputs.forEach((inp) => {
    if (inp.checked) selected.push(inp.value);
  });
  userAnswers[index] = selected;
}

function updateTimerDisplay(seconds) {
  const safeSeconds = Math.max(0, seconds);
  const mins = Math.floor(safeSeconds / 60);
  const secs = safeSeconds % 60;
  const timerDisplay = document.getElementById("timer-text");
  if (!timerDisplay) return;

  timerDisplay.textContent = `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  timerDisplay.classList.remove("warning", "danger");
  if (safeSeconds <= 30) {
    timerDisplay.classList.add("danger");
  } else if (safeSeconds <= 120) {
    timerDisplay.classList.add("warning");
  }
}

function overallTimer(initialSeconds) {
  if (!testDuration || isNaN(testDuration)) return;
  const startSeconds =
    typeof initialSeconds === "number" && !isNaN(initialSeconds)
      ? Math.max(0, initialSeconds)
      : testDuration * 60;
  const deadlineMs = Date.now() + startSeconds * 1000;
  timeLeft = startSeconds;
  updateTimerDisplay(timeLeft);
  clearInterval(timerInterval);

  if (timeLeft <= 0) {
    submitAnswers("Time expired");
    return;
  }

  timerInterval = setInterval(() => {
    timeLeft = Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000));
    updateTimerDisplay(timeLeft);
    if (timeLeft <= 0) {
      clearInterval(timerInterval);
      submitAnswers("Time expired");
    }
  }, 500);
}

function perQuestionTimer(initialSeconds) {
  if (!perQuestionDuration || isNaN(perQuestionDuration)) return;
  const startSeconds =
    typeof initialSeconds === "number" && !isNaN(initialSeconds)
      ? Math.max(1, initialSeconds)
      : perQuestionDuration;
  const deadlineMs = Date.now() + startSeconds * 1000;
  timeLeft = startSeconds;
  updateTimerDisplay(timeLeft);
  clearInterval(timerInterval);

  timerInterval = setInterval(() => {
    timeLeft = Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000));
    updateTimerDisplay(timeLeft);
    if (timeLeft <= 0) {
      clearInterval(timerInterval);
      moveToNextQuestion();
    }
  }, 500);
}

function moveToNextQuestion() {
  getUserAnswer();
  if (index < questions.length - 1) {
    index++;
    saveLocalDraftAnswers();
    syncProgressToServer();
    showQuestion();
    if (perQuestionDuration) perQuestionTimer(perQuestionDuration);
  } else {
    submitAnswers("Completed");
  }
}

function moveToPrevQuestion() {
  if (perQuestionDuration || index <= 0) return;
  getUserAnswer();
  index--;
  saveLocalDraftAnswers();
  syncProgressToServer();
  showQuestion();
}

async function submitAnswers(reason = "Manual submission") {
  if (isSubmitting) return;
  isSubmitting = true;
  isLocked = true;
  clearInterval(timerInterval);
  if (progressSyncTimer) {
    clearTimeout(progressSyncTimer);
    progressSyncTimer = null;
  }
  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }
  if (window.ProctorClient?.setPaused) {
    window.ProctorClient.setPaused(true);
  }
  getUserAnswer();

  // Wait for any in-flight progress PATCH or cheat POST to finish before submitting
  if (inFlightSyncPromise) {
    await inFlightSyncPromise.catch(() => {});
  }
  if (inFlightCheatPromise) {
    await inFlightCheatPromise.catch(() => {});
  }

  const name = document.getElementById("name").value.trim();
  const candidateIdEl = document.getElementById("candidate-id");
  const candidateId = candidateIdEl ? candidateIdEl.value.trim() : "";
  const branch = document.getElementById("branch").value.trim();
  const parsedYear = parseInt(document.getElementById("year").value, 10);
  const year = Number.isInteger(parsedYear) && parsedYear >= 1 && parsedYear <= 4 ? parsedYear : 1;
  const email = document.getElementById("email").value.trim();
  const uniqueCode = document.getElementById("unique-code").value.trim();

  const payload = {
    attemptId: activeAttemptId,
    attemptToken: activeAttemptToken,
    name,
    candidateId,
    branch,
    year,
    email,
    uniqueCode,
    answers: userAnswers,
    cheatCount,
    examName: exam?.name || localStorage.getItem("name") || "Unknown Exam",
    reason,
  };

  try {
    const endpoint = activeAttemptId && activeAttemptToken ? "/api/attempts/submit" : "/submit";
    const bodyStr = JSON.stringify(payload);
    const sendSubmit = () =>
      fetchWithTimeout(
        endpoint,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          keepalive: bodyStr.length < 60000,
          body: bodyStr,
        },
        10000
      );

    let res;
    try {
      res = await sendSubmit();
      if (res.status >= 500) {
        await new Promise((r) => setTimeout(r, 500));
        res = await sendSubmit();
      }
    } catch (firstErr) {
      await new Promise((r) => setTimeout(r, 500));
      res = await sendSubmit();
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || "Submission failed");
    }

    const finishedExamName = payload.examName;
    const finishedAttemptId = activeAttemptId;
    activeAttemptId = null;
    activeAttemptToken = null;
    clearLocalAttemptState(finishedExamName, finishedAttemptId);
    if (window.ProctorClient) {
      window.ProctorClient.stop();
    }
    const fsOverlay = document.getElementById("fs-exit-overlay");
    if (fsOverlay) fsOverlay.style.display = "none";

    const retryOverlay = document.getElementById("submit-retry-overlay");
    if (retryOverlay) retryOverlay.style.display = "none";
    pendingRetrySubmitReason = null;

    sessionStorage.setItem(
      "lastQuizResult",
      JSON.stringify({
        examName: finishedExamName,
        score: data.score ?? 0,
        correctAnswers: data.correctAnswers ?? 0,
        totalQuestions: data.totalQuestions ?? questions.length,
        marksScored: data.marksScored ?? data.correctAnswers ?? 0,
        totalMarks: data.totalMarks ?? data.totalQuestions ?? questions.length,
        totalTimeSeconds: data.totalTimeSeconds ?? 0,
        reason,
      })
    );
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    }
    window.location.href = "/thankyou.html";
  } catch (err) {
    isSubmitting = false;
    const quizSection = document.getElementById("quiz-section");
    const quizVisible = quizSection && quizSection.style.display !== "none";
    const mustStayLocked =
      quizVisible &&
      (reason === "Time expired" ||
        String(reason).startsWith("Auto-submitted") ||
        (testDuration && timeLeft <= 0) ||
        isCheatLimitReached(cheatCount));

    if (!quizVisible) {
      isLocked = false;
      const startBtn = document.getElementById("start-btn");
      if (startBtn) {
        startBtn.disabled = false;
        startBtn.textContent = "Start Assessment";
      }
      showSetupError(`Failed to submit quiz: ${err.message}`);
      return;
    }

    if (mustStayLocked) {
      // Keep quiz locked on time-expired / cheat-limit auto-submit and offer clean retry
      pendingRetrySubmitReason = reason;
      const fsOverlay = document.getElementById("fs-exit-overlay");
      if (fsOverlay) fsOverlay.style.display = "none";
      const retryOverlay = document.getElementById("submit-retry-overlay");
      const retryMsg = document.getElementById("submit-retry-msg");
      if (retryMsg) {
        retryMsg.textContent = `${err.message || "Submission failed."} Your saved answers are safe. Retry submission when ready.`;
      }
      if (retryOverlay) {
        retryOverlay.style.display = "flex";
      } else {
        alert(`Failed to submit quiz: ${err.message}`);
      }
      return;
    }

    // Recoverable submission error while test is still active -> restore active timers, heartbeat, and proctor
    isLocked = false;
    if (window.ProctorClient?.setPaused) {
      window.ProctorClient.setPaused(false);
    }
    if (!heartbeatInterval && activeAttemptId && activeAttemptToken) {
      heartbeatInterval = setInterval(() => {
        syncProgressToServer();
      }, 15000);
    }
    if (timeLeft > 0) {
      if (perQuestionDuration) {
        perQuestionTimer(timeLeft);
      } else if (testDuration) {
        overallTimer(timeLeft);
      }
    }
    const fsOverlay = document.getElementById("fs-exit-overlay");
    if (fsOverlay) fsOverlay.style.display = "none";
    alert(`Failed to submit quiz: ${err.message}. Your timer and answers remain intact.`);
  }
}

function updateCheatCounter() {
  const cheatDisplay = document.getElementById("cheat-count");
  if (cheatDisplay) {
    cheatDisplay.textContent = `Cheating Attempts: ${cheatCount}/${totalCheatCount}`;
  }
}

function showCheatWarning() {
  const warning = document.getElementById("cheat-warning");
  if (warning) {
    if (cheatWarningTimer) clearTimeout(cheatWarningTimer);
    warning.classList.add("show");
    warningSound.play().catch(() => {});
    cheatWarningTimer = setTimeout(() => {
      warning.classList.remove("show");
    }, 3000);
  }
}

function reportCheating(reason) {
  const req = fetch("/cheat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    keepalive: true,
    body: JSON.stringify({
      attemptId: activeAttemptId,
      attemptToken: activeAttemptToken,
      studentEmail: document.getElementById("email")?.value.trim() || "",
      examId: exam?._id,
      eventType: reason,
      description: reason,
      questionIndex: index,
    }),
  }).catch(() => {});
  inFlightCheatPromise = req;
  req.finally(() => {
    if (inFlightCheatPromise === req) inFlightCheatPromise = null;
  });
}

function recordViolation(reason) {
  if (isLocked || isSubmitting) return;
  const now = Date.now();
  // Deduplicate simultaneous fullscreenchange + visibilitychange from a single Alt+Tab
  if (now - lastViolationAt < 400) return;
  lastViolationAt = now;

  cheatCount++;
  updateCheatCounter();
  showCheatWarning();
  reportCheating(reason);

  if (isCheatLimitReached(cheatCount)) {
    // Wait briefly via inFlightCheatPromise inside submitAnswers without a competing progress PATCH
    submitAnswers(`Auto-submitted (${reason})`);
    return;
  }

  syncProgressToServer();
}

function requestFullscreen() {
  const elem = document.documentElement;
  if (elem.requestFullscreen) return elem.requestFullscreen();
  if (elem.webkitRequestFullscreen) return elem.webkitRequestFullscreen();
  if (elem.msRequestFullscreen) return elem.msRequestFullscreen();
  return Promise.reject();
}

function setupAntiCheat() {
  if (antiCheatInitialized) return;
  antiCheatInitialized = true;

  document.addEventListener("fullscreenchange", () => {
    const overlay = document.getElementById("fs-exit-overlay");
    if (document.fullscreenElement) {
      hasEnteredFullscreen = true;
      if (overlay) overlay.style.display = "none";
    } else if (!isLocked && !isSubmitting) {
      if (overlay) overlay.style.display = "flex";
      if (hasEnteredFullscreen) {
        recordViolation("Exited fullscreen");
      }
    } else if (overlay) {
      overlay.style.display = "none";
    }
  });

  const reenterBtn = document.getElementById("re-enter");
  if (reenterBtn) {
    reenterBtn.addEventListener("click", () => {
      requestFullscreen()
        .then(() => {
          hasEnteredFullscreen = true;
          document.getElementById("fs-exit-overlay").style.display = "none";
        })
        .catch(() => {});
    });
  }

  const retrySubmitBtn = document.getElementById("retry-submit-btn");
  if (retrySubmitBtn) {
    retrySubmitBtn.addEventListener("click", async () => {
      if (isSubmitting) return;
      retrySubmitBtn.disabled = true;
      retrySubmitBtn.textContent = "Submitting...";
      const reason = pendingRetrySubmitReason || "Auto-submitted";
      await submitAnswers(reason);
      retrySubmitBtn.disabled = false;
      retrySubmitBtn.textContent = "Retry Submission";
    });
  }

  window.addEventListener("copy", (e) => e.preventDefault());
  window.addEventListener("paste", (e) => e.preventDefault());
  window.addEventListener("contextmenu", (e) => e.preventDefault());
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && keyBlock && !isLocked && !isSubmitting) {
      recordViolation("Tab switch / window minimized");
    }
  });

  const ackBtn = document.getElementById("admin-warning-ack-btn");
  if (ackBtn) {
    ackBtn.addEventListener("click", () => {
      document.getElementById("admin-warning-modal")?.classList.remove("open");
    });
  }

  const manualReconnectBtn = document.getElementById("manual-reconnect-btn");
  if (manualReconnectBtn) {
    manualReconnectBtn.addEventListener("click", async () => {
      if (!window.ProctorClient) return;
      manualReconnectBtn.disabled = true;
      manualReconnectBtn.textContent = "Reconnecting...";
      try {
        await window.ProctorClient.manualReconnect(
          document.getElementById("self-preview-video")
        );
      } catch (err) {
        alert(err.message || "Could not reconnect camera.");
      } finally {
        manualReconnectBtn.disabled = false;
        manualReconnectBtn.textContent = "Reconnect Camera";
      }
    });
  }

  window.addEventListener("pagehide", () => {
    getUserAnswer();
    saveLocalDraftAnswers();
    syncProgressToServer({ keepalive: true });
    if (window.ProctorClient) {
      window.ProctorClient.stop();
    }
  });

  document.addEventListener("keydown", (e) => {
    if (!keyBlock || isLocked) return;
    const keyLower = String(e.key || "").toLowerCase();
    const isDevtools =
      e.key === "F12" ||
      ((e.ctrlKey || e.metaKey) && (e.shiftKey || e.altKey) && ["i", "j", "c"].includes(keyLower)) ||
      ((e.ctrlKey || e.metaKey) && keyLower === "u");

    if (isDevtools) {
      e.preventDefault();
      recordViolation("Developer tools shortcut");
      return;
    }

    if (!keyboardPermission) {
      const tag = document.activeElement?.tagName;
      const isInteractiveControl =
        tag === "BUTTON" ||
        tag === "A" ||
        tag === "INPUT" ||
        tag === "SELECT" ||
        tag === "TEXTAREA";
      const isAccessibleNav =
        e.key === "Tab" ||
        e.key === "Escape" ||
        ((e.key === "Enter" || e.key === " ") && isInteractiveControl);
      if (!isAccessibleNav) {
        e.preventDefault();
      }
    }
  });
}

document.addEventListener("DOMContentLoaded", () => {
  setupCameraConsentGate();
  preloadExamMetadata();

  const form = document.getElementById("user-form");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    clearSetupError();

    if (!exam || !questions.length) {
      return showSetupError("Quiz data is not loaded.");
    }

    const consentChecked = Boolean(document.getElementById("camera-consent-checkbox")?.checked);
    const camReady = Boolean(window.ProctorClient?.hasLiveTrack());
    if (!camReady || !consentChecked) {
      return showSetupError(
        "Please enable camera access and accept the proctoring consent before starting the exam."
      );
    }

    const name = document.getElementById("name").value.trim();
    const candidateIdEl = document.getElementById("candidate-id");
    const candidateId = candidateIdEl ? candidateIdEl.value.trim() : "";
    const branch = document.getElementById("branch").value.trim();
    const year = parseInt(document.getElementById("year").value, 10);
    const email = document.getElementById("email").value.trim();
    const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailPattern.test(email)) {
      return showSetupError("Please enter a valid email address.");
    }

    const enteredCode = document.getElementById("unique-code").value.trim();
    if (!enteredCode) {
      return showSetupError("Please enter the unique access code.");
    }

    const startBtn = document.getElementById("start-btn");
    startBtn.disabled = true;
    startBtn.textContent = "Starting...";

    try {
      const startRes = await fetch("/api/attempts/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          candidateId,
          branch,
          year,
          email,
          uniqueCode: enteredCode,
          examName: exam.name,
          cameraGranted: true,
        }),
      });
      const startData = await startRes.json().catch(() => ({}));
      if (!startRes.ok || !startData.attemptId || !startData.attemptToken) {
        startBtn.disabled = false;
        startBtn.textContent = "Start Assessment";
        return showSetupError(
          startData.error || `Invalid unique access code for "${exam.name}".`
        );
      }

      activeAttemptId = startData.attemptId;
      activeAttemptToken = startData.attemptToken;
      saveLocalAttemptSession(exam.name, activeAttemptId, activeAttemptToken);

      const localDraft = startData.resumed ? loadLocalDraftAnswers(activeAttemptId) : null;
      userAnswers = startData.resumed
        ? mergeResumedDraftAnswers(startData.answers, localDraft, startData.lastSavedAt)
        : Array.isArray(startData.answers)
        ? startData.answers
        : [];
      const fallbackIdx =
        typeof localDraft?.currentQuestionIndex === "number"
          ? localDraft.currentQuestionIndex
          : startData.currentQuestionIndex;
      index =
        Number.isInteger(fallbackIdx) &&
        fallbackIdx >= 0 &&
        fallbackIdx < questions.length
          ? fallbackIdx
          : 0;
      cheatCount = typeof startData.cheatCount === "number" ? startData.cheatCount : 0;

      if (startData.expired) {
        await submitAnswers("Time expired");
        return;
      }

      if (isCheatLimitReached(cheatCount)) {
        await submitAnswers("Auto-submitted (cheat limit exceeded)");
        return;
      }

      startActiveQuizUI({
        remainingOverallSeconds: startData.remainingOverallSeconds,
        activeQuestionElapsedSeconds: startData.activeQuestionElapsedSeconds,
      });
    } catch {
      startBtn.disabled = false;
      startBtn.textContent = "Start Assessment";
      return showSetupError("Unable to start assessment. Please try again.");
    }
  });

  window.nextQuestion = () => {
    if (!isLocked && index < questions.length - 1) {
      moveToNextQuestion();
    }
  };

  window.prevQuestion = () => {
    if (!isLocked && index > 0) {
      moveToPrevQuestion();
    }
  };

  window.submitQuiz = () => {
    if (!isLocked) {
      submitAnswers("Manual submission");
    }
  };
});
