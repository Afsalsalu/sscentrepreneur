const pageData = document.body?.dataset || {};
const config = Object.freeze({
    submitUrl: pageData.submitUrl || "",
    dashboardUrl: pageData.dashboardUrl || "",
    identityVerificationUrl: pageData.identityVerificationUrl || "",
    mediapipePackageUrl: pageData.mediapipePackageUrl || "",
    mediapipeWasmUrl: pageData.mediapipeWasmUrl || "",
    faceLandmarkerModelUrl: pageData.faceLandmarkerModelUrl || "",
});

const TEMPORARY_CONNECTION_MESSAGE =
    "A temporary connection issue occurred. Please continue your exam or try again.";
const IDENTITY_VERIFICATION_RESPONSE_ERROR = TEMPORARY_CONNECTION_MESSAGE;
const WARNING_COOLDOWN_MS = 8000;
const MAX_WARNINGS = 3;
const INFERENCE_INTERVAL_MS = 100;
const MONITORING_READINESS_TIMEOUT_MS = 10000;
const MAX_CONSECUTIVE_INFERENCE_FAILURES = 3;
const REQUIRED_READINESS_FRAMES = 3;
const MONITORING_STATES = Object.freeze({
    idle: "idle",
    requestingPermission: "requesting-permission",
    startingStream: "starting-stream",
    loadingModel: "loading-model",
    analysing: "analysing",
    ready: "ready",
    blocked: "blocked",
    paused: "paused",
});
const MONITORING_MESSAGES = Object.freeze({
    permissionDenied:
        "Camera permission is blocked. Allow camera access in your browser settings, then select Retry Camera.",
    noCamera: "No camera was found. Connect a camera and select Retry Camera.",
    cameraBusy:
        "This camera is currently unavailable or in use by another application. Close Zoom, Teams, Camera, or other apps using it, then retry.",
    videoStreamNotStarting:
        "The selected camera did not start sending video. Try another camera, reconnect the USB camera, or reload the page.",
    noUsableFrames:
        "The selected camera is connected but no usable video frames were received. Try a different USB port, lower camera resolution if available, or select another camera.",
    modelLoadFailure:
        "Exam monitoring could not load. Check your internet connection and reload the page. The exam cannot start until camera monitoring is ready.",
    inferenceFailure:
        "The selected camera video could not be analysed by exam monitoring. Try the laptop camera or another webcam, then retry.",
    browserIncompatible:
        "This browser does not support the required camera monitoring features. Use the latest Google Chrome or Microsoft Edge on a desktop/laptop.",
    selectionRequired: "Select a camera for monitoring, then select Retry Camera.",
});
const WARNING_RULES = {
    noFace: {
        message: "Face not visible. Please sit in front of the camera.",
        durationMs: 3000,
    },
    multipleFaces: {
        message: "More than one person detected. Only the candidate may remain in view.",
        durationMs: 1000,
    },
    headTurned: {
        message: "Please look at the screen and keep your face facing the camera.",
        durationMs: 2000,
    },
    eyesClosed: {
        message: "Please keep your eyes open and remain attentive.",
        durationMs: 1500,
    },
    cameraStopped: {
        message: "Camera monitoring stopped. Please reconnect or allow camera access.",
        durationMs: 0,
    },
    identityMismatch: {
        message: "Identity verification did not match the registered candidate.",
        durationMs: 0,
    },
};

const conditionState = Object.fromEntries(
    Object.keys(WARNING_RULES)
        .filter((type) => !["cameraStopped", "identityMismatch"].includes(type))
        .map((type) => [type, { since: null, warned: false }])
);

let faceLandmarker = null;
let mediaStream = null;
let monitoringLoopId = null;
let monitoringReady = false;
let monitoringActive = false;
let monitoringState = MONITORING_STATES.idle;
let examStarted = false;
let cleanupStarted = false;
let submissionStarted = false;
let lastInferenceAt = 0;
let lastVideoTimestamp = 0;
let capabilitiesChecked = false;
let activeWarning = null;
let warningCount = 0;
let warningTerminationStarted = false;
let cameraStoppedIncidentActive = false;
let selectedDeviceId = null;
let cameraDevices = [];
let cameraDeviceTokens = new Map();
let cameraSelectionRequired = false;
let cameraPermissionGranted = false;
let monitoringBlocked = true;
let monitoringAttemptId = 0;
let consecutiveInferenceFailures = 0;
let timerId = null;
let timeRemaining = 3600;
let monitoringPreparationInProgress = false;
let deviceChangeQueued = false;
let mediaPipeLoadPromise = null;
let pendingGetUserMediaPromise = null;
let cameraPermissionState = "unknown";
let streamState = "failed";
let framesAnalyzed = 0;
let mediaPipeStatus = "not started";
let lastErrorCategory = "none";
const warningQueue = [];
const warningCooldowns = new Map();
const warningRecords = [];

const startButton = document.getElementById("startButton");
const initialDiv = document.getElementById("initialDiv");
const examSection = document.getElementById("examSection");
const examForm = document.getElementById("main-exam-form");
const submitButton = document.getElementById("submit-btn");
const video = document.getElementById("video-preview");
const statusElement = document.getElementById("camera-monitoring-status");
const examShell = document.querySelector(".main-exam-shell");
const cameraSelection = document.getElementById("camera-selection");
const cameraDeviceSelect = document.getElementById("camera-device-select");
const cameraSelectionHelp = document.getElementById("camera-selection-help");
const setupError = document.getElementById("monitoring-setup-error");
const setupErrorMessage = document.getElementById("monitoring-setup-error-message");
const retryMonitoringButton = document.getElementById("retry-monitoring-btn");
const changeCameraButton = document.getElementById("change-camera-btn");
const cameraDiagnosticSelected = document.getElementById("camera-diagnostic-selected");
const cameraDiagnosticPermission = document.getElementById("camera-diagnostic-permission");
const cameraDiagnosticStream = document.getElementById("camera-diagnostic-stream");
const cameraDiagnosticResolution = document.getElementById("camera-diagnostic-resolution");
const cameraDiagnosticFrames = document.getElementById("camera-diagnostic-frames");
const cameraDiagnosticMediaPipe = document.getElementById("camera-diagnostic-mediapipe");
const cameraDiagnosticBrowser = document.getElementById("camera-diagnostic-browser");
const cameraDiagnosticError = document.getElementById("camera-diagnostic-error");
const warningModal = document.getElementById("monitoring-warning-modal");
const warningTitle = document.getElementById("monitoring-warning-title");
const warningMessage = document.getElementById("monitoring-warning-message");
const warningDismissButton = document.getElementById("monitoring-warning-dismiss");
const warningCountElement = document.getElementById("monitoring-warning-count");
const connectionMessage = document.getElementById("main-exam-connection-message");
const connectionMessageText = document.getElementById("main-exam-connection-message-text");
const retryIdentityButton = document.getElementById("retry-identity-verification-btn");
const retryIdentityWarningButton = document.getElementById("retry-identity-warning-btn");

