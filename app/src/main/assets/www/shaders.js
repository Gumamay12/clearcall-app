// ClearCall Studio WebGL2 Video Engine v2.0
// True 9-tap edge-preserving bilateral skin smoothing + filmic soft-shoulder highlights + split-toning.

const FILTER_CATALOG = [
  { id: 0,  name: "Original",      cat: "all",       swatch: "linear-gradient(135deg,#64748b,#cbd5e1)" },
  // Portrait (Natural Skin & Studio Lighting)
  { id: 1,  name: "Clean Studio",  cat: "portrait",  swatch: "linear-gradient(135deg,#f8fafc,#cbd5e1)" },
  { id: 2,  name: "Soft Silk",     cat: "portrait",  swatch: "linear-gradient(135deg,#fce7f3,#fef3c7)" },
  { id: 3,  name: "Natural Glow",  cat: "portrait",  swatch: "linear-gradient(135deg,#fde68a,#fed7aa)" },
  { id: 4,  name: "Dewy Rose",     cat: "portrait",  swatch: "linear-gradient(135deg,#fbcfe8,#fda4af)" },
  { id: 5,  name: "Warm Cream",    cat: "portrait",  swatch: "linear-gradient(135deg,#fef3c7,#fdba74)" },
  // Cinematic (Split-Toned Film Stocks)
  { id: 6,  name: "Seoul Film",    cat: "cinematic", swatch: "linear-gradient(135deg,#e0f2fe,#fce7f3)" },
  { id: 7,  name: "Golden Sunset", cat: "cinematic", swatch: "linear-gradient(135deg,#f59e0b,#fb7185)" },
  { id: 8,  name: "Kodak Portra",  cat: "cinematic", swatch: "linear-gradient(135deg,#fcd34d,#b45309)" },
  { id: 9,  name: "Fuji Pro",      cat: "cinematic", swatch: "linear-gradient(135deg,#6ee7b7,#38bdf8)" },
  { id: 10, name: "Cinema Teal",   cat: "cinematic", swatch: "linear-gradient(135deg,#0284c7,#ea580c)" },
  // Low-Light & Clarity
  { id: 11, name: "Low-Light Pro", cat: "clarity",   swatch: "linear-gradient(135deg,#fef08a,#60a5fa)" },
  { id: 12, name: "Crystal Clear", cat: "clarity",   swatch: "linear-gradient(135deg,#38bdf8,#818cf8)" },
  { id: 13, name: "True Daylight", cat: "clarity",   swatch: "linear-gradient(135deg,#e0f2fe,#ffffff)" },
  { id: 14, name: "Vibrant HDR",   cat: "clarity",   swatch: "linear-gradient(135deg,#fb7185,#34d399)" },
  // Editorial / Moody
  { id: 15, name: "Moody Matte",   cat: "moody",     swatch: "linear-gradient(135deg,#94a3b8,#334155)" },
  { id: 16, name: "Champagne",     cat: "moody",     swatch: "linear-gradient(135deg,#fde68a,#78716c)" },
  { id: 17, name: "Arctic Cool",   cat: "moody",     swatch: "linear-gradient(135deg,#7dd3fc,#1e3a8a)" },
  { id: 18, name: "Leica Mono",    cat: "moody",     swatch: "linear-gradient(135deg,#f1f5f9,#0f172a)" }
];

const VERTEX_SHADER_SRC = `#version 300 es
in vec2 aPos;
in vec2 aTex;
out vec2 vTex;
void main() {
  gl_Position = vec4(aPos, 0.0, 1.0);
  vTex = aTex;
}`;

