/**
 * main.js — UI thread glue for the SeedSigner web simulator.
 *
 * Input transport: a SharedArrayBuffer shared with the worker.
 *   Int32 slots [0..7] : live pin levels (UP DOWN LEFT RIGHT PRESS KEY1 KEY2 KEY3)
 *   slot [8]           : dice request (0=none, 1..6=digit, 9=backspace)
 *   slot [9]           : dice-active flag (worker -> UI)
 *   slot [10]          : ready flag (worker -> UI)
 *   slot [11]          : click X (UI -> worker, 0 = none, else 1-based)
 *   slot [12]          : click Y (UI -> worker, 1-based)
 *   slot [13]          : camera SCAN_STATE (see webshim/web_camera.py):
 *                        0=IDLE 1=REQUESTED 2=PART_READY 3=FAILED 4=CANCELLED
 *   slot [14]          : reserved (scan payload length)
 *   slot [15]          : image-entropy IMG_STATE (see webshim/web_camera.py):
 *                        0=IDLE 1=FRAME_REQUESTED 2=FRAME_READY
 *                        3=STILL_REQUESTED 4=STILL_READY 5=FAILED
 *   slot [16]          : IMG_W: still capture width
 *   slot [17]          : IMG_H: still capture height
 * A second SharedArrayBuffer (bytes) carries the decoded QR payload text
 * (UTF-8); the worker reads it through the __scanpart_text hook. A third
 * buffer (imgBuf, 12MB) carries camera frames/stills for the image-entropy
 * flow; the worker reads slices through the __imgbuf_read hook.
 */

const PIN_INDEX = { up: 0, down: 1, left: 2, right: 3, press: 4, key1: 5, key2: 6, key3: 7 };
const DICE_SLOT = 8, DICE_ACTIVE = 9, READY = 10, CLICK_X = 11, CLICK_Y = 12;
const SCAN_STATE = 13, SCAN_LEN = 14, IMG_STATE = 15, IMG_W = 16, IMG_H = 17;
const SCAN_IDLE = 0, SCAN_REQUESTED = 1, SCAN_PART_READY = 2,
      SCAN_FAILED = 3, SCAN_CANCELLED = 4;
const IMG_IDLE = 0, IMG_FRAME_REQUESTED = 1, IMG_FRAME_READY = 2,
      IMG_STILL_REQUESTED = 3, IMG_STILL_READY = 4, IMG_FAILED = 5;

// Firmware release this simulator build runs (must match webshim/bootstrap.py).
const FIRMWARE_VERSION = "0.8.8";

const statusEl = document.getElementById("status");
const bootEl = document.getElementById("boot-overlay");
const errEl = document.getElementById("fatal");
const hintEl = document.getElementById("dice-hint");
const canvas = document.getElementById("screen");
const ctx = canvas.getContext("2d");

let view = null;
let diceActive = false;

function fatal(msg) {
  errEl.textContent = msg;
  errEl.hidden = false;
}