function updateWarningCounter() {
    if (!warningCountElement) return;
    warningCountElement.textContent = `Warnings: ${warningCount} / ${MAX_WARNINGS}`;
    warningCountElement.dataset.state = warningCount >= MAX_WARNINGS ? "limit" : "active";
}

function responseHasJsonContentType(response) {
    const contentType = response.headers?.get("content-type") || "";
    const mediaType = contentType.split(";", 1)[0].trim().toLowerCase();
    return mediaType === "application/json" || mediaType.endsWith("+json");
}

function getCsrfToken() {
    return document.querySelector("input[name='csrfmiddlewaretoken']")?.value
        || document.querySelector("meta[name='csrf-token']")?.content
        || "";
}

function responseDiagnostic(response, requestUrl, method) {
    return {
        method,
        requestUrl,
        finalUrl: response?.url || requestUrl,
        status: response?.status,
        contentType: response?.headers?.get("content-type") || "",
    };
}

async function requestJson(requestUrl, options = {}) {
    const method = String(options.method || "GET").toUpperCase();
    const headers = new Headers(options.headers || {});
    headers.set("Accept", "application/json");

    if (!["GET", "HEAD", "OPTIONS"].includes(method) && !headers.has("X-CSRFToken")) {
        const csrfToken = getCsrfToken();
        if (csrfToken) headers.set("X-CSRFToken", csrfToken);
    }

    let response;
    try {
        response = await fetch(requestUrl, {
            ...options,
            method,
            headers,
            credentials: "same-origin",
        });
    } catch (error) {
        console.error("Main Exam request network failure", {
            method,
            requestUrl,
            errorName: error?.name || "Error",
        });
        throw new Error(TEMPORARY_CONNECTION_MESSAGE);
    }

    const diagnostic = responseDiagnostic(response, requestUrl, method);
    if (!response.ok || !responseHasJsonContentType(response)) {
        console.error("Main Exam request did not return JSON", diagnostic);
        throw new Error(TEMPORARY_CONNECTION_MESSAGE);
    }

    try {
        return await response.json();
    } catch (error) {
        console.error("Main Exam JSON response parsing failed", diagnostic);
        throw new Error(TEMPORARY_CONNECTION_MESSAGE);
    }
}

function showConnectionIssue(showRetry = true) {
    if (connectionMessageText) connectionMessageText.textContent = TEMPORARY_CONNECTION_MESSAGE;
    if (connectionMessage) connectionMessage.hidden = false;
    if (retryIdentityButton) {
        retryIdentityButton.hidden = !showRetry;
        retryIdentityButton.disabled = false;
    }
}

function hideConnectionIssue() {
    if (connectionMessage) connectionMessage.hidden = true;
    if (retryIdentityButton) {
        retryIdentityButton.hidden = true;
        retryIdentityButton.disabled = false;
    }
}

