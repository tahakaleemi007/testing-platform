function getAuthToken() {
  return localStorage.getItem("token");
}

function redirectToLogin() {
  localStorage.removeItem("token");
  localStorage.removeItem("username");
  window.location.href = "/login.html";
}

function showAlert(message, type = "error") {
  const alertBox = document.getElementById("create-alert");
  if (!alertBox) {
    alert(message);
    return;
  }
  alertBox.textContent = message;
  alertBox.className = `alert show ${type === "success" ? "alert-success" : "alert-error"}`;
}

document.addEventListener("DOMContentLoaded", async () => {
  const token = getAuthToken();
  if (!token) {
    redirectToLogin();
    return;
  }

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

  const logoutBtn = document.getElementById("logout-btn");
  if (logoutBtn) {
    logoutBtn.addEventListener("click", redirectToLogin);
  }

  const form = document.getElementById("create-test-form");
  if (!form) return;

  form.addEventListener("submit", async (e) => {
    e.preventDefault();

    const name = form.querySelector('[name="test-name"]').value.trim();
    const description = form.querySelector('[name="test-description"]').value.trim();
    const fileInput = form.querySelector('input[type="file"]');
    const file = fileInput.files[0];
    const uniqueCode = form.querySelector('[name="unique-code"]').value.trim();
    const rules = document.getElementById("test-rules").value.trim();
    const cheatCount = parseInt(form.querySelector('input[name="cheat-count"]').value, 10);
    const allowKeyboardValue = document.getElementById("allow-keyboard").value;

    if (!name) return showAlert("Please enter a test name.");
    if (!uniqueCode) return showAlert("Please enter a unique access code.");
    if (!file) return showAlert("Please select a PDF or JSON file.");

    const validExtensions = [".pdf", ".json"];
    if (!validExtensions.some((ext) => file.name.toLowerCase().endsWith(ext))) {
      return showAlert("Only .json or .pdf files are supported.");
    }

    const timerType = form.querySelector('input[name="timer-type"]:checked').value;
    const overallDuration =
      timerType === "overall"
        ? parseInt(document.getElementById("overall-timer-input").value, 10)
        : null;
    const perQuestionDuration =
      timerType === "per-question"
        ? parseInt(document.getElementById("per-question-timer-input").value, 10)
        : null;

    if (timerType === "overall" && (!overallDuration || overallDuration <= 0)) {
      return showAlert("Please enter a valid overall duration.");
    }
    if (timerType === "per-question" && (!perQuestionDuration || perQuestionDuration <= 0)) {
      return showAlert("Please enter a valid per-question duration.");
    }
    if (isNaN(cheatCount) || cheatCount < 0) {
      return showAlert("Cheat count must be 0 or higher.");
    }
    if (!allowKeyboardValue) {
      return showAlert("Please select whether to allow keyboard during the test.");
    }

    const uploadData = new FormData();
    uploadData.append("name", name);
    uploadData.append("description", description);
    uploadData.append("date", new Date().toISOString());
    uploadData.append("json", file);
    if (overallDuration !== null) uploadData.append("overallDuration", overallDuration);
    if (perQuestionDuration !== null) uploadData.append("perQuestionDuration", perQuestionDuration);
    uploadData.append("Rules", rules);
    uploadData.append("cheatCount", cheatCount);
    uploadData.append("AllowingKeyboard", allowKeyboardValue === "yes");
    uploadData.append("uniqueCode", uniqueCode);

    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = "Creating Test...";
    }

    try {
      const res = await fetch("/api/uploadTest", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${getAuthToken()}`,
        },
        body: uploadData,
      });

      if (res.status === 401) {
        redirectToLogin();
        return;
      }

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = "Create & Publish Test";
        }
        return showAlert(data.error || `Upload failed (HTTP ${res.status})`);
      }

      showAlert("Test created successfully! Redirecting to dashboard...", "success");
      setTimeout(() => {
        window.location.href = "/dashboard/dashboard.html";
      }, 700);
    } catch (err) {
      console.error("Upload error:", err);
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = "Create & Publish Test";
      }
      showAlert("Error uploading test. Please check your connection and try again.");
    }
  });
});
