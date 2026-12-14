// ClearCall v3.0 Complete Engine
// 1. Auto-Adaptive Signal Guard | 2. Voice-First Auto-Rescue | 3. Hardware H.264/VP9 Priority
// 4. Wi-Fi <-> Data Auto-Reconnect | 5. Android PiP Floating Mode | 6. Screen Ring-Light
// 7. Live Call Chat & Reactions | 8. Draggable PiP & Tap-to-Swap | 9. Saved Quick-Call Rooms
// 10. Synthesized Sound Cues & Live Data Used (MB) Counter

const state = {
  mode: "create",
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
  ringLight: false,
  swappedView: false,
  rescueActive: false,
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
const activeCalls = new Map(); // peerId -> { call, tileEl, videoEl, nameTag, connected, lastBytes, lastPacketsLost, lastPacketsTotal }
const dataConns = new Map();   // peerId -> DataConnection
const hostGuests = new Map();  // peerId -> { conn, name }

let timerInterval = null;
let statsInterval = null;
let guestRetryTimer = null;
let isRecoveringCamera = false;
let poorSignalStreak = 0;
let totalSessionBytes = 0;
let chimeCtx = null;

const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add("hidden"), 2600);
}

// #10: Clean WebAudio Sound Cues (Zero external audio assets)
function playTone(type) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!chimeCtx) chimeCtx = new AudioCtx();
    if (chimeCtx.state === "suspended") chimeCtx.resume().catch(() => {});
    const now = chimeCtx.currentTime;
    const osc = chimeCtx.createOscillator();
    const gain = chimeCtx.createGain();
    osc.connect(gain);
    gain.connect(chimeCtx.destination);

    if (type === "join") {
      osc.frequency.setValueAtTime(523.25, now);
      osc.frequency.exponentialRampToValueAtTime(783.99, now + 0.14);
      gain.gain.setValueAtTime(0.08, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
      osc.start(now);
      osc.stop(now + 0.29);
    } else if (type === "leave") {
      osc.frequency.setValueAtTime(440, now);
      osc.frequency.exponentialRampToValueAtTime(293.66, now + 0.16);
      gain.gain.setValueAtTime(0.07, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.26);
      osc.start(now);
      osc.stop(now + 0.27);
    } else if (type === "msg") {
      osc.frequency.setValueAtTime(660, now);
      gain.gain.setValueAtTime(0.05, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.12);
      osc.start(now);
      osc.stop(now + 0.13);
    }
  } catch (_) {}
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

async function resolveIceServers() {
  const servers = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
    { urls: "stun:stun2.l.google.com:19302" },
    { urls: "stun:stun.cloudflare.com:3478" }
  ];

  const meteredUrl = (localStorage.getItem("cc_metered_url") || "").trim();
  if (meteredUrl) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(meteredUrl, { signal: controller.signal });
      clearTimeout(timeout);
      if (res.ok) {
        const meteredServers = await res.json();
        if (Array.isArray(meteredServers) && meteredServers.length > 0) {
          return [...meteredServers, ...servers];
        }
      }
    } catch (e) {
      console.warn("Metered TURN fetch failed:", e);
    }
  }

  const turnUrl = (localStorage.getItem("cc_turn_url") || "").trim();
  const turnUser = (localStorage.getItem("cc_turn_user") || "").trim();
  const turnPass = (localStorage.getItem("cc_turn_pass") || "").trim();
  if (turnUrl) {
    servers.push({ urls: turnUrl, username: turnUser, credential: turnPass });
  }
  return servers;
}

function hasTurnConfigured() {
  return !!(
    (localStorage.getItem("cc_metered_url") || "").trim() ||
    (localStorage.getItem("cc_turn_url") || "").trim()
  );
}

