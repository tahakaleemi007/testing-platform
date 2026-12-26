(function (global) {
  let activeStream = null;
  let detectorModel = null;
  let detectorLoading = false;
  let monitorTimer = null;
  let hiddenCanvas = null;
  let hiddenCtx = null;

  // Frame analysis state for hand movement & camera-in-front detection
  let prevLumaFrame = null;
  let baselineLumaFrame = null;
  let baselineBrightRatio = 0;
  let absentStreak = 0;
  let multiPersonStreak = 0;
  let handMotionStreak = 0;
  let cameraFrontStreak = 0;

  const FRAME_W = 96;
  const FRAME_H = 72;
  const SCAN_INTERVAL_MS = 1000;
  const VIOLATION_COOLDOWN_MS = 7000;
  const lastViolationAt = new Map();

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
      // Fallback: pure-canvas motion, hand-raise & camera-in-front heuristics still run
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

  function sampleLumaFrame(videoEl) {
    if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth || !videoEl.videoHeight) {
      return null;
    }
    if (!hiddenCanvas) {
      hiddenCanvas = document.createElement("canvas");
      hiddenCanvas.width = FRAME_W;
      hiddenCanvas.height = FRAME_H;
      hiddenCtx = hiddenCanvas.getContext("2d", { willReadFrequently: true });
    }
    hiddenCtx.drawImage(videoEl, 0, 0, FRAME_W, FRAME_H);
    const data = hiddenCtx.getImageData(0, 0, FRAME_W, FRAME_H).data;
    const luma = new Float32Array(FRAME_W * FRAME_H);

    let sum = 0;
    let sumSq = 0;
    for (let p = 0, i = 0; p < luma.length; p++, i += 4) {
      const y = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      luma[p] = y;
      sum += y;
      sumSq += y * y;
    }
    const mean = sum / luma.length;
    const variance = Math.max(0, sumSq / luma.length - mean * mean);
    return { luma, mean, stdDev: Math.sqrt(variance) };
  }

  /**
   * Analyzes hand/arm motion in the lower/mid frame and central camera/object intrusion
   * (e.g. a phone or handheld camera held up in front of the screen).
   */
  function analyzeFrameMotionAndObstruction(frame) {
    const { luma } = frame;
    const totalPixels = FRAME_W * FRAME_H;

    // Initialize resting baseline on first clear frame
    if (!baselineLumaFrame) {
      baselineLumaFrame = new Float32Array(luma);
      let baseBright = 0;
      for (let p = 0; p < totalPixels; p++) {
        if (luma[p] > 235) baseBright++;
      }
      baselineBrightRatio = baseBright / totalPixels;
    }

    // 1. Hand/arm motion in lower & mid zones (y >= 35% of frame)
    let handZonePixels = 0;
    let handZoneMoved = 0;
    if (prevLumaFrame) {
      const startRow = Math.floor(FRAME_H * 0.35);
      for (let y = startRow; y < FRAME_H; y++) {
        for (let x = 0; x < FRAME_W; x++) {
          const idx = y * FRAME_W + x;
          handZonePixels++;
          if (Math.abs(luma[idx] - prevLumaFrame[idx]) > 24) {
            handZoneMoved++;
          }
        }
      }
    }
    const handMotionRatio = handZonePixels > 0 ? handZoneMoved / handZonePixels : 0;

    // 2. Center-screen camera/object intrusion + glare/lens flare check (x: 20%..80%, y: 15%..85%)
    const minX = Math.floor(FRAME_W * 0.2);
    const maxX = Math.floor(FRAME_W * 0.8);
    const minY = Math.floor(FRAME_H * 0.15);
    const maxY = Math.floor(FRAME_H * 0.85);
    let centerPixels = 0;
    let centerChanged = 0;
    let centerBright = 0;
    let centerEdgeCount = 0;

    for (let y = minY; y < maxY; y++) {
      for (let x = minX; x < maxX; x++) {
        const idx = y * FRAME_W + x;
        centerPixels++;
        if (Math.abs(luma[idx] - baselineLumaFrame[idx]) > 34) {
          centerChanged++;
        }
        if (luma[idx] > 235) {
          centerBright++;
        }
        if (x + 1 < maxX && Math.abs(luma[idx] - luma[idx + 1]) > 28) {
          centerEdgeCount++;
        }
      }
    }

    const centerChangeRatio = centerPixels > 0 ? centerChanged / centerPixels : 0;
    const centerBrightRatio = centerPixels > 0 ? centerBright / centerPixels : 0;
    const centerEdgeRatio = centerPixels > 0 ? centerEdgeCount / centerPixels : 0;
    const brightDelta = centerBrightRatio - baselineBrightRatio;

    prevLumaFrame = new Float32Array(luma);

    // Slowly adapt baseline only when scene is calm (no large hand motion or intrusion)
    if (handMotionRatio < 0.08 && centerChangeRatio < 0.22 && brightDelta < 0.05) {
      for (let p = 0; p < totalPixels; p++) {
        baselineLumaFrame[p] = baselineLumaFrame[p] * 0.96 + luma[p] * 0.04;
      }
      baselineBrightRatio = baselineBrightRatio * 0.96 + centerBrightRatio * 0.04;
    }

    return {
      handMotionRatio,
      centerChangeRatio,
      brightDelta,
      centerEdgeRatio,
    };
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

        const frame = sampleLumaFrame(monitorVideoEl);
        if (frame && (frame.mean < 10 || frame.stdDev < 3.5)) {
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

        const motion = frame ? analyzeFrameMotionAndObstruction(frame) : null;

        // AI Object Detection (detects phones, rear phone camera bodies, people)
        if (detectorModel && monitorVideoEl.readyState >= 2) {
          const predictions = await detectorModel.detect(monitorVideoEl);
          const phoneHit = predictions.find(
            (p) =>
              (p.class === "cell phone" && p.score >= 0.4) ||
              (p.class === "remote" && p.score >= 0.55)
          );
          const screenDeviceHit = predictions.find(
            (p) => (p.class === "tv" || p.class === "laptop") && p.score >= 0.65
          );
          const personCount = predictions.filter(
            (p) => p.class === "person" && p.score >= 0.45
          ).length;

          if (phoneHit || screenDeviceHit) {
            absentStreak = 0;
            multiPersonStreak = 0;
            cameraFrontStreak = 0;
            const hit = phoneHit || screenDeviceHit;
            const label =
              hit.class === "cell phone" || hit.class === "remote"
                ? "Phone / Camera Detected in Front of Screen"
                : "External Screen / Device Detected";
            if (onStatusChange) onStatusChange("Camera/Phone Detected!", "danger");
            if (onBlockChange) {
              onBlockChange(
                true,
                label,
                "A phone or camera device was detected in front of the screen. Remove it immediately to continue."
              );
            }
            const evType = phoneHit ? "phone_detected" : "camera_in_front";
            if (onViolation && canTriggerViolation(evType)) {
              onViolation(
                evType,
                `${label} (${hit.class}, ${Math.round(hit.score * 100)}% confidence)`,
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
          }
        }

        // Optical Camera-in-Front-of-Screen Heuristic (screen glare / close foreground obstruction)
        if (motion) {
          const looksLikeCameraInFront =
            (motion.centerChangeRatio >= 0.36 && motion.centerEdgeRatio >= 0.08) ||
            (motion.brightDelta >= 0.09 && motion.centerChangeRatio >= 0.22);

          if (looksLikeCameraInFront) {
            cameraFrontStreak++;
          } else {
            cameraFrontStreak = Math.max(0, cameraFrontStreak - 1);
          }

          if (cameraFrontStreak >= 2) {
            if (onStatusChange) onStatusChange("Device in Front!", "danger");
            if (onBlockChange) {
              onBlockChange(
                true,
                "Device / Camera Detected in Front of Screen",
                "An object or bright screen/camera glare was detected in front of your screen. Clear the view to continue."
              );
            }
            if (onViolation && canTriggerViolation("camera_in_front")) {
              onViolation(
                "camera_in_front",
                "Suspected camera or bright screen held in front of display",
                captureEvidenceSnapshot(monitorVideoEl)
              );
            }
            return;
          }

          // Hand Movement Detection (hand/arm raised or rapid sustained motion in hand zone)
          if (motion.handMotionRatio >= 0.18) {
            handMotionStreak++;
          } else {
            handMotionStreak = Math.max(0, handMotionStreak - 1);
          }

          if (motion.handMotionRatio >= 0.28 || handMotionStreak >= 2) {
            if (onStatusChange) onStatusChange("Hand Motion Alert", "warning");
            if (onViolation && canTriggerViolation("hand_movement")) {
              onViolation(
                "hand_movement",
                `Suspicious hand movement detected (${Math.round(motion.handMotionRatio * 100)}% motion)`,
                captureEvidenceSnapshot(monitorVideoEl)
              );
            }
            handMotionStreak = 0;
            return;
          }
        }

        if (onStatusChange) {
          onStatusChange(detectorModel ? "AI Proctor Active" : "Camera Proctor Active", "ok");
        }
        if (onBlockChange) onBlockChange(false);
      } catch {
        // Ignore transient inference errors
      } finally {
        isScanning = false;
      }
    }, SCAN_INTERVAL_MS);
  }

  function stopMonitoring() {
    if (monitorTimer) {
      clearInterval(monitorTimer);
      monitorTimer = null;
    }
    prevLumaFrame = null;
    baselineLumaFrame = null;
    baselineBrightRatio = 0;
    absentStreak = 0;
    multiPersonStreak = 0;
    handMotionStreak = 0;
    cameraFrontStreak = 0;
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
