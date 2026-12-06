/**
 * simulator-worker.js — Pyodide worker for the SeedSigner web simulator.
 *
 * Runs the real SeedSigner firmware (tag 0.8.7) under Pyodide. The firmware's
 * main loop blocks this worker thread forever by design, so ALL input flows
 * through the SharedArrayBuffer created by the UI thread (see webshim/
 * web_transport.py for the layout). Frames are posted back as RGBA buffers.
 *
 * Requires cross-origin isolation (COOP/COEP) for SharedArrayBuffer.
 * Serve with web/serve.py.
 */

self.onmessage = async (e) => {
  const msg = e.data || {};
  if (msg.type === "init") {
    await boot(msg.sab, msg.scanBuf, msg.imgBuf);
  }
};

function log(m) {
  self.postMessage({ type: "log", msg: m });
}

async function boot(sab, scanBuf, imgBuf) {
  try {
    log("Pyodide 로딩 중…");
    // NOTE: vendored Pyodide (>=0.28) throws "Classic web workers are not
    // supported" inside a classic worker, so this file runs as a module
    // worker (see main.js) and imports the ESM build instead of importScripts.
    const { loadPyodide } = await import("./vendor/pyodide/pyodide.mjs");
    const pyodide = await loadPyodide({ indexURL: "vendor/pyodide/" });

    log("패키지 로딩 중 (Pillow)…");
    await pyodide.loadPackage(["Pillow"]); // numpy is unused by the firmware

    log("펌웨어 압축 해제 중…");
    // firmware.f242aeaa5e1b.zip is replaced with the content-hashed filename
    // (firmware.<sha256>.zip) at package build time, so the file can be
    // served with an immutable long cache.
    const buf = await (await fetch("firmware.f242aeaa5e1b.zip")).arrayBuffer();
    pyodide.runPython("import os; os.chdir('/')"); // unpackArchive extracts to cwd
    pyodide.unpackArchive(buf, "zip"); // -> /ss, /pylib, /LICENSE.md

    log("펌웨어 초기화 중…");
    pyodide.runPython(`
import sys
sys.path.insert(0, "/ss")
sys.path.insert(0, "/pylib")
from webshim.bootstrap import bootstrap, prepare_firmware
bootstrap("/ss", "/pylib")
prepare_firmware()
`);

    // Forward every rendered PIL frame to the UI thread as RGBA.
    // Frames can arrive as RGB (normal canvas) or RGBA (e.g. show_image_pan
    // pushes an alpha-composited crop directly instead of the canvas), so
    // normalize to RGBA first instead of assuming 3 bytes per pixel.
    const sinkMod = pyodide.pyimport("webshim.display_sink");
    sinkMod.SINK.js_callback = (img) => {
      let rgbaImg = null;
      try {
        const size = img.size.toJs();
        rgbaImg = img.convert("RGBA");
        const bytes = rgbaImg.tobytes().toJs(); // Uint8Array, 4 bytes/px
        const rgba = new Uint8ClampedArray(bytes);
        if (rgba.length !== size[0] * size[1] * 4) throw new Error("bad frame size");
        self.postMessage(
          { type: "frame", w: size[0], h: size[1], data: rgba },
          [rgba.buffer]
        );
      } catch (err) {
        // Drop a broken frame; the next one will come.
      } finally {
        try { if (rgbaImg) rgbaImg.destroy(); } catch (_) {}
        try { img.destroy(); } catch (_) {}
      }
    };

    // Hand the shared buffer to the Python transport and start the
    // firmware's main loop. This call never returns.
    const view = new Int32Array(sab);
    pyodide.globals.set("__webshim_sab", view);
    // Decoded-QR payload buffer for the webcam scan flow (see
    // webshim/web_camera.py): the UI thread writes UTF-8 bytes here and
    // signals via SCAN_STATE; Python reads the text through this hook.
    const scanBytes = new Uint8Array(scanBuf);
    const textDecoder = new TextDecoder();
    pyodide.globals.set("__scanpart_text", () => {
      const n = Atomics.load(view, 14); // SCAN_LEN
      return textDecoder.decode(scanBytes.slice(0, n));
    });
    // Image-entropy frames/stills (see webshim/web_camera.py): the UI
    // thread writes RGB bytes to imgBuf on request; Python reads the slice
    // it needs after IMG_FRAME_READY / IMG_STILL_READY.
    const imgBytes = new Uint8Array(imgBuf);
    pyodide.globals.set("__imgbuf_read", (off, len) => imgBytes.slice(off, off + len));
    // Python-side JsProxy writes to the SAB are not reliably visible to
    // the UI thread across the worker boundary, so Python signals the UI
    // (READY / DICE_ACTIVE / slot consume) through this hook instead,
    // which performs a real JS Atomics.store on the raw view.
    pyodide.globals.set("__sab_store", (idx, val) => {
      Atomics.store(view, idx, val);
    });
    log("SeedSigner 실행 중");
    pyodide.runPython(`
from webshim.web_transport import SabTransport
from webshim import app_main
app_main.run(SabTransport(__webshim_sab))
`);
    // Unreachable unless the firmware loop exits.
    self.postMessage({ type: "error", msg: "펌웨어 루프가 종료되었습니다." });
  } catch (err) {
    self.postMessage({
      type: "error",
      msg: "초기화 실패: " + (err && err.message ? err.message : String(err)),
    });
  }
}
