// Installed before app JavaScript. Observe native GL calls without synthesizing
// contexts, pixels, application state, or preserveDrawingBuffer behavior.
export function observeWebGL({ unavailable = false, minSceneColors = 17 } = {}) {
  const entries = [];
  const state = { entries, maxActive: 0, unavailable, sampleErrors: [] };
  window.__seed3dQA = state;
  const original = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, ...args) {
    if (unavailable && /^(webgl2?|experimental-webgl)$/.test(type)) return null;
    const gl = original.call(this, type, ...args);
    if (!gl || !/^(webgl2?|experimental-webgl)$/.test(type)) return gl;
    if (entries.some((entry) => entry.gl === gl)) return gl;
    const entry = {
      gl, canvas: this, type, createdAt: performance.now(), draws: 0,
      firstPixelsAt: null, hashes: [], uniqueColors: 0, lostEvents: 0
    };
    const extension = gl.getExtension("WEBGL_debug_renderer_info");
    entry.platform = {
      vendor: gl.getParameter(extension?.UNMASKED_VENDOR_WEBGL ?? gl.VENDOR),
      renderer: gl.getParameter(extension?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER),
      version: gl.getParameter(gl.VERSION),
      maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE)
    };
    entries.push(entry);
    state.maxActive = Math.max(state.maxActive, entries.filter((item) => !item.gl.isContextLost()).length);
    this.addEventListener("webglcontextlost", () => { entry.lostEvents += 1; });
    for (const name of ["drawElements", "drawArrays", "drawElementsInstanced", "drawArraysInstanced"]) {
      if (typeof gl[name] !== "function") continue;
      const draw = gl[name].bind(gl);
      gl[name] = (...params) => {
        const result = draw(...params);
        entry.draws += 1;
        // Only the actual default framebuffer proves visible scene rendering.
        if (gl.getParameter(gl.FRAMEBUFFER_BINDING) !== null) return result;
        try {
          const width = gl.drawingBufferWidth, height = gl.drawingBufferHeight;
          if (!width || !height || gl.isContextLost()) return result;
          const pixels = new Uint8Array(width * height * 4);
          gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
          const colors = new Set();
          let hash = 2166136261;
          for (let i = 0; i < pixels.length; i += 4 * Math.max(1, Math.floor(width * height / 16000))) {
            const color = pixels[i] << 16 | pixels[i + 1] << 8 | pixels[i + 2];
            colors.add(color);
            hash = Math.imul(hash ^ color, 16777619) >>> 0;
          }
          entry.uniqueColors = colors.size;
          entry.lastHash = hash;
          entry.width = width;
          entry.height = height;
          if (colors.size >= minSceneColors) {
            entry.firstPixelsAt ??= performance.now();
            if (entry.hashes.at(-1) !== hash) entry.hashes.push(hash);
            if (entry.hashes.length > 100) entry.hashes.shift();
          }
        } catch (error) { state.sampleErrors.push(String(error.message)); }
        return result;
      };
    }
    return gl;
  };
  state.snapshot = () => ({
    activeContexts: entries.filter((item) => !item.gl.isContextLost()).length,
    maxActive: state.maxActive,
    createdContexts: entries.length,
    sampleErrors: state.sampleErrors,
    contexts: entries.map(({ gl, canvas, ...entry }) => ({
      ...entry, lost: gl.isContextLost(), attached: canvas.isConnected
    }))
  });
}
