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

function formatDuration(totalSeconds) {
  const secs = Math.max(0, Math.round(Number(totalSeconds) || 0));
  const hrs = Math.floor(secs / 3600);
  const mins = Math.floor((secs % 3600) / 60);
  const rem = secs % 60;
  if (hrs > 0) {
    return `${hrs}h ${String(mins).padStart(2, "0")}m ${String(rem).padStart(2, "0")}s`;
  }
  return `${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

function formatDateTime(iso) {
  if (!iso) return "N/A";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "N/A";
  return d.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatShortDate(iso) {
  if (!iso) return "N/A";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "N/A";
  return d.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

const state = {
  page: 1,
  limit: 10,
  search: "",
  test: "",
  dateFrom: "",
  dateTo: "",
  minMarks: "",
  maxMarks: "",
  minTime: "",
  maxTime: "",
  sortBy: "date",
  sortOrder: "desc",
  totalPages: 1,
  testsPopulated: false,
};

let searchDebounce = null;
let activeDetailAttemptId = null;
let livePollTimer = null;

function showAlert(msg, type = "error") {
  const box = document.getElementById("results-alert");
  if (!box) return;
  if (!msg) {
    box.className = "alert";
    box.textContent = "";
    return;
  }
  box.textContent = msg;
  box.className = `alert show ${type === "success" ? "alert-success" : "alert-error"}`;
}

function buildQueryParams() {
  const params = new URLSearchParams();
  params.set("page", String(state.page));
  params.set("limit", String(state.limit));
  params.set("sortBy", state.sortBy);
  params.set("sortOrder", state.sortOrder);

  if (state.search.trim()) params.set("search", state.search.trim());
  if (state.test) params.set("test", state.test);
  if (state.dateFrom) {
    const start = new Date(`${state.dateFrom}T00:00:00`);
    params.set("dateFrom", Number.isNaN(start.getTime()) ? state.dateFrom : start.toISOString());
  }
  if (state.dateTo) {
    const end = new Date(`${state.dateTo}T23:59:59.999`);
    params.set("dateTo", Number.isNaN(end.getTime()) ? state.dateTo : end.toISOString());
  }
  if (state.minMarks !== "") params.set("minMarks", state.minMarks);
  if (state.maxMarks !== "") params.set("maxMarks", state.maxMarks);
  if (state.minTime !== "") params.set("minTime", state.minTime);
  if (state.maxTime !== "") params.set("maxTime", state.maxTime);
  return params;
}

function renderSummary(summary) {
  document.getElementById("kpi-attempts").textContent = String(summary?.totalAttempts ?? 0);
  document.getElementById("kpi-avg-marks").textContent = String(summary?.averageMarks ?? 0);
  document.getElementById("kpi-high-marks").textContent = String(summary?.highestMarks ?? 0);
  document.getElementById("kpi-avg-time").textContent = formatDuration(
    summary?.averageTimeSeconds ?? 0
  );
}

function populateTestsDropdown(tests) {
  const select = document.getElementById("filter-test");
  if (!select || !Array.isArray(tests)) return;
  const current = state.test;
  select.innerHTML = `<option value="">All Tests</option>`;
  tests.forEach((t) => {
    const opt = document.createElement("option");
    opt.value = t;
    opt.textContent = t;
    if (t.toLowerCase() === current.toLowerCase()) opt.selected = true;
    select.appendChild(opt);
  });
}

function renderTable(attempts, pagination) {
  const loadingEl = document.getElementById("results-loading");
  const emptyEl = document.getElementById("results-empty");
  const tableWrap = document.getElementById("results-table-wrap");
  const tbody = document.getElementById("results-tbody");
  const paginationBar = document.getElementById("pagination-bar");

  loadingEl.style.display = "none";

  if (!Array.isArray(attempts) || attempts.length === 0) {
    tableWrap.style.display = "none";
    paginationBar.style.display = "none";
    emptyEl.style.display = "block";
    return;
  }

  emptyEl.style.display = "none";
  tableWrap.style.display = "block";
  tbody.innerHTML = "";

  attempts.forEach((a) => {
    const tr = document.createElement("tr");
    const pct = Number(a.percentage) || 0;
    const pctBadge = pct >= 70 ? "badge-green" : pct >= 40 ? "badge-amber" : "badge-red";
    const idSub = a.candidateId
      ? `${escapeHtml(a.email)} · ID: ${escapeHtml(a.candidateId)}`
      : escapeHtml(a.email);

    tr.innerHTML = `
      <td>
        <div style="font-weight: 600; color: var(--text)">${escapeHtml(a.name)}</div>
        <div style="font-size: 0.8rem; color: var(--text-subtle)">${idSub}</div>
      </td>
      <td>${escapeHtml(a.examName)}</td>
      <td style="white-space: nowrap">
        <div>${escapeHtml(formatShortDate(a.timestamp || a.submittedAt || a.attemptDate))}</div>
        <div style="font-size: 0.78rem; color: var(--text-subtle)">${escapeHtml(formatDateTime(a.timestamp || a.submittedAt || a.attemptDate))}</div>
      </td>
      <td class="mono">${a.marksScored} / ${a.totalMarks}</td>
      <td><span class="badge ${pctBadge}">${pct}%</span></td>
      <td class="mono" style="color: var(--success)">${a.correctCount}</td>
      <td class="mono" style="color: var(--danger)">${a.wrongCount}</td>
      <td class="mono" style="color: var(--text-subtle)">${a.skippedCount}</td>
      <td class="mono" style="white-space: nowrap">${formatDuration(a.totalTimeSeconds)}</td>
    `;

    tr.addEventListener("click", () => openAttemptDetail(a._id));
    tbody.appendChild(tr);
  });

  state.totalPages = pagination?.totalPages || 1;
  state.page = pagination?.page || 1;

  paginationBar.style.display = "flex";
  document.getElementById("pagination-info").textContent =
    `Page ${state.page} of ${state.totalPages} (${pagination?.totalCount ?? attempts.length} total attempts)`;
  document.getElementById("prev-page-btn").disabled = state.page <= 1;
  document.getElementById("next-page-btn").disabled = state.page >= state.totalPages;
}

function formatAgo(secondsAgo) {
  const s = Math.max(0, Math.round(Number(secondsAgo) || 0));
  if (s < 5) return "Just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.floor(m / 60)}h ago`;
}

