// ClearCall v2.0 Call Engine
// Clean Host/Guest Room Architecture (Never creates separate rooms!) + Deep Link Invite + Auto-Retry

const state = {
  mode: "create", // "create" (Host) | "join" (Guest)
  displayName: localStorage.getItem("cc_name") || "",
  roomCode: localStorage.getItem("cc_room") || "",
  passcode: localStorage.getItem("cc_pass") || "",
  signalMode: "auto", // auto | weak | audio
  facingMode: "user",
  micMuted: false,
  camOff: false,
  speakerOn: true,
  autoEnhance: true,
  noiseCancel: true,
  filterId: 0,
  filterIntensity: 0.75,
  inCall: false,
  hostPeerId: "",
  callStartTime: 0
};

const filterEngine = new VideoFilterEngine();
const audioEngine = new ProAudioEngine();

let rawMediaStream = null;
let outboundStream = null;
let peer = null;
const activeCalls = new Map(); // peerId -> { call, tileEl, videoEl, name }
const hostGuests = new Map();  // peerId -> { conn, name }
let timerInterval = null;
let statsInterval = null;
let guestRetryTimer = null;

const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add("hidden"), 2600);
}

function normalizeRoom(str) {
  return (str || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
}

async function computeHostPeerId(room, pass) {
  const cleanRoom = normalizeRoom(room);
  const cleanPass = (pass || "").trim();
  const buf = new TextEncoder().encode(`clearcall-v2::${cleanRoom}::${cleanPass}`);
  const hash = await crypto.subtle.digest("SHA-256", buf);
  const hex = Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 22);
  return `cc2-host-${hex}`;
}

function getIceServers() {
  const servers = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
    { urls: "stun:stun2.l.google.com:19302" },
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

function buildInviteMessage() {
  const r = encodeURIComponent(state.roomCode);
  const p = encodeURIComponent(state.passcode);
  const deepLink = `clearcall://join?room=${r}&pass=${p}`;
  return [
    `Join my ClearCall Private Video Call!`,
    `Room Name: ${state.roomCode}`,
    `Passcode: ${state.passcode}`,
    ``,
    `Tap to open directly in ClearCall:`,
    deepLink
  ].join("\n");
}

function shareRoomInvite() {
  const text = buildInviteMessage();
  if (window.AndroidBridge && window.AndroidBridge.shareInvite) {
    window.AndroidBridge.shareInvite(text);
  } else if (navigator.share) {
    navigator.share({ title: "ClearCall Invite", text }).catch(() => {});
  } else if (navigator.clipboard) {
    navigator.clipboard.writeText(text).then(() => showToast("Invite link & code copied!"));
  } else {
    showToast(`Room: ${state.roomCode} | Pass: ${state.passcode}`);
  }
}

async function initCameraAndAudio() {
  if (rawMediaStream) {
    rawMediaStream.getTracks().forEach((t) => t.stop());
  }

  const isWeak = state.signalMode === "weak";
  rawMediaStream = await navigator.mediaDevices.getUserMedia({
    video: {
      facingMode: state.facingMode,
      width: { ideal: isWeak ? 640 : 960 },
      height: { ideal: isWeak ? 480 : 720 },
      frameRate: { ideal: isWeak ? 15 : 24, max: 30 }
    },
    audio: {
      echoCancellation: true,
      noiseSuppression: state.noiseCancel,
      autoGainControl: true,
      channelCount: 1
    }
  });

  const videoOnly = new MediaStream(rawMediaStream.getVideoTracks());
  const audioOnly = new MediaStream(rawMediaStream.getAudioTracks());

  const processedVideo = await filterEngine.attachCameraStream(videoOnly);
  const processedAudio = audioEngine.attachAudioStream(audioOnly);

  outboundStream = new MediaStream([
    ...processedVideo.getVideoTracks(),
    ...processedAudio.getAudioTracks()
  ]);

  outboundStream.getAudioTracks().forEach((t) => (t.enabled = !state.micMuted));
  outboundStream.getVideoTracks().forEach((t) => (t.enabled = !state.camOff && state.signalMode !== "audio"));

  $("lobby-preview").srcObject = processedVideo;
  $("local-video").srcObject = processedVideo;

  const mirror = state.facingMode === "user" ? "scaleX(-1)" : "scaleX(1)";
  $("lobby-preview").style.transform = mirror;
  $("local-video").style.transform = mirror;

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
  document.querySelectorAll("#lobby-signal-mode .sig-opt").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.mode === mode);
  });

  const labelMap = { auto: "Auto HD", weak: "Low-Signal", audio: "Audio Only" };
  $("signal-cycle-btn").textContent = labelMap[mode];

  filterEngine.setTargetFps(mode === "weak" ? 14 : 24);

  if (outboundStream) {
    const enableVideo = !state.camOff && mode !== "audio";
    outboundStream.getVideoTracks().forEach((t) => (t.enabled = enableVideo));
  }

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
      if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
      if (state.signalMode === "weak") {
        params.degradationPreference = "maintain-resolution";
        params.encodings[0].maxBitrate = 360_000;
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
      if (!aParams.encodings || aParams.encodings.length === 0) aParams.encodings = [{}];
      aParams.encodings[0].maxBitrate = state.signalMode === "weak" ? 28_000 : 48_000;
      await aSender.setParameters(aParams);
    } catch (_) {}
  }
}

