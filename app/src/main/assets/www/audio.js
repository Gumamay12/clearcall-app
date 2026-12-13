// Pro Voice Noise Cancellation Pipeline (WebAudio DSP + Adaptive Noise Gate)
// Pairs with WebRTC native AEC/NS/AGC to suppress electric fans, rain, and street noise.

class ProAudioEngine {
  constructor() {
    this.ctx = null;
    this.enabled = true;
    this.sensitivity = 0.55; // 0.01 to 1.0
    this.destination = null;
    this.sourceNode = null;
    this.highPass = null;
    this.presenceEQ = null;
    this.lowPass = null;
    this.compressor = null;
    this.gateGain = null;
    this.analyser = null;
    this.bypassGain = null;
    this.processedGain = null;
    this.monitorTimer = null;
  }

  attachAudioStream(rawAudioStream) {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx({ latencyHint: "interactive" });
      this.destination = this.ctx.createMediaStreamDestination();

      // 1. Cut low-frequency rumble (electric fan, wind, AC hum) below 95Hz
      this.highPass = this.ctx.createBiquadFilter();
      this.highPass.type = "highpass";
      this.highPass.frequency.value = 95;
      this.highPass.Q.value = 0.85;

      // 2. Boost human vocal clarity around 3.0kHz
      this.presenceEQ = this.ctx.createBiquadFilter();
      this.presenceEQ.type = "peaking";
      this.presenceEQ.frequency.value = 3000;
      this.presenceEQ.gain.value = 3.2;
      this.presenceEQ.Q.value = 1.1;

      // 3. Soft low-pass at 7.8kHz to remove high static hiss
      this.lowPass = this.ctx.createBiquadFilter();
      this.lowPass.type = "lowpass";
      this.lowPass.frequency.value = 7800;

      // 4. Dynamics compressor so soft voices remain clear
      this.compressor = this.ctx.createDynamicsCompressor();
      this.compressor.threshold.value = -26;
      this.compressor.knee.value = 18;
      this.compressor.ratio.value = 4.5;
      this.compressor.attack.value = 0.004;
      this.compressor.release.value = 0.18;

      // 5. Adaptive noise gate
      this.gateGain = this.ctx.createGain();
      this.gateGain.gain.value = 1.0;

      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 256;

      this.processedGain = this.ctx.createGain();
      this.bypassGain = this.ctx.createGain();

      this.highPass.connect(this.presenceEQ);
      this.presenceEQ.connect(this.lowPass);
      this.lowPass.connect(this.compressor);
      this.compressor.connect(this.analyser);
      this.analyser.connect(this.gateGain);
      this.gateGain.connect(this.processedGain);
      this.processedGain.connect(this.destination);
      this.bypassGain.connect(this.destination);

      this._startGateLoop();
    }

    if (this.sourceNode) {
      try { this.sourceNode.disconnect(); } catch (_) {}
    }

    this.sourceNode = this.ctx.createMediaStreamSource(rawAudioStream);
    this.sourceNode.connect(this.highPass);
    this.sourceNode.connect(this.bypassGain);

    this._updateRouting();
    if (this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }

    return this.destination.stream;
  }

  setEnabled(isOn) {
    this.enabled = !!isOn;
    this._updateRouting();
  }

  setSensitivity(val0to1) {
    this.sensitivity = Math.max(0.05, Math.min(1.0, val0to1));
  }

  _updateRouting() {
    if (!this.processedGain || !this.bypassGain || !this.ctx) return;
    const now = this.ctx.currentTime;
    this.processedGain.gain.setTargetAtTime(this.enabled ? 1.0 : 0.0, now, 0.02);
    this.bypassGain.gain.setTargetAtTime(this.enabled ? 0.0 : 1.0, now, 0.02);
  }

  _startGateLoop() {
    if (this.monitorTimer) clearInterval(this.monitorTimer);
    const data = new Uint8Array(this.analyser.fftSize);
    let holdCounter = 0;

    this.monitorTimer = setInterval(() => {
      if (!this.enabled || !this.ctx || !this.analyser) return;
      this.analyser.getByteTimeDomainData(data);

      let sum = 0;
      for (let i = 0; i < data.length; i++) {
        const v = (data[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / data.length);
      // Threshold scales smoothly with user sensitivity
      const threshold = 0.008 + this.sensitivity * 0.032;

      const now = this.ctx.currentTime;
      if (rms >= threshold) {
        holdCounter = 9; // ~270ms smooth hold so speech endings aren't clipped
        this.gateGain.gain.setTargetAtTime(1.0, now, 0.012);
      } else if (holdCounter > 0) {
        holdCounter--;
      } else {
        // Attenuate steady background noise (electric fan/rain) by ~92%
        this.gateGain.gain.setTargetAtTime(0.08, now, 0.06);
      }
    }, 30);
  }

  stop() {
    if (this.monitorTimer) clearInterval(this.monitorTimer);
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}

window.ProAudioEngine = ProAudioEngine;
