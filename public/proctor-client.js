(function (global) {
  let activeStream = null;
  let frameTimer = null;
  let trackCheckTimer = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let isDisconnected = false;
  let isStopped = true;

  let captureCanvas = null;
  let captureCtx = null;

  let currentAttemptId = null;
  let currentAttemptToken = null;
  let onWarningCallback = null;
  let onTerminateCallback = null;
  let onStatusUICallback = null;

  // Focus-view WebRTC responder state
  let peerConnection = null;
  let activeFocusId = null;
  const shownWarningIds = new Set();

  const FRAME_WIDTH = 320;
  const FRAME_HEIGHT = 240;
  const FRAME_INTERVAL_MS = 3000;

  function describeCameraError(err) {
    if (!global.isSecureContext) {
      return "Camera access requires a secure HTTPS connection (or localhost). Please deploy/open this app over HTTPS.";
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return "Your browser does not support webcam access (getUserMedia). Please use a modern Chrome, Edge, Firefox, or Safari browser.";
    }
    const name = err?.name || "";
    if (name === "NotAllowedError" || name === "PermissionDeniedError") {
      return "Camera permission was denied or blocked by your browser. Click the camera/lock icon in the address bar, allow Camera access, and retry.";
    }
    if (name === "NotFoundError" || name === "DevicesNotFoundError") {
      return "No camera was detected on this device. Connect or enable a webcam and retry.";
    }
    if (name === "NotReadableError" || name === "TrackStartError") {
      return "Your camera is in use by another application or tab. Close other video apps and retry.";
    }
    if (name === "SecurityError") {
      return "Camera access is blocked by browser security settings. Ensure the site is served over HTTPS.";
    }
    return err?.message || "Unable to access camera. Check browser permissions and try again.";
  }

  function hasLiveTrack() {
    if (!activeStream) return false;
    const tracks = activeStream.getVideoTracks();
    if (!tracks || tracks.length === 0) return false;
    const t = tracks[0];
    return t.readyState === "live" && t.enabled;
  }

  async function requestCamera(previewVideoEl) {
    if (!global.isSecureContext) {
      throw new Error(describeCameraError({ name: "SecurityError" }));
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error(describeCameraError({ name: "Unsupported" }));
    }

    if (hasLiveTrack()) {
      if (previewVideoEl && previewVideoEl.srcObject !== activeStream) {
        previewVideoEl.srcObject = activeStream;
        await previewVideoEl.play().catch(() => {});
      }
      return activeStream;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 480 },
          height: { ideal: 360 },
          frameRate: { ideal: 12, max: 15 },
          facingMode: "user",
        },
        audio: false,
      });
      activeStream = stream;
      if (previewVideoEl) {
        previewVideoEl.srcObject = stream;
        await previewVideoEl.play().catch(() => {});
      }
      return stream;
    } catch (err) {
      throw new Error(describeCameraError(err));
    }
  }

  function captureCompressedFrame(videoEl) {
    try {
      if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth || !videoEl.videoHeight) {
        return null;
      }
      if (!captureCanvas) {
        captureCanvas = document.createElement("canvas");
        captureCanvas.width = FRAME_WIDTH;
        captureCanvas.height = FRAME_HEIGHT;
        captureCtx = captureCanvas.getContext("2d");
      }
      captureCtx.drawImage(videoEl, 0, 0, FRAME_WIDTH, FRAME_HEIGHT);
      return captureCanvas.toDataURL("image/jpeg", 0.45);
    } catch {
      return null;
    }
  }

  async function notifyCameraStatus(cameraStatus, connectionHealth) {
    if (!currentAttemptId || !currentAttemptToken || isStopped) return;
    try {
      const res = await fetch("/api/proctor/status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          attemptId: currentAttemptId,
          attemptToken: currentAttemptToken,
          cameraStatus,
          connectionHealth,
        }),
      });
      const data = await res.json().catch(() => ({}));
      handleServerSignals(data);
    } catch {}
  }

  function handleServerSignals(data) {
    if (!data || isStopped) return;
    if (data.terminated) {
      if (onTerminateCallback) {
        onTerminateCallback(data.terminationReason || "Session terminated by admin.");
      }
      return;
    }
    if (Array.isArray(data.pendingWarnings) && data.pendingWarnings.length > 0) {
      const unseen = data.pendingWarnings.filter((w) => w && w.id && !shownWarningIds.has(w.id));
      if (unseen.length > 0) {
        unseen.forEach((w) => shownWarningIds.add(w.id));
        if (onWarningCallback) onWarningCallback(unseen);
        fetch("/api/proctor/warning-ack", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            attemptId: currentAttemptId,
            attemptToken: currentAttemptToken,
            warningIds: unseen.map((w) => w.id),
          }),
        }).catch(() => {});
      }
    }
    if (data.webrtcRequest && data.webrtcRequest.focusId) {
      handleWebRtcOffer(data.webrtcRequest);
    }
  }

  function closePeerConnection() {
    if (peerConnection) {
      try {
        peerConnection.close();
      } catch {}
      peerConnection = null;
    }
    activeFocusId = null;
  }

  async function handleWebRtcOffer(req) {
    if (!hasLiveTrack() || !req.focusId || !req.offer) return;
    if (activeFocusId === req.focusId && peerConnection) return;

    closePeerConnection();
    activeFocusId = req.focusId;

    try {
      const iceRes = await fetch(
        `/api/proctor/ice-config?attemptId=${encodeURIComponent(
          currentAttemptId
        )}&attemptToken=${encodeURIComponent(currentAttemptToken)}`
      );
      const iceData = await iceRes.json().catch(() => ({}));
      const iceServers = Array.isArray(iceData.iceServers)
        ? iceData.iceServers
        : [{ urls: "stun:stun.l.google.com:19302" }];

      const pc = new RTCPeerConnection({ iceServers });
      peerConnection = pc;

      activeStream.getVideoTracks().forEach((track) => {
        pc.addTrack(track, activeStream);
      });

      pc.onicecandidate = (event) => {
        if (event.candidate && !isStopped && activeFocusId === req.focusId) {
          fetch("/api/proctor/student-signal", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              attemptId: currentAttemptId,
              attemptToken: currentAttemptToken,
              focusId: req.focusId,
              candidate: event.candidate.toJSON(),
            }),
          }).catch(() => {});
        }
      };

      pc.onconnectionstatechange = () => {
        if (["failed", "closed", "disconnected"].includes(pc.connectionState)) {
          if (peerConnection === pc) closePeerConnection();
        }
      };

      await pc.setRemoteDescription(new RTCSessionDescription(req.offer));
      if (Array.isArray(req.adminCandidates)) {
        for (const cand of req.adminCandidates) {
          await pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
        }
      }

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);

      await fetch("/api/proctor/student-signal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          attemptId: currentAttemptId,
          attemptToken: currentAttemptToken,
          focusId: req.focusId,
          answer: pc.localDescription.toJSON(),
        }),
      });
    } catch {
      closePeerConnection();
    }
  }

  function bindTrackListeners(previewVideoEl) {
    if (!activeStream) return;
    const track = activeStream.getVideoTracks()[0];
    if (!track) return;

    track.onended = () => handleDisconnect(previewVideoEl);
    track.onmute = () => {
      // Confirm brief hardware init settles before flagging mute
      setTimeout(() => {
        if (!isStopped && track.muted) {
          handleDisconnect(previewVideoEl);
        }
      }, 1500);
    };
  }

  function handleDisconnect(previewVideoEl) {
    if (isStopped || isDisconnected) return;
    isDisconnected = true;
    closePeerConnection();
    if (onStatusUICallback) {
      onStatusUICallback("disconnected", "Camera Disconnected — attempting reconnection...");
    }
    notifyCameraStatus("disconnected", "offline");
    scheduleReconnect(previewVideoEl);
  }

  function scheduleReconnect(previewVideoEl) {
    if (isStopped || reconnectTimer) return;
    const delayMs = Math.min(10000, 2000 * Math.pow(2, reconnectAttempt));
    reconnectAttempt++;

    reconnectTimer = setTimeout(async () => {
      reconnectTimer = null;
      if (isStopped) return;
      try {
        if (activeStream) {
          activeStream.getTracks().forEach((t) => {
            try {
              t.stop();
            } catch {}
          });
          activeStream = null;
        }
        await requestCamera(previewVideoEl);
        bindTrackListeners(previewVideoEl);
        isDisconnected = false;
        reconnectAttempt = 0;
        if (onStatusUICallback) {
          onStatusUICallback("live", "Camera Live");
        }
        notifyCameraStatus("live", "good");
      } catch {
        if (!isStopped && isDisconnected) {
          scheduleReconnect(previewVideoEl);
        }
      }
    }, delayMs);
  }

  async function manualReconnect(previewVideoEl) {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    reconnectAttempt = 0;
    if (activeStream) {
      activeStream.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {}
      });
      activeStream = null;
    }
    await requestCamera(previewVideoEl);
    bindTrackListeners(previewVideoEl);
    isDisconnected = false;
    if (onStatusUICallback) onStatusUICallback("live", "Camera Live");
    notifyCameraStatus("live", "good");
  }

  function startSession({
    attemptId,
    attemptToken,
    previewVideoEl,
    onWarning,
    onTerminate,
    onStatusUI,
  }) {
    stopMonitoringTimers();
    isStopped = false;
    currentAttemptId = attemptId;
    currentAttemptToken = attemptToken;
    onWarningCallback = onWarning || null;
    onTerminateCallback = onTerminate || null;
    onStatusUICallback = onStatusUI || null;

    if (hasLiveTrack()) {
      isDisconnected = false;
      if (previewVideoEl) {
        previewVideoEl.srcObject = activeStream;
        previewVideoEl.play().catch(() => {});
      }
      bindTrackListeners(previewVideoEl);
      if (onStatusUICallback) onStatusUICallback("live", "Camera Live");
      notifyCameraStatus("live", "good");
    } else {
      handleDisconnect(previewVideoEl);
    }

    // Periodic snapshot upload (every 3s) + check for admin warnings/termination/WebRTC
    const uploadTick = async () => {
      if (isStopped || !currentAttemptId || !currentAttemptToken) return;
      const live = hasLiveTrack();
      const frameDataUrl = live ? captureCompressedFrame(previewVideoEl) : null;
      const status = live ? "live" : "disconnected";
      const health = live ? "good" : "offline";

      try {
        const res = await fetch("/api/proctor/frame", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            attemptId: currentAttemptId,
            attemptToken: currentAttemptToken,
            frameDataUrl,
            cameraStatus: status,
            connectionHealth: health,
          }),
        });
        const data = await res.json().catch(() => ({}));
        handleServerSignals(data);
      } catch {
        if (onStatusUICallback && live) {
          onStatusUICallback("degraded", "Network Slow");
        }
      }
    };

    uploadTick();
    frameTimer = setInterval(uploadTick, FRAME_INTERVAL_MS);

    trackCheckTimer = setInterval(() => {
      if (isStopped) return;
      if (!hasLiveTrack() && !isDisconnected) {
        handleDisconnect(previewVideoEl);
      }
    }, 2000);
  }

  function stopMonitoringTimers() {
    if (frameTimer) {
      clearInterval(frameTimer);
      frameTimer = null;
    }
    if (trackCheckTimer) {
      clearInterval(trackCheckTimer);
      trackCheckTimer = null;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function stop() {
    isStopped = true;
    stopMonitoringTimers();
    closePeerConnection();
    if (activeStream) {
      activeStream.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {}
      });
      activeStream = null;
    }
    currentAttemptId = null;
    currentAttemptToken = null;
  }

  global.ProctorClient = {
    requestCamera,
    manualReconnect,
    hasLiveTrack,
    describeCameraError,
    startSession,
    stop,
  };
})(window);