// ============================================================
// HOST / GUEST ROOM CONNECTION (NO MORE SEPARATE ROOMS!)
// ============================================================
async function startSession() {
  const name = ($("display-name").value || "Caller").trim();
  const room = normalizeRoom($("room-code").value);
  const pass = ($("room-pass").value || "").trim();

  if (!room || !pass) {
    showToast("Ilagay ang Room Name at Passcode.");
    return;
  }

  state.displayName = name;
  state.roomCode = room;
  state.passcode = pass;
  localStorage.setItem("cc_name", name);
  localStorage.setItem("cc_room", room);
  localStorage.setItem("cc_pass", pass);

  state.hostPeerId = await computeHostPeerId(room, pass);

  $("start-call-btn").disabled = true;
  $("start-call-btn").textContent = state.mode === "create" ? "Creating Room..." : "Joining Room...";

  try {
    if (!outboundStream) await initCameraAndAudio();

    if (state.mode === "create") {
      await startAsHost();
    } else {
      await startAsGuest();
    }
  } catch (err) {
    console.error(err);
    showToast(err.message || "Connection error. Check signal.");
    resetLobbyButton();
  }
}

function resetLobbyButton() {
  $("start-call-btn").disabled = false;
  $("start-call-btn").textContent = state.mode === "create" ? "Create Private Room" : "Join Private Room";
}

function startAsHost() {
  return new Promise((resolve, reject) => {
    const p = new Peer(state.hostPeerId, {
      debug: 1,
      config: { iceServers: getIceServers() }
    });

    let opened = false;

    p.on("open", () => {
      opened = true;
      peer = p;
      enterCallScreen("HOST");
      resolve();
    });

    // Data channel for group peer discovery & presence
    p.on("connection", (conn) => {
      conn.on("data", (msg) => {
        if (msg && msg.type === "hello") {
          const existingPeers = Array.from(hostGuests.keys());
          hostGuests.set(conn.peer, { conn, name: msg.name || "Guest" });
          conn.send({ type: "peers", peers: existingPeers, hostName: state.displayName });
        }
      });
      conn.on("close", () => hostGuests.delete(conn.peer));
    });

    // Incoming media calls from guests
    p.on("call", (incomingCall) => {
      incomingCall.answer(outboundStream);
      const callerName = incomingCall.metadata?.name || "Guest";
      attachMediaCall(incomingCall, incomingCall.peer, callerName);
    });

    p.on("error", (err) => {
      if (!opened && err.type === "unavailable-id") {
        // Room already exists! Automatically switch to Guest and join that exact room!
        p.destroy();
        state.mode = "join";
        showToast("Room exists — joining Host automatically...");
        startAsGuest().then(resolve).catch(reject);
      } else if (!opened) {
        p.destroy();
        reject(new Error("Hindi makakonekta sa signaling server."));
      }
    });
  });
}

