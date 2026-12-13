// ClearCall Main Controller
// Private Room Hashing + 1-on-1 & Group Mesh Calls (up to 4) + Low-Signal Bitrate Optimizer

const state = {
  displayName: localStorage.getItem("cc_name") || "User",
  roomCode: localStorage.getItem("cc_room") || "",
  passcode: "",
  signalMode: "auto", // auto | weak | audio
  facingMode: "user",
  micMuted: false,
  camOff: false,
  speakerOn: true,
  autoEnhance: true,
  noiseCancel: true,
  filterId: 0,
  filterIntensity: 0.85,
  inCall: false,
  mySlot: -1,
  roomHash: "",
  callStartTime: 0
};

const filterEngine = new VideoFilterEngine();
const audioEngine = new ProAudioEngine();

let rawMediaStream = null;
let outboundStream = null;
let peer = null;
const activeCalls = new Map(); // peerId -> { call, tileEl, videoEl, name }
let timerInterval = null;
let statsInterval = null;

// DOM Refs
const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add("hidden"), 2300);
}

async function sha256Hex(text) {
  const buf = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 18);
}

function getIceServers() {
  const servers = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
    { urls: "stun:stun.cloudflare.com:3478" }
  ];
  const turnUrl = localStorage.getItem("cc_turn_url") || "";
  const turnUser = localStorage.getItem("cc_turn_user") || "";
  const turnPass = localStorage.getItem("cc_turn_pass") || "";
  if (turnUrl.trim()) {
    servers.push({
      urls: turnUrl.trim(),
      username: turnUser.trim(),
      credential: turnPass.trim()
    });
  }
  return servers;
}

async function initCameraAndAudio() {
  if (rawMediaStream) {
    rawMediaStream.getTracks().forEach((t) => t.stop());
  }

  const isWeak = state.signalMode === "weak";
  const videoConstraints = {
    facingMode: state.facingMode,
    width: { ideal: isWeak ? 640 : 960 },
    height: { ideal: isWeak ? 480 : 720 },
    frameRate: { ideal: isWeak ? 15 : 24, max: 30 }
  };

  const audioConstraints = {
    echoCancellation: true,
    noiseSuppression: state.noiseCancel,
    autoGainControl: true,
    channelCount: 1
  };

  rawMediaStream = await navigator.mediaDevices.getUserMedia({
    video: videoConstraints,
    audio: audioConstraints
  });

  const videoOnly = new MediaStream(rawMediaStream.getVideoTracks());
  const audioOnly = new MediaStream(rawMediaStream.getAudioTracks());

  const processedVideoStream = await filterEngine.attachCameraStream(videoOnly);
  const processedAudioStream = audioEngine.attachAudioStream(audioOnly);

  outboundStream = new MediaStream([
    ...processedVideoStream.getVideoTracks(),
    ...processedAudioStream.getAudioTracks()
  ]);

  // Apply current mute/cam states
  outboundStream.getAudioTracks().forEach((t) => (t.enabled = !state.micMuted));
  outboundStream.getVideoTracks().forEach((t) => (t.enabled = !state.camOff && state.signalMode !== "audio"));

  $("lobby-preview").srcObject = processedVideoStream;
  $("local-video").srcObject = processedVideoStream;

  const mirror = state.facingMode === "user" ? "scaleX(-1)" : "scaleX(1)";
  $("lobby-preview").style.transform = mirror;
  $("local-video").style.transform = mirror;

  // Replace tracks on any active WebRTC peer connections seamlessly
  for (const entry of activeCalls.values()) {
    const pc = entry.call.peerConnection;
    if (!pc) continue;
    const senders = pc.getSenders();
    const vTrack = outboundStream.getVideoTracks()[0];
    const aTrack = outboundStream.getAudioTracks()[0];
    const vSender = senders.find((s) => s.track && s.track.kind === "video");
    const aSender = senders.find((s) => s.track && s.track.kind === "audio");
    if (vSender && vTrack) vSender.replaceTrack(vTrack).catch(() => {});
    if (aSender && aTrack) aSender.replaceTrack(aTrack).catch(() => {});
  }
}