// #3: Prioritize Hardware-Accelerated H.264 / VP9 Codecs on Android
function preferHardwareVideoCodecs(pc) {
  try {
    if (!pc || !RTCRtpSender.getCapabilities) return;
    const caps = RTCRtpSender.getCapabilities("video");
    if (!caps || !caps.codecs) return;
    const preferred = [
      ...caps.codecs.filter((c) => /h264/i.test(c.mimeType)),
      ...caps.codecs.filter((c) => /vp9/i.test(c.mimeType)),
      ...caps.codecs.filter((c) => !/h264|vp9/i.test(c.mimeType))
    ];
    pc.getTransceivers().forEach((t) => {
      if (t.sender && t.sender.track && t.sender.track.kind === "video" && t.setCodecPreferences) {
        t.setCodecPreferences(preferred);
      }
    });
  } catch (_) {}
}

function buildInviteMessage() {
  const r = encodeURIComponent(state.roomCode);
  const p = encodeURIComponent(state.passcode);
  const m = (localStorage.getItem("cc_metered_url") || "").trim();
  let deepLink = `clearcall://join?room=${r}&pass=${p}`;
  if (m) deepLink += `&m=${encodeURIComponent(m)}`;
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

  syncOutboundTracks();

  $("lobby-preview").srcObject = processedVideo;
  $("local-video").srcObject = processedVideo;
  $("lobby-preview").play().catch(() => {});
  $("local-video").play().catch(() => {});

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

function syncOutboundTracks() {
  if (!outboundStream) return;
  outboundStream.getAudioTracks().forEach((t) => (t.enabled = !state.micMuted));
  const videoAllowed = !state.camOff && state.signalMode !== "audio" && !state.rescueActive;
  outboundStream.getVideoTracks().forEach((t) => (t.enabled = videoAllowed));
}

// Android Background / PiP Recovery
async function recoverCameraAfterResume() {
  if (isRecoveringCamera) return;
  isRecoveringCamera = true;
  try {
    for (const entry of activeCalls.values()) {
      if (entry.videoEl) entry.videoEl.play().catch(() => {});
    }
    const vTrack = rawMediaStream ? rawMediaStream.getVideoTracks()[0] : null;
    const isDead = !vTrack || vTrack.readyState === "ended" || vTrack.muted;
    if (isDead) {
      await initCameraAndAudio();
    } else {
      filterEngine.resume();
      $("lobby-preview").play().catch(() => {});
      $("local-video").play().catch(() => {});
    }
  } catch (_) {
    setTimeout(() => initCameraAndAudio().catch(() => {}), 600);
  } finally {
    setTimeout(() => { isRecoveringCamera = false; }, 500);
  }
}

window.onAndroidAppResume = () => recoverCameraAfterResume();
window.onPipModeChanged = (isPip) => {
  document.body.classList.toggle("pip-mode", !!isPip);
  if (!isPip) recoverCameraAfterResume();
};
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) recoverCameraAfterResume();
});

// #4: Seamless Wi-Fi <-> Mobile Data Reconnect
window.addEventListener("online", () => {
  if (!state.inCall) return;
  showToast("Network switched — reconnecting...");
  if (peer && peer.disconnected && !peer.destroyed) {
    try { peer.reconnect(); } catch (_) {}
  }
  if (state.mode === "join") {
    dialHostWithRetry();
  }
});

async function applySignalMode(mode) {
  state.signalMode = mode;
  state.rescueActive = false;
  $("rescue-banner").classList.add("hidden");

  document.querySelectorAll("#lobby-signal-mode .sig-opt").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.mode === mode);
  });

  const labelMap = { auto: "Auto Guard", weak: "Low-Signal", audio: "Audio Only" };
  $("signal-cycle-btn").textContent = labelMap[mode];

  filterEngine.setTargetFps(mode === "weak" ? 14 : 24);
  syncOutboundTracks();

  const tier = mode === "weak" ? "weak" : mode === "audio" ? "audio" : "strong";
  for (const entry of activeCalls.values()) {
    await applyBitrateTier(entry.call.peerConnection, tier);
  }
}

