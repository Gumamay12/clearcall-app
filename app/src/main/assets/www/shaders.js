// Real-Time WebGL2 GPU Video Filter & Auto-Enhance Pipeline
// Runs directly on the camera stream before WebRTC encoding so remote callers see it live.

const FILTER_CATALOG = [
  { id: 0,  name: "Original",      cat: "all",       swatch: "linear-gradient(135deg,#64748b,#cbd5e1)" },
  // Portrait & Skin (1-5)
  { id: 1,  name: "Natural Glow",  cat: "portrait",  swatch: "linear-gradient(135deg,#fde68a,#fca5a5)" },
  { id: 2,  name: "Soft Smooth",   cat: "portrait",  swatch: "linear-gradient(135deg,#fbcfe8,#fef3c7)" },
  { id: 3,  name: "Porcelain",     cat: "portrait",  swatch: "linear-gradient(135deg,#f8fafc,#e2e8f0)" },
  { id: 4,  name: "Warm Peach",    cat: "portrait",  swatch: "linear-gradient(135deg,#fdba74,#fb7185)" },
  { id: 5,  name: "Studio Light",  cat: "portrait",  swatch: "linear-gradient(135deg,#ffffff,#93c5fd)" },
  // Cinematic & Aesthetic (6-10)
  { id: 6,  name: "Seoul Clean",   cat: "cinematic", swatch: "linear-gradient(135deg,#bae6fd,#fbcfe8)" },
  { id: 7,  name: "Golden Hour",   cat: "cinematic", swatch: "linear-gradient(135deg,#f59e0b,#f97316)" },
  { id: 8,  name: "Kodak Warm",    cat: "cinematic", swatch: "linear-gradient(135deg,#fbbf24,#92400e)" },
  { id: 9,  name: "Fuji Crisp",    cat: "cinematic", swatch: "linear-gradient(135deg,#34d399,#38bdf8)" },
  { id: 10, name: "Teal & Orange", cat: "cinematic", swatch: "linear-gradient(135deg,#0ea5e9,#f97316)" },
  // Clarity & Low-Light (11-14)
  { id: 11, name: "Night Boost",   cat: "clarity",   swatch: "linear-gradient(135deg,#fef08a,#38bdf8)" },
  { id: 12, name: "Crisp HD",      cat: "clarity",   swatch: "linear-gradient(135deg,#22d3ee,#818cf8)" },
  { id: 13, name: "Daylight Fix",  cat: "clarity",   swatch: "linear-gradient(135deg,#e0f2fe,#fef9c3)" },
  { id: 14, name: "Vivid Pop",     cat: "clarity",   swatch: "linear-gradient(135deg,#f43f5e,#2dd4bf)" },
  // Moody & Film (15-18)
  { id: 15, name: "Vintage 90s",   cat: "moody",     swatch: "linear-gradient(135deg,#d97706,#475569)" },
  { id: 16, name: "Rose Mist",     cat: "moody",     swatch: "linear-gradient(135deg,#f472b6,#a78bfa)" },
  { id: 17, name: "Cool Slate",    cat: "moody",     swatch: "linear-gradient(135deg,#38bdf8,#1e293b)" },
  { id: 18, name: "Classic Noir",  cat: "moody",     swatch: "linear-gradient(135deg,#e2e8f0,#0f172a)" }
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

float luma(vec3 c) {
  return dot(c, vec3(0.299, 0.587, 0.114));
}

vec3 adjustSat(vec3 c, float s) {
  float l = luma(c);
  return mix(vec3(l), c, s);
}

vec3 adjustContrast(vec3 c, float k) {
  return clamp((c - 0.5) * k + 0.5, 0.0, 1.0);
}

vec3 liftShadows(vec3 c, float amount) {
  return clamp(c + amount * (1.0 - c) * (1.0 - c), 0.0, 1.0);
}

vec3 softSkinBlur(vec2 uv, vec3 center) {
  vec3 acc = center * 2.0;
  float wSum = 2.0;
  vec2 offs[4];
  offs[0] = vec2(uTexel.x * 2.0, 0.0);
  offs[1] = vec2(-uTexel.x * 2.0, 0.0);
  offs[2] = vec2(0.0, uTexel.y * 2.0);
  offs[3] = vec2(0.0, -uTexel.y * 2.0);
  for (int i = 0; i < 4; i++) {
    vec3 s = texture(uTex, uv + offs[i]).rgb;
    float diff = length(s - center);
    float w = exp(-diff * 14.0);
    acc += s * w;
    wSum += w;
  }
  return acc / wSum;
}

vec3 sharpen(vec2 uv, vec3 center, float amount) {
  vec3 n = texture(uTex, uv + vec2(0.0, uTexel.y)).rgb;
  vec3 s = texture(uTex, uv - vec2(0.0, uTexel.y)).rgb;
  vec3 e = texture(uTex, uv + vec2(uTexel.x, 0.0)).rgb;
  vec3 w = texture(uTex, uv - vec2(uTexel.x, 0.0)).rgb;
  vec3 blur = (n + s + e + w) * 0.25;
  return clamp(center + (center - blur) * amount, 0.0, 1.0);
}

vec3 applyAutoEnhance(vec2 uv, vec3 col) {
  // 1. Gentle shadow lift for dim indoor lighting
  col = liftShadows(col, 0.16);
  // 2. Mild S-curve contrast + clarity sharpening
  col = sharpen(uv, col, 0.42);
  col = adjustContrast(col, 1.08);
  // 3. Subtle natural warmth & vibrance
  col = adjustSat(col, 1.10);
  col.r = clamp(col.r * 1.02, 0.0, 1.0);
  col.b = clamp(col.b * 0.99, 0.0, 1.0);
  return col;
}

vec3 applyFilter(vec2 uv, vec3 base, int id) {
  vec3 c = base;
  if (id == 1) { // Natural Glow
    vec3 sm = softSkinBlur(uv, c);
    c = mix(c, sm, 0.42);
    c = liftShadows(c, 0.14);
    c = vec3(c.r * 1.04, c.g * 1.01, c.b * 0.97);
    c = adjustSat(c, 1.08);
  } else if (id == 2) { // Soft Smooth
    vec3 sm = softSkinBlur(uv, c);
    c = mix(c, sm, 0.72);
    c = liftShadows(c, 0.12);
    c = adjustContrast(c, 0.96);
    c = vec3(c.r * 1.03, c.g * 1.01, c.b * 1.02);
  } else if (id == 3) { // Porcelain
    vec3 sm = softSkinBlur(uv, c);
    c = mix(c, sm, 0.65);
    c = liftShadows(c, 0.18);
    c = adjustSat(c, 0.90);
    c = vec3(c.r * 1.01, c.g * 1.02, c.b * 1.05);
  } else if (id == 4) { // Warm Peach
    vec3 sm = softSkinBlur(uv, c);
    c = mix(c, sm, 0.45);
    c = vec3(c.r * 1.09, c.g * 1.01, c.b * 0.92);
    c = liftShadows(c, 0.10);
    c = adjustSat(c, 1.12);
  } else if (id == 5) { // Studio Light
    c = liftShadows(c, 0.20);
    c = sharpen(uv, c, 0.48);
    c = adjustContrast(c, 1.12);
    c = adjustSat(c, 1.04);
  } else if (id == 6) { // Seoul Clean
    vec3 sm = softSkinBlur(uv, c);
    c = mix(c, sm, 0.35);
    c = liftShadows(c, 0.16);
    c = vec3(c.r * 0.99, c.g * 1.02, c.b * 1.06);
    c = adjustContrast(c, 1.04);
  } else if (id == 7) { // Golden Hour
    c = vec3(c.r * 1.14, c.g * 1.03, c.b * 0.84);
    c = liftShadows(c, 0.08);
    c = adjustContrast(c, 1.08);
    c = adjustSat(c, 1.15);
  } else if (id == 8) { // Kodak Warm
    c = adjustContrast(c, 1.12);
    c = vec3(c.r * 1.09, c.g * 1.03, c.b * 0.89);
    c = mix(c, vec3(0.12, 0.09, 0.05), 0.05);
  } else if (id == 9) { // Fuji Crisp
    c = sharpen(uv, c, 0.35);
    c = vec3(c.r * 0.96, c.g * 1.05, c.b * 1.04);
    c = adjustContrast(c, 1.09);
    c = adjustSat(c, 1.12);
  } else if (id == 10) { // Teal & Orange
    float l = luma(c);
    vec3 shadowTint = vec3(0.0, 0.16, 0.22);
    vec3 highTint   = vec3(0.22, 0.10, 0.0);
    c = c + shadowTint * (1.0 - l) * 0.45 + highTint * l * 0.35;
    c = adjustContrast(c, 1.14);
    c = adjustSat(c, 1.15);
  } else if (id == 11) { // Night Boost
    c = pow(max(c, vec3(0.001)), vec3(0.76));
    c = liftShadows(c, 0.28);
    c = sharpen(uv, c, 0.45);
    c = adjustSat(c, 1.06);
  } else if (id == 12) { // Crisp HD
    c = sharpen(uv, c, 0.85);
    c = adjustContrast(c, 1.14);
    c = adjustSat(c, 1.10);
  } else if (id == 13) { // Daylight Fix
    c = liftShadows(c, 0.18);
    c = vec3(c.r * 0.97, c.g * 1.01, c.b * 1.07);
    c = adjustContrast(c, 1.06);
  } else if (id == 14) { // Vivid Pop
    c = sharpen(uv, c, 0.35);
    c = adjustContrast(c, 1.15);
    c = adjustSat(c, 1.32);
  } else if (id == 15) { // Vintage 90s
    c = adjustSat(c, 0.82);
    c = vec3(c.r * 1.08, c.g * 1.01, c.b * 0.88);
    c = c * 0.92 + vec3(0.06, 0.05, 0.04);
  } else if (id == 16) { // Rose Mist
    vec3 sm = softSkinBlur(uv, c);
    c = mix(c, sm, 0.4);
    c = vec3(c.r * 1.09, c.g * 0.96, c.b * 1.06);
    c = liftShadows(c, 0.12);
  } else if (id == 17) { // Cool Slate
    c = adjustSat(c, 0.78);
    c = vec3(c.r * 0.91, c.g * 0.99, c.b * 1.10);
    c = adjustContrast(c, 1.12);
  } else if (id == 18) { // Classic Noir
    float g = luma(c);
    g = clamp((g - 0.5) * 1.28 + 0.5, 0.0, 1.0);
    c = vec3(g);
  }
  return clamp(c, 0.0, 1.0);
}

void main() {
  vec3 orig = texture(uTex, vTex).rgb;
  vec3 col = orig;

  if (uAutoEnhance > 0.5) {
    col = applyAutoEnhance(vTex, col);
  }

  if (uFilterId > 0) {
    vec3 filtered = applyFilter(vTex, col, uFilterId);
    col = mix(col, filtered, uIntensity);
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
    this.intensity = 0.85;
    this.autoEnhance = true;
    this.targetFps = 24;
    this.lastFrameTime = 0;
    this.running = false;
    this.rafId = null;
    this.outputStream = null;

    if (this.gl) {
      this._initGL();
    }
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

  setTargetFps(fps) {
    this.targetFps = fps;
  }

  setFilter(id) {
    this.filterId = id;
  }

  setIntensity(val0to1) {
    this.intensity = Math.max(0, Math.min(1, val0to1));
  }

  setAutoEnhance(enabled) {
    this.autoEnhance = !!enabled;
  }

  _renderLoop(now) {
    if (!this.running) return;
    this.rafId = requestAnimationFrame((t) => this._renderLoop(t));

    const interval = 1000 / this.targetFps;
    if (now - this.lastFrameTime < interval) return;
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

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  stop() {
    this.running = false;
    if (this.rafId) cancelAnimationFrame(this.rafId);
  }
}

window.FILTER_CATALOG = FILTER_CATALOG;
window.VideoFilterEngine = VideoFilterEngine;