async function applySignalMode(mode) {
  state.signalMode = mode;

  // Update Lobby segmented control
  document.querySelectorAll("#lobby-signal-mode .seg-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.mode === mode);
  });

  const labelMap = { auto: "Auto HD", weak: "Weak Signal (15fps)", audio: "Audio Only" };
  $("signal-cycle-btn").textContent = labelMap[mode];

  if (mode === "weak") {
    filterEngine.setTargetFps(14);
  } else if (mode === "auto") {
    filterEngine.setTargetFps(24);
  }

  if (outboundStream) {
    const enableVideo = !state.camOff && mode !== "audio";
    outboundStream.getVideoTracks().forEach((t) => (t.enabled = enableVideo));
  }

  // Apply real WebRTC bitrate & resolution priority to active connections
  for (const entry of activeCalls.values()) {
    await tunePeerConnection(entry.call.peerConnection);
  }
}

async function tunePeerConnection(pc) {
  if (!pc) return;
  const vSender = pc.getSenders().find((s) => s.track && s.track.kind === "video");
  if (vSender) {
    try {
      const params = vSender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      if (state.signalMode === "weak") {
        // Keep faces crisp instead of blurry/blocky by lowering FPS & capping bitrate
        params.degradationPreference = "maintain-resolution";
        params.encodings[0].maxBitrate = 380_000;
        params.encodings[0].maxFramerate = 15;
      } else if (state.signalMode === "audio") {
        params.encodings[0].maxBitrate = 50_000;
        params.encodings[0].maxFramerate = 5;
      } else {
        params.degradationPreference = "balanced";
        params.encodings[0].maxBitrate = 1_500_000;
        params.encodings[0].maxFramerate = 24;
      }
      await vSender.setParameters(params);
    } catch (_) {}
  }

  const aSender = pc.getSenders().find((s) => s.track && s.track.kind === "audio");
  if (aSender) {
    try {
      const aParams = aSender.getParameters();
      if (!aParams.encodings || aParams.encodings.length === 0) {
        aParams.encodings = [{}];
      }
      // Opus stays crystal clear at 28-36 kbps even on weak 3G/4G
      aParams.encodings[0].maxBitrate = state.signalMode === "weak" ? 28_000 : 48_000;
      await aSender.setParameters(aParams);
    } catch (_) {}
  }
}

// Private Room Mesh Joining (supports 1-on-1 & up to 4 participants with zero custom backend)
async function joinPrivateRoom() {
  const name = ($("display-name").value || "User").trim();
  const room = ($("room-code").value || "").trim().toLowerCase();
  const pass = ($("room-pass").value || "").trim();

  if (!room || !pass) {
    showToast("Ilagay ang Room Code at Passcode.");
    return;
  }

  state.displayName = name;
  state.roomCode = room;
  state.passcode = pass;
  localStorage.setItem("cc_name", name);
  localStorage.setItem("cc_room", room);

  state.roomHash = await sha256Hex(`clearcall::${room}::${pass}`);

  $("join-btn").disabled = true;
  $("join-btn").textContent = "Kumokonekta...";

  try {
    if (!outboundStream) {
      await initCameraAndAudio();
    }
    await connectNextAvailableSlot(0);
  } catch (err) {
    console.error(err);
    showToast("Hindi makakonekta. Suriin ang internet signal.");
    $("join-btn").disabled = false;
    $("join-btn").textContent = "Sumali / Simulan ang Tawag";
  }
}

function connectNextAvailableSlot(slotIndex) {
  return new Promise((resolve, reject) => {
    if (slotIndex >= 4) {
      reject(new Error("Puno na ang room (max 4)."));
      return;
    }

    const peerId = `cc-${state.roomHash}-s${slotIndex}`;
    const candidatePeer = new Peer(peerId, {
      debug: 1,
      config: { iceServers: getIceServers() }
    });

    let settled = false;

    candidatePeer.on("open", () => {
      settled = true;
      peer = candidatePeer;
      state.mySlot = slotIndex;
      enterCallScreen();

      // Call any lower slots already inside the room
      for (let i = 0; i < slotIndex; i++) {
        const targetId = `cc-${state.roomHash}-s${i}`;
        const call = peer.call(targetId, outboundStream, {
          metadata: { name: state.displayName }
        });
        if (call) setupCallHandlers(call, targetId, "Caller");
      }

      // Accept incoming calls from higher slots
      peer.on("call", (incomingCall) => {
        incomingCall.answer(outboundStream);
        const callerName = incomingCall.metadata?.name || "Caller";
        setupCallHandlers(incomingCall, incomingCall.peer, callerName);
      });

      resolve();
    });

    candidatePeer.on("error", (err) => {
      if (!settled && err.type === "unavailable-id") {
        settled = true;
        candidatePeer.destroy();
        connectNextAvailableSlot(slotIndex + 1).then(resolve).catch(reject);
      } else if (!settled) {
        settled = true;
        candidatePeer.destroy();
        reject(err);
      }
    });
  });
}