async function applyBitrateTier(pc, tier) {
  if (!pc) return;
  const vSender = pc.getSenders().find((s) => s.track && s.track.kind === "video");
  if (vSender) {
    try {
      const params = vSender.getParameters();
      if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
      if (tier === "ultra-weak") {
        params.degradationPreference = "maintain-resolution";
        params.encodings[0].maxBitrate = 220_000;
        params.encodings[0].maxFramerate = 10;
        filterEngine.setTargetFps(10);
      } else if (tier === "weak") {
        params.degradationPreference = "maintain-resolution";
        params.encodings[0].maxBitrate = 380_000;
        params.encodings[0].maxFramerate = 15;
        filterEngine.setTargetFps(15);
      } else if (tier === "audio") {
        params.encodings[0].maxBitrate = 50_000;
        params.encodings[0].maxFramerate = 5;
      } else {
        params.degradationPreference = "balanced";
        params.encodings[0].maxBitrate = 1_450_000;
        params.encodings[0].maxFramerate = 24;
        filterEngine.setTargetFps(24);
      }
      await vSender.setParameters(params);
    } catch (_) {}
  }

  const aSender = pc.getSenders().find((s) => s.track && s.track.kind === "audio");
  if (aSender) {
    try {
      const aParams = aSender.getParameters();
      if (!aParams.encodings || aParams.encodings.length === 0) aParams.encodings = [{}];
      aParams.encodings[0].maxBitrate = tier === "strong" ? 48_000 : 26_000;
      await aSender.setParameters(aParams);
    } catch (_) {}
  }
}

// ============================================================
// HOST / GUEST ROOM ENGINE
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
    const iceServers = await resolveIceServers();
    if (state.mode === "create") {
      await startAsHost(iceServers);
    } else {
      await startAsGuest(iceServers);
    }
  } catch (err) {
    showToast(err.message || "Connection error. Check signal.");
    resetLobbyButton();
  }
}

function resetLobbyButton() {
  $("start-call-btn").disabled = false;
  $("start-call-btn").textContent = state.mode === "create" ? "Create Private Room" : "Join Private Room";
}

function wireDataChannel(conn) {
  dataConns.set(conn.peer, conn);
  conn.on("data", (msg) => {
    if (!msg) return;
    if (msg.type === "hello") {
      const existingPeers = Array.from(hostGuests.keys());
      hostGuests.set(conn.peer, { conn, name: msg.name || "Guest" });
      conn.send({ type: "peers", peers: existingPeers, hostName: state.displayName });
    } else if (msg.type === "peers") {
      const hostEntry = activeCalls.get(state.hostPeerId);
      if (hostEntry && msg.hostName) hostEntry.nameTag.textContent = msg.hostName;
      (msg.peers || []).forEach((otherId) => {
        if (otherId !== peer.id && !activeCalls.has(otherId)) {
          const gCall = peer.call(otherId, outboundStream, { metadata: { name: state.displayName } });
          if (gCall) attachMediaCall(gCall, otherId, "Participant");
        }
      });
    } else if (msg.type === "chat") {
      appendChatMessage(msg.sender || "Caller", msg.text, false);
      playTone("msg");
      if ($("chat-sheet").classList.contains("hidden")) {
        $("chat-unread-dot").classList.remove("hidden");
        showToast(`${msg.sender}: ${msg.text}`);
      }
    } else if (msg.type === "react") {
      spawnFloatingReaction(`${msg.sender}: ${msg.label}`);
      playTone("msg");
    }
  });
  conn.on("close", () => {
    dataConns.delete(conn.peer);
    hostGuests.delete(conn.peer);
  });
}

function broadcastData(payload) {
  for (const conn of dataConns.values()) {
    if (conn.open) {
      try { conn.send(payload); } catch (_) {}
    }
  }
}

