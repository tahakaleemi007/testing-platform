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
      JSON.stringify({ answers: userAnswers, currentQuestionIndex: index })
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

function clearLocalAttemptState(examName, attemptId) {
  try {
    if (examName) localStorage.removeItem(getAttemptStorageKey(examName));
    if (attemptId) localStorage.removeItem(getDraftStorageKey(attemptId));
  } catch {}
}

async function syncProgressToServer({ keepalive = false } = {}) {
  if (!activeAttemptId || !activeAttemptToken || isSubmitting) return;
  try {
    await fetch(`/api/attempts/${encodeURIComponent(activeAttemptId)}/progress`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      keepalive,
      body: JSON.stringify({
        attemptToken: activeAttemptToken,
        answers: userAnswers,
        currentQuestionIndex: index,
        cheatCount,
      }),
    });
  } catch {}
}

function scheduleProgressSync() {
  saveLocalDraftAnswers();
  if (progressSyncTimer) clearTimeout(progressSyncTimer);
  progressSyncTimer = setTimeout(() => {
    syncProgressToServer();
  }, 200);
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

function updateQuestionWatermark() {
  const wm = document.getElementById("question-watermark");
  if (!wm) return;
  const email = document.getElementById("email")?.value?.trim() || "";
  const cid = document.getElementById("candidate-id")?.value?.trim() || "";
  const tag = [email, cid].filter(Boolean).join(" · ");
  const ts = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  wm.textContent = tag ? `${tag} · ${ts}` : "";
}

function startCameraMonitoringIfRequired() {
  if (!exam?.requireCamera || !window.CameraProctor) return;
  const pip = document.getElementById("camera-monitor-pip");
  const monitorVideo = document.getElementById("monitor-camera-video");
  const statusEl = document.getElementById("camera-monitor-status");
  const blockOverlay = document.getElementById("camera-block-overlay");
  const blockTitle = document.getElementById("camera-block-title");
  const blockDesc = document.getElementById("camera-block-desc");

  if (pip) pip.style.display = "block";

  const setBlockOverlay = (blocked, title, desc) => {
    if (!blockOverlay || isLocked || isSubmitting) return;
    if (blocked) {
      if (blockTitle && title) blockTitle.textContent = title;
      if (blockDesc && desc) blockDesc.textContent = desc;
      blockOverlay.style.display = "flex";
    } else {
      blockOverlay.style.display = "none";
    }
  };

  if (!window.CameraProctor.hasLiveVideoTrack()) {
    setBlockOverlay(
      true,
      "Re-enable Camera to Continue",
      "This proctored test requires active camera monitoring. Allow camera access to continue."
    );
    return;
  }

  window.CameraProctor.startMonitoring({
    monitorVideoEl: monitorVideo,
    onStatusChange: (label, tone) => {
      if (!statusEl) return;
      statusEl.textContent = label;
      statusEl.className = `camera-pip-status${tone === "danger" ? " danger" : tone === "warning" ? " warning" : ""}`;
    },
    onBlockChange: setBlockOverlay,
    onViolation: (eventType, description, evidenceSnapshot) => {
      recordViolation(eventType, description, evidenceSnapshot);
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
  updateQuestionWatermark();
  showQuestion();
  setupAntiCheat();
  startCameraMonitoringIfRequired();
  requestFullscreen().catch(() => {});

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

    const serverAnswers = Array.isArray(data.answers) ? data.answers : [];
    const localDraft = loadLocalDraftAnswers(activeAttemptId);
    userAnswers = questions.map((_, i) => {
      const serverChoice = Array.isArray(serverAnswers[i]) ? serverAnswers[i] : [];
      const localChoice =
        localDraft && Array.isArray(localDraft.answers?.[i]) ? localDraft.answers[i] : [];
      return serverChoice.length > 0 ? serverChoice : localChoice;
    });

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
  const queryName = params.get("name");
  if (queryName) {
    localStorage.setItem("name", queryName);
  }

  const testName = localStorage.getItem("name");
  const titleEl = document.getElementById("exam-title");
  const descEl = document.getElementById("exam-description");
  const badgesEl = document.getElementById("exam-badges");
  const rulesEl = document.getElementById("exam-custom-rules");
  const startBtn = document.getElementById("start-btn");

  if (!testName) {
    titleEl.textContent = "No Quiz Selected";
    descEl.textContent = "Please choose a live quiz from the Browse Tests page first.";
    startBtn.disabled = true;
    showSetupError("No quiz selected. Go to Browse Tests to pick a quiz.");
    return;
  }

  try {
    const res = await fetch(`/api/examByName/${encodeURIComponent(testName)}`);
    if (!res.ok) throw new Error("Quiz not found");
    const data = await res.json();

    if (data.isLive === false) {
      titleEl.textContent = data.name;
      descEl.textContent = "This quiz is currently paused.";
      startBtn.disabled = true;
      showSetupError("This quiz is not live right now.");
      return;
    }

    exam = data;
    questions = Array.isArray(data.questions)
      ? data.questions
      : typeof data.json === "string"
      ? JSON.parse(data.json)
      : data.json || [];
    testDuration = data.overallDuration || null;
    perQuestionDuration = data.perQuestionDuration || null;
    keyboardPermission = Boolean(data.AllowingKeyboard);
    totalCheatCount = typeof data.cheatCount === "number" ? data.cheatCount : 3;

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
      ${data.requireCamera ? '<span class="badge badge-red">Camera &amp; AI Phone Proctored</span>' : ""}
    `;

    if (data.requireCamera) {
      const camCard = document.getElementById("camera-setup-card");
      const enableCamBtn = document.getElementById("enable-camera-btn");
      const camBadge = document.getElementById("camera-setup-badge");
      const camHint = document.getElementById("camera-setup-hint");
      const previewVideo = document.getElementById("setup-camera-preview");
      if (camCard) camCard.style.display = "block";

      if (enableCamBtn && window.CameraProctor) {
        enableCamBtn.addEventListener("click", async () => {
          enableCamBtn.disabled = true;
          enableCamBtn.textContent = "Requesting...";
          try {
            await window.CameraProctor.requestCamera(previewVideo);
            if (camBadge) {
              camBadge.textContent = "Camera Ready";
              camBadge.className = "badge badge-green";
            }
            if (camHint) camHint.textContent = "Camera verified. Keep your face visible and no phone in frame.";
            enableCamBtn.textContent = "Camera Enabled";
          } catch (camErr) {
            if (camBadge) {
              camBadge.textContent = "Camera Denied";
              camBadge.className = "badge badge-red";
            }
            if (camHint) camHint.textContent = camErr.message || "Camera permission is required.";
            enableCamBtn.disabled = false;
            enableCamBtn.textContent = "Retry Camera Access";
          }
        });
      }
    }

    if (data.Rules && data.Rules.trim()) {
      rulesEl.textContent = data.Rules;
      rulesEl.style.display = "block";
    }

    await tryResumeExistingAttempt();
  } catch (err) {
    titleEl.textContent = "Unable to Load Quiz";
    descEl.textContent = "";
    startBtn.disabled = true;
    showSetupError("Could not fetch quiz details. Ensure the server and MongoDB are connected.");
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
  updateQuestionWatermark();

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
  const inputs = document.querySelectorAll(`input[name="q${index}"]`);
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
  timeLeft =
    typeof initialSeconds === "number" && !isNaN(initialSeconds)
      ? Math.max(0, initialSeconds)
      : testDuration * 60;
  updateTimerDisplay(timeLeft);
  clearInterval(timerInterval);

  if (timeLeft <= 0) {
    submitAnswers("Time expired");
    return;
  }

  timerInterval = setInterval(() => {
    timeLeft--;
    updateTimerDisplay(timeLeft);
    if (timeLeft <= 0) {
      clearInterval(timerInterval);
      submitAnswers("Time expired");
    }
  }, 1000);
}

function perQuestionTimer(initialSeconds) {
  if (!perQuestionDuration || isNaN(perQuestionDuration)) return;
  timeLeft =
    typeof initialSeconds === "number" && !isNaN(initialSeconds)
      ? Math.max(1, initialSeconds)
      : perQuestionDuration;
  updateTimerDisplay(timeLeft);
  clearInterval(timerInterval);

  timerInterval = setInterval(() => {
    timeLeft--;
    updateTimerDisplay(timeLeft);
    if (timeLeft <= 0) {
      clearInterval(timerInterval);
      moveToNextQuestion();
    }
  }, 1000);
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
  if (progressSyncTimer) clearTimeout(progressSyncTimer);
  getUserAnswer();

  const name = document.getElementById("name").value.trim();
  const candidateIdEl = document.getElementById("candidate-id");
  const candidateId = candidateIdEl ? candidateIdEl.value.trim() : "";
  const branch = document.getElementById("branch").value.trim();
  const year = parseInt(document.getElementById("year").value, 10);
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
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || "Submission failed");
    }

    clearLocalAttemptState(payload.examName, activeAttemptId);
    if (window.CameraProctor) {
      window.CameraProctor.stop();
    }
    sessionStorage.setItem(
      "lastQuizResult",
      JSON.stringify({
        examName: payload.examName,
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
    isLocked = false;
    alert(`Failed to submit quiz: ${err.message}`);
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
    warning.classList.add("show");
    warningSound.play().catch(() => {});
    setTimeout(() => {
      warning.classList.remove("show");
    }, 3000);
  }
}

function reportCheating(eventType, description, evidenceSnapshot) {
  fetch("/cheat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      studentEmail: document.getElementById("email").value.trim(),
      examId: exam?._id,
      attemptId: activeAttemptId,
      questionIndex: index,
      eventType,
      description: description || eventType,
      evidenceSnapshot,
    }),
  }).catch(() => {});
}

function recordViolation(eventType, description, evidenceSnapshot) {
  if (isLocked || isSubmitting) return;
  cheatCount++;
  updateCheatCounter();
  showCheatWarning();
  reportCheating(eventType, description || eventType, evidenceSnapshot);
  syncProgressToServer();

  if (totalCheatCount > 0 && cheatCount >= totalCheatCount) {
    submitAnswers(`Auto-submitted (${description || eventType})`);
  }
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
    if (!document.fullscreenElement && !isLocked && !isSubmitting) {
      if (overlay) overlay.style.display = "flex";
      recordViolation("fullscreen_exit", "Exited fullscreen");
    } else if (overlay) {
      overlay.style.display = "none";
    }
  });

  const reenterBtn = document.getElementById("re-enter");
  if (reenterBtn) {
    reenterBtn.addEventListener("click", () => {
      requestFullscreen()
        .then(() => {
          document.getElementById("fs-exit-overlay").style.display = "none";
        })
        .catch(() => {});
    });
  }

  const cameraResumeBtn = document.getElementById("camera-resume-btn");
  if (cameraResumeBtn) {
    cameraResumeBtn.addEventListener("click", async () => {
      if (!window.CameraProctor) return;
      cameraResumeBtn.disabled = true;
      cameraResumeBtn.textContent = "Checking camera...";
      try {
        await window.CameraProctor.requestCamera(
          document.getElementById("monitor-camera-video")
        );
        document.getElementById("camera-block-overlay").style.display = "none";
        startCameraMonitoringIfRequired();
      } catch {
        alert("Camera access is required to continue this proctored test.");
      } finally {
        cameraResumeBtn.disabled = false;
        cameraResumeBtn.textContent = "Re-verify Camera & Resume";
      }
    });
  }

  window.addEventListener("copy", (e) => e.preventDefault());
  window.addEventListener("paste", (e) => e.preventDefault());
  window.addEventListener("contextmenu", (e) => e.preventDefault());
  window.addEventListener("pagehide", () => {
    getUserAnswer();
    saveLocalDraftAnswers();
    syncProgressToServer({ keepalive: true });
  });

  document.addEventListener("keydown", (e) => {
    if (!keyBlock || isLocked) return;
    const isDevtools =
      e.key === "F12" ||
      (e.ctrlKey && e.shiftKey && ["I", "J", "C", "i", "j", "c"].includes(e.key)) ||
      (e.ctrlKey && ["u", "U"].includes(e.key));

    if (isDevtools || !keyboardPermission) {
      e.preventDefault();
      if (isDevtools) {
        recordViolation("dev_tools_open", "Developer tools shortcut");
      }
    }
  });
}

document.addEventListener("DOMContentLoaded", () => {
  preloadExamMetadata();

  const form = document.getElementById("user-form");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    clearSetupError();

    if (!exam || !questions.length) {
      return showSetupError("Quiz data is not loaded.");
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

    if (exam.requireCamera && window.CameraProctor && !window.CameraProctor.hasLiveVideoTrack()) {
      try {
        await window.CameraProctor.requestCamera(
          document.getElementById("setup-camera-preview")
        );
        const camBadge = document.getElementById("camera-setup-badge");
        if (camBadge) {
          camBadge.textContent = "Camera Ready";
          camBadge.className = "badge badge-green";
        }
      } catch {
        reportCheating("camera_denied", "Candidate denied camera permission at start");
        return showSetupError(
          "Camera access is required for this proctored test. Please allow camera permission and try again."
        );
      }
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
          cameraActive: Boolean(window.CameraProctor?.hasLiveVideoTrack()),
        }),
      });
      const startData = await startRes.json();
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

      userAnswers = Array.isArray(startData.answers) ? startData.answers : [];
      index =
        Number.isInteger(startData.currentQuestionIndex) &&
        startData.currentQuestionIndex >= 0 &&
        startData.currentQuestionIndex < questions.length
          ? startData.currentQuestionIndex
          : 0;
      cheatCount = typeof startData.cheatCount === "number" ? startData.cheatCount : 0;

      if (startData.expired) {
        await submitAnswers("Time expired");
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