function getBrowserCategory() {
    const userAgent = navigator.userAgent || "";
    if (/Edg\//i.test(userAgent)) return "Edge";
    if (/Chrome\//i.test(userAgent) && !/Chromium\//i.test(userAgent)) return "Chrome";
    if (/Firefox\//i.test(userAgent)) return "Firefox";
    return "other";
}

function getSelectedCameraDisplayName() {
    const selectedCamera = cameraDevices.find((device) => device.deviceId === selectedDeviceId);
    if (!selectedCamera) return "No camera selected";
    return readableCameraLabel(selectedCamera, cameraDevices.indexOf(selectedCamera));
}

function getReadableErrorCategory(category) {
    const labels = {
        permissionDenied: "Permission denied",
        noCamera: "No camera available",
        cameraBusy: "Camera busy or unavailable",
        videoStreamNotStarting: "Video stream not starting",
        noUsableFrames: "No usable video frames",
        modelLoadFailure: "MediaPipe model load failure",
        inferenceFailure: "MediaPipe inference failure",
        browserIncompatible: "Browser incompatibility",
        selectionRequired: "Camera selection required",
        none: "None",
    };
    return labels[category] || category || "None";
}

function updateCameraDiagnostics() {
    if (cameraDiagnosticSelected) {
        cameraDiagnosticSelected.textContent = selectedDeviceId ? getSelectedCameraDisplayName() : "No camera selected";
    }
    if (cameraDiagnosticPermission) cameraDiagnosticPermission.textContent = cameraPermissionState;
    if (cameraDiagnosticStream) cameraDiagnosticStream.textContent = streamState;
    if (cameraDiagnosticResolution) {
        cameraDiagnosticResolution.textContent = video?.videoWidth && video?.videoHeight
            ? `${video.videoWidth} × ${video.videoHeight}`
            : "Unavailable";
    }
    if (cameraDiagnosticFrames) cameraDiagnosticFrames.textContent = String(framesAnalyzed);
    if (cameraDiagnosticMediaPipe) cameraDiagnosticMediaPipe.textContent = mediaPipeStatus;
    if (cameraDiagnosticBrowser) cameraDiagnosticBrowser.textContent = getBrowserCategory();
    if (cameraDiagnosticError) cameraDiagnosticError.textContent = getReadableErrorCategory(lastErrorCategory);
}

function setMonitoringState(nextState) {
    if (!Object.values(MONITORING_STATES).includes(nextState)) return;
    monitoringState = nextState;
    updateCameraDiagnostics();
}

function createMonitoringError(category, cause = null) {
    const message = MONITORING_MESSAGES[category] || MONITORING_MESSAGES.inferenceFailure;
    const error = new Error(message);
    error.monitoringCategory = category;
    if (cause?.name) error.causeName = cause.name;
    return error;
}

function classifyMonitoringError(error, stage = "inference") {
    if (error?.monitoringCategory) return error.monitoringCategory;

    const errorName = error?.name || "";
    if (stage === "browser") return "browserIncompatible";
    if (stage === "model-load") return "modelLoadFailure";
    if (errorName === "NotAllowedError" || errorName === "SecurityError") {
        return "permissionDenied";
    }
    if (errorName === "NotFoundError") return "noCamera";
    if (errorName === "NotReadableError" || errorName === "AbortError") return "cameraBusy";
    if (errorName === "OverconstrainedError") return "noCamera";
    if (stage === "permission") return "permissionDenied";
    if (stage === "enumeration") return "noCamera";
    if (stage === "stream") return "videoStreamNotStarting";
    if (stage === "frames") return "noUsableFrames";
    if (stage === "selection") return "selectionRequired";
    return "inferenceFailure";
}

function describeMonitoringError(error, stage) {
    const category = classifyMonitoringError(error, stage);
    return {
        category,
        message: MONITORING_MESSAGES[category] || MONITORING_MESSAGES.inferenceFailure,
    };
}

function setStatus(message, state = "ready") {
    if (!statusElement) return;
    statusElement.textContent = message;
    statusElement.dataset.state = state;
    updateCameraDiagnostics();
}

function setExamInteractionEnabled(enabled) {
    if (examShell?.classList) examShell.classList.toggle("exam-monitoring-blocked", !enabled);

    document.querySelectorAll("#examSection input, #examSection button").forEach((control) => {
        control.disabled = !enabled;
    });

    document.querySelectorAll("#examSection .question-nav-item").forEach((item) => {
        item.setAttribute("aria-disabled", String(!enabled));
        item.tabIndex = enabled ? 0 : -1;
    });
}

function isStreamLive(stream = mediaStream) {
    const tracks = stream?.getVideoTracks?.() || [];
    return tracks.length > 0 && tracks.every((track) => track.readyState === "live") && stream.active !== false;
}

function isVideoReadyForMonitoring(stream = mediaStream) {
    return Boolean(
        isStreamLive(stream)
        && video
        && video.srcObject === stream
        && video.readyState >= 2
        && video.videoWidth > 0
        && video.videoHeight > 0
    );
}

function clearExamTimer() {
    if (timerId !== null) {
        window.clearInterval(timerId);
        timerId = null;
    }
}

function setMonitoringBlocked(message = MONITORING_MESSAGES.inferenceFailure, category = "inferenceFailure") {
    monitoringReady = false;
    monitoringActive = false;
    monitoringBlocked = true;
    streamState = "failed";
    lastErrorCategory = category;
    clearExamTimer();
    setMonitoringState(examStarted ? MONITORING_STATES.paused : MONITORING_STATES.blocked);
    setExamInteractionEnabled(false);
    showSetupError(message, category);
}

function showSetupError(message, category = "inferenceFailure") {
    lastErrorCategory = category;
    if (setupErrorMessage) setupErrorMessage.textContent = message;
    if (setupError) {
        setupError.hidden = false;
        window.setTimeout(() => setupError.focus({ preventScroll: true }), 0);
    }
    setStatus(examStarted ? "Exam paused: camera monitoring required" : "Camera monitoring blocked", "error");
    if (startButton) {
        startButton.disabled = true;
        if (!examStarted) startButton.textContent = "Camera monitoring required";
    }
    updateCameraDiagnostics();
}

function hideSetupError() {
    if (setupError) setupError.hidden = true;
}

function stopCamera() {
    const streams = new Set([mediaStream, video?.srcObject].filter(Boolean));
    mediaStream = null;
    streams.forEach((stream) => {
        stream.getTracks().forEach((track) => {
            track.onended = null;
            track.onmute = null;
            track.stop();
        });
        stream.oninactive = null;
    });

    if (video) {
        video.pause();
        video.srcObject = null;
        video.hidden = true;
    }
}

function stopMonitoringLoop() {
    if (monitoringLoopId !== null) {
        cancelAnimationFrame(monitoringLoopId);
        monitoringLoopId = null;
    }
}

function cleanupCameraAndMonitoring() {
    if (cleanupStarted) return;
    cleanupStarted = true;
    monitoringActive = false;
    monitoringBlocked = true;
    setExamInteractionEnabled(false);
    stopMonitoringLoop();
    clearExamTimer();
    stopCamera();
    setMonitoringState(MONITORING_STATES.idle);
    setStatus("Camera monitoring stopped", "stopped");
}

function isCooldownActive(type, now) {
    const lastDismissedAt = warningCooldowns.get(type);
    return typeof lastDismissedAt === "number" && now - lastDismissedAt < WARNING_COOLDOWN_MS;
}

function enqueueWarning(type, durationMs, now = performance.now()) {
    if (!examStarted || cleanupStarted || warningTerminationStarted || !WARNING_RULES[type]) return false;
    if (isCooldownActive(type, now)) return false;
    if (activeWarning?.type === type || warningQueue.some((warning) => warning.type === type)) return false;

    warningCount += 1;
    updateWarningCounter();

    const warning = {
        type,
        timestamp: Date.now(),
        durationMs,
        warningNumber: warningCount,
    };
    warningRecords.push({
        eventType: warning.type,
        timestamp: new Date(warning.timestamp).toISOString(),
        durationMs: warning.durationMs,
        warningNumber: warning.warningNumber,
    });

    if (warningCount >= MAX_WARNINGS) {
        endExamForWarningLimit();
        return true;
    }

    warningQueue.push(warning);
    showNextWarning();
    return true;
}

function endExamForWarningLimit() {
    if (warningTerminationStarted) return;
    warningTerminationStarted = true;
    warningQueue.length = 0;
    activeWarning = null;
    cleanupCameraAndMonitoring();

    if (warningTitle) warningTitle.textContent = "Exam ended";
    if (warningMessage) {
        warningMessage.textContent =
            "Warning 3 of 3. Your exam has ended due to repeated monitoring violations.";
    }
    if (warningDismissButton) {
        warningDismissButton.hidden = true;
        warningDismissButton.disabled = true;
    }
    if (retryIdentityWarningButton) {
        retryIdentityWarningButton.hidden = true;
        retryIdentityWarningButton.disabled = true;
    }
    if (warningModal) {
        warningModal.hidden = false;
        warningModal.setAttribute("aria-modal", "true");
    }

    window.setTimeout(() => {
        if (config.dashboardUrl) window.location.assign(config.dashboardUrl);
    }, 4000);
}

function showNextWarning() {
    if (activeWarning || warningQueue.length === 0 || !warningModal || warningTerminationStarted) return;

    activeWarning = warningQueue.shift();
    const isIdentityMismatch = activeWarning.type === "identityMismatch";
    if (warningTitle) {
        warningTitle.textContent = isIdentityMismatch
            ? `Identity verification warning ${activeWarning.warningNumber} of ${MAX_WARNINGS}`
            : `Warning ${activeWarning.warningNumber} of ${MAX_WARNINGS}`;
    }
    warningMessage.textContent = isIdentityMismatch
        ? `${WARNING_RULES[activeWarning.type].message} Click “Retry identity verification” to try again. One more warning will end the exam.`
        : `${WARNING_RULES[activeWarning.type].message} One more warning will end the exam.`;
    warningDismissButton.hidden = isIdentityMismatch;
    warningDismissButton.disabled = isIdentityMismatch;
    if (retryIdentityWarningButton) {
        retryIdentityWarningButton.hidden = !isIdentityMismatch;
        retryIdentityWarningButton.disabled = false;
    }
    warningModal.setAttribute("aria-modal", "false");
    warningModal.hidden = false;
    warningDismissButton?.focus({ preventScroll: true });
}

function dismissWarning() {
    if (!activeWarning || warningTerminationStarted) return;

    warningCooldowns.set(activeWarning.type, performance.now());
    activeWarning = null;
    if (warningModal) warningModal.hidden = true;
    showNextWarning();
}

async function retryIdentityFromWarning() {
    if (
        !activeWarning ||
        activeWarning.type !== "identityMismatch" ||
        warningTerminationStarted ||
        !retryIdentityWarningButton
    ) return;

    activeWarning = null;
    warningModal.hidden = true;
    retryIdentityWarningButton.disabled = true;
    showNextWarning();

    try {
        hideConnectionIssue();
        await runIdentityVerification();
    } catch (error) {
        console.error("Identity verification failed", { errorName: error?.name || "Error" });
        showConnectionIssue(true);
    } finally {
        retryIdentityWarningButton.disabled = false;
    }
}

function updateCondition(type, isPresent, now) {
    const condition = conditionState[type];
    if (!condition) return;

    if (!isPresent) {
        condition.since = null;
        condition.warned = false;
        return;
    }

    if (condition.warned) return;

    if (condition.since === null) condition.since = now;
    const durationMs = now - condition.since;
    if (durationMs >= WARNING_RULES[type].durationMs) {
        condition.warned = enqueueWarning(type, durationMs, now);
    }
}

function getMatrixData(matrix) {
    if (!matrix) return null;
    const data = matrix.data || matrix;
    if (!data || typeof data.length !== "number" || data.length < 16) return null;
    return Array.from(data);
}

function estimateYawDegrees(landmarks, transformationMatrix) {
    const matrix = getMatrixData(transformationMatrix);
    if (matrix) {
        // MediaPipe returns a row-major 4x4 facial pose matrix. For the
        // rotation around the vertical axis, m02/m00 gives yaw. A 25-degree
        // threshold is intentionally above small tracking jitter and ordinary
        // movement.
        const yawRadians = Math.atan2(matrix[2], matrix[0]);
        const yawDegrees = Math.abs((yawRadians * 180) / Math.PI);
        if (Number.isFinite(yawDegrees)) return yawDegrees;
    }

    // Fallback documented pose estimate: compare the nose to the midpoint of
    // the outer eye landmarks, normalized by eye distance. A 0.35 ratio is
    // deliberately conservative so small landmark jitter is not a warning.
    if (!landmarks || landmarks.length < 264) return null;
    const leftEye = landmarks[33];
    const rightEye = landmarks[263];
    const nose = landmarks[1];
    const eyeDistance = Math.abs(rightEye.x - leftEye.x);
    if (!eyeDistance) return null;
    const eyeMidpoint = (leftEye.x + rightEye.x) / 2;
    return Math.abs((nose.x - eyeMidpoint) / eyeDistance) >= 0.35 ? 30 : 0;
}

function getBlendshapeScore(categories, name) {
    const category = categories?.find((item) => item.categoryName === name);
    return category ? category.score : null;
}

function eyesAreClosed(result) {
    const categories = result.faceBlendshapes?.[0]?.categories;
    if (!categories) return null;

    const leftBlink = getBlendshapeScore(categories, "eyeBlinkLeft");
    const rightBlink = getBlendshapeScore(categories, "eyeBlinkRight");
    if (leftBlink === null || rightBlink === null) return null;

    // Both eyes must be strongly closed for 1.5 seconds. This threshold is
    // intentionally conservative so a normal blink does not warn the user.
    return leftBlink >= 0.65 && rightBlink >= 0.65;
}

function checkMediaPipeCapabilities(result) {
    if (capabilitiesChecked) return true;

    if (!Array.isArray(result.faceBlendshapes) || !Array.isArray(result.facialTransformationMatrixes)) {
        throw new Error("This browser did not provide MediaPipe blendshape and facial-pose outputs.");
    }

    capabilitiesChecked = true;
    return true;
}

function processFaceResult(result, now) {
    checkMediaPipeCapabilities(result);

    const faceCount = result.faceLandmarks?.length || 0;
    updateCondition("noFace", faceCount === 0, now);
    updateCondition("multipleFaces", faceCount > 1, now);

    if (faceCount !== 1) {
        updateCondition("headTurned", false, now);
        updateCondition("eyesClosed", false, now);
        return;
    }

    const landmarks = result.faceLandmarks[0];
    const matrix = result.facialTransformationMatrixes?.[0];
    const yawDegrees = estimateYawDegrees(landmarks, matrix);
    const eyesClosed = eyesAreClosed(result);

    if (yawDegrees === null || eyesClosed === null) {
        throw new Error("MediaPipe returned no usable pose or eye-blendshape data.");
    }

    updateCondition("headTurned", yawDegrees > 25, now);
    updateCondition("eyesClosed", eyesClosed, now);
}

function handleMonitoringFailure(message, category = "inferenceFailure") {
    if (cameraStoppedIncidentActive && monitoringBlocked) return;
    cameraStoppedIncidentActive = true;
    stopMonitoringLoop();
    stopCamera();
    setMonitoringBlocked(message || MONITORING_MESSAGES.inferenceFailure, category);
}

function scheduleInference() {
    if (!monitoringActive || !faceLandmarker || !video || cleanupStarted) return;
    monitoringLoopId = requestAnimationFrame(runInference);
}

function runInference(now) {
    monitoringLoopId = null;
    if (!monitoringActive || !faceLandmarker || !video || cleanupStarted) return;

    if (!isVideoReadyForMonitoring(mediaStream)) {
        handleMonitoringFailure(MONITORING_MESSAGES.videoStreamNotStarting, "videoStreamNotStarting");
        return;
    }

    if (now - lastInferenceAt >= INFERENCE_INTERVAL_MS && video.readyState >= 2) {
        lastInferenceAt = now;
        const timestampMs = Math.max(Math.round(now), lastVideoTimestamp + 1);
        lastVideoTimestamp = timestampMs;

        try {
            const result = faceLandmarker.detectForVideo(video, timestampMs);
            processFaceResult(result, now);
            framesAnalyzed += 1;
            updateCameraDiagnostics();
            consecutiveInferenceFailures = 0;
        } catch (error) {
            consecutiveInferenceFailures += 1;
            if (consecutiveInferenceFailures >= MAX_CONSECUTIVE_INFERENCE_FAILURES) {
                console.error("MediaPipe monitoring error after repeated inference failures", {
                    errorName: error?.name || "Error",
                });
                handleMonitoringFailure(MONITORING_MESSAGES.inferenceFailure, "inferenceFailure");
                return;
            }
        }
    }

    scheduleInference();
}

function attachStreamFailureHandlers(stream, attemptId) {
    const handleStreamFailure = () => {
        if (!cleanupStarted && mediaStream === stream && monitoringAttemptId === attemptId) {
            handleMonitoringFailure(MONITORING_MESSAGES.videoStreamNotStarting, "videoStreamNotStarting");
        }
    };

    stream.getTracks().forEach((track) => {
        track.onended = handleStreamFailure;
    });

    stream.addEventListener("inactive", handleStreamFailure);
}

async function loadFaceLandmarker() {
    if (faceLandmarker) return;
    if (mediaPipeLoadPromise) return mediaPipeLoadPromise;
    if (!config.mediapipePackageUrl || !config.mediapipeWasmUrl || !config.faceLandmarkerModelUrl) {
        throw new Error("MediaPipe monitoring configuration is missing.");
    }

    mediaPipeLoadPromise = (async () => {
        const visionModule = await import(config.mediapipePackageUrl);
        const { FaceLandmarker, FilesetResolver } = visionModule;
        if (!FaceLandmarker || !FilesetResolver) {
            throw new Error("The MediaPipe Tasks Vision package is unavailable.");
        }

        const vision = await FilesetResolver.forVisionTasks(config.mediapipeWasmUrl);
        faceLandmarker = await FaceLandmarker.createFromOptions(vision, {
            baseOptions: {
                modelAssetPath: config.faceLandmarkerModelUrl,
                delegate: "CPU",
            },
            runningMode: "VIDEO",
            numFaces: 2,
            minFaceDetectionConfidence: 0.5,
            minFacePresenceConfidence: 0.5,
            minTrackingConfidence: 0.5,
            outputFaceBlendshapes: true,
            outputFacialTransformationMatrixes: true,
        });

        if (typeof faceLandmarker.detectForVideo !== "function") {
            throw new Error("This MediaPipe build does not support VIDEO mode.");
        }
    })();

    try {
        await mediaPipeLoadPromise;
    } catch (error) {
        mediaPipeLoadPromise = null;
        faceLandmarker = null;
        throw error;
    }
}

function readableCameraLabel(device, index) {
    const label = String(device?.label || "").trim();
    return label || `Camera ${index + 1}`;
}

function renderCameraChoices(forceSelection = false) {
    if (!cameraDeviceSelect || !cameraSelection) return;

    cameraDeviceTokens = new Map();
    cameraDeviceSelect.replaceChildren();

    const showSelector = cameraDevices.length > 0 || forceSelection;
    cameraSelection.hidden = !showSelector;
    if (!showSelector) {
        cameraSelectionRequired = false;
        if (cameraDevices.length === 1) selectedDeviceId = cameraDevices[0].deviceId;
        updateCameraDiagnostics();
        return;
    }

    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "Select a camera";
    cameraDeviceSelect.appendChild(placeholder);

    cameraDevices.forEach((device, index) => {
        const token = `camera-${index + 1}`;
        cameraDeviceTokens.set(token, device.deviceId);
        const option = document.createElement("option");
        option.value = token;
        option.textContent = readableCameraLabel(device, index);
        cameraDeviceSelect.appendChild(option);
    });

    const selectedChoice = cameraDevices.find((device) => device.deviceId === selectedDeviceId);
    if (selectedChoice && !forceSelection) {
        const selectedIndex = cameraDevices.indexOf(selectedChoice);
        cameraDeviceSelect.value = `camera-${selectedIndex + 1}`;
        cameraSelectionRequired = false;
    } else {
        selectedDeviceId = null;
        cameraDeviceSelect.value = "";
        cameraSelectionRequired = true;
    }

    if (cameraSelectionHelp) {
        cameraSelectionHelp.textContent = cameraSelectionRequired
            ? "Select the camera that will be used for monitoring, then retry."
            : "This camera is used for the preview, monitoring, and identity verification image.";
    }
    updateCameraDiagnostics();
}

async function enumerateCameras(forceSelection = false) {
    if (!navigator.mediaDevices?.enumerateDevices) {
        throw createMonitoringError("browserIncompatible");
    }

    const devices = await navigator.mediaDevices.enumerateDevices();
    cameraDevices = devices.filter((device) => device.kind === "videoinput");
    if (cameraDevices.length === 0) {
        renderCameraChoices(forceSelection);
        throw createMonitoringError("noCamera");
    }

    renderCameraChoices(forceSelection);
    return cameraDevices;
}

async function requestCameraPermission() {
    if (!navigator.mediaDevices?.getUserMedia) {
        throw createMonitoringError("browserIncompatible");
    }

    if (cameraPermissionGranted) {
        cameraPermissionState = "granted";
        updateCameraDiagnostics();
        return;
    }

    // This temporary permission probe is stopped before the selected-device
    // stream is created. It is only needed because labels are unavailable in
    // many browsers until camera permission has been granted.
    setMonitoringState(MONITORING_STATES.requestingPermission);
    cameraPermissionState = "requesting";
    updateCameraDiagnostics();
    try {
        const permissionStream = await requestUserMedia({
            video: { facingMode: { ideal: "user" } },
            audio: false,
        });
        permissionStream.getTracks().forEach((track) => track.stop());
        cameraPermissionGranted = true;
        cameraPermissionState = "granted";
        updateCameraDiagnostics();
    } catch (error) {
        cameraPermissionState = classifyMonitoringError(error, "permission") === "permissionDenied"
            ? "denied"
            : "unknown";
        updateCameraDiagnostics();
        throw error;
    }
}

function requestUserMedia(constraints) {
    if (pendingGetUserMediaPromise) return pendingGetUserMediaPromise;
    pendingGetUserMediaPromise = navigator.mediaDevices.getUserMedia(constraints)
        .finally(() => {
            pendingGetUserMediaPromise = null;
        });
    return pendingGetUserMediaPromise;
}

function waitForVideoMetadata(stream, attemptId) {
    return new Promise((resolve, reject) => {
        const deadline = Date.now() + MONITORING_READINESS_TIMEOUT_MS;
        let settled = false;
        let intervalId = null;
        let timeoutId = null;

        const finish = (error) => {
            if (settled) return;
            settled = true;
            if (intervalId !== null) window.clearInterval(intervalId);
            if (timeoutId !== null) window.clearTimeout(timeoutId);
            video?.removeEventListener("loadedmetadata", check);
            if (error) reject(error);
            else resolve();
        };

        const check = () => {
            if (attemptId !== monitoringAttemptId || mediaStream !== stream) {
                finish(createMonitoringError("stale"));
                return;
            }
            if (!isStreamLive(stream)) {
                finish(createMonitoringError("cameraBusy"));
                return;
            }
            if (isVideoReadyForMonitoring(stream)) {
                streamState = "ready";
                updateCameraDiagnostics();
                finish();
                return;
            }
            if (Date.now() >= deadline) {
                finish(createMonitoringError("videoStreamNotStarting"));
                return;
            }
            window.setTimeout(check, 50);
        };

        video?.addEventListener("loadedmetadata", check);
        intervalId = window.setInterval(check, 100);
        timeoutId = window.setTimeout(() => {
            finish(createMonitoringError("videoStreamNotStarting"));
        }, MONITORING_READINESS_TIMEOUT_MS);
        check();
    });
}

function waitForMediaPipeReadiness(stream, attemptId) {
    return new Promise((resolve, reject) => {
        const deadline = Date.now() + MONITORING_READINESS_TIMEOUT_MS;
        let settled = false;
        let timeoutId = null;
        let frameRequestId = null;
        let animationFrameId = null;
        let successfulFrames = 0;
        let inferenceFailures = 0;
        let receivedVideoFrame = false;
        let lastMediaTime = null;

        const cancelScheduledFrame = () => {
            if (frameRequestId !== null && typeof video?.cancelVideoFrameCallback === "function") {
                video.cancelVideoFrameCallback(frameRequestId);
            }
            if (animationFrameId !== null) window.cancelAnimationFrame(animationFrameId);
            frameRequestId = null;
            animationFrameId = null;
        };

        const finish = (error) => {
            if (settled) return;
            settled = true;
            cancelScheduledFrame();
            if (timeoutId !== null) window.clearTimeout(timeoutId);
            if (error) reject(error);
            else resolve();
        };

        const scheduleNextFrame = () => {
            if (settled) return;
            if (typeof video?.requestVideoFrameCallback === "function") {
                frameRequestId = video.requestVideoFrameCallback(analyseFrame);
            } else {
                animationFrameId = window.requestAnimationFrame((now) => analyseFrame(now, null));
            }
        };

        const analyseFrame = (now, metadata) => {
            frameRequestId = null;
            animationFrameId = null;
            if (settled) return;
            if (attemptId !== monitoringAttemptId || mediaStream !== stream) {
                finish(createMonitoringError("stale"));
                return;
            }
            if (!isStreamLive(stream)) {
                finish(createMonitoringError("cameraBusy"));
                return;
            }
            if (!isVideoReadyForMonitoring(stream)) {
                if (Date.now() >= deadline) finish(createMonitoringError("noUsableFrames"));
                else scheduleNextFrame();
                return;
            }

            receivedVideoFrame = true;
            const mediaTime = Number(metadata?.mediaTime);
            if (Number.isFinite(mediaTime) && mediaTime === lastMediaTime) {
                scheduleNextFrame();
                return;
            }
            if (Number.isFinite(mediaTime)) lastMediaTime = mediaTime;

            const timestampMs = Math.max(
                1,
                Math.round(now || performance.now()),
                lastVideoTimestamp + 1,
            );
            try {
                const result = faceLandmarker.detectForVideo(video, timestampMs);
                checkMediaPipeCapabilities(result);
                lastVideoTimestamp = timestampMs;
                successfulFrames += 1;
                framesAnalyzed += 1;
                inferenceFailures = 0;
                updateCameraDiagnostics();
                if (successfulFrames >= REQUIRED_READINESS_FRAMES) {
                    finish();
                    return;
                }
            } catch (error) {
                inferenceFailures += 1;
                if (inferenceFailures >= MAX_CONSECUTIVE_INFERENCE_FAILURES) {
                    finish(createMonitoringError("inferenceFailure", error));
                    return;
                }
            }

            if (Date.now() >= deadline) {
                finish(createMonitoringError(
                    receivedVideoFrame ? "inferenceFailure" : "noUsableFrames",
                ));
                return;
            }
            scheduleNextFrame();
        };

        timeoutId = window.setTimeout(() => {
            finish(createMonitoringError(receivedVideoFrame ? "inferenceFailure" : "noUsableFrames"));
        }, MONITORING_READINESS_TIMEOUT_MS);
        scheduleNextFrame();
    });
}

async function startSelectedCamera(attemptId) {
    if (!selectedDeviceId || cameraSelectionRequired) {
        throw createMonitoringError("selectionRequired");
    }

    stopCamera();
    streamState = "failed";
    updateCameraDiagnostics();
    const stream = await requestUserMedia({
        video: { deviceId: { exact: selectedDeviceId } },
        audio: false,
    }).catch((error) => {
        throw error;
    });

    if (attemptId !== monitoringAttemptId) {
        stream.getTracks().forEach((track) => track.stop());
        throw createMonitoringError("stale");
    }

    if (!isStreamLive(stream)) {
        stream.getTracks().forEach((track) => track.stop());
        throw createMonitoringError("cameraBusy");
    }

    mediaStream = stream;
    attachStreamFailureHandlers(stream, attemptId);
    video.srcObject = stream;
    video.hidden = false;
    try {
        await video.play();
    } catch (error) {
        throw createMonitoringError("videoStreamNotStarting", error);
    }
    await waitForVideoMetadata(stream, attemptId);
    return stream;
}

async function verifySelectedStream(attemptId) {
    if (attemptId !== monitoringAttemptId || !isVideoReadyForMonitoring(mediaStream)) {
        throw createMonitoringError("noUsableFrames");
    }
    setMonitoringState(MONITORING_STATES.analysing);
    mediaPipeStatus = "analysing";
    updateCameraDiagnostics();
    await waitForMediaPipeReadiness(mediaStream, attemptId);
}

async function prepareMonitoring() {
    const attemptId = monitoringAttemptId + 1;
    monitoringAttemptId = attemptId;
    monitoringPreparationInProgress = true;
    cleanupStarted = false;
    monitoringReady = false;
    monitoringActive = false;
    monitoringBlocked = true;
    capabilitiesChecked = false;
    cameraStoppedIncidentActive = false;
    consecutiveInferenceFailures = 0;
    framesAnalyzed = 0;
    lastVideoTimestamp = 0;
    lastErrorCategory = "none";
    streamState = "failed";
    mediaPipeStatus = faceLandmarker ? "loaded" : "not started";
    stopMonitoringLoop();
    stopCamera();
    if (examStarted) clearExamTimer();
    setExamInteractionEnabled(false);
    if (startButton && !examStarted) {
        startButton.disabled = true;
        startButton.textContent = "Preparing camera monitoring...";
    }
    hideSetupError();
    setStatus("Checking camera...", "loading");
    if (cameraDeviceSelect) cameraDeviceSelect.disabled = true;
    Object.values(conditionState).forEach((condition) => {
        condition.since = null;
        condition.warned = false;
    });

    let monitoringStage = "permission";
    try {
        monitoringStage = "permission";
        await requestCameraPermission();
        if (attemptId !== monitoringAttemptId) return;
        monitoringStage = "enumeration";
        await enumerateCameras();
        if (attemptId !== monitoringAttemptId) return;
        if (cameraSelectionRequired || !selectedDeviceId) {
            throw createMonitoringError("selectionRequired");
        }

        monitoringStage = "model-load";
        setMonitoringState(MONITORING_STATES.loadingModel);
        mediaPipeStatus = "analysing";
        updateCameraDiagnostics();
        setStatus("Loading monitoring engine...", "loading");
        await loadFaceLandmarker();
        if (attemptId !== monitoringAttemptId) return;
        mediaPipeStatus = "loaded";
        updateCameraDiagnostics();

        monitoringStage = "stream";
        setMonitoringState(MONITORING_STATES.startingStream);
        setStatus("Checking camera...", "loading");
        await startSelectedCamera(attemptId);
        if (attemptId !== monitoringAttemptId) return;

        monitoringStage = "frames";
        await verifySelectedStream(attemptId);

        monitoringReady = true;
        monitoringBlocked = false;
        cameraStoppedIncidentActive = false;
        streamState = "ready";
        if (examStarted) {
            monitoringActive = true;
            setExamInteractionEnabled(true);
            setStatus("Camera monitoring is active", "active");
            setMonitoringState(MONITORING_STATES.analysing);
            mediaPipeStatus = "analysing";
            startTimer();
            monitoringLoopId = requestAnimationFrame(runInference);
        } else {
            setStatus("Camera monitoring ready", "ready");
            setMonitoringState(MONITORING_STATES.ready);
            mediaPipeStatus = "loaded";
            startButton.disabled = false;
            startButton.textContent = "Start Exam";
        }
        lastErrorCategory = "none";
        updateCameraDiagnostics();
        hideSetupError();
    } catch (error) {
        if (attemptId !== monitoringAttemptId) return;
        const details = describeMonitoringError(error, monitoringStage);
        console.error("Camera monitoring setup error", { errorName: error?.name || "Error" });
        if (["NotAllowedError", "SecurityError", "NotFoundError", "OverconstrainedError"].includes(error?.name)) {
            cameraPermissionGranted = false;
        }
        if (details.category === "permissionDenied") {
            cameraPermissionGranted = false;
            cameraPermissionState = "denied";
        }
        if (details.category === "modelLoadFailure") mediaPipeStatus = "failed";
        if (details.category === "inferenceFailure") mediaPipeStatus = "failed";
        stopMonitoringLoop();
        stopCamera();
        setMonitoringBlocked(details.message, details.category);
    } finally {
        if (attemptId === monitoringAttemptId) {
            monitoringPreparationInProgress = false;
            if (cameraDeviceSelect) cameraDeviceSelect.disabled = false;
            if (deviceChangeQueued) {
                deviceChangeQueued = false;
                handleDeviceChange();
            }
        }
    }
}

async function handleDeviceChange() {
    if (cleanupStarted) return;
    if (monitoringPreparationInProgress) {
        deviceChangeQueued = true;
        return;
    }

    const previousSelectedDeviceId = selectedDeviceId;
    const previousDeviceCount = cameraDevices.length;
    try {
        const devices = await enumerateCameras(
            Boolean(examStarted && previousSelectedDeviceId && !cameraDevices.some((device) => device.deviceId === previousSelectedDeviceId))
        );
        const selectedStillExists = Boolean(
            previousSelectedDeviceId && devices.some((device) => device.deviceId === previousSelectedDeviceId)
        );

        if (previousSelectedDeviceId && !selectedStillExists) {
            selectedDeviceId = null;
            renderCameraChoices(true);
            if (examStarted) {
                handleMonitoringFailure(MONITORING_MESSAGES.noCamera, "noCamera");
            } else {
                stopCamera();
                setMonitoringBlocked(MONITORING_MESSAGES.noCamera, "noCamera");
            }
            return;
        }

        if (!examStarted && previousDeviceCount <= 1 && devices.length > 1) {
            stopCamera();
            selectedDeviceId = null;
            renderCameraChoices(true);
            setMonitoringBlocked(MONITORING_MESSAGES.selectionRequired, "selectionRequired");
        }
    } catch (error) {
        console.error("Camera device enumeration failed", { errorName: error?.name || "Error" });
        const details = describeMonitoringError(error, "enumeration");
        handleMonitoringFailure(details.message, details.category);
    }
}

function handleCameraSelectionChange() {
    const nextDeviceId = cameraDeviceTokens.get(cameraDeviceSelect?.value);
    if (!nextDeviceId) {
        selectedDeviceId = null;
        cameraSelectionRequired = true;
        stopMonitoringLoop();
        stopCamera();
        setMonitoringBlocked(MONITORING_MESSAGES.selectionRequired, "selectionRequired");
        return;
    }

    selectedDeviceId = nextDeviceId;
    cameraSelectionRequired = false;
    lastErrorCategory = "none";
    prepareMonitoring();
}

async function captureIdentityImageFromExistingStream() {
    if (!mediaStream || !video || video.readyState < 2) {
        throw new Error("The camera preview is not ready for identity verification.");
    }

    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    if (!canvas.width || !canvas.height) throw new Error("The camera did not provide an image.");

    canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg"));
    if (!blob) throw new Error("The camera image could not be captured.");

    const formData = new FormData();
    formData.append("captured_image", blob, "image.jpg");

    if (!config.identityVerificationUrl) {
        throw new Error(IDENTITY_VERIFICATION_RESPONSE_ERROR);
    }

    const data = await requestJson(config.identityVerificationUrl, {
        method: "POST",
        body: formData,
    });
    return handleIdentityVerificationResult(data);
}

function handleIdentityVerificationResult(data) {
    if (data?.success === true) return "match";
    if (data?.code === "identity_mismatch") {
        enqueueWarning("identityMismatch", 0);
        return "mismatch";
    }
    throw new Error(IDENTITY_VERIFICATION_RESPONSE_ERROR);
}

async function runIdentityVerification() {
    const result = await captureIdentityImageFromExistingStream();
    if (result === "match") {
        hideConnectionIssue();
        return result;
    }

    return result;
}

async function verifyIdentityAndHandleFailure() {
    if (!retryIdentityButton || retryIdentityButton.disabled) return;
    hideConnectionIssue();
    retryIdentityButton.disabled = true;
    try {
        await runIdentityVerification();
    } catch (error) {
        console.error("Identity verification failed", { errorName: error?.name || "Error" });
        showConnectionIssue(true);
    } finally {
        retryIdentityButton.disabled = false;
    }
}

function startExam() {
    if (
        !monitoringReady
        || monitoringBlocked
        || monitoringState !== MONITORING_STATES.ready
        || !isVideoReadyForMonitoring(mediaStream)
    ) {
        stopMonitoringLoop();
        stopCamera();
        setMonitoringBlocked(MONITORING_MESSAGES.inferenceFailure, "inferenceFailure");
        return;
    }

    hideConnectionIssue();
    examStarted = true;
    monitoringActive = true;
    setExamInteractionEnabled(true);
    setStatus("Camera monitoring active", "active");
    initialDiv.hidden = true;
    examSection.hidden = false;
    setMonitoringState(MONITORING_STATES.analysing);
    monitoringLoopId = requestAnimationFrame(runInference);
    startTimer();

    runIdentityVerification().catch((error) => {
        console.error("Identity verification failed", { errorName: error?.name || "Error" });
        showConnectionIssue(true);
    });
}

function initializeQuestionNavigation() {
    const navItems = [...document.querySelectorAll(".question-nav-item")];
    const questionCards = [...document.querySelectorAll(".question-card")];

    const showQuestion = (item) => {
        const targetId = item.dataset.target?.slice(1);
        questionCards.forEach((card) => card.classList.toggle("active", card.id === targetId));
        navItems.forEach((navItem) => navItem.classList.toggle("active", navItem === item));
    };

    navItems.forEach((item) => item.addEventListener("click", (event) => {
        event.preventDefault();
        showQuestion(item);
    }));
    if (navItems[0]) showQuestion(navItems[0]);

    document.querySelectorAll(".form-check-input").forEach((input) => {
        input.addEventListener("change", () => {
            const questionId = input.name.split("_")[1];
            const navItem = document.querySelector(`.question-nav-item[data-id="${questionId}"]`);
            navItem?.classList.add("answered");
            navItem?.classList.remove("unanswered");
        });
    });
}

function startTimer() {
    const timerElement = document.querySelector(".timer");
    if (!timerElement || timerId !== null) return;

    const updateTimer = () => {
        if (timeRemaining <= 0) {
            timerElement.textContent = "Time End In - 00:00";
            cleanupCameraAndMonitoring();
            window.location.assign(config.dashboardUrl);
            return;
        }

        const minutes = String(Math.floor(timeRemaining / 60)).padStart(2, "0");
        const seconds = String(timeRemaining % 60).padStart(2, "0");
        timerElement.textContent = `Time End In - ${minutes}:${seconds}`;
        timeRemaining -= 1;
    };

    updateTimer();
    timerId = window.setInterval(() => {
        if (cleanupStarted) {
            clearExamTimer();
            return;
        }
        if (!examStarted || monitoringBlocked || !monitoringActive) return;
        updateTimer();
    }, 1000);
}

function initializeSubmission() {
    examForm.addEventListener("submit", (event) => {
        if (submissionStarted || monitoringBlocked || !monitoringReady || !monitoringActive) {
            event.preventDefault();
            return;
        }

        submissionStarted = true;
        submitButton.disabled = true;
        cleanupCameraAndMonitoring();

        // Allow the browser to perform the normal POST to the Django form action.
    });
}

retryMonitoringButton.addEventListener("click", () => {
    prepareMonitoring();
});

changeCameraButton?.addEventListener("click", () => {
    if (cameraSelection) cameraSelection.hidden = false;
    cameraDeviceSelect?.focus({ preventScroll: true });
});

cameraDeviceSelect?.addEventListener("change", handleCameraSelectionChange);

if (navigator.mediaDevices?.addEventListener) {
    navigator.mediaDevices.addEventListener("devicechange", handleDeviceChange);
}

warningDismissButton.addEventListener("click", dismissWarning);
retryIdentityButton?.addEventListener("click", verifyIdentityAndHandleFailure);
retryIdentityWarningButton?.addEventListener("click", retryIdentityFromWarning);
startButton.addEventListener("click", startExam);

window.addEventListener("pagehide", cleanupCameraAndMonitoring, { once: true });
window.addEventListener("beforeunload", cleanupCameraAndMonitoring, { once: true });

document.addEventListener("DOMContentLoaded", () => {
    initializeQuestionNavigation();
    initializeSubmission();
    setExamInteractionEnabled(false);
    updateCameraDiagnostics();
    prepareMonitoring();
});