const FRAGMENT_SHADER_SRC = `#version 300 es
precision highp float;
in vec2 vTex;
out vec4 fragColor;

uniform sampler2D uTex;
uniform vec2 uTexel;
uniform int uFilterId;
uniform float uIntensity;
uniform float uAutoEnhance;
uniform float uBypass;

float luma(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Filmic soft-shoulder roll-off prevents blown-out bright skin/backgrounds
vec3 softRollOff(vec3 c) {
  return c / (1.0 + max(vec3(0.0), c - 0.85) * 0.45);
}

// Smooth S-curve contrast without clipping blacks or whites
vec3 filmicContrast(vec3 c, float strength) {
  vec3 s = c * c * (3.0 - 2.0 * c);
  return mix(c, s, strength);
}

// Vibrance boosts muted colors while protecting already-saturated skin tones
vec3 vibrance(vec3 c, float amount) {
  float avg = (c.r + c.g + c.b) / 3.0;
  float mx = max(c.r, max(c.g, c.b));
  float sat = mx - avg;
  float boost = amount * (1.0 - clamp(sat * 2.2, 0.0, 1.0));
  return clamp(mix(vec3(luma(c)), c, 1.0 + boost), 0.0, 1.0);
}

// Shadow lift that ONLY recovers dark areas, keeping highlights untouched
vec3 recoverShadows(vec3 c, float amount) {
  float l = luma(c);
  float mask = pow(1.0 - clamp(l, 0.0, 1.0), 2.4);
  return clamp(c + vec3(amount * mask * 0.42), 0.0, 1.0);
}

// True 9-tap edge-preserving bilateral filter (smooths skin/noise, keeps eyes/hair sharp)
vec3 bilateralSmooth(vec2 uv, vec3 center, float radius, float sigmaColor) {
  vec3 sum = center * 2.5;
  float wSum = 2.5;
  vec2 offsets[8];
  offsets[0] = vec2( radius,  0.0);
  offsets[1] = vec2(-radius,  0.0);
  offsets[2] = vec2( 0.0,  radius);
  offsets[3] = vec2( 0.0, -radius);
  offsets[4] = vec2( radius * 0.7,  radius * 0.7);
  offsets[5] = vec2(-radius * 0.7,  radius * 0.7);
  offsets[6] = vec2( radius * 0.7, -radius * 0.7);
  offsets[7] = vec2(-radius * 0.7, -radius * 0.7);

  for (int i = 0; i < 8; i++) {
    vec3 s = texture(uTex, uv + offsets[i] * uTexel).rgb;
    float d = length(s - center);
    float w = exp(-(d * d) / (2.0 * sigmaColor * sigmaColor));
    sum += s * w;
    wSum += w;
  }
  return sum / wSum;
}

// Gentle unsharp mask that avoids amplifying grain
vec3 naturalSharpen(vec2 uv, vec3 center, float amount) {
  vec3 n = texture(uTex, uv + vec2(0.0, uTexel.y)).rgb;
  vec3 s = texture(uTex, uv - vec2(0.0, uTexel.y)).rgb;
  vec3 e = texture(uTex, uv + vec2(uTexel.x, 0.0)).rgb;
  vec3 w = texture(uTex, uv - vec2(uTexel.x, 0.0)).rgb;
  vec3 blur = (n + s + e + w) * 0.25;
  vec3 detail = center - blur;
  // Soft threshold prevents sharpening sensor noise
  float mag = length(detail);
  float mask = smoothstep(0.015, 0.06, mag);
  return clamp(center + detail * amount * mask, 0.0, 1.0);
}

// Split toning: tint shadows and highlights separately for pro film look
vec3 splitTone(vec3 c, vec3 shadowTint, vec3 highTint, float strength) {
  float l = luma(c);
  vec3 sh = mix(vec3(1.0), shadowTint, (1.0 - l) * strength);
  vec3 hi = mix(vec3(1.0), highTint, l * strength);
  return clamp(c * sh * hi, 0.0, 1.0);
}

vec3 applyStudioAutoEnhance(vec2 uv, vec3 col) {
  // 1. Subtle low-light denoise without losing facial detail
  vec3 clean = bilateralSmooth(uv, col, 1.6, 0.065);
  col = mix(col, clean, 0.38);
  // 2. Gentle shadow recovery for dim rooms
  col = recoverShadows(col, 0.42);
  // 3. Soft filmic contrast + subtle eye/edge clarity
  col = filmicContrast(col, 0.16);
  col = naturalSharpen(uv, col, 0.30);
  // 4. Natural vibrance (skin-safe) + highlight roll-off
  col = vibrance(col, 0.14);
  col = softRollOff(col);
  return clamp(col, 0.0, 1.0);
}

vec3 applyFilter(vec2 uv, vec3 base, int id) {
  vec3 c = base;

  if (id == 1) { // Clean Studio: subtle bilateral + crisp neutral key light
    vec3 sm = bilateralSmooth(uv, c, 2.0, 0.08);
    c = mix(c, sm, 0.42);
    c = recoverShadows(c, 0.35);
    c = filmicContrast(c, 0.18);
    c = naturalSharpen(uv, c, 0.25);
  } else if (id == 2) { // Soft Silk: porcelain editorial beauty smoothing
    vec3 sm = bilateralSmooth(uv, c, 2.8, 0.11);
    c = mix(c, sm, 0.68);
    c = recoverShadows(c, 0.30);
    c = splitTone(c, vec3(0.98, 0.99, 1.04), vec3(1.04, 1.01, 0.99), 0.35);
    c = vibrance(c, 0.06);
  } else if (id == 3) { // Natural Glow: healthy sunlit skin radiance
    vec3 sm = bilateralSmooth(uv, c, 2.2, 0.09);
    c = mix(c, sm, 0.48);
    c = recoverShadows(c, 0.36);
    c = splitTone(c, vec3(1.00, 0.98, 0.96), vec3(1.07, 1.02, 0.94), 0.42);
    c = vibrance(c, 0.14);
  } else if (id == 4) { // Dewy Rose: soft Korean beauty rose tint
    vec3 sm = bilateralSmooth(uv, c, 2.4, 0.10);
    c = mix(c, sm, 0.56);
    c = recoverShadows(c, 0.32);
    c = splitTone(c, vec3(1.01, 0.96, 1.03), vec3(1.06, 0.98, 1.01), 0.40);
  } else if (id == 5) { // Warm Cream: creamy warm portrait highlights
    vec3 sm = bilateralSmooth(uv, c, 2.3, 0.095);
    c = mix(c, sm, 0.50);
    c = splitTone(c, vec3(1.03, 0.99, 0.93), vec3(1.08, 1.03, 0.92), 0.45);
    c = filmicContrast(c, 0.12);
  } else if (id == 6) { // Seoul Film: airy pastel blues & clean skin
    vec3 sm = bilateralSmooth(uv, c, 1.8, 0.08);
    c = mix(c, sm, 0.35);
    c = recoverShadows(c, 0.40);
    c = splitTone(c, vec3(0.94, 0.99, 1.08), vec3(1.03, 1.01, 1.00), 0.45);
    c = filmicContrast(c, 0.10);
  } else if (id == 7) { // Golden Sunset: cinematic warm gold hour
    c = splitTone(c, vec3(1.02, 0.94, 0.92), vec3(1.14, 1.03, 0.86), 0.58);
    c = filmicContrast(c, 0.22);
    c = vibrance(c, 0.16);
  } else if (id == 8) { // Kodak Portra: classic portrait film emulation
    vec3 sm = bilateralSmooth(uv, c, 1.6, 0.07);
    c = mix(c, sm, 0.25);
    c = c * 0.96 + vec3(0.025, 0.022, 0.018); // subtle lifted film blacks
    c = splitTone(c, vec3(0.98, 0.99, 0.95), vec3(1.08, 1.03, 0.92), 0.50);
    c = filmicContrast(c, 0.20);
  } else if (id == 9) { // Fuji Pro: crisp emerald greens & cool highlights
    c = splitTone(c, vec3(0.92, 1.04, 1.02), vec3(1.02, 1.03, 0.98), 0.50);
    c = filmicContrast(c, 0.24);
    c = vibrance(c, 0.18);
  } else if (id == 10) { // Cinema Teal: balanced teal shadows + warm skin
    c = splitTone(c, vec3(0.84, 1.02, 1.12), vec3(1.12, 1.01, 0.88), 0.62);
    c = filmicContrast(c, 0.28);
    c = vibrance(c, 0.14);
  } else if (id == 11) { // Low-Light Pro: clean night recovery without washout
    vec3 dn = bilateralSmooth(uv, c, 2.2, 0.09);
    c = mix(c, dn, 0.55);
    c = pow(max(c, vec3(0.001)), vec3(0.82));
    c = recoverShadows(c, 0.55);
    c = naturalSharpen(uv, c, 0.35);
    c = filmicContrast(c, 0.14);
  } else if (id == 12) { // Crystal Clear: crisp HD lens clarity
    c = naturalSharpen(uv, c, 0.62);
    c = filmicContrast(c, 0.24);
    c = vibrance(c, 0.16);
  } else if (id == 13) { // True Daylight: neutralizes yellow indoor bulbs
    c = recoverShadows(c, 0.34);
    c = splitTone(c, vec3(0.94, 0.99, 1.09), vec3(0.96, 1.00, 1.07), 0.52);
    c = filmicContrast(c, 0.15);
  } else if (id == 14) { // Vibrant HDR: punchy natural color + local pop
    c = recoverShadows(c, 0.38);
    c = naturalSharpen(uv, c, 0.36);
    c = filmicContrast(c, 0.24);
    c = vibrance(c, 0.34);
  } else if (id == 15) { // Moody Matte: editorial faded blacks
    c = c * 0.90 + vec3(0.055, 0.058, 0.064);
    c = mix(vec3(luma(c)), c, 0.82);
    c = splitTone(c, vec3(0.93, 0.97, 1.04), vec3(1.04, 1.01, 0.96), 0.40);
  } else if (id == 16) { // Champagne: luxury muted warm editorial
    vec3 sm = bilateralSmooth(uv, c, 2.0, 0.085);
    c = mix(c, sm, 0.38);
    c = mix(vec3(luma(c)), c, 0.86);
    c = splitTone(c, vec3(1.02, 0.98, 0.92), vec3(1.09, 1.04, 0.93), 0.52);
  } else if (id == 17) { // Arctic Cool: sleek blue-silver cinematic tone
    c = mix(vec3(luma(c)), c, 0.84);
    c = splitTone(c, vec3(0.86, 0.97, 1.14), vec3(0.96, 1.01, 1.06), 0.55);
    c = filmicContrast(c, 0.22);
  } else if (id == 18) { // Leica Mono: rich high-contrast monochrome
    float g = luma(c);
    vec3 m = vec3(g);
    m = filmicContrast(m, 0.42);
    m = naturalSharpen(uv, m, 0.30);
    c = m;
  }

  return softRollOff(clamp(c, 0.0, 1.0));
}

void main() {
  vec3 orig = texture(uTex, vTex).rgb;
  if (uBypass > 0.5) {
    fragColor = vec4(orig, 1.0);
    return;
  }

  vec3 col = orig;
  if (uAutoEnhance > 0.5) {
    col = applyStudioAutoEnhance(vTex, col);
  }
  if (uFilterId > 0) {
    vec3 graded = applyFilter(vTex, col, uFilterId);
    col = mix(col, graded, uIntensity);
  }
  fragColor = vec4(col, 1.0);
}`;