if (!window.crossOriginIsolated) {
  fatal("SharedArrayBuffer를 사용할 수 없습니다. COOP/COEP 헤더가 있는 서버로 실행하세요 (python3 web/serve.py).");
} else {
  const sab = new SharedArrayBuffer(18 * 4);
  view = new Int32Array(sab);
  // Decoded-QR payload buffer (UTF-8 bytes, written by the UI thread).
  const scanBuf = new SharedArrayBuffer(16384);
  const scanBytes = new Uint8Array(scanBuf);
  // Image-entropy frame buffer (see webshim/web_camera.py for layout).
  const imgBuf = new SharedArrayBuffer(12 * 1024 * 1024);
  const imgBytes = new Uint8Array(imgBuf);

  // Pyodide >=0.28 refuses classic workers ("Classic web workers are not
  // supported"), so main.js creates this worker with { type: "module" }.
  const worker = new Worker("simulator-worker.js?v=202612130730", { type: "module" });
  worker.onmessage = (e) => {
    const m = e.data || {};
    if (m.type === "frame") {
      try {
        ctx.putImageData(new ImageData(m.data, m.w, m.h), 0, 0);
      } catch (_) {}
    } else if (m.type === "log") {
      statusEl.textContent = m.msg;
    } else if (m.type === "error") {
      fatal(m.msg);
    }
  };
  worker.onerror = (e) => fatal("워커 오류: " + (e.message || e.type));
  worker.postMessage({ type: "init", sab, scanBuf, imgBuf });

  // --- Camera ------------------------------------------------------------
  // Webcam-backed camera for the firmware's ScanView and image-entropy
  // flows. Decoding/capture happens here in the UI thread (the worker
  // thread is blocked by the firmware loop and can never receive
  // messages); the worker only reads results from the shared buffers.
  // Protocols: see webshim/web_camera.py.
  //
  // Two modes share one webcam stream:
  //   "scan"   - fullscreen overlay viewfinder; decode QR -> scanBytes.
  //              The firmware's ScanView is rerouted (no Pi camera code).
  //   "stream" - no overlay; the REAL firmware preview screens run and
  //              pull frames/stills on demand -> imgBuf. The live feed
  //              renders on the simulator LCD like a real device, so all
  //              simulator buttons stay clickable.
  const NO_CAMERA = new URLSearchParams(location.search).has("nocamera");
  const camOverlay = document.getElementById("cam-overlay");
  const camVideo = document.getElementById("cam-video");
  const camStatus = document.getElementById("cam-status");
  const camCancel = document.getElementById("cam-cancel");
  const scanCanvas = document.createElement("canvas");
  const scanCtx = scanCanvas.getContext("2d", { willReadFrequently: true });
  const frameCanvas = document.createElement("canvas");
  frameCanvas.width = 240; frameCanvas.height = 240;
  const frameCtx = frameCanvas.getContext("2d", { willReadFrequently: true });
  const stillCanvas = document.createElement("canvas");
  const stillCtx = stillCanvas.getContext("2d");
  let camStream = null, camMode = null, camStarting = false, camTimer = 0, lastPart = "";
  let barcodeDetector = null, scanBusy = false;

  function camFailScan() {
    stopCam();
    Atomics.store(view, SCAN_STATE, SCAN_FAILED);
  }

  function camFailImg() {
    stopCam();
    Atomics.store(view, IMG_STATE, IMG_FAILED);
  }

  async function ensureCamera(mode) {
    if (camMode === mode || camStarting) return; // already on / prompt pending
    if (camMode) stopCam(); // never mix modes
    camStarting = true;
    try {
      const isScan = mode === "scan";
      const fail = isScan ? camFailScan : camFailImg;
      if (NO_CAMERA) { fail(); return; } // ?nocamera=1: exercise the error screen
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { fail(); return; }
      try {
        camStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } },
          audio: false,
        });
      } catch (e) { fail(); return; }
      // The firmware may have moved on while permission was pending.
      if (isScan && Atomics.load(view, SCAN_STATE) !== SCAN_REQUESTED) { stopCam(); return; }
      if (!isScan) {
        const ic = Atomics.load(view, IMG_STATE);
        if (ic !== IMG_FRAME_REQUESTED && ic !== IMG_STILL_REQUESTED) { stopCam(); return; }
      }
      camVideo.srcObject = camStream;
      try { await camVideo.play(); } catch (e) { fail(); return; }
      camMode = mode;
      lastPart = "";
      if (isScan) {
        camOverlay.hidden = false;
        camStatus.textContent = "QR 코드를 카메라에 보여주세요";
        camTimer = setInterval(scanTick, 200); // ~5fps, like the real device
      }
      // stream mode: no overlay, no timer; frames/stills are served on
      // demand from the poll loop below.
    } finally {
      camStarting = false;
    }
  }

  function stopCam() {
    camMode = null;
    clearInterval(camTimer);
    camTimer = 0;
    if (camStream) {
      camStream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
      camStream = null;
    }
    if (camVideo) camVideo.srcObject = null;
    if (camOverlay) camOverlay.hidden = true;
  }

  // --- Image entropy: serve frames/stills on demand (stream mode) --------
  function rgbaToRgb(src, dst) {
    for (let i = 0, j = 0; i < src.length; i += 4, j += 3) {
      dst[j] = src[i]; dst[j + 1] = src[i + 1]; dst[j + 2] = src[i + 2];
    }
    return dst;
  }

  function serveFrame() {
    const vw = camVideo.videoWidth, vh = camVideo.videoHeight;
    if (!vw || !vh) return false;
    frameCtx.drawImage(camVideo, 0, 0, 240, 240);
    const d = frameCtx.getImageData(0, 0, 240, 240).data;
    rgbaToRgb(d, imgBytes.subarray(0, 240 * 240 * 3));
    Atomics.store(view, IMG_STATE, IMG_FRAME_READY);
    return true;
  }

  function serveStill() {
    const vw = camVideo.videoWidth, vh = camVideo.videoHeight;
    if (!vw || !vh) return false;
    const w = Atomics.load(view, IMG_W) || 480;
    const h = Atomics.load(view, IMG_H) || 480;
    if (w * h * 3 > imgBytes.length) return false;
    stillCanvas.width = w; stillCanvas.height = h;
    const s = Math.min(vw, vh);
    stillCtx.drawImage(camVideo, (vw - s) / 2, (vh - s) / 2, s, s, 0, 0, w, h);
    const d = stillCtx.getImageData(0, 0, w, h).data;
    rgbaToRgb(d, imgBytes.subarray(0, w * h * 3));
    Atomics.store(view, IMG_STATE, IMG_STILL_READY);
    return true;
  }

  async function scanTick() {
    if (camMode !== "scan" || scanBusy) return; // never overlap two decodes
    if (Atomics.load(view, SCAN_STATE) !== SCAN_REQUESTED) return;
    scanBusy = true;
    try {
      let data = null;
      try { data = await decodeFrame(); } catch (_) { data = null; }
      if (!data || data === lastPart) return; // dedupe: same part, still in view
      lastPart = data;
      const bytes = new TextEncoder().encode(data);
      if (bytes.length === 0 || bytes.length > scanBytes.length) return;
      scanBytes.set(bytes);
      Atomics.store(view, SCAN_LEN, bytes.length);
      Atomics.store(view, SCAN_STATE, SCAN_PART_READY);
    } finally {
      scanBusy = false;
    }
  }

  async function decodeFrame() {
    const vw = camVideo.videoWidth, vh = camVideo.videoHeight;
    if (!vw || !vh) return null;
    const w = 480, h = Math.max(1, Math.round((480 * vh) / vw));
    if (scanCanvas.width !== w || scanCanvas.height !== h) {
      scanCanvas.width = w;
      scanCanvas.height = h;
    }
    scanCtx.drawImage(camVideo, 0, 0, w, h);
    // 1) Native BarcodeDetector (Chrome/Edge, any OS).
    try {
      if ("BarcodeDetector" in window) {
        if (!barcodeDetector) barcodeDetector = new BarcodeDetector({ formats: ["qr_code"] });
        const codes = await barcodeDetector.detect(scanCanvas);
        if (codes && codes.length && codes[0].rawValue) return codes[0].rawValue;
      }
    } catch (_) { /* fall through to jsQR */ }
    // 2) jsQR fallback (Safari/Firefox).
    try {
      if (typeof jsQR === "function") {
        const img = scanCtx.getImageData(0, 0, w, h);
        const res = jsQR(img.data, w, h);
        if (res && res.data) return res.data;
      }
    } catch (_) {}
    return null;
  }

  if (camCancel) camCancel.addEventListener("click", () => {
    // Overlay cancel = back for the scan flow. (Stream mode shows no
    // overlay; the firmware's own LEFT button handling applies there.)
    if (camMode === "scan") Atomics.store(view, SCAN_STATE, SCAN_CANCELLED);
    stopCam();
  });

  // Poll worker -> UI flags.
  let clickStuckSince = 0;
  setInterval(() => {
    if (!view) return;
    if (view[READY] === 1 && !bootEl.hidden) {
      bootEl.hidden = true;
      bootEl.style.display = "none"; // belt & suspenders: CSS `display: flex` overrides [hidden]
      statusEl.textContent = "준비 완료";
    }
    const active = view[DICE_ACTIVE] === 1;
    if (active !== diceActive) {
      diceActive = active;
      hintEl.classList.toggle("active", active);
    }
    // Safety: if a click signal was never consumed by the worker (e.g. the
    // worker died mid-click), reset it so the UI doesn't freeze permanently.
    if (view[CLICK_X] !== 0) {
      if (!clickStuckSince) clickStuckSince = Date.now();
      else if (Date.now() - clickStuckSince > 2000) {
        view[CLICK_X] = 0;
        view[CLICK_Y] = 0;
        clickStuckSince = 0;
      }
    } else {
      clickStuckSince = 0;
    }
    // Camera: scan uses the fullscreen overlay; image entropy ("stream"
    // mode) pulls frames/stills on demand with no overlay so the
    // simulator buttons stay clickable. ensureCamera guards against
    // re-entry while the permission prompt is pending.
    const sc = Atomics.load(view, SCAN_STATE);
    const ic = Atomics.load(view, IMG_STATE);
    if (sc === SCAN_REQUESTED && camMode !== "scan") ensureCamera("scan");
    else if ((ic === IMG_FRAME_REQUESTED || ic === IMG_STILL_REQUESTED) && camMode !== "stream") ensureCamera("stream");
    else if (camMode === "scan" && sc !== SCAN_REQUESTED && sc !== SCAN_PART_READY) stopCam();
    else if (camMode === "stream" && ic === IMG_IDLE) stopCam();
  }, 200);

  // Frames/stills are served on their own faster timer: since 0.8.8 image
  // entropy needs 50 distinct preview frames before the final capture, which
  // would take 10+ seconds at the 200ms flag-poll rate.
  setInterval(() => {
    if (camMode === "stream") {
      const ic = Atomics.load(view, IMG_STATE);
      if (ic === IMG_FRAME_REQUESTED) {
        if (NO_CAMERA) camFailImg();
        else if (!serveFrame()) Atomics.store(view, IMG_STATE, IMG_FAILED);
      } else if (ic === IMG_STILL_REQUESTED) {
        if (NO_CAMERA) camFailImg();
        else if (!serveStill()) Atomics.store(view, IMG_STATE, IMG_FAILED);
      }
    }
  }, 50);

  // --- Touchscreen-style screen clicks -----------------------------------
  // Clicking the LCD itself navigates to the clicked menu item: the worker
  // hit-tests the live firmware buttons and synthesizes the joystick path.
  // Y is written first; X (nonzero) is the "click ready" signal.
  canvas.addEventListener("click", (e) => {
    if (!view || view[CLICK_X] !== 0) return;
    const r = canvas.getBoundingClientRect();
    const fx = Math.floor(((e.clientX - r.left) / r.width) * 240);
    const fy = Math.floor(((e.clientY - r.top) / r.height) * 240);
    if (fx < 0 || fx > 239 || fy < 0 || fy > 239) return;
    view[CLICK_Y] = fy + 1;
    view[CLICK_X] = fx + 1;
  });

  // --- Device buttons (pointer) ------------------------------------------
  document.querySelectorAll("[data-pin]").forEach((el) => {
    const idx = Number(el.dataset.pin);
    // Hold each press for at least MIN_HOLD_MS: a trackpad tap releases almost
    // instantly, and screens that wait on a camera frame between pin polls
    // (image entropy preview) would miss it.
    const MIN_HOLD_MS = 150;
    let pressedAt = 0, releaseTimer = 0;
    const down = (ev) => {
      ev.preventDefault();
      clearTimeout(releaseTimer);
      pressedAt = Date.now();
      view[idx] = 1;
      el.classList.add("held");
    };
    const up = () => {
      clearTimeout(releaseTimer);
      releaseTimer = setTimeout(() => { view[idx] = 0; el.classList.remove("held"); },
        Math.max(0, MIN_HOLD_MS - (Date.now() - pressedAt)));
    };
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointerleave", up);
    el.addEventListener("pointercancel", up);
  });
  document.addEventListener("contextmenu", (e) => {
    if (e.target.closest(".device")) e.preventDefault();
  });

  // --- Keyboard ------------------------------------------------------------
  // Dice screen active: 1..6 = direct dice entry, Backspace = undo one roll.
  // Otherwise: arrows/Enter = joystick, 1/2/3 = side buttons 1/2/3.
  const ARROW_PIN = { ArrowUp: 0, ArrowDown: 1, ArrowLeft: 2, ArrowRight: 3 };

  function requestDice(code) {
    if (view[DICE_SLOT] === 0) view[DICE_SLOT] = code;
  }

  document.addEventListener("keydown", (e) => {
    if (e.repeat || !view) return;
    const k = e.key;

    if (diceActive && k >= "1" && k <= "6") {
      requestDice(Number(k));
      e.preventDefault();
      return;
    }
    if (diceActive && k === "Backspace") {
      requestDice(9);
      e.preventDefault();
      return;
    }
    if (ARROW_PIN[k] !== undefined) {
      view[ARROW_PIN[k]] = 1;
      e.preventDefault();
      return;
    }
    if (k === "Enter") {
      view[PIN_INDEX.press] = 1;
      e.preventDefault();
      return;
    }
    if (!diceActive && (k === "1" || k === "2" || k === "3")) {
      view[PIN_INDEX["key" + k]] = 1;
      e.preventDefault();
    }
  });

  document.addEventListener("keyup", (e) => {
    if (!view) return;
    const k = e.key;
    if (ARROW_PIN[k] !== undefined) view[ARROW_PIN[k]] = 0;
    else if (k === "Enter") view[PIN_INDEX.press] = 0;
    else if (k === "1" || k === "2" || k === "3") view[PIN_INDEX["key" + k]] = 0;
  });
}

// --- Firmware version / latest-release check ------------------------------
(function () {
  var el = document.getElementById("ver-latest");
  if (!el) return;
  fetch("https://api.github.com/repos/SeedSigner/seedsigner/releases/latest")
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (j) {
      if (!j || !j.tag_name) return;
      var latest = String(j.tag_name).replace(/^v/i, "");
      if (latest === FIRMWARE_VERSION) {
        el.textContent = "최신 버전입니다";
        el.className = "ver-ok";
      } else {
        el.textContent = "최신: v" + latest + " — 업데이트 확인";
        el.className = "ver-old";
        el.href = "https://github.com/SeedSigner/seedsigner/releases";
      }
      el.hidden = false;
    })
    .catch(function () { /* offline: keep the static badge + link */ });
})();
