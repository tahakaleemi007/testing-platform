(function (global) {
  let activeStream = null;
  let heartbeatTimer = null;
  let trackCheckTimer = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let isDisconnected = false;
  let isStopped = true;
  let isPaused = false;

  let currentAttemptId = null;
  let currentAttemptToken = null;
  let previewVideoRef = null;
  let captureCanvas = null;
  let captureCtx = null;
  let onWarningCallback = null;
  let onTerminateCallback = null;
  let onStatusUICallback = null;

  // Live WebRTC peer state
  let cachedIceServers = null;
  let peerConnection = null;
  let activeViewerId = null;
  let activeOfferSignature = null;
  let appliedAdminCandidateCount = 0;
  let isNegotiatingViewerId = null;
  let lastFrameUploadAt = 0;
  let disconnectGraceTimer = null;
  const shownWarningIds = new Set();

  // Continuous HTTP MediaRecorder video relay fallback (used only when WebRTC P2P cannot connect)
  let mediaRecorder = null;
  let activeVideoStreamId = null;
  let firstVideoChunkAcked = false;
  let videoChunkSeq = 0;
  let videoUploadQueue = Promise.resolve();
  let lastServerSyncAt = 0;

  // Continuous low-res frame loop (used during startup & on browsers without WebM MSE like Safari)
  let fastFrameActive = false;
  let fastFrameTimer = null;
  let supportsWebpEncode = null;

  const HEARTBEAT_FAST_MS = 600;
  const HEARTBEAT_STEADY_MS = 2500;
  const FRAME_FALLBACK_INTERVAL_MS = 2500;
  const FAST_FRAME_LOOP_GAP_MS = 180;
  const VIDEO_CHUNK_TIMESLICE_MS = 400;

  async function fetchWithTimeout(url, options = {}, timeoutMs = 5000) {
    if (typeof AbortController === "undefined") {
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
          width: { ideal: 320, max: 480 },
          height: { ideal: 240, max: 360 },
          frameRate: { ideal: 15, max: 15 },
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

  async function ensureIceServers() {
    if (cachedIceServers) return cachedIceServers;
    try {
      const iceRes = await fetchWithTimeout(
        `/api/proctor/ice-config?attemptId=${encodeURIComponent(
          currentAttemptId
        )}&attemptToken=${encodeURIComponent(currentAttemptToken)}`,
        {},
        4500
      );
      const iceData = await iceRes.json().catch(() => ({}));
      if (Array.isArray(iceData.iceServers) && iceData.iceServers.length > 0) {
        cachedIceServers = iceData.iceServers;
        return cachedIceServers;
      }
    } catch {}
    return [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" },
    ];
  }

  function isWebRtcConnected() {
    return Boolean(
      peerConnection &&
        (peerConnection.connectionState === "connected" ||
          peerConnection.iceConnectionState === "connected" ||
          peerConnection.iceConnectionState === "completed")
    );
  }

  function pickRecorderMimeType() {
    if (typeof MediaRecorder === "undefined") return "";
    const candidates = [
      "video/webm;codecs=vp8",
      "video/webm;codecs=vp9",
      "video/webm",
    ];
    for (const mime of candidates) {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    }
    return "";
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const res = String(reader.result || "");
        const idx = res.indexOf(",");
        resolve(idx >= 0 ? res.slice(idx + 1) : res);
      };
      reader.onerror = () => reject(reader.error || new Error("Blob read failed"));
      reader.readAsDataURL(blob);
    });
  }

  function stopVideoRelay() {
    if (mediaRecorder) {
      try {
        if (mediaRecorder.state !== "inactive") {
          mediaRecorder.ondataavailable = null;
          mediaRecorder.stop();
        }
      } catch {}
      mediaRecorder = null;
    }
    activeVideoStreamId = null;
    firstVideoChunkAcked = false;
    videoChunkSeq = 0;
    videoUploadQueue = Promise.resolve();
  }

  function startVideoRelay(streamId) {
    if (
      !streamId ||
      typeof MediaRecorder === "undefined" ||
      !hasLiveTrack() ||
      isStopped ||
      isPaused ||
      isWebRtcConnected()
    ) {
      return;
    }
    if (activeVideoStreamId === streamId && mediaRecorder && mediaRecorder.state === "recording") {
      return;
    }

    stopVideoRelay();
    activeVideoStreamId = streamId;
    firstVideoChunkAcked = false;
    videoChunkSeq = 0;

    const mimeType = pickRecorderMimeType();
    if (!mimeType) return;
    let rec;
    try {
      rec = new MediaRecorder(activeStream, {
        ...(mimeType ? { mimeType } : {}),
        videoBitsPerSecond: 85000,
      });
    } catch {
      activeVideoStreamId = null;
      return;
    }
    mediaRecorder = rec;
    const chosenMime = rec.mimeType || mimeType || "video/webm;codecs=vp8";

    const postChunkWithRetry = async (payloadStr) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const res = await fetchWithTimeout(
            "/api/proctor/video-chunk",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: payloadStr,
            },
            5000
          );
          if (res.status >= 500 && attempt === 0) {
            await new Promise((r) => setTimeout(r, 150));
            continue;
          }
          return res;
        } catch (err) {
          if (attempt === 0) {
            await new Promise((r) => setTimeout(r, 150));
            continue;
          }
          throw err;
        }
      }
    };

    rec.ondataavailable = (event) => {
      if (!event.data || event.data.size === 0) return;
      if (isStopped || isPaused || activeVideoStreamId !== streamId || isWebRtcConnected()) {
        return;
      }
      const seq = videoChunkSeq++;
      const blob = event.data;

      videoUploadQueue = videoUploadQueue
        .then(async () => {
          if (isStopped || isPaused || activeVideoStreamId !== streamId || isWebRtcConnected()) {
            return;
          }
          const base64Data = await blobToBase64(blob);
          const payloadStr = JSON.stringify({
            attemptId: currentAttemptId,
            attemptToken: currentAttemptToken,
            streamId,
            seq,
            mimeType: chosenMime,
            data: base64Data,
          });
          const res = await postChunkWithRetry(payloadStr);
          lastServerSyncAt = Date.now();
          const data = await res.json().catch(() => ({}));
          if (res.status === 409) {
            stopVideoRelay();
            if (data.videoStreamRequest?.active && data.videoStreamRequest.streamId) {
              startVideoRelay(data.videoStreamRequest.streamId);
            }
            return;
          }
          if (!res.ok) {
            throw new Error(data.error || "Chunk upload failed");
          }
          if (seq >= 0) {
            firstVideoChunkAcked = true;
            stopFastFrameLoop();
          }
          handleServerSignals(data);
        })
        .catch(() => {
          // On unrecoverable chunk failure, cleanly drop relay so continuous fast-frames or clean restart recovers immediately
          if (activeVideoStreamId === streamId) {
            stopVideoRelay();
            startFastFrameLoop();
          }
        });
    };

    try {
      rec.start(VIDEO_CHUNK_TIMESLICE_MS);
    } catch {
      stopVideoRelay();
    }
  }

  function closePeerConnection() {
    if (disconnectGraceTimer) {
      clearTimeout(disconnectGraceTimer);
      disconnectGraceTimer = null;
    }
    if (peerConnection) {
      try {
        peerConnection.close();
      } catch {}
      peerConnection = null;
    }
    activeViewerId = null;
    activeOfferSignature = null;
    appliedAdminCandidateCount = 0;
    isNegotiatingViewerId = null;
  }

  function captureFallbackFrame() {
    try {
      const v = previewVideoRef;
      if (!v || v.readyState < 2 || !v.videoWidth || !v.videoHeight) return null;
      if (!captureCanvas) {
        captureCanvas = document.createElement("canvas");
        captureCanvas.width = 192;
        captureCanvas.height = 144;
        captureCtx = captureCanvas.getContext("2d");
      }
      captureCtx.drawImage(v, 0, 0, 192, 144);
      if (supportsWebpEncode === null) {
        const probe = captureCanvas.toDataURL("image/webp", 0.32);
        supportsWebpEncode = probe.startsWith("data:image/webp;base64,");
        if (supportsWebpEncode) return probe;
      } else if (supportsWebpEncode) {
        return captureCanvas.toDataURL("image/webp", 0.32);
      }
      return captureCanvas.toDataURL("image/jpeg", 0.34);
    } catch {
      return null;
    }
  }

  function stopFastFrameLoop() {
    fastFrameActive = false;
    if (fastFrameTimer) {
      clearTimeout(fastFrameTimer);
      fastFrameTimer = null;
    }
  }

  function startFastFrameLoop() {
    if (
      fastFrameActive ||
      isStopped ||
      isPaused ||
      isDisconnected ||
      !hasLiveTrack() ||
      isWebRtcConnected() ||
      (activeVideoStreamId && firstVideoChunkAcked)
    ) {
      return;
    }
    fastFrameActive = true;

    const step = async () => {
      if (
        !fastFrameActive ||
        isStopped ||
        isPaused ||
        isDisconnected ||
        !hasLiveTrack() ||
        isWebRtcConnected() ||
        (activeVideoStreamId && firstVideoChunkAcked)
      ) {
        stopFastFrameLoop();
        return;
      }

      const frameDataUrl = captureFallbackFrame();
      if (frameDataUrl) {
        lastFrameUploadAt = Date.now();
        try {
          const res = await fetchWithTimeout(
            "/api/proctor/frame",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                attemptId: currentAttemptId,
                attemptToken: currentAttemptToken,
                frameDataUrl,
                cameraStatus: "live",
                connectionHealth: "good",
              }),
            },
            4500
          );
          lastServerSyncAt = Date.now();
          const data = await res.json().catch(() => ({}));
          handleServerSignals(data);
        } catch {}
      }

      if (!fastFrameActive || isStopped || isPaused) return;
      fastFrameTimer = setTimeout(step, FAST_FRAME_LOOP_GAP_MS);
    };

    step();
  }

  async function applyNewAdminCandidates(pc, adminCandidates) {
    if (!pc || !pc.remoteDescription || !Array.isArray(adminCandidates)) return;
    if (adminCandidates.length <= appliedAdminCandidateCount) return;
    const nextBatch = adminCandidates.slice(appliedAdminCandidateCount);
    appliedAdminCandidateCount = adminCandidates.length;
    for (const cand of nextBatch) {
      await pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
    }
  }

  async function handleWebRtcRequest(req) {
    if (!hasLiveTrack() || !req || !req.offer) return;
    const targetViewerId = req.viewerId || req.focusId;
    if (!targetViewerId) return;
    const offerSig = `${targetViewerId}:${req.offerId || req.offer?.sdp || ""}`;

    // If already connected or negotiating for this exact offer, only apply new ICE candidates
    if (
      (activeViewerId === targetViewerId || isNegotiatingViewerId === targetViewerId) &&
      activeOfferSignature === offerSig &&
      peerConnection &&
      peerConnection.connectionState !== "failed" &&
      peerConnection.connectionState !== "closed"
    ) {
      await applyNewAdminCandidates(peerConnection, req.adminCandidates);
      return;
    }

    closePeerConnection();
    activeViewerId = targetViewerId;
    activeOfferSignature = offerSig;
    isNegotiatingViewerId = targetViewerId;

    try {
      const iceServers = await ensureIceServers();
      if (isStopped || activeOfferSignature !== offerSig || !hasLiveTrack()) return;

      const pc = new RTCPeerConnection({ iceServers, iceCandidatePoolSize: 6 });
      peerConnection = pc;

      const gatheredBatch = [];
      let initialBatchSent = false;

      activeStream.getVideoTracks().forEach((track) => {
        const sender = pc.addTrack(track, activeStream);
        // Cap bitrate at ~180 kbps / 15 fps so 20 concurrent feeds stay smooth on admin dashboard
        try {
          const params = sender.getParameters();
          if (!params.encodings || params.encodings.length === 0) {
            params.encodings = [{}];
          }
          params.encodings[0].maxBitrate = 180000;
          params.encodings[0].maxFramerate = 15;
          sender.setParameters(params).catch(() => {});
        } catch {}
      });

      pc.onicecandidate = (event) => {
        if (!event.candidate || isStopped || activeOfferSignature !== offerSig) return;
        const jsonCand = event.candidate.toJSON();
        if (!initialBatchSent) {
          gatheredBatch.push(jsonCand);
        } else {
          fetch("/api/proctor/student-signal", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              attemptId: currentAttemptId,
              attemptToken: currentAttemptToken,
              viewerId: targetViewerId,
              offerId: req.offerId || "",
              candidate: jsonCand,
            }),
          }).catch(() => {});
        }
      };

      pc.onconnectionstatechange = () => {
        if (peerConnection !== pc) return;
        if (pc.connectionState === "connected") {
          if (disconnectGraceTimer) {
            clearTimeout(disconnectGraceTimer);
            disconnectGraceTimer = null;
          }
          // Stop HTTP relay & fast-frame loops once direct WebRTC video is live
          stopVideoRelay();
          stopFastFrameLoop();
        } else if (pc.connectionState === "disconnected") {
          if (!disconnectGraceTimer) {
            disconnectGraceTimer = setTimeout(() => {
              disconnectGraceTimer = null;
              if (peerConnection === pc && pc.connectionState === "disconnected") {
                closePeerConnection();
              }
            }, 4000);
          }
        } else if (pc.connectionState === "failed" || pc.connectionState === "closed") {
          closePeerConnection();
        }
      };

      await pc.setRemoteDescription(new RTCSessionDescription(req.offer));
      await applyNewAdminCandidates(pc, req.adminCandidates);

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);

      // Gather initial ICE candidates up to 450ms; additional candidates trickle cleanly via /status & /frame
      await new Promise((resolve) => {
        if (pc.iceGatheringState === "complete") {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, 450);
        pc.addEventListener(
          "icegatheringstatechange",
          () => {
            if (pc.iceGatheringState === "complete") {
              clearTimeout(timer);
              resolve();
            }
          },
          { once: true }
        );
      });

      if (isStopped || activeOfferSignature !== offerSig) return;

      initialBatchSent = true;
      await fetch("/api/proctor/student-signal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          attemptId: currentAttemptId,
          attemptToken: currentAttemptToken,
          viewerId: targetViewerId,
          offerId: req.offerId || "",
          answer: pc.localDescription.toJSON(),
          candidates: gatheredBatch,
        }),
      });
    } catch {
      if (activeOfferSignature === offerSig) closePeerConnection();
    } finally {
      if (isNegotiatingViewerId === targetViewerId) {
        isNegotiatingViewerId = null;
      }
    }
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
    if (data.webrtcRequest) {
      handleWebRtcRequest(data.webrtcRequest);
    }
    if (data.videoStreamRequest?.active && data.videoStreamRequest.streamId) {
      if (!isWebRtcConnected()) {
        startVideoRelay(data.videoStreamRequest.streamId);
      } else if (activeVideoStreamId) {
        stopVideoRelay();
      }
    } else if (activeVideoStreamId) {
      stopVideoRelay();
    }
    if (data.fastFrameRequest?.active && !isWebRtcConnected() && !(activeVideoStreamId && firstVideoChunkAcked)) {
      startFastFrameLoop();
    } else if (
      fastFrameActive &&
      (!data.fastFrameRequest?.active || isWebRtcConnected() || (activeVideoStreamId && firstVideoChunkAcked))
    ) {
      stopFastFrameLoop();
    }
  }

  async function sendStatusHeartbeat(cameraStatus, connectionHealth, { force = false } = {}) {
    if (!currentAttemptId || !currentAttemptToken || isStopped || isPaused) return;
    const webrtcUp = isWebRtcConnected();

    // Avoid redundant /status requests if fast-frame or video-chunk loop just synced within 500ms
    if (!force && cameraStatus === "live" && Date.now() - lastServerSyncAt < 500) {
      return;
    }

    const nowMs = Date.now();
    const shouldUploadFallbackFrame =
      cameraStatus === "live" &&
      !webrtcUp &&
      !(activeVideoStreamId && firstVideoChunkAcked) &&
      nowMs - lastFrameUploadAt >= FRAME_FALLBACK_INTERVAL_MS;

    const frameDataUrl = shouldUploadFallbackFrame ? captureFallbackFrame() : null;
    if (frameDataUrl) {
      lastFrameUploadAt = nowMs;
      try {
        const frameRes = await fetchWithTimeout(
          "/api/proctor/frame",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              attemptId: currentAttemptId,
              attemptToken: currentAttemptToken,
              frameDataUrl,
              cameraStatus,
              connectionHealth,
            }),
          },
          4500
        );
        lastServerSyncAt = Date.now();
        const frameData = await frameRes.json().catch(() => ({}));
        handleServerSignals(frameData);
        return;
      } catch {
        if (onStatusUICallback && hasLiveTrack()) {
          onStatusUICallback("degraded", "Network Slow");
        }
        return;
      }
    }

    try {
      const res = await fetchWithTimeout(
        "/api/proctor/status",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            attemptId: currentAttemptId,
            attemptToken: currentAttemptToken,
            cameraStatus,
            connectionHealth,
          }),
        },
        4500
      );
      lastServerSyncAt = Date.now();
      const data = await res.json().catch(() => ({}));
      handleServerSignals(data);
    } catch {
      if (onStatusUICallback && hasLiveTrack()) {
        onStatusUICallback("degraded", "Network Slow");
      }
    }
  }

  function bindTrackListeners(previewVideoEl) {
    if (!activeStream) return;
    const track = activeStream.getVideoTracks()[0];
    if (!track) return;

    track.onended = () => handleDisconnect(previewVideoEl);
    track.onmute = () => {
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
    lastFrameUploadAt = 0;
    stopFastFrameLoop();
    stopVideoRelay();
    closePeerConnection();
    if (onStatusUICallback) {
      onStatusUICallback("disconnected", "Camera Disconnected — attempting reconnection...");
    }
    sendStatusHeartbeat("disconnected", "offline");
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
        sendStatusHeartbeat("live", "good");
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
    sendStatusHeartbeat("live", "good");
  }

  function scheduleNextHeartbeat() {
    if (isStopped) return;
    if (heartbeatTimer) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
    }
    const isConnected = peerConnection && peerConnection.connectionState === "connected";
    const delay = isConnected ? HEARTBEAT_STEADY_MS : HEARTBEAT_FAST_MS;

    heartbeatTimer = setTimeout(async () => {
      heartbeatTimer = null;
      if (isStopped) return;
      const live = hasLiveTrack();
      await sendStatusHeartbeat(live ? "live" : "disconnected", live ? "good" : "offline");
      scheduleNextHeartbeat();
    }, delay);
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
    previewVideoRef = previewVideoEl || null;
    onWarningCallback = onWarning || null;
    onTerminateCallback = onTerminate || null;
    onStatusUICallback = onStatusUI || null;

    ensureIceServers();

    if (hasLiveTrack()) {
      isDisconnected = false;
      if (previewVideoEl) {
        previewVideoEl.srcObject = activeStream;
        previewVideoEl.play().catch(() => {});
      }
      bindTrackListeners(previewVideoEl);
      if (onStatusUICallback) onStatusUICallback("live", "Camera Live");
      sendStatusHeartbeat("live", "good");
    } else {
      handleDisconnect(previewVideoEl);
    }

    scheduleNextHeartbeat();

    trackCheckTimer = setInterval(() => {
      if (isStopped) return;
      if (!hasLiveTrack() && !isDisconnected) {
        handleDisconnect(previewVideoEl);
      }
    }, 1500);
  }

  function stopMonitoringTimers() {
    if (heartbeatTimer) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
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
    stopFastFrameLoop();
    stopVideoRelay();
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
    previewVideoRef = null;
    cachedIceServers = null;
    lastFrameUploadAt = 0;
  }

  function setPaused(paused) {
    isPaused = Boolean(paused);
    if (isPaused) {
      stopFastFrameLoop();
      stopVideoRelay();
    }
  }

  global.ProctorClient = {
    requestCamera,
    manualReconnect,
    hasLiveTrack,
    describeCameraError,
    startSession,
    setPaused,
    stop,
  };
})(window);