function setupCallHandlers(call, remotePeerId, callerName) {
  if (activeCalls.has(remotePeerId)) {
    removeRemoteTile(remotePeerId);
  }

  const tile = document.createElement("div");
  tile.className = "remote-tile";
  const video = document.createElement("video");
  video.autoplay = true;
  video.playsInline = true;

  const tag = document.createElement("div");
  tag.className = "remote-name-tag";
  tag.textContent = callerName;

  tile.appendChild(video);
  tile.appendChild(tag);

  activeCalls.set(remotePeerId, { call, tileEl: tile, videoEl: video, name: callerName });

  call.on("stream", (remoteStream) => {
    video.srcObject = remoteStream;
    if (!tile.parentElement) {
      $("remote-grid").appendChild(tile);
    }
    updateRemoteGridLayout();
    tunePeerConnection(call.peerConnection);
    showToast(`${callerName} ay sumali sa call`);
  });

  call.on("close", () => removeRemoteTile(remotePeerId));
  call.on("error", () => removeRemoteTile(remotePeerId));
}

function removeRemoteTile(remotePeerId) {
  const entry = activeCalls.get(remotePeerId);
  if (!entry) return;
  if (entry.tileEl && entry.tileEl.parentElement) {
    entry.tileEl.remove();
  }
  activeCalls.delete(remotePeerId);
  updateRemoteGridLayout();
}

function updateRemoteGridLayout() {
  const grid = $("remote-grid");
  const count = activeCalls.size;
  grid.className = `remote-grid count-${Math.min(count, 4)}`;
  $("waiting-state").style.display = count === 0 ? "flex" : "none";
}

function enterCallScreen() {
  state.inCall = true;
  state.callStartTime = Date.now();

  $("lobby-screen").classList.remove("active");
  $("call-screen").classList.add("active");
  $("call-room-title").textContent = `Room: ${state.roomCode}`;
  $("waiting-room-label").textContent = `Room "${state.roomCode}" ready`;

  if (window.AndroidBridge) {
    window.AndroidBridge.setCallAudioMode(true, state.speakerOn);
  }

  clearInterval(timerInterval);
  timerInterval = setInterval(() => {
    const sec = Math.floor((Date.now() - state.callStartTime) / 1000);
    const m = String(Math.floor(sec / 60)).padStart(2, "0");
    const s = String(sec % 60).padStart(2, "0");
    $("call-timer").textContent = `${m}:${s}`;
  }, 1000);

  clearInterval(statsInterval);
  statsInterval = setInterval(updateNetworkStats, 2500);
}

async function updateNetworkStats() {
  const badge = $("net-badge");
  if (activeCalls.size === 0) {
    badge.textContent = "● Waiting";
    badge.className = "net-badge good";
    return;
  }

  const first = activeCalls.values().next().value;
  const pc = first?.call?.peerConnection;
  if (!pc) return;

  try {
    const stats = await pc.getStats();
    let rttMs = null;
    stats.forEach((report) => {
      if (report.type === "candidate-pair" && report.state === "succeeded" && report.currentRoundTripTime != null) {
        rttMs = Math.round(report.currentRoundTripTime * 1000);
      }
    });

    if (rttMs === null) return;
    if (rttMs < 130) {
      badge.textContent = `● Strong (${rttMs}ms)`;
      badge.className = "net-badge good";
    } else if (rttMs < 280) {
      badge.textContent = `● Fair (${rttMs}ms)`;
      badge.className = "net-badge fair";
    } else {
      badge.textContent = `● Weak (${rttMs}ms)`;
      badge.className = "net-badge poor";
    }
  } catch (_) {}
}