function renderLiveAttempts(activeAttempts) {
  const loadingEl = document.getElementById("live-loading");
  const emptyEl = document.getElementById("live-empty");
  const wrapEl = document.getElementById("live-table-wrap");
  const tbody = document.getElementById("live-tbody");
  const badge = document.getElementById("live-count-badge");

  if (!loadingEl || !emptyEl || !wrapEl || !tbody) return;
  loadingEl.style.display = "none";

  const list = Array.isArray(activeAttempts) ? activeAttempts : [];
  if (badge) {
    badge.textContent = `${list.length} Active`;
    badge.className = `badge ${list.length > 0 ? "badge-green" : "badge-blue"}`;
  }

  if (list.length === 0) {
    wrapEl.style.display = "none";
    emptyEl.style.display = "block";
    return;
  }

  emptyEl.style.display = "none";
  wrapEl.style.display = "block";
  tbody.innerHTML = "";

  list.forEach((item) => {
    const tr = document.createElement("tr");
    tr.style.cursor = "default";
    const idSub = item.candidateId
      ? `${escapeHtml(item.email)} · ID: ${escapeHtml(item.candidateId)}`
      : escapeHtml(item.email);
    const metaSub = [item.branch, item.year ? `Year ${item.year}` : ""].filter(Boolean).join(" · ");
    const statusBadge = item.isActiveRecently
      ? '<span class="badge badge-green">Online</span>'
      : '<span class="badge badge-amber">Idle</span>';
    const cheatBadgeClass = (item.cheatCount || 0) > 0 ? "badge-red" : "badge-blue";

    tr.innerHTML = `
      <td>
        <div style="font-weight: 600; color: var(--text)">${escapeHtml(item.name)}</div>
        <div style="font-size: 0.78rem; color: var(--text-subtle)">${idSub}</div>
        ${metaSub ? `<div style="font-size: 0.75rem; color: var(--text-subtle)">${escapeHtml(metaSub)}</div>` : ""}
      </td>
      <td>${escapeHtml(item.examName)}</td>
      <td>${statusBadge}</td>
      <td>
        <div class="mono" style="font-weight: 600">Q${item.currentQuestion} / ${item.totalQuestions}</div>
        <div style="font-size: 0.78rem; color: var(--text-subtle)">${item.answeredCount} answered</div>
      </td>
      <td class="mono" style="white-space: nowrap">${formatDuration(item.elapsedSeconds)}</td>
      <td><span class="badge ${cheatBadgeClass}">${item.cheatCount ?? 0}</span></td>
      <td style="white-space: nowrap; font-size: 0.84rem; color: var(--text-muted)">${escapeHtml(formatAgo(item.lastActiveSecondsAgo))}</td>
    `;
    tbody.appendChild(tr);
  });
}