function startAsHost(iceServers) {
  return new Promise((resolve, reject) => {
    const p = new Peer(state.hostPeerId, {
      debug: 1,
      pingInterval: 5000,
      config: { iceServers, iceCandidatePoolSize: 4 }
    });

    let opened = false;
    p.on("open", () => {
      opened = true;
      peer = p;
      enterCallScreen("HOST");
      resolve();
    });

    p.on("connection", (conn) => wireDataChannel(conn));

    p.on("call", (incomingCall) => {
      incomingCall.answer(outboundStream);
      const callerName = incomingCall.metadata?.name || "Guest";
      attachMediaCall(incomingCall, incomingCall.peer, callerName);
    });

    p.on("error", (err) => {
      if (!opened && err.type === "unavailable-id") {
        p.destroy();
        state.mode = "join";
        showToast("Room active — joining Host automatically...");
        startAsGuest(iceServers).then(resolve).catch(reject);
      } else if (!opened) {
        p.destroy();
        reject(new Error("Hindi makakonekta sa server. Check signal."));
      }
    });
  });
}

function startAsGuest(iceServers) {
  return new Promise((resolve, reject) => {
    const guestId = `cc2-g-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
    const p = new Peer(guestId, {
      debug: 1,
      pingInterval: 5000,
      config: { iceServers, iceCandidatePoolSize: 4 }
    });

    let opened = false;
    p.on("open", () => {
      opened = true;
      peer = p;
      enterCallScreen("GUEST");
      dialHostWithRetry();
      resolve();
    });

    p.on("connection", (conn) => wireDataChannel(conn));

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
        $("waiting-desc").textContent = `Hindi pa bukas ang "${state.roomCode}". Auto-retrying...`;
      }
    });
  });
}

function dialHostWithRetry() {
  clearInterval(guestRetryTimer);
  let attempts = 0;

  const tryDial = () => {
    if (!state.inCall || !peer || peer.destroyed) return;
    const existingHost = activeCalls.get(state.hostPeerId);
    if (existingHost && existingHost.connected) {
      clearInterval(guestRetryTimer);
      return;
    }
    if (existingHost && !existingHost.connected) {
      try { existingHost.call.close(); } catch (_) {}
      removeRemoteTile(state.hostPeerId);
    }

    attempts++;
    $("waiting-title").textContent = attempts === 1 ? "Connecting to Host..." : `Reconnecting (${attempts})...`;
    if (attempts >= 3 && !hasTurnConfigured()) {
      $("waiting-desc").textContent =
        "Blocked by Mobile Data NAT. Maglagay ng libreng Metered TURN API sa Settings para gumana ang Data <-> Wi-Fi.";
    } else {
      $("waiting-desc").textContent = `Connecting to room "${state.roomCode}"...`;
    }

    const conn = peer.connect(state.hostPeerId, { reliable: true });
    wireDataChannel(conn);
    conn.on("open", () => conn.send({ type: "hello", name: state.displayName }));

    const call = peer.call(state.hostPeerId, outboundStream, { metadata: { name: state.displayName } });
    if (call) attachMediaCall(call, state.hostPeerId, "Host");
  };

  tryDial();
  guestRetryTimer = setInterval(tryDial, 5000);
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

  const entry = {
    call, tileEl: tile, videoEl: video, nameTag, connected: false,
    lastBytes: 0, lastLost: 0, lastTotal: 0
  };
  activeCalls.set(remotePeerId, entry);

  const pc = call.peerConnection;
  if (pc) {
    preferHardwareVideoCodecs(pc);
    pc.addEventListener("iceconnectionstatechange", () => {
      const st = pc.iceConnectionState;
      if (st === "checking") {
        $("net-badge").textContent = "Linking...";
      } else if (st === "disconnected") {
        $("net-badge").textContent = "Reconnecting";
        $("net-badge").className = "net-status fair";
      } else if (st === "failed") {
        $("net-badge").textContent = "NAT Blocked";
        $("net-badge").className = "net-status poor";
        if (state.mode === "join" && state.inCall) {
          removeRemoteTile(remotePeerId);
          dialHostWithRetry();
        }
      }
    });
  }

  call.on("stream", (remoteStream) => {
    entry.connected = true;
    clearInterval(guestRetryTimer);
    video.srcObject = remoteStream;
    video.play().catch(() => {});
    if (!tile.parentElement) $("remote-grid").appendChild(tile);
    updateRemoteGridLayout();
    const tier = state.signalMode === "weak" ? "weak" : state.signalMode === "audio" ? "audio" : "strong";
    applyBitrateTier(call.peerConnection, tier);
    playTone("join");
    showToast(`${nameTag.textContent} connected`);
  });

  call.on("close", () => {
    if (entry.connected) playTone("leave");
    removeRemoteTile(remotePeerId);
  });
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
  totalSessionBytes = 0;
  poorSignalStreak = 0;

  $("lobby-screen").classList.remove("active");
  $("call-screen").classList.add("active");
  $("call-room-title").textContent = state.roomCode;
  $("call-role-pill").textContent = role;
  $("wait-room-val").textContent = state.roomCode;
  $("wait-pass-val").textContent = state.passcode;
  $("data-used-badge").textContent = "0.0 MB";

  if (role === "HOST") {
    $("waiting-title").textContent = "Room Ready";
    $("waiting-desc").textContent = hasTurnConfigured()
      ? "TURN Relay Active • Ready for Mobile Data & Wi-Fi calls."
      : "Share the invite link or code. (Tip: Add free Metered TURN in Settings for Mobile Data.)";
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
  statsInterval = setInterval(monitorSignalAndAdapt, 2500);
}

// #1 Auto-Adaptive Signal Guard + #2 Voice-First Auto-Rescue + #10 Live Data MB Counter
async function monitorSignalAndAdapt() {
  const badge = $("net-badge");
  const connected = Array.from(activeCalls.values()).filter((e) => e.connected);
  if (connected.length === 0) return;

  let worstRtt = 0;
  let worstLossPct = 0;
  let deltaBytesAll = 0;

  for (const entry of connected) {
    const pc = entry.call?.peerConnection;
    if (!pc) continue;
    try {
      const stats = await pc.getStats();
      let currentBytes = 0;
      let lost = 0;
      let total = 0;

      stats.forEach((r) => {
        if (r.type === "candidate-pair" && r.state === "succeeded" && r.currentRoundTripTime != null) {
          worstRtt = Math.max(worstRtt, Math.round(r.currentRoundTripTime * 1000));
        }
        if ((r.type === "outbound-rtp" || r.type === "inbound-rtp") && (r.bytesSent || r.bytesReceived)) {
          currentBytes += (r.bytesSent || 0) + (r.bytesReceived || 0);
        }
        if (r.type === "inbound-rtp" && r.packetsLost != null && r.packetsReceived != null) {
          lost += r.packetsLost;
          total += r.packetsLost + r.packetsReceived;
        }
      });

      if (entry.lastBytes > 0 && currentBytes >= entry.lastBytes) {
        deltaBytesAll += currentBytes - entry.lastBytes;
      }
      entry.lastBytes = currentBytes;

      const dLost = Math.max(0, lost - entry.lastLost);
      const dTotal = Math.max(0, total - entry.lastTotal);
      entry.lastLost = lost;
      entry.lastTotal = total;
      if (dTotal > 0) {
        worstLossPct = Math.max(worstLossPct, (dLost / dTotal) * 100);
      }
    } catch (_) {}
  }

  totalSessionBytes += deltaBytesAll;
  $("data-used-badge").textContent = `${(totalSessionBytes / (1024 * 1024)).toFixed(1)} MB`;

  // Update visual signal badge
  if (worstRtt < 150 && worstLossPct < 3) {
    badge.textContent = `Strong (${worstRtt}ms)`;
    badge.className = "net-status good";
  } else if (worstRtt < 300 && worstLossPct < 8) {
    badge.textContent = `Fair (${worstRtt}ms)`;
    badge.className = "net-status fair";
  } else {
    badge.textContent = `Weak (${worstRtt}ms)`;
    badge.className = "net-status poor";
  }

  // Auto-Adaptive Signal Guard & Voice-First Rescue (only when in Auto Guard mode)
  if (state.signalMode === "auto") {
    if (worstRtt > 620 || worstLossPct > 15) {
      poorSignalStreak++;
      if (poorSignalStreak >= 2 && !state.rescueActive) {
        state.rescueActive = true;
        syncOutboundTracks();
        $("rescue-banner").classList.remove("hidden");
      }
    } else {
      poorSignalStreak = 0;
      if (state.rescueActive && worstRtt < 380 && worstLossPct < 8) {
        state.rescueActive = false;
        syncOutboundTracks();
        $("rescue-banner").classList.add("hidden");
        showToast("Signal recovered — video restored");
      }
      const targetTier =
        worstRtt > 300 || worstLossPct > 6 ? "ultra-weak" :
        worstRtt > 160 || worstLossPct > 2.5 ? "weak" : "strong";
      for (const entry of connected) {
        applyBitrateTier(entry.call.peerConnection, targetTier);
      }
    }
  }
}

function endCall() {
  state.inCall = false;
  state.rescueActive = false;
  $("rescue-banner").classList.add("hidden");
  clearInterval(timerInterval);
  clearInterval(statsInterval);
  clearInterval(guestRetryTimer);

  for (const [id, entry] of activeCalls.entries()) {
    try { entry.call.close(); } catch (_) {}
    removeRemoteTile(id);
  }
  for (const conn of dataConns.values()) {
    try { conn.close(); } catch (_) {}
  }
  dataConns.clear();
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
// #7 CHAT & REACTIONS | #8 DRAGGABLE PIP & SWAP | #9 FAVORITES
// ============================================================
function appendChatMessage(sender, text, isMe) {
  const box = $("chat-messages");
  const div = document.createElement("div");
  div.className = `chat-bubble ${isMe ? "me" : ""}`;
  div.innerHTML = `<span class="sender">${sender}</span>${text.replace(/</g, "&lt;")}`;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}

function spawnFloatingReaction(text) {
  const layer = $("reaction-layer");
  const el = document.createElement("div");
  el.className = "float-react";
  el.textContent = text;
  layer.appendChild(el);
  setTimeout(() => el.remove(), 2300);
}

function loadFavorites() {
  try { return JSON.parse(localStorage.getItem("cc_favorites") || "[]"); } catch { return []; }
}

function saveFavorites(list) {
  localStorage.setItem("cc_favorites", JSON.stringify(list.slice(0, 6)));
  renderFavorites();
}

function renderFavorites() {
  const bar = $("favorites-bar");
  const favs = loadFavorites();
  bar.innerHTML = "";
  if (favs.length === 0) {
    bar.classList.add("hidden");
    return;
  }
  bar.classList.remove("hidden");
  favs.forEach((fav, idx) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "fav-chip";
    chip.innerHTML = `<span>${fav.room}</span><span class="fav-del" data-del="${idx}">✕</span>`;
    chip.onclick = (e) => {
      if (e.target.dataset.del !== undefined) {
        favs.splice(idx, 1);
        saveFavorites(favs);
        return;
      }
      $("room-code").value = fav.room;
      $("room-pass").value = fav.pass;
      showToast(`Loaded "${fav.room}" — tap button to call`);
    };
    bar.appendChild(chip);
  });
}

function setupDraggablePip() {
  const pip = $("local-pip");
  let dragging = false;
  let moved = false;
  let startX = 0, startY = 0, origLeft = 0, origTop = 0;

  pip.addEventListener("pointerdown", (e) => {
    dragging = true;
    moved = false;
    const rect = pip.getBoundingClientRect();
    startX = e.clientX;
    startY = e.clientY;
    origLeft = rect.left;
    origTop = rect.top;
    pip.setPointerCapture(e.pointerId);
  });

  pip.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    if (Math.abs(dx) > 5 || Math.abs(dy) > 5) moved = true;
    if (!moved) return;
    const maxX = window.innerWidth - pip.offsetWidth - 8;
    const maxY = window.innerHeight - pip.offsetHeight - 100;
    const nx = Math.max(8, Math.min(maxX, origLeft + dx));
    const ny = Math.max(64, Math.min(maxY, origTop + dy));
    pip.style.right = "auto";
    pip.style.left = `${nx}px`;
    pip.style.top = `${ny}px`;
  });

  pip.addEventListener("pointerup", () => {
    dragging = false;
    if (!moved) {
      // Tap-to-Swap local & primary remote video
      const firstRemote = Array.from(activeCalls.values()).find((x) => x.connected);
      if (firstRemote && firstRemote.videoEl.srcObject && $("local-video").srcObject) {
        const tmp = firstRemote.videoEl.srcObject;
        firstRemote.videoEl.srcObject = $("local-video").srcObject;
        $("local-video").srcObject = tmp;
        state.swappedView = !state.swappedView;
      }
    }
  });
}

// ============================================================
// UI SYNC & EVENT BINDING
// ============================================================
function setLobbyMode(mode) {
  state.mode = mode;
  $("tab-create").classList.toggle("active", mode === "create");
  $("tab-join").classList.toggle("active", mode === "join");
  $("gen-code-btn").style.display = mode === "create" ? "block" : "none";
  $("start-call-btn").textContent = mode === "create" ? "Create Private Room" : "Join Private Room";
  $("mode-helper-text").textContent =
    mode === "create"
      ? "Auto Guard adjusts FPS & bitrate automatically when signal drops."
      : "Enter the exact Room Name and Passcode from the Host to join directly.";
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

function syncRingLightUI() {
  $("ring-light-overlay").classList.toggle("hidden", !state.ringLight);
  $("lobby-ring-btn").classList.toggle("active", state.ringLight);
  $("call-ring-btn").classList.toggle("active", state.ringLight);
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

window.onClearCallDeepLink = (payload) => {
  if (!payload || !payload.room) return;
  $("room-code").value = payload.room;
  if (payload.pass) $("room-pass").value = payload.pass;
  if (payload.m) {
    localStorage.setItem("cc_metered_url", payload.m);
    $("metered-api-url").value = payload.m;
  }
  setLobbyMode("join");
  showToast(`Invite loaded for room "${payload.room}"`);
};

function bindEvents() {
  $("display-name").value = state.displayName;
  $("room-code").value = state.roomCode;
  $("room-pass").value = state.passcode;
  $("metered-api-url").value = localStorage.getItem("cc_metered_url") || "";
  $("turn-url").value = localStorage.getItem("cc_turn_url") || "";
  $("turn-user").value = localStorage.getItem("cc_turn_user") || "";
  $("turn-pass").value = localStorage.getItem("cc_turn_pass") || "";

  $("tab-create").onclick = () => setLobbyMode("create");
  $("tab-join").onclick = () => setLobbyMode("join");

  $("gen-code-btn").onclick = () => {
    $("room-pass").value = String(Math.floor(1000 + Math.random() * 9000));
    if (!$("room-code").value.trim()) $("room-code").value = `room${Math.floor(10 + Math.random() * 89)}`;
    showToast("Generated passcode");
  };

  $("save-fav-btn").onclick = () => {
    const room = normalizeRoom($("room-code").value);
    const pass = ($("room-pass").value || "").trim();
    if (!room || !pass) return showToast("Enter Room Name & Passcode first");
    const favs = loadFavorites().filter((f) => f.room !== room);
    favs.unshift({ room, pass });
    saveFavorites(favs);
    showToast(`Saved "${room}" shortcut`);
  };

  document.querySelectorAll("#lobby-signal-mode .sig-opt").forEach((btn) => {
    btn.onclick = () => applySignalMode(btn.dataset.mode);
  });

  $("start-call-btn").onclick = startSession;
  $("end-btn").onclick = endCall;
  $("wait-share-btn").onclick = shareRoomInvite;
  $("top-share-btn").onclick = shareRoomInvite;
  $("top-pip-btn").onclick = () => {
    if (window.AndroidBridge && window.AndroidBridge.enterPip) {
      window.AndroidBridge.enterPip();
    } else {
      showToast("Floating window works in Android APK");
    }
  };

  const toggleEnhance = () => { state.autoEnhance = !state.autoEnhance; syncEnhanceUI(); };
  $("lobby-enhance-btn").onclick = toggleEnhance;
  $("call-enhance-btn").onclick = toggleEnhance;
  $("sheet-enhance-toggle").onchange = (e) => { state.autoEnhance = e.target.checked; syncEnhanceUI(); };

  const toggleNC = () => { state.noiseCancel = !state.noiseCancel; syncNoiseCancelUI(); };
  $("lobby-nc-btn").onclick = toggleNC;
  $("call-nc-btn").onclick = toggleNC;

  const toggleRing = () => { state.ringLight = !state.ringLight; syncRingLightUI(); };
  $("lobby-ring-btn").onclick = toggleRing;
  $("call-ring-btn").onclick = toggleRing;

  const flipCam = async () => {
    state.facingMode = state.facingMode === "user" ? "environment" : "user";
    await initCameraAndAudio();
  };
  $("lobby-flip-btn").onclick = flipCam;
  $("flip-btn").onclick = flipCam;

  $("mute-btn").onclick = () => {
    state.micMuted = !state.micMuted;
    syncOutboundTracks();
    $("mute-btn").classList.toggle("off", state.micMuted);
  };

  $("cam-btn").onclick = () => {
    state.camOff = !state.camOff;
    syncOutboundTracks();
    $("cam-btn").classList.toggle("off", state.camOff);
  };

  $("speaker-btn").onclick = () => {
    state.speakerOn = !state.speakerOn;
    $("speaker-btn").classList.toggle("active", state.speakerOn);
    $("speaker-btn").textContent = state.speakerOn ? "Speaker" : "Earpiece";
    if (window.AndroidBridge) window.AndroidBridge.setSpeaker(state.speakerOn);
  };

  $("signal-cycle-btn").onclick = () => {
    const order = ["auto", "weak", "audio"];
    applySignalMode(order[(order.indexOf(state.signalMode) + 1) % order.length]);
  };

  // Chat & Quick Reactions
  $("call-chat-btn").onclick = () => {
    $("chat-sheet").classList.remove("hidden");
    $("chat-unread-dot").classList.add("hidden");
  };
  $("close-chat-sheet").onclick = () => $("chat-sheet").classList.add("hidden");
  $("chat-backdrop").onclick = () => $("chat-sheet").classList.add("hidden");

  const sendChat = () => {
    const text = ($("chat-input").value || "").trim();
    if (!text) return;
    $("chat-input").value = "";
    appendChatMessage("You", text, true);
    broadcastData({ type: "chat", sender: state.displayName || "Caller", text });
  };
  $("chat-send-btn").onclick = sendChat;
  $("chat-input").addEventListener("keydown", (e) => { if (e.key === "Enter") sendChat(); });

  document.querySelectorAll(".react-chip").forEach((btn) => {
    btn.onclick = () => {
      const label = btn.dataset.react;
      spawnFloatingReaction(`You: ${label}`);
      broadcastData({ type: "react", sender: state.displayName || "Caller", label });
    };
  });

  // Filter Sheet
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
    localStorage.setItem("cc_metered_url", $("metered-api-url").value.trim());
    localStorage.setItem("cc_turn_url", $("turn-url").value.trim());
    localStorage.setItem("cc_turn_user", $("turn-user").value.trim());
    localStorage.setItem("cc_turn_pass", $("turn-pass").value.trim());
    closeSettings();
    showToast("Settings saved!");
  };

  setupDraggablePip();
}

window.addEventListener("DOMContentLoaded", async () => {
  bindEvents();
  renderFavorites();
  setLobbyMode("create");
  renderFilterStrip("all");
  syncEnhanceUI();
  syncNoiseCancelUI();
  syncRingLightUI();
  try {
    await initCameraAndAudio();
  } catch (_) {
    showToast("Allow Camera & Microphone permission.");
  }
});