function endCall() {
  state.inCall = false;
  clearInterval(timerInterval);
  clearInterval(statsInterval);

  for (const [id, entry] of activeCalls.entries()) {
    try { entry.call.close(); } catch (_) {}
    removeRemoteTile(id);
  }

  if (peer) {
    peer.destroy();
    peer = null;
  }

  if (window.AndroidBridge) {
    window.AndroidBridge.setCallAudioMode(false, false);
  }

  $("call-screen").classList.remove("active");
  $("lobby-screen").classList.add("active");
  $("join-btn").disabled = false;
  $("join-btn").textContent = "Sumali / Simulan ang Tawag";
}

// UI Sync Helpers
function syncEnhanceUI() {
  filterEngine.setAutoEnhance(state.autoEnhance);
  $("sheet-enhance-toggle").checked = state.autoEnhance;
  $("lobby-enhance-btn").classList.toggle("active", state.autoEnhance);
  $("lobby-enhance-btn").textContent = `✨ Auto-Enhance: ${state.autoEnhance ? "ON" : "OFF"}`;
  $("call-enhance-btn").classList.toggle("active", state.autoEnhance);
  $("call-enhance-btn").textContent = `✨ Enhance ${state.autoEnhance ? "ON" : "OFF"}`;
  $("pip-enhance-tag").style.display = state.autoEnhance ? "inline-block" : "none";
}

function syncNoiseCancelUI() {
  audioEngine.setEnabled(state.noiseCancel);
  $("lobby-nc-btn").classList.toggle("active", state.noiseCancel);
  $("lobby-nc-btn").textContent = `🎙️ Noise Cancel: ${state.noiseCancel ? "ON" : "OFF"}`;
  $("call-nc-btn").classList.toggle("active", state.noiseCancel);
  $("call-nc-btn").textContent = `🎙️ Noise Cancel ${state.noiseCancel ? "ON" : "OFF"}`;
}

function renderFilterGrid(category = "all") {
  const grid = $("filter-grid");
  grid.innerHTML = "";
  const items = FILTER_CATALOG.filter((f) => category === "all" || f.cat === category || f.id === 0);

  items.forEach((f) => {
    const btn = document.createElement("button");
    btn.className = `filter-item ${state.filterId === f.id ? "selected" : ""}`;
    btn.innerHTML = `
      <span class="filter-swatch" style="background:${f.swatch}"></span>
      <span class="filter-name">${f.name}</span>
    `;
    btn.onclick = () => {
      state.filterId = f.id;
      filterEngine.setFilter(f.id);
      $("lobby-filter-badge").textContent = f.name;
      renderFilterGrid(category);
    };
    grid.appendChild(btn);
  });
}