function startAsGuest() {
  return new Promise((resolve, reject) => {
    const guestId = `cc2-g-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
    const p = new Peer(guestId, {
      debug: 1,
      config: { iceServers: getIceServers() }
    });

    let opened = false;

    p.on("open", () => {
      opened = true;
      peer = p;
      enterCallScreen("GUEST");
      dialHostWithRetry();
      resolve();
    });

    // Accept calls from other guests joining later in a group call
    p.on("call", (incomingCall) => {
      incomingCall.answer(outboundStream);
      const callerName = incomingCall.metadata?.name || "Caller";
      attachMediaCall(incomingCall, incomingCall.peer, callerName);
    });

    p.on("error", (err) => {
      if (!opened) {
        p.destroy();
        reject(new Error("Signaling error. Subukan ulit."));
      } else if (err.type === "peer-unavailable") {
        $("waiting-title").textContent = "Waiting for Host...";
        $("waiting-desc").textContent = "Room not open yet. Auto-retrying every 3 seconds...";
      }
    });
  });
}

function dialHostWithRetry() {
  clearInterval(guestRetryTimer);

  const tryDial = () => {
    if (!state.inCall || !peer || peer.destroyed) return;
    if (activeCalls.has(state.hostPeerId)) {
      clearInterval(guestRetryTimer);
      return;
    }

    $("waiting-title").textContent = "Connecting to Host...";
    $("waiting-desc").textContent = `Joining "${state.roomCode}"...`;

    // 1. Open control connection to Host for group peer discovery
    const conn = peer.connect(state.hostPeerId, { reliable: true });
    conn.on("open", () => {
      conn.send({ type: "hello", name: state.displayName });
    });
    conn.on("data", (msg) => {
      if (msg && msg.type === "peers") {
        // Update Host tile label if already created
        const hostEntry = activeCalls.get(state.hostPeerId);
        if (hostEntry && msg.hostName) {
          hostEntry.nameTag.textContent = msg.hostName;
        }
        // Call other guests already in the room (for 3-4 person calls)
        (msg.peers || []).forEach((otherId) => {
          if (otherId !== peer.id && !activeCalls.has(otherId)) {
            const gCall = peer.call(otherId, outboundStream, {
              metadata: { name: state.displayName }
            });
            if (gCall) attachMediaCall(gCall, otherId, "Participant");
          }
        });
      }
    });

    // 2. Place media call directly to Host
    const call = peer.call(state.hostPeerId, outboundStream, {
      metadata: { name: state.displayName }
    });
    if (call) {
      attachMediaCall(call, state.hostPeerId, "Host");
    }
  };

  tryDial();
  guestRetryTimer = setInterval(tryDial, 3500);
}

function attachMediaCall(call, remotePeerId, label) {
  if (activeCalls.has(remotePeerId)) {
    const old = activeCalls.get(remotePeerId);
    if (old.connected) return;
    removeRemoteTile(remotePeerId);
  }

  const tile = document.createElement("div");
  tile.className = "remote-tile";
  const video = document.createElement("video");
  video.autoplay = true;
  video.playsInline = true;

  const nameTag = document.createElement("div");
  nameTag.className = "remote-name-tag";
  nameTag.textContent = label;

  tile.appendChild(video);
  tile.appendChild(nameTag);

  const entry = { call, tileEl: tile, videoEl: video, nameTag, connected: false };
  activeCalls.set(remotePeerId, entry);

  call.on("stream", (remoteStream) => {
    entry.connected = true;
    clearInterval(guestRetryTimer);
    video.srcObject = remoteStream;
    if (!tile.parentElement) $("remote-grid").appendChild(tile);
    updateRemoteGridLayout();
    tunePeerConnection(call.peerConnection);
    showToast(`${nameTag.textContent} connected`);
  });

  call.on("close", () => removeRemoteTile(remotePeerId));
  call.on("error", () => removeRemoteTile(remotePeerId));
}

function removeRemoteTile(remotePeerId) {
  const entry = activeCalls.get(remotePeerId);
  if (!entry) return;
  if (entry.tileEl && entry.tileEl.parentElement) entry.tileEl.remove();
  activeCalls.delete(remotePeerId);
  updateRemoteGridLayout();
}

function updateRemoteGridLayout() {
  const grid = $("remote-grid");
  const connectedCount = Array.from(activeCalls.values()).filter((e) => e.connected).length;
  grid.className = `remote-grid count-${Math.min(connectedCount, 4)}`;
  $("waiting-state").style.display = connectedCount === 0 ? "flex" : "none";
}

function enterCallScreen(role) {
  state.inCall = true;
  state.callStartTime = Date.now();

  $("lobby-screen").classList.remove("active");
  $("call-screen").classList.add("active");
  $("call-room-title").textContent = state.roomCode;
  $("call-role-pill").textContent = role;
  $("wait-room-val").textContent = state.roomCode;
  $("wait-pass-val").textContent = state.passcode;

  if (role === "HOST") {
    $("waiting-title").textContent = "Room Ready";
    $("waiting-desc").textContent = "Share the invite link or code so your caller can join.";
    $("wait-share-btn").style.display = "inline-flex";
  } else {
    $("waiting-title").textContent = "Connecting to Host...";
    $("waiting-desc").textContent = `Looking for room "${state.roomCode}"...`;
    $("wait-share-btn").style.display = "none";
  }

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
  const connected = Array.from(activeCalls.values()).find((e) => e.connected);
  if (!connected) {
    badge.textContent = "Waiting";
    badge.className = "net-status good";
    return;
  }

  const pc = connected.call?.peerConnection;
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
      badge.textContent = `Strong (${rttMs}ms)`;
      badge.className = "net-status good";
    } else if (rttMs < 280) {
      badge.textContent = `Fair (${rttMs}ms)`;
      badge.className = "net-status fair";
    } else {
      badge.textContent = `Weak (${rttMs}ms)`;
      badge.className = "net-status poor";
    }
  } catch (_) {}
}

function endCall() {
  state.inCall = false;
  clearInterval(timerInterval);
  clearInterval(statsInterval);
  clearInterval(guestRetryTimer);

  for (const [id, entry] of activeCalls.entries()) {
    try { entry.call.close(); } catch (_) {}
    removeRemoteTile(id);
  }
  hostGuests.clear();

  if (peer) {
    peer.destroy();
    peer = null;
  }

  if (window.AndroidBridge) {
    window.AndroidBridge.setCallAudioMode(false, false);
  }

  $("call-screen").classList.remove("active");
  $("lobby-screen").classList.add("active");
  resetLobbyButton();
}

// ============================================================
// UI SYNC & INTERACTIONS
// ============================================================
function setLobbyMode(mode) {
  state.mode = mode;
  $("tab-create").classList.toggle("active", mode === "create");
  $("tab-join").classList.toggle("active", mode === "join");
  $("gen-code-btn").style.display = mode === "create" ? "block" : "none";
  $("start-call-btn").textContent = mode === "create" ? "Create Private Room" : "Join Private Room";
  $("mode-helper-text").textContent =
    mode === "create"
      ? "You host the room. Share the invite link or code so others join you directly."
      : "Enter the exact Room Name and Passcode from the Host to join their call.";
}

function updateHeaderFilterLabel() {
  const f = FILTER_CATALOG.find((x) => x.id === state.filterId) || FILTER_CATALOG[0];
  $("lobby-active-filter").textContent = `${f.name} • Auto-Enhance ${state.autoEnhance ? "ON" : "OFF"}`;
}

function syncEnhanceUI() {
  filterEngine.setAutoEnhance(state.autoEnhance);
  $("sheet-enhance-toggle").checked = state.autoEnhance;
  $("lobby-enhance-btn").classList.toggle("active", state.autoEnhance);
  $("call-enhance-btn").classList.toggle("active", state.autoEnhance);
  $("pip-enhance-dot").style.display = state.autoEnhance ? "block" : "none";
  updateHeaderFilterLabel();
}

function syncNoiseCancelUI() {
  audioEngine.setEnabled(state.noiseCancel);
  $("lobby-nc-btn").classList.toggle("active", state.noiseCancel);
  $("call-nc-btn").classList.toggle("active", state.noiseCancel);
}

function renderFilterStrip(category = "all") {
  const grid = $("filter-grid");
  grid.innerHTML = "";
  const items = FILTER_CATALOG.filter((f) => category === "all" || f.cat === category || f.id === 0);

  items.forEach((f) => {
    const btn = document.createElement("button");
    btn.className = `filter-chip ${state.filterId === f.id ? "selected" : ""}`;
    btn.innerHTML = `
      <span class="filter-orb" style="background:${f.swatch}"></span>
      <span class="filter-label">${f.name}</span>
    `;
    btn.onclick = () => {
      state.filterId = f.id;
      filterEngine.setFilter(f.id);
      updateHeaderFilterLabel();
      renderFilterStrip(category);
    };
    grid.appendChild(btn);
  });
}

// Deep Link callback from MainActivity.kt (clearcall://join?room=...&pass=...)
window.onClearCallDeepLink = (payload) => {
  if (!payload || !payload.room) return;
  $("room-code").value = payload.room;
  if (payload.pass) $("room-pass").value = payload.pass;
  setLobbyMode("join");
  showToast(`Invite loaded for room "${payload.room}"`);
};

function bindEvents() {
  $("display-name").value = state.displayName;
  $("room-code").value = state.roomCode;
  $("room-pass").value = state.passcode;

  $("turn-url").value = localStorage.getItem("cc_turn_url") || "";
  $("turn-user").value = localStorage.getItem("cc_turn_user") || "";
  $("turn-pass").value = localStorage.getItem("cc_turn_pass") || "";

  $("tab-create").onclick = () => setLobbyMode("create");
  $("tab-join").onclick = () => setLobbyMode("join");

  $("gen-code-btn").onclick = () => {
    const pin = String(Math.floor(1000 + Math.random() * 9000));
    $("room-pass").value = pin;
    if (!$("room-code").value.trim()) {
      $("room-code").value = `room${Math.floor(10 + Math.random() * 89)}`;
    }
    showToast("Generated private passcode");
  };

  document.querySelectorAll("#lobby-signal-mode .sig-opt").forEach((btn) => {
    btn.onclick = () => applySignalMode(btn.dataset.mode);
  });

  $("start-call-btn").onclick = startSession;
  $("end-btn").onclick = endCall;
  $("wait-share-btn").onclick = shareRoomInvite;
  $("top-share-btn").onclick = shareRoomInvite;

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

  const flipCam = async () => {
    state.facingMode = state.facingMode === "user" ? "environment" : "user";
    await initCameraAndAudio();
  };
  $("lobby-flip-btn").onclick = flipCam;
  $("flip-btn").onclick = flipCam;

  $("mute-btn").onclick = () => {
    state.micMuted = !state.micMuted;
    if (outboundStream) outboundStream.getAudioTracks().forEach((t) => (t.enabled = !state.micMuted));
    $("mute-btn").classList.toggle("off", state.micMuted);
    showToast(state.micMuted ? "Microphone muted" : "Microphone on");
  };

  $("cam-btn").onclick = () => {
    state.camOff = !state.camOff;
    if (outboundStream) {
      outboundStream.getVideoTracks().forEach((t) => (t.enabled = !state.camOff && state.signalMode !== "audio"));
    }
    $("cam-btn").classList.toggle("off", state.camOff);
    showToast(state.camOff ? "Camera off" : "Camera on");
  };

  $("speaker-btn").onclick = () => {
    state.speakerOn = !state.speakerOn;
    $("speaker-btn").classList.toggle("active", state.speakerOn);
    $("speaker-btn").textContent = state.speakerOn ? "Speaker" : "Earpiece";
    if (window.AndroidBridge) window.AndroidBridge.setSpeaker(state.speakerOn);
  };

  $("signal-cycle-btn").onclick = () => {
    const order = ["auto", "weak", "audio"];
    const next = order[(order.indexOf(state.signalMode) + 1) % order.length];
    applySignalMode(next);
    showToast(`Signal Mode: ${next.toUpperCase()}`);
  };

  // Filter Sheet + Hold-to-Compare Original
  const openFilters = () => $("filter-sheet").classList.remove("hidden");
  const closeFilters = () => $("filter-sheet").classList.add("hidden");
  $("open-lobby-filters-btn").onclick = openFilters;
  $("call-filter-btn").onclick = openFilters;
  $("close-filter-sheet").onclick = closeFilters;
  $("filter-backdrop").onclick = closeFilters;

  const cmpBtn = $("compare-hold-btn");
  const startCmp = () => filterEngine.setBypass(true);
  const stopCmp = () => filterEngine.setBypass(false);
  cmpBtn.addEventListener("pointerdown", startCmp);
  cmpBtn.addEventListener("pointerup", stopCmp);
  cmpBtn.addEventListener("pointerleave", stopCmp);
  cmpBtn.addEventListener("pointercancel", stopCmp);

  $("filter-intensity").oninput = (e) => {
    const v = Number(e.target.value);
    $("intensity-val").textContent = `${v}%`;
    state.filterIntensity = v / 100;
    filterEngine.setIntensity(state.filterIntensity);
  };

  document.querySelectorAll("#filter-categories .cat-pill").forEach((tab) => {
    tab.onclick = () => {
      document.querySelectorAll("#filter-categories .cat-pill").forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      renderFilterStrip(tab.dataset.cat);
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
    $("nc-strength-val").textContent = `${v}%`;
    audioEngine.setSensitivity(v / 100);
  };

  $("save-settings-btn").onclick = () => {
    localStorage.setItem("cc_turn_url", $("turn-url").value.trim());
    localStorage.setItem("cc_turn_user", $("turn-user").value.trim());
    localStorage.setItem("cc_turn_pass", $("turn-pass").value.trim());
    closeSettings();
    showToast("Settings saved");
  };
}

window.addEventListener("DOMContentLoaded", async () => {
  bindEvents();
  setLobbyMode("create");
  renderFilterStrip("all");
  syncEnhanceUI();
  syncNoiseCancelUI();
  try {
    await initCameraAndAudio();
  } catch (err) {
    showToast("Allow Camera & Microphone permission.");
  }
});