class VideoFilterEngine {
  constructor() {
    this.canvas = document.createElement("canvas");
    this.canvas.width = 640;
    this.canvas.height = 480;
    this.gl = this.canvas.getContext("webgl2", { preserveDrawingBuffer: false, antialias: false });
    this.sourceVideo = document.createElement("video");
    this.sourceVideo.muted = true;
    this.sourceVideo.playsInline = true;
    this.sourceVideo.autoplay = true;

    this.filterId = 0;
    this.intensity = 0.75;
    this.autoEnhance = true;
    this.bypass = false;
    this.targetFps = 24;
    this.lastFrameTime = 0;
    this.running = false;
    this.rafId = null;
    this.outputStream = null;

    if (this.gl) this._initGL();
  }

  _compileShader(type, src) {
    const gl = this.gl;
    const shader = gl.createShader(type);
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      console.error("Shader error:", gl.getShaderInfoLog(shader));
    }
    return shader;
  }

  _initGL() {
    const gl = this.gl;
    const vs = this._compileShader(gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
    const fs = this._compileShader(gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
    this.program = gl.createProgram();
    gl.attachShader(this.program, vs);
    gl.attachShader(this.program, fs);
    gl.linkProgram(this.program);
    gl.useProgram(this.program);

    const quad = new Float32Array([
      -1, -1, 0, 1,
       1, -1, 1, 1,
      -1,  1, 0, 0,
       1,  1, 1, 0
    ]);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);

    const posLoc = gl.getAttribLocation(this.program, "aPos");
    const texLoc = gl.getAttribLocation(this.program, "aTex");
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(texLoc);
    gl.vertexAttribPointer(texLoc, 2, gl.FLOAT, false, 16, 8);

    this.texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    this.uTexel = gl.getUniformLocation(this.program, "uTexel");
    this.uFilterId = gl.getUniformLocation(this.program, "uFilterId");
    this.uIntensity = gl.getUniformLocation(this.program, "uIntensity");
    this.uAutoEnhance = gl.getUniformLocation(this.program, "uAutoEnhance");
    this.uBypass = gl.getUniformLocation(this.program, "uBypass");
  }

  async attachCameraStream(rawVideoStream) {
    this.sourceVideo.srcObject = rawVideoStream;
    await this.sourceVideo.play().catch(() => {});

    const track = rawVideoStream.getVideoTracks()[0];
    if (track) {
      const settings = track.getSettings();
      if (settings.width && settings.height) {
        this.canvas.width = settings.width;
        this.canvas.height = settings.height;
      }
    }

    if (!this.running) {
      this.running = true;
      this._renderLoop(0);
    }

    if (!this.outputStream) {
      this.outputStream = this.canvas.captureStream(this.targetFps);
    }
    return this.outputStream;
  }

  setTargetFps(fps) { this.targetFps = fps; }
  setFilter(id) { this.filterId = id; }
  setIntensity(v) { this.intensity = Math.max(0, Math.min(1, v)); }
  setAutoEnhance(on) { this.autoEnhance = !!on; }
  setBypass(on) { this.bypass = !!on; }

  resume() {
    if (this.sourceVideo && this.sourceVideo.srcObject) {
      this.sourceVideo.play().catch(() => {});
    }
    this.lastFrameTime = 0;
    if (!this.running) {
      this.running = true;
      this._renderLoop(0);
    }
  }

  _renderLoop(now) {
    if (!this.running) return;
    this.rafId = requestAnimationFrame((t) => this._renderLoop(t));

    if (now - this.lastFrameTime < 1000 / this.targetFps) return;
    this.lastFrameTime = now;
    if (this.sourceVideo.readyState < 2 || !this.gl) return;

    const vw = this.sourceVideo.videoWidth || 640;
    const vh = this.sourceVideo.videoHeight || 480;
    if (this.canvas.width !== vw || this.canvas.height !== vh) {
      this.canvas.width = vw;
      this.canvas.height = vh;
    }

    const gl = this.gl;
    gl.viewport(0, 0, vw, vh);
    gl.useProgram(this.program);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.sourceVideo);

    gl.uniform2f(this.uTexel, 1.0 / vw, 1.0 / vh);
    gl.uniform1i(this.uFilterId, this.filterId);
    gl.uniform1f(this.uIntensity, this.intensity);
    gl.uniform1f(this.uAutoEnhance, this.autoEnhance ? 1.0 : 0.0);
    gl.uniform1f(this.uBypass, this.bypass ? 1.0 : 0.0);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
}

window.FILTER_CATALOG = FILTER_CATALOG;
window.VideoFilterEngine = VideoFilterEngine;