// Wire Events
function bindEvents() {
  $("display-name").value = state.displayName;
  $("room-code").value = state.roomCode;

  $("turn-url").value = localStorage.getItem("cc_turn_url") || "";
  $("turn-user").value = localStorage.getItem("cc_turn_user") || "";
  $("turn-pass").value = localStorage.getItem("cc_turn_pass") || "";

  document.querySelectorAll("#lobby-signal-mode .seg-btn").forEach((btn) => {
    btn.onclick = () => applySignalMode(btn.dataset.mode);
  });

  $("join-btn").onclick = joinPrivateRoom;
  $("end-btn").onclick = endCall;

  // Enhance & Noise Cancel toggles
  const toggleEnhance = () => {
    state.autoEnhance = !state.autoEnhance;
    syncEnhanceUI();
    showToast(`Auto-Enhance ${state.autoEnhance ? "ON" : "OFF"}`);
  };
  $("lobby-enhance-btn").onclick = toggleEnhance;
  $("call-enhance-btn").onclick = toggleEnhance;
  $("sheet-enhance-toggle").onchange = (e) => {
    state.autoEnhance = e.target.checked;
    syncEnhanceUI();
  };

  const toggleNC = () => {
    state.noiseCancel = !state.noiseCancel;
    syncNoiseCancelUI();
    showToast(`Noise Cancellation ${state.noiseCancel ? "ON" : "OFF"}`);
  };
  $("lobby-nc-btn").onclick = toggleNC;
  $("call-nc-btn").onclick = toggleNC;

  // Flip camera
  const flipCam = async () => {
    state.facingMode = state.facingMode === "user" ? "environment" : "user";
    await initCameraAndAudio();
  };
  $("lobby-flip-btn").onclick = flipCam;
  $("flip-btn").onclick = flipCam;

  // Mute / Cam / Speaker
  $("mute-btn").onclick = () => {
    state.micMuted = !state.micMuted;
    if (outboundStream) {
      outboundStream.getAudioTracks().forEach((t) => (t.enabled = !state.micMuted));
    }
    $("mute-btn").classList.toggle("off", state.micMuted);
    $("mute-btn").textContent = state.micMuted ? "🔇" : "🎤";
  };

  $("cam-btn").onclick = () => {
    state.camOff = !state.camOff;
    if (outboundStream) {
      outboundStream.getVideoTracks().forEach((t) => (t.enabled = !state.camOff && state.signalMode !== "audio"));
    }
    $("cam-btn").classList.toggle("off", state.camOff);
    $("cam-btn").textContent = state.camOff ? "🚫" : "📹";
  };

  $("speaker-btn").onclick = () => {
    state.speakerOn = !state.speakerOn;
    $("speaker-btn").classList.toggle("active", state.speakerOn);
    $("speaker-btn").textContent = state.speakerOn ? "🔊" : "🔈";
    if (window.AndroidBridge) {
      window.AndroidBridge.setSpeaker(state.speakerOn);
    }
  };

  // Cycle signal mode during call
  $("signal-cycle-btn").onclick = () => {
    const order = ["auto", "weak", "audio"];
    const next = order[(order.indexOf(state.signalMode) + 1) % order.length];
    applySignalMode(next);
    showToast(`Signal Mode: ${next.toUpperCase()}`);
  };

  // Filter Sheet
  const openFilters = () => $("filter-sheet").classList.remove("hidden");
  const closeFilters = () => $("filter-sheet").classList.add("hidden");
  $("open-lobby-filters-btn").onclick = openFilters;
  $("call-filter-btn").onclick = openFilters;
  $("close-filter-sheet").onclick = closeFilters;
  $("filter-backdrop").onclick = closeFilters;

  $("filter-intensity").oninput = (e) => {
    const v = Number(e.target.value);
    $("intensity-val").textContent = `${v}%`;
    state.filterIntensity = v / 100;
    filterEngine.setIntensity(state.filterIntensity);
  };

  document.querySelectorAll("#filter-categories .cat-tab").forEach((tab) => {
    tab.onclick = () => {
      document.querySelectorAll("#filter-categories .cat-tab").forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      renderFilterGrid(tab.dataset.cat);
    };
  });

  // Settings Modal
  const openSettings = () => $("settings-modal").classList.remove("hidden");
  const closeSettings = () => $("settings-modal").classList.add("hidden");
  $("open-settings-btn").onclick = openSettings;
  $("close-settings-modal").onclick = closeSettings;
  $("settings-backdrop").onclick = closeSettings;

  $("nc-strength").oninput = (e) => {
    const v = Number(e.target.value);
    audioEngine.setSensitivity(v / 100);
    $("nc-strength-label").textContent = `Noise Gate (${v}%) — Mas mataas, mas malakas magbawas ng ingay`;
  };

  $("save-settings-btn").onclick = () => {
    localStorage.setItem("cc_turn_url", $("turn-url").value.trim());
    localStorage.setItem("cc_turn_user", $("turn-user").value.trim());
    localStorage.setItem("cc_turn_pass", $("turn-pass").value.trim());
    closeSettings();
    showToast("Na-save na ang settings!");
  };
}

window.addEventListener("DOMContentLoaded", async () => {
  bindEvents();
  renderFilterGrid("all");
  syncEnhanceUI();
  syncNoiseCancelUI();
  try {
    await initCameraAndAudio();
  } catch (err) {
    showToast("Payagan ang Camera at Mic permission.");
  }
});