async function fetchLiveAttempts() {
  const token = getToken();
  if (!token) return;
  try {
    const params = new URLSearchParams();
    if (state.test) params.set("test", state.test);
    const qs = params.toString();
    const res = await fetch(`/api/results/live${qs ? `?${qs}` : ""}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 401) {
      redirectToLogin();
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      renderLiveAttempts(data.activeAttempts);
    }
  } catch {}
}

function startLivePolling() {
  if (livePollTimer) clearInterval(livePollTimer);
  const toggle = document.getElementById("live-auto-refresh");
  if (!toggle || !toggle.checked) return;
  livePollTimer = setInterval(fetchLiveAttempts, 5000);
}

async function fetchResults() {
  const token = getToken();
  if (!token) {
    redirectToLogin();
    return;
  }

  showAlert("");
  document.getElementById("results-loading").style.display = "block";
  document.getElementById("results-empty").style.display = "none";

  try {
    const params = buildQueryParams();
    const res = await fetch(`/api/results?${params.toString()}`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (res.status === 401) {
      redirectToLogin();
      return;
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || "Failed to load results");
    }

    if (Array.isArray(data.tests)) {
      populateTestsDropdown(data.tests);
    }

    renderSummary(data.summary);
    renderTable(data.attempts, data.pagination);
  } catch (err) {
    document.getElementById("results-loading").style.display = "none";
    showAlert(err.message || "Unable to fetch test results.");
  }
}

function formatAnswerList(answerKeys, options = {}) {
  if (!Array.isArray(answerKeys) || answerKeys.length === 0) {
    return "Skipped";
  }
  return answerKeys
    .map((k) => {
      const lower = String(k).toLowerCase();
      const text = options && options[lower] !== undefined ? ` (${options[lower]})` : "";
      return `${lower.toUpperCase()}${text}`;
    })
    .join(", ");
}

async function openAttemptDetail(attemptId) {
  const token = getToken();
  if (!token) {
    redirectToLogin();
    return;
  }

  const modal = document.getElementById("detail-modal");
  const modalBody = document.getElementById("modal-body");
  const deleteBtn = document.getElementById("delete-attempt-btn");
  activeDetailAttemptId = attemptId;
  if (deleteBtn) deleteBtn.style.display = "none";
  document.getElementById("modal-test-badge").textContent = "Loading...";
  document.getElementById("modal-title").textContent = "Attempt Details";
  document.getElementById("modal-subtitle").textContent = "";
  modalBody.innerHTML = `<p style="color: var(--text-subtle); margin: 0">Loading question breakdown...</p>`;
  modal.classList.add("open");

  try {
    const res = await fetch(`/api/results/${encodeURIComponent(attemptId)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 401) {
      redirectToLogin();
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.attempt) {
      throw new Error(data.error || "Failed to load attempt details.");
    }

    const a = data.attempt;
    if (deleteBtn) deleteBtn.style.display = "inline-flex";
    document.getElementById("modal-test-badge").textContent = a.examName || "Test";
    document.getElementById("modal-title").textContent = a.name || "Candidate";
    const metaParts = [a.email];
    if (a.candidateId) metaParts.push(`ID: ${a.candidateId}`);
    if (a.branch) metaParts.push(a.branch);
    if (a.year) metaParts.push(`Year ${a.year}`);
    document.getElementById("modal-subtitle").textContent = metaParts.join(" · ");

    const statsHtml = `
      <div class="kpi-grid" style="margin-bottom: 16px">
        <div class="kpi-card">
          <div class="kpi-label">Marks</div>
          <div class="kpi-value" style="font-size: 1.2rem">${a.marksScored} / ${a.totalMarks} (${a.percentage}%)</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Breakdown</div>
          <div class="kpi-value" style="font-size: 1.05rem">${a.correctCount}C · ${a.wrongCount}W · ${a.skippedCount}S</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Time Taken</div>
          <div class="kpi-value" style="font-size: 1.2rem">${formatDuration(a.totalTimeSeconds)}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Cheat Warnings</div>
          <div class="kpi-value" style="font-size: 1.2rem">${a.cheatCount ?? 0}</div>
        </div>
      </div>
      <div class="card-subtle" style="margin-bottom: 18px; padding: 12px 16px; font-size: 0.86rem; color: var(--text-muted); display: flex; flex-wrap: wrap; gap: 16px;">
        <span><strong>Started:</strong> ${escapeHtml(formatDateTime(a.startedAt))}</span>
        <span><strong>Submitted:</strong> ${escapeHtml(formatDateTime(a.submittedAt))}</span>
        <span><strong>Attempted:</strong> ${a.attemptedCount} / ${a.totalQuestions}</span>
        <span><strong>Reason:</strong> ${escapeHtml(a.submissionReason || "Manual submission")}</span>
      </div>
    `;

    const breakdown = Array.isArray(a.questionBreakdown) ? a.questionBreakdown : [];
    const questionsHtml =
      breakdown.length === 0
        ? `<div class="card-subtle" style="color: var(--text-muted)">Question-level breakdown is unavailable for this legacy attempt (the test may have been deleted).</div>`
        : breakdown
            .map((q, idx) => {
              const statusBadge =
                q.status === "correct"
                  ? `<span class="badge badge-green">Correct (+${q.marksAwarded})</span>`
                  : q.status === "wrong"
                  ? `<span class="badge badge-red">Wrong (0)</span>`
                  : `<span class="badge badge-amber">Skipped (0)</span>`;

              const options = q.options || {};
              const selectedSet = new Set((q.selectedAnswer || []).map((x) => x.toLowerCase()));
              const correctSet = new Set((q.correctAnswer || []).map((x) => x.toLowerCase()));

              const optionsHtml = ["a", "b", "c", "d"]
                .filter((k) => options[k] !== undefined && options[k] !== null)
                .map((k) => {
                  const isSelected = selectedSet.has(k);
                  const isCorrect = correctSet.has(k);
                  let cls = "breakdown-option";
                  if (isCorrect) cls += " is-correct";
                  else if (isSelected && !isCorrect) cls += " is-wrong";

                  const tags = [];
                  if (isSelected) tags.push(`<span class="badge badge-blue">Selected</span>`);
                  if (isCorrect) tags.push(`<span class="badge badge-green">Correct</span>`);

                  return `
                    <div class="${cls}">
                      <span><strong>${k.toUpperCase()}.</strong> ${escapeHtml(options[k])}</span>
                      <span style="display: flex; gap: 6px; flex-shrink: 0">${tags.join("")}</span>
                    </div>
                  `;
                })
                .join("");

              return `
                <div class="breakdown-card">
                  <div style="display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 8px">
                    <span class="badge badge-blue">Q${idx + 1}</span>
                    <div style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap">
                      <span class="badge badge-blue mono">${formatDuration(q.timeSpentSeconds)}</span>
                      ${statusBadge}
                    </div>
                  </div>
                  <div style="font-weight: 600; margin-bottom: 10px; white-space: pre-line">${escapeHtml(q.question)}</div>
                  ${optionsHtml}
                  <div style="margin-top: 10px; font-size: 0.84rem; color: var(--text-muted); display: flex; flex-wrap: wrap; gap: 16px">
                    <span><strong>Selected:</strong> ${escapeHtml(formatAnswerList(q.selectedAnswer, options))}</span>
                    <span><strong>Correct:</strong> ${escapeHtml(formatAnswerList(q.correctAnswer, options))}</span>
                  </div>
                </div>
              `;
            })
            .join("");

    const proctorFlags = Array.isArray(a.proctorSummary?.flags) ? a.proctorSummary.flags : [];
    const proctorHtml =
      a.proctorSummary && (a.proctorSummary.flagged || a.proctorSummary.terminatedByAdmin || proctorFlags.length > 0)
        ? `
          <div class="card-subtle" style="margin-bottom: 18px; padding: 12px 16px; border-color: #fecaca; background: #fef2f2;">
            <div style="display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 6px">
              ${a.proctorSummary.flagged ? '<span class="badge badge-amber">Flagged by Admin</span>' : ""}
              ${a.proctorSummary.terminatedByAdmin ? '<span class="badge badge-red">Terminated by Admin</span>' : ""}
              <span style="font-size: 0.82rem; color: var(--text-muted)">Camera Disconnects: ${a.proctorSummary.cameraDisconnectCount ?? 0}</span>
            </div>
            ${proctorFlags
              .map(
                (f) => `<div style="font-size: 0.84rem; color: var(--text)">· ${escapeHtml(formatDateTime(f.flaggedAt))}: ${escapeHtml(f.note || "Flagged")}</div>`
              )
              .join("")}
          </div>
        `
        : "";

    modalBody.innerHTML = `${statsHtml}${proctorHtml}<h3 style="margin: 0 0 12px; font-size: 1.05rem">Question-by-Question Review</h3>${questionsHtml}`;
  } catch (err) {
    modalBody.innerHTML = `<div class="alert alert-error show">${escapeHtml(err.message)}</div>`;
  }
}

function closeModal() {
  activeDetailAttemptId = null;
  const deleteBtn = document.getElementById("delete-attempt-btn");
  if (deleteBtn) deleteBtn.style.display = "none";
  document.getElementById("detail-modal").classList.remove("open");
}

async function deleteAllRecords() {
  if (!confirm("Delete ALL previous test attempt records? This cannot be undone.")) {
    return;
  }
  const token = getToken();
  if (!token) {
    redirectToLogin();
    return;
  }

  const btn = document.getElementById("delete-all-btn");
  if (btn) btn.disabled = true;
  try {
    const res = await fetch("/api/results", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 401) {
      redirectToLogin();
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || "Failed to delete records.");
    }
    state.page = 1;
    await Promise.all([fetchResults(), fetchLiveAttempts()]);
    showAlert(
      `Deleted ${data.deletedResponses ?? 0} attempt record(s) and ${data.deletedSessions ?? 0} session(s).`,
      "success"
    );
  } catch (err) {
    showAlert(err.message || "Failed to delete records.");
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function deleteSingleAttempt() {
  if (!activeDetailAttemptId) return;
  if (!confirm("Delete this test attempt record? This cannot be undone.")) {
    return;
  }
  const token = getToken();
  if (!token) {
    redirectToLogin();
    return;
  }
  try {
    const res = await fetch(`/api/results/${encodeURIComponent(activeDetailAttemptId)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 401) {
      redirectToLogin();
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || "Failed to delete attempt.");
    }
    closeModal();
    await fetchResults();
    showAlert("Test attempt deleted.", "success");
  } catch (err) {
    showAlert(err.message || "Failed to delete attempt.");
  }
}

function clearFilters() {
  state.page = 1;
  state.search = "";
  state.test = "";
  state.dateFrom = "";
  state.dateTo = "";
  state.minMarks = "";
  state.maxMarks = "";
  state.minTime = "";
  state.maxTime = "";
  state.sortBy = "date";
  state.sortOrder = "desc";

  document.getElementById("filter-search").value = "";
  document.getElementById("filter-test").value = "";
  document.getElementById("filter-date-from").value = "";
  document.getElementById("filter-date-to").value = "";
  document.getElementById("filter-min-marks").value = "";
  document.getElementById("filter-max-marks").value = "";
  document.getElementById("filter-min-time").value = "";
  document.getElementById("filter-max-time").value = "";
  document.getElementById("filter-sort").value = "date:desc";

  if (window.location.search) {
    window.history.replaceState({}, "", window.location.pathname);
  }

  fetchResults();
  fetchLiveAttempts();
}

function bindFilterListeners() {
  document.getElementById("filter-search").addEventListener("input", (e) => {
    state.search = e.target.value;
    state.page = 1;
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(fetchResults, 250);
  });

  document.getElementById("filter-test").addEventListener("change", (e) => {
    state.test = e.target.value;
    state.page = 1;
    fetchResults();
    fetchLiveAttempts();
  });

  document.getElementById("filter-date-from").addEventListener("change", (e) => {
    state.dateFrom = e.target.value;
    state.page = 1;
    fetchResults();
  });

  document.getElementById("filter-date-to").addEventListener("change", (e) => {
    state.dateTo = e.target.value;
    state.page = 1;
    fetchResults();
  });

  const numericBindings = [
    ["filter-min-marks", "minMarks"],
    ["filter-max-marks", "maxMarks"],
    ["filter-min-time", "minTime"],
    ["filter-max-time", "maxTime"],
  ];
  numericBindings.forEach(([id, key]) => {
    document.getElementById(id).addEventListener("input", (e) => {
      state[key] = e.target.value;
      state.page = 1;
      clearTimeout(searchDebounce);
      searchDebounce = setTimeout(fetchResults, 250);
    });
  });

  document.getElementById("filter-sort").addEventListener("change", (e) => {
    const [sortBy, sortOrder] = e.target.value.split(":");
    state.sortBy = sortBy || "date";
    state.sortOrder = sortOrder || "desc";
    state.page = 1;
    fetchResults();
  });

  document.getElementById("filter-limit").addEventListener("change", (e) => {
    state.limit = parseInt(e.target.value, 10) || 10;
    state.page = 1;
    fetchResults();
  });

  document.getElementById("clear-filters-btn").addEventListener("click", clearFilters);
  document.getElementById("empty-clear-btn").addEventListener("click", clearFilters);
  document.getElementById("refresh-btn").addEventListener("click", () => {
    fetchResults();
    fetchLiveAttempts();
  });
  document.getElementById("live-refresh-btn")?.addEventListener("click", fetchLiveAttempts);
  document.getElementById("live-auto-refresh")?.addEventListener("change", (e) => {
    if (e.target.checked) {
      fetchLiveAttempts();
      startLivePolling();
    } else if (livePollTimer) {
      clearInterval(livePollTimer);
      livePollTimer = null;
    }
  });
  document.getElementById("delete-all-btn").addEventListener("click", deleteAllRecords);
  document.getElementById("delete-attempt-btn").addEventListener("click", deleteSingleAttempt);

  document.getElementById("prev-page-btn").addEventListener("click", () => {
    if (state.page > 1) {
      state.page--;
      fetchResults();
    }
  });
  document.getElementById("next-page-btn").addEventListener("click", () => {
    if (state.page < state.totalPages) {
      state.page++;
      fetchResults();
    }
  });

  document.getElementById("close-modal-btn").addEventListener("click", closeModal);
  document.getElementById("detail-modal").addEventListener("click", (e) => {
    if (e.target.id === "detail-modal") closeModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeModal();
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

  const urlParams = new URLSearchParams(window.location.search);
  const initialTest = urlParams.get("test");
  if (initialTest) {
    state.test = initialTest;
  }

  bindFilterListeners();
  fetchResults();
  fetchLiveAttempts();
  startLivePolling();
});
