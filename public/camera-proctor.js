(function (global) {
  let activeStream = null;
  let detectorModel = null;
  let detectorLoading = false;
  let monitorTimer = null;
  let hiddenCanvas = null;
  let hiddenCtx = null;
  let absentStreak = 0;
  let multiPersonStreak = 0;
  const lastViolationAt = new Map();
  const VIOLATION_COOLDOWN_MS = 7000;

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      if (document.querySelector(`script[src="${src}"]`)) {
        resolve();
        return;
      }
      const s = document.createElement("script");
      s.src = src;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error(`Failed to load ${src}`));
      document.head.appendChild(s);
    });
  }

  async function ensureObjectDetector() {
    if (detectorModel) return detectorModel;
    if (detectorLoading) return null;
    detectorLoading = true;
    try {
      await loadScript("https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@4.20.0/dist/tf.min.js");
      await loadScript(
        "https://cdn.jsdelivr.net/npm/@tensorflow-models/coco-ssd@2.2.3/dist/coco-ssd.min.js"
      );
      if (global.cocoSsd && typeof global.cocoSsd.load === "function") {
        detectorModel = await global.cocoSsd.load({ base: "lite_mobilenet_v2" });
      }
    } catch {
      // Fallback: brightness/stream liveness monitoring still runs even if CDN is unreachable
      detectorModel = null;
    } finally {
      detectorLoading = false;
    }
    return detectorModel;
  }

  function hasLiveVideoTrack() {
    if (!activeStream) return false;
    const tracks = activeStream.getVideoTracks();
    if (!tracks || tracks.length === 0) return false;
    const t = tracks[0];
    return t.readyState === "live" && t.enabled && !t.muted;
  }

  function analyzeFrameLuminance(videoEl) {
    if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth || !videoEl.videoHeight) {
      return { ready: false };
    }
    if (!hiddenCanvas) {
      hiddenCanvas = document.createElement("canvas");
      hiddenCanvas.width = 96;
      hiddenCanvas.height = 72;
      hiddenCtx = hiddenCanvas.getContext("2d", { willReadFrequently: true });
    }
    hiddenCtx.drawImage(videoEl, 0, 0, hiddenCanvas.width, hiddenCanvas.height);
    const data = hiddenCtx.getImageData(0, 0, hiddenCanvas.width, hiddenCanvas.height).data;

    let sum = 0;
    let sumSq = 0;
    const pixelCount = data.length / 4;
    for (let i = 0; i < data.length; i += 4) {
      const luma = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      sum += luma;
      sumSq += luma * luma;
    }
    const mean = sum / pixelCount;
    const variance = Math.max(0, sumSq / pixelCount - mean * mean);
    const stdDev = Math.sqrt(variance);
    return { ready: true, mean, stdDev };
  }

  function captureEvidenceSnapshot(videoEl) {
    try {
      if (!videoEl || !videoEl.videoWidth || !videoEl.videoHeight) return undefined;
      const c = document.createElement("canvas");
      c.width = 240;
      c.height = Math.round((videoEl.videoHeight / videoEl.videoWidth) * 240) || 180;
      const ctx = c.getContext("2d");
      ctx.drawImage(videoEl, 0, 0, c.width, c.height);
      return c.toDataURL("image/jpeg", 0.5);
    } catch {
      return undefined;
    }
  }

  function canTriggerViolation(type) {
    const now = Date.now();
    const prev = lastViolationAt.get(type) || 0;
    if (now - prev < VIOLATION_COOLDOWN_MS) return false;
    lastViolationAt.set(type, now);
    return true;
  }

  async function requestCamera(previewVideoEl) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error("Camera access is not supported in this browser.");
    }
    if (hasLiveVideoTrack()) {
      if (previewVideoEl && previewVideoEl.srcObject !== activeStream) {
        previewVideoEl.srcObject = activeStream;
        await previewVideoEl.play().catch(() => {});
      }
      return activeStream;
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false,
    });
    activeStream = stream;

    if (previewVideoEl) {
      previewVideoEl.srcObject = stream;
      await previewVideoEl.play().catch(() => {});
    }

    // Begin loading TFJS + COCO-SSD in the background
    ensureObjectDetector();
    return stream;
  }

  function startMonitoring({
    monitorVideoEl,
    onViolation,
    onBlockChange,
    onStatusChange,
  }) {
    stopMonitoring();
    if (!monitorVideoEl || !activeStream) return;

    monitorVideoEl.srcObject = activeStream;
    monitorVideoEl.play().catch(() => {});

    const track = activeStream.getVideoTracks()[0];
    if (track) {
      track.onended = () => {
        if (onBlockChange) {
          onBlockChange(
            true,
            "Camera Disconnected",
            "Your webcam was turned off or disconnected. Re-enable camera access to continue."
          );
        }
        if (onViolation && canTriggerViolation("camera_lost")) {
          onViolation("camera_lost", "Webcam stream ended during test");
        }
      };
      track.onmute = () => {
        if (onBlockChange) {
          onBlockChange(
            true,
            "Camera Muted",
            "Your webcam feed stopped sending frames. Check your camera to continue."
          );
        }
        if (onViolation && canTriggerViolation("camera_lost")) {
          onViolation("camera_lost", "Webcam track muted during test");
        }
      };
    }

    // Warm up object detector if not already loaded
    ensureObjectDetector();

    let isScanning = false;
    monitorTimer = setInterval(async () => {
      if (isScanning) return;
      isScanning = true;

      try {
        if (!hasLiveVideoTrack()) {
          if (onStatusChange) onStatusChange("Camera Lost", "danger");
          if (onBlockChange) {
            onBlockChange(
              true,
              "Camera Required",
              "Your camera is disconnected. Re-enable your camera to continue the test."
            );
          }
          if (onViolation && canTriggerViolation("camera_lost")) {
            onViolation("camera_lost", "Webcam unavailable during test");
          }
          return;
        }

        const luma = analyzeFrameLuminance(monitorVideoEl);
        if (luma.ready && (luma.mean < 10 || luma.stdDev < 3.5)) {
          if (onStatusChange) onStatusChange("Camera Covered", "danger");
          if (onBlockChange) {
            onBlockChange(
              true,
              "Camera Obstructed",
              "Your camera lens appears covered or completely dark. Uncover your camera to continue."
            );
          }
          if (onViolation && canTriggerViolation("camera_covered")) {
            onViolation(
              "camera_covered",
              "Camera lens covered or blocked",
              captureEvidenceSnapshot(monitorVideoEl)
            );
          }
          return;
        }

        if (detectorModel && monitorVideoEl.readyState >= 2) {
          const predictions = await detectorModel.detect(monitorVideoEl);
          const phoneHit = predictions.find(
            (p) => p.class === "cell phone" && p.score >= 0.45
          );
          const personCount = predictions.filter(
            (p) => p.class === "person" && p.score >= 0.45
          ).length;

          if (phoneHit) {
            absentStreak = 0;
            multiPersonStreak = 0;
            if (onStatusChange) onStatusChange("Phone Detected!", "danger");
            if (onBlockChange) {
              onBlockChange(
                true,
                "Phone Detected",
                "A mobile phone was detected in your camera view. Put your phone away so you cannot scan questions, then click Resume."
              );
            }
            if (onViolation && canTriggerViolation("phone_detected")) {
              onViolation(
                "phone_detected",
                `Phone detected in camera view (${Math.round(phoneHit.score * 100)}% confidence)`,
                captureEvidenceSnapshot(monitorVideoEl)
              );
            }
            return;
          }

          if (personCount === 0) {
            absentStreak++;
            multiPersonStreak = 0;
            if (absentStreak >= 2) {
              if (onStatusChange) onStatusChange("Face Not Visible", "warning");
              if (onViolation && canTriggerViolation("candidate_absent")) {
                onViolation(
                  "candidate_absent",
                  "Candidate not visible in camera frame",
                  captureEvidenceSnapshot(monitorVideoEl)
                );
              }
            }
          } else if (personCount > 1) {
            multiPersonStreak++;
            absentStreak = 0;
            if (multiPersonStreak >= 2) {
              if (onStatusChange) onStatusChange("Multiple People", "danger");
              if (onViolation && canTriggerViolation("multiple_persons")) {
                onViolation(
                  "multiple_persons",
                  `${personCount} people detected in camera view`,
                  captureEvidenceSnapshot(monitorVideoEl)
                );
              }
            }
          } else {
            absentStreak = 0;
            multiPersonStreak = 0;
            if (onStatusChange) onStatusChange("AI Proctor Active", "ok");
            if (onBlockChange) onBlockChange(false);
          }
        } else {
          if (onStatusChange) onStatusChange("Camera Active", "ok");
          if (onBlockChange) onBlockChange(false);
        }
      } catch {
        // Ignore transient frame inference errors
      } finally {
        isScanning = false;
      }
    }, 1500);
  }

  function stopMonitoring() {
    if (monitorTimer) {
      clearInterval(monitorTimer);
      monitorTimer = null;
    }
    absentStreak = 0;
    multiPersonStreak = 0;
  }

  function stop() {
    stopMonitoring();
    if (activeStream) {
      activeStream.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {}
      });
      activeStream = null;
    }
  }

  global.CameraProctor = {
    requestCamera,
    hasLiveVideoTrack,
    startMonitoring,
    stopMonitoring,
    stop,
  };
})(window);
