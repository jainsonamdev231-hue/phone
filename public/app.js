(() => {
  'use strict';

  const PHONE_REGEX = /^\d{8}$/;
  const TOKEN_KEY = 'webphone_jwt';
  const RING_TIMEOUT_MS = 35000;
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ];

  // -------------------------------------------------------------------------
  // DOM References
  // -------------------------------------------------------------------------
  const permissionBanner = document.getElementById('permissionBanner');
  const permissionTitle = document.getElementById('permissionTitle');
  const permissionDesc = document.getElementById('permissionDesc');
  const btnEnableMic = document.getElementById('btnEnableMic');
  const btnEnableNotif = document.getElementById('btnEnableNotif');
  const btnDismissBanner = document.getElementById('btnDismissBanner');

  const toastEl = document.getElementById('toast');

  const authView = document.getElementById('authView');
  const tabLogin = document.getElementById('tabLogin');
  const tabSignup = document.getElementById('tabSignup');
  const authForm = document.getElementById('authForm');
  const phoneInput = document.getElementById('phoneInput');
  const passwordInput = document.getElementById('passwordInput');
  const authError = document.getElementById('authError');
  const authSubmitBtn = document.getElementById('authSubmitBtn');

  const dialerView = document.getElementById('dialerView');
  const myNumberDisplay = document.getElementById('myNumberDisplay');
  const connectionBadge = document.getElementById('connectionBadge');
  const btnLogout = document.getElementById('btnLogout');
  const dialInput = document.getElementById('dialInput');
  const keypadBtns = document.querySelectorAll('.key-btn[data-digit]');
  const btnClearDial = document.getElementById('btnClearDial');
  const btnBackspace = document.getElementById('btnBackspace');
  const btnCall = document.getElementById('btnCall');
  const historyList = document.getElementById('historyList');
  const historyEmpty = document.getElementById('historyEmpty');
  const btnClearHistory = document.getElementById('btnClearHistory');

  const activeCallScreen = document.getElementById('activeCallScreen');
  const activeCallBadge = document.getElementById('activeCallBadge');
  const activeCallAvatar = document.getElementById('activeCallAvatar');
  const activeCallNumber = document.getElementById('activeCallNumber');
  const activeCallTimer = document.getElementById('activeCallTimer');
  const volumeSlider = document.getElementById('volumeSlider');
  const volumeValue = document.getElementById('volumeValue');
  const btnMuteMic = document.getElementById('btnMuteMic');
  const muteMicLabel = document.getElementById('muteMicLabel');
  const btnHangUp = document.getElementById('btnHangUp');

  const incomingModal = document.getElementById('incomingModal');
  const incomingTitle = document.getElementById('incomingTitle');
  const ringtoneAutoplayNote = document.getElementById('ringtoneAutoplayNote');
  const btnAcceptCall = document.getElementById('btnAcceptCall');
  const btnMuteRingtone = document.getElementById('btnMuteRingtone');
  const muteRingtoneLabel = document.getElementById('muteRingtoneLabel');
  const btnDeclineCall = document.getElementById('btnDeclineCall');

  const remoteAudio = document.getElementById('remoteAudio');

  // -------------------------------------------------------------------------
  // Application State
  // -------------------------------------------------------------------------
  let authMode = 'login';
  let token = localStorage.getItem(TOKEN_KEY) || '';
  let myNumber = '';
  let socket = null;

  let callState = 'idle'; // 'idle' | 'calling' | 'ringing' | 'connecting' | 'connected'
  let callDirection = null; // 'outgoing' | 'incoming'
  let remotePhone = '';
  let remoteSocketId = null;

  let peerConnection = null;
  let localStream = null;
  let pendingIceCandidates = [];
  let remoteDescSet = false;

  let isMicMuted = false;
  let isRingtoneMuted = false;
  let callStartTime = null;
  let callTimerInterval = null;
  let ringTimeoutId = null;
  let toastTimeoutId = null;

  // Web Audio & Vibration & Notification state
  let audioCtx = null;
  let ringtoneIntervalId = null;
  let activeOscillators = [];
  let vibrationIntervalId = null;
  let activeNotification = null;
  let bannerDismissed = false;

  // -------------------------------------------------------------------------
  // Utility Helpers
  // -------------------------------------------------------------------------
  function showToast(message, type = 'info', duration = 4000) {
    toastEl.textContent = message;
    toastEl.className = 'toast';
    if (type === 'error') toastEl.classList.add('toast-error');
    if (type === 'success') toastEl.classList.add('toast-success');
    clearTimeout(toastTimeoutId);
    toastTimeoutId = setTimeout(() => {
      toastEl.classList.add('hidden');
    }, duration);
  }

  function sanitizeDigits(value) {
    return String(value || '').replace(/\D/g, '').slice(0, 8);
  }

  function formatDuration(seconds) {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }

  function getHistoryKey() {
    return `webphone_history_${myNumber}`;
  }

  function loadCallHistory() {
    if (!myNumber) return [];
    try {
      const raw = localStorage.getItem(getHistoryKey());
      const parsed = JSON.parse(raw || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function saveCallHistoryEntry(number, status, durationSec = 0) {
    if (!myNumber || !PHONE_REGEX.test(number)) return;
    const history = loadCallHistory();
    history.unshift({
      number,
      status,
      durationSec,
      timestamp: Date.now(),
    });
    const trimmed = history.slice(0, 50);
    localStorage.setItem(getHistoryKey(), JSON.stringify(trimmed));
    renderCallHistory();
  }

  function renderCallHistory() {
    const history = loadCallHistory();
    historyList.textContent = '';

    if (history.length === 0) {
      historyEmpty.classList.remove('hidden');
      return;
    }

    historyEmpty.classList.add('hidden');
    for (const item of history) {
      const li = document.createElement('li');
      li.className = 'history-item';

      const left = document.createElement('div');
      left.className = 'history-left';

      const numSpan = document.createElement('span');
      numSpan.className = 'history-number';
      numSpan.textContent = item.number;

      const metaSpan = document.createElement('span');
      metaSpan.className = 'history-meta';
      const dateStr = new Date(item.timestamp).toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
      metaSpan.textContent =
        item.durationSec > 0
          ? `${dateStr} • ${formatDuration(item.durationSec)}`
          : dateStr;

      left.appendChild(numSpan);
      left.appendChild(metaSpan);

      const badge = document.createElement('span');
      badge.className = `history-badge ${item.status}`;
      badge.textContent = item.status;

      li.appendChild(left);
      li.appendChild(badge);

      li.addEventListener('click', () => {
        dialInput.value = item.number;
        dialInput.focus();
      });

      historyList.appendChild(li);
    }
  }

  // -------------------------------------------------------------------------
  // Audio Context, Synthesized Ringtone, Vibration & Notifications
  // -------------------------------------------------------------------------
  function ensureAudioContext() {
    if (!audioCtx) {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (AudioContextClass) {
        audioCtx = new AudioContextClass();
      }
    }
    if (audioCtx && audioCtx.state === 'suspended') {
      return audioCtx.resume().catch(() => {});
    }
    return Promise.resolve();
  }

  ['click', 'touchstart', 'keydown'].forEach((evt) => {
    window.addEventListener(
      evt,
      () => {
        if (audioCtx && audioCtx.state === 'suspended') {
          audioCtx.resume().catch(() => {});
        }
      },
      { passive: true }
    );
  });

  function playRingBurst() {
    if (isRingtoneMuted || !audioCtx) return;

    if (audioCtx.state === 'suspended') {
      audioCtx
        .resume()
        .then(() => {
          ringtoneAutoplayNote.classList.add('hidden');
        })
        .catch(() => {
          ringtoneAutoplayNote.classList.remove('hidden');
        });
      if (audioCtx.state === 'suspended') {
        ringtoneAutoplayNote.classList.remove('hidden');
        return;
      }
    }

    ringtoneAutoplayNote.classList.add('hidden');
    const now = audioCtx.currentTime;
    const duration = 1.15;

    const gainNode = audioCtx.createGain();
    gainNode.gain.setValueAtTime(0.0001, now);
    gainNode.gain.exponentialRampToValueAtTime(0.18, now + 0.04);
    gainNode.gain.setValueAtTime(0.18, now + duration - 0.06);
    gainNode.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    gainNode.connect(audioCtx.destination);

    // Classic dual-tone telephone ring (440 Hz + 480 Hz)
    const osc1 = audioCtx.createOscillator();
    const osc2 = audioCtx.createOscillator();
    osc1.type = 'sine';
    osc2.type = 'sine';
    osc1.frequency.setValueAtTime(440, now);
    osc2.frequency.setValueAtTime(480, now);

    osc1.connect(gainNode);
    osc2.connect(gainNode);

    osc1.start(now);
    osc2.start(now);
    osc1.stop(now + duration);
    osc2.stop(now + duration);

    activeOscillators.push(osc1, osc2);
    osc1.onended = () => {
      activeOscillators = activeOscillators.filter((o) => o !== osc1 && o !== osc2);
    };
  }

  function startRingtone() {
    stopRingtone();
    isRingtoneMuted = false;
    btnMuteRingtone.classList.remove('active');
    muteRingtoneLabel.textContent = 'Mute Ring';

    ensureAudioContext().then(() => {
      if (callState !== 'ringing') return;
      playRingBurst();
      ringtoneIntervalId = setInterval(() => {
        if (callState === 'ringing' && !isRingtoneMuted) {
          playRingBurst();
        }
      }, 2800);
    });
  }

  function stopRingtone() {
    if (ringtoneIntervalId) {
      clearInterval(ringtoneIntervalId);
      ringtoneIntervalId = null;
    }
    for (const osc of activeOscillators) {
      try {
        osc.stop();
      } catch {
        // Ignore already stopped oscillators
      }
    }
    activeOscillators = [];
    ringtoneAutoplayNote.classList.add('hidden');
  }

  function startVibration() {
    stopVibration();
    if (!('vibrate' in navigator)) return;
    try {
      navigator.vibrate([500, 250, 500]);
      vibrationIntervalId = setInterval(() => {
        if (callState === 'ringing') {
          navigator.vibrate([500, 250, 500]);
        }
      }, 1900);
    } catch {
      // Ignore vibration failures on unsupported platforms
    }
  }

  function stopVibration() {
    if (vibrationIntervalId) {
      clearInterval(vibrationIntervalId);
      vibrationIntervalId = null;
    }
    if ('vibrate' in navigator) {
      try {
        navigator.vibrate(0);
      } catch {
        // Ignore
      }
    }
  }

  function showIncomingNotification(fromNumber) {
    closeIncomingNotification();
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    if (!document.hidden && document.hasFocus()) return;

    try {
      activeNotification = new Notification('Incoming Call', {
        body: `Call from ${fromNumber}`,
        tag: 'webphone-incoming-call',
        renotify: true,
        requireInteraction: true,
      });

      activeNotification.onclick = () => {
        window.focus();
        closeIncomingNotification();
      };
    } catch {
      // Ignore notification constructor restrictions in certain mobile webviews
    }
  }

  function closeIncomingNotification() {
    if (activeNotification) {
      try {
        activeNotification.close();
      } catch {
        // Ignore
      }
      activeNotification = null;
    }
  }

  // -------------------------------------------------------------------------
  // Permissions Banner Logic
  // -------------------------------------------------------------------------
  async function updatePermissionBanner() {
    if (bannerDismissed) return;

    const isSecure = window.isSecureContext;
    const hasMedia = Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);

    if (!isSecure || !hasMedia) {
      permissionBanner.classList.remove('hidden');
      permissionBanner.classList.add('banner-warning');
      permissionTitle.textContent = 'HTTPS Required for Calling';
      permissionDesc.textContent =
        'Microphone and Notifications are blocked in non-HTTPS contexts. Deploy on Render (HTTPS) or use localhost.';
      btnEnableMic.classList.add('hidden');
      btnEnableNotif.classList.add('hidden');
      return;
    }

    permissionBanner.classList.remove('banner-warning');

    let micGranted = false;
    if (navigator.permissions && navigator.permissions.query) {
      try {
        const micPerm = await navigator.permissions.query({ name: 'microphone' });
        micGranted = micPerm.state === 'granted';
      } catch {
        micGranted = false;
      }
    }

    const notifSupported = 'Notification' in window;
    const notifGranted = !notifSupported || Notification.permission === 'granted';

    btnEnableMic.classList.toggle('hidden', micGranted);
    btnEnableNotif.classList.toggle('hidden', notifGranted);

    if (micGranted && notifGranted) {
      permissionBanner.classList.add('hidden');
    } else {
      permissionBanner.classList.remove('hidden');
    }
  }

  btnEnableMic.addEventListener('click', async () => {
    await ensureAudioContext();
    try {
      const stream = await acquireMicrophone();
      stream.getTracks().forEach((t) => t.stop());
      showToast('Microphone access granted.', 'success');
      updatePermissionBanner();
    } catch (err) {
      showToast(err.message, 'error', 5500);
    }
  });

  btnEnableNotif.addEventListener('click', async () => {
    if (!('Notification' in window)) {
      showToast('Browser notifications are not supported on this device.', 'error');
      return;
    }
    try {
      const result = await Notification.requestPermission();
      if (result === 'granted') {
        showToast('Incoming call notifications enabled.', 'success');
      } else {
        showToast('Notification permission was not granted.', 'error');
      }
      updatePermissionBanner();
    } catch {
      showToast('Unable to request notification permission.', 'error');
    }
  });

  btnDismissBanner.addEventListener('click', () => {
    bannerDismissed = true;
    permissionBanner.classList.add('hidden');
  });

  // -------------------------------------------------------------------------
  // Microphone Helper
  // -------------------------------------------------------------------------
  async function acquireMicrophone() {
    if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error(
        'Microphone access is blocked because this page is not served over HTTPS (or your browser does not support WebRTC audio).'
      );
    }

    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
    } catch (err) {
      if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
        throw new Error('Microphone permission denied. Please allow microphone access in browser settings.');
      }
      if (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError') {
        throw new Error('No microphone was found on this device.');
      }
      if (err.name === 'NotReadableError') {
        throw new Error('Microphone is currently in use by another app.');
      }
      throw new Error(`Could not access microphone: ${err.message || err.name}`);
    }
  }

  // -------------------------------------------------------------------------
  // WebRTC & Call Lifecycle
  // -------------------------------------------------------------------------
  function startCallTimer() {
    stopCallTimer();
    callStartTime = Date.now();
    activeCallTimer.textContent = '00:00';
    callTimerInterval = setInterval(() => {
      const elapsed = Math.floor((Date.now() - callStartTime) / 1000);
      activeCallTimer.textContent = formatDuration(elapsed);
    }, 1000);
  }

  function stopCallTimer() {
    if (callTimerInterval) {
      clearInterval(callTimerInterval);
      callTimerInterval = null;
    }
  }

  function getCallDurationSeconds() {
    if (!callStartTime) return 0;
    return Math.max(0, Math.floor((Date.now() - callStartTime) / 1000));
  }

  function clearRingTimeout() {
    if (ringTimeoutId) {
      clearTimeout(ringTimeoutId);
      ringTimeoutId = null;
    }
  }

  function setActiveCallUiState(statusText, badgeClass, pulsing) {
    activeCallBadge.textContent = statusText;
    activeCallBadge.className = `status-pill ${badgeClass}`;
    activeCallAvatar.classList.toggle('pulse', pulsing);
  }

  function createPeerConnection() {
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });

    if (localStream) {
      for (const track of localStream.getTracks()) {
        pc.addTrack(track, localStream);
      }
    }

    pc.onicecandidate = (event) => {
      if (event.candidate && socket && remotePhone) {
        socket.emit('ice-candidate', {
          to: remotePhone,
          targetSocketId: remoteSocketId,
          candidate: event.candidate,
        });
      }
    };

    pc.ontrack = (event) => {
      const [stream] = event.streams;
      if (stream) {
        remoteAudio.srcObject = stream;
        remoteAudio.volume = Number(volumeSlider.value) / 100;
        remoteAudio.play().catch(() => {
          showToast('Tap the screen to enable remote call audio.', 'info');
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (!peerConnection) return;
      const state = pc.connectionState;
      if (state === 'connected') {
        callState = 'connected';
        clearRingTimeout();
        setActiveCallUiState('Connected', 'status-connected', false);
        if (!callStartTime) {
          startCallTimer();
        }
      } else if (state === 'failed') {
        showToast('Call connection failed due to network restrictions.', 'error');
        endCallLocally(callDirection || 'outgoing');
      } else if (state === 'disconnected') {
        setActiveCallUiState('Reconnecting...', 'status-ringing', true);
      }
    };

    return pc;
  }

  async function flushPendingIceCandidates() {
    if (!peerConnection || !remoteDescSet) return;
    while (pendingIceCandidates.length > 0) {
      const candidate = pendingIceCandidates.shift();
      try {
        await peerConnection.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (err) {
        console.warn('[ICE] Failed adding queued candidate:', err);
      }
    }
  }

  function cleanupCallResources() {
    clearRingTimeout();
    stopCallTimer();
    stopRingtone();
    stopVibration();
    closeIncomingNotification();

    if (peerConnection) {
      peerConnection.onicecandidate = null;
      peerConnection.ontrack = null;
      peerConnection.onconnectionstatechange = null;
      try {
        peerConnection.close();
      } catch {
        // Ignore
      }
      peerConnection = null;
    }

    if (localStream) {
      for (const track of localStream.getTracks()) {
        track.stop();
      }
      localStream = null;
    }

    remoteAudio.srcObject = null;
    pendingIceCandidates = [];
    remoteDescSet = false;
    callStartTime = null;
    isMicMuted = false;
    isRingtoneMuted = false;

    btnMuteMic.classList.remove('active');
    muteMicLabel.textContent = 'Mute Mic';
    btnMuteRingtone.classList.remove('active');
    muteRingtoneLabel.textContent = 'Mute Ring';

    incomingModal.classList.add('hidden');
    activeCallScreen.classList.add('hidden');
    activeCallTimer.textContent = '00:00';

    callState = 'idle';
    callDirection = null;
    remotePhone = '';
    remoteSocketId = null;
  }

  function endCallLocally(historyStatus) {
    const peer = remotePhone;
    const duration = getCallDurationSeconds();
    cleanupCallResources();
    if (peer && historyStatus) {
      saveCallHistoryEntry(peer, historyStatus, duration);
    }
  }

  async function startOutgoingCall() {
    await ensureAudioContext();
    const target = sanitizeDigits(dialInput.value);
    dialInput.value = target;

    if (!PHONE_REGEX.test(target)) {
      showToast('Please enter an 8-digit phone number.', 'error');
      return;
    }
    if (target === myNumber) {
      showToast('You cannot call your own number.', 'error');
      return;
    }
    if (!socket || !socket.connected) {
      showToast('Not connected to signaling server. Please wait.', 'error');
      return;
    }
    if (callState !== 'idle') {
      showToast('A call is already in progress.', 'error');
      return;
    }

    try {
      localStream = await acquireMicrophone();
    } catch (err) {
      showToast(err.message, 'error', 5500);
      return;
    }

    callState = 'calling';
    callDirection = 'outgoing';
    remotePhone = target;
    remoteSocketId = null;
    pendingIceCandidates = [];
    remoteDescSet = false;

    activeCallNumber.textContent = target;
    activeCallTimer.textContent = '00:00';
    setActiveCallUiState('Calling...', 'status-ringing', true);
    activeCallScreen.classList.remove('hidden');

    socket.emit('call-user', { to: target });

    clearRingTimeout();
    ringTimeoutId = setTimeout(() => {
      if (callState === 'calling') {
        socket.emit('hang-up', { to: remotePhone, reason: 'timeout' });
        showToast(`No answer from ${remotePhone}.`, 'info');
        endCallLocally('missed');
      }
    }, RING_TIMEOUT_MS);
  }

  async function acceptIncomingCall() {
    if (callState !== 'ringing') return;
    await ensureAudioContext();

    clearRingTimeout();
    stopRingtone();
    stopVibration();
    closeIncomingNotification();

    try {
      localStream = await acquireMicrophone();
    } catch (err) {
      showToast(err.message, 'error', 5500);
      if (socket && remotePhone) {
        socket.emit('call-declined', {
          to: remotePhone,
          callerSocketId: remoteSocketId,
          reason: 'mic-error',
        });
      }
      endCallLocally('missed');
      return;
    }

    callState = 'connecting';
    incomingModal.classList.add('hidden');
    activeCallNumber.textContent = remotePhone;
    activeCallTimer.textContent = '00:00';
    setActiveCallUiState('Connecting...', 'status-ringing', true);
    activeCallScreen.classList.remove('hidden');

    peerConnection = createPeerConnection();

    socket.emit('call-accepted', {
      to: remotePhone,
      callerSocketId: remoteSocketId,
    });
  }

  function declineIncomingCall() {
    if (callState !== 'ringing') return;
    if (socket && remotePhone) {
      socket.emit('call-declined', {
        to: remotePhone,
        callerSocketId: remoteSocketId,
        reason: 'declined',
      });
    }
    endCallLocally('declined');
  }

  function hangUpActiveCall() {
    if (callState === 'idle') return;
    const target = remotePhone;
    const targetSid = remoteSocketId;
    const status = callState === 'connected' ? callDirection || 'outgoing' : 'outgoing';

    if (socket && target) {
      socket.emit('hang-up', {
        to: target,
        targetSocketId: targetSid,
        reason: 'ended',
      });
    }
    endCallLocally(status);
  }

  // -------------------------------------------------------------------------
  // Socket.io Connection & Signaling Handlers
  // -------------------------------------------------------------------------
  function setConnectionStatus(online, label) {
    connectionBadge.textContent = label || (online ? 'Online' : 'Offline');
    connectionBadge.className = `status-pill ${online ? 'status-online' : 'status-offline'}`;
  }

  function connectSocket() {
    disconnectSocket();
    setConnectionStatus(false, 'Connecting');

    socket = io({
      auth: { token },
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1500,
    });

    socket.on('connect', () => {
      setConnectionStatus(true, 'Online');
    });

    socket.on('disconnect', () => {
      setConnectionStatus(false, 'Offline');
    });

    socket.on('connect_error', (err) => {
      setConnectionStatus(false, 'Offline');
      if (err && /token|auth|account/i.test(err.message)) {
        showToast('Session expired. Please log in again.', 'error');
        logout();
      }
    });

    socket.on('user-offline', ({ to, message }) => {
      showToast(message || `Number ${to} is offline.`, 'error');
      if (callState === 'calling' && remotePhone === to) {
        endCallLocally('offline');
      }
    });

    socket.on('incoming-call', ({ from, callerSocketId }) => {
      if (callState !== 'idle') {
        socket.emit('call-declined', {
          to: from,
          callerSocketId,
          reason: 'busy',
        });
        saveCallHistoryEntry(from, 'missed', 0);
        return;
      }

      callState = 'ringing';
      callDirection = 'incoming';
      remotePhone = from;
      remoteSocketId = callerSocketId || null;
      pendingIceCandidates = [];
      remoteDescSet = false;

      incomingTitle.textContent = from;
      incomingModal.classList.remove('hidden');

      startRingtone();
      startVibration();
      showIncomingNotification(from);

      clearRingTimeout();
      ringTimeoutId = setTimeout(() => {
        if (callState === 'ringing') {
          showToast(`Missed call from ${remotePhone}.`, 'info');
          endCallLocally('missed');
        }
      }, RING_TIMEOUT_MS);
    });

    socket.on('call-accepted', async ({ from, calleeSocketId }) => {
      if (callState !== 'calling' || remotePhone !== from) return;

      clearRingTimeout();
      callState = 'connecting';
      remoteSocketId = calleeSocketId || null;
      setActiveCallUiState('Connecting...', 'status-ringing', true);

      try {
        peerConnection = createPeerConnection();
        const offer = await peerConnection.createOffer();
        await peerConnection.setLocalDescription(offer);

        socket.emit('webrtc-offer', {
          to: remotePhone,
          targetSocketId: remoteSocketId,
          offer: peerConnection.localDescription,
        });
      } catch (err) {
        console.error('[WEBRTC OFFER ERROR]', err);
        showToast('Failed to start voice connection.', 'error');
        hangUpActiveCall();
      }
    });

    socket.on('call-declined', ({ from, reason }) => {
      if (remotePhone !== from) return;
      let msg = `Call declined by ${from}.`;
      if (reason === 'busy') msg = `${from} is busy on another call.`;
      if (reason === 'mic-error') msg = `${from} could not access their microphone.`;
      showToast(msg, 'error');
      endCallLocally('declined');
    });

    socket.on('webrtc-offer', async ({ from, fromSocketId, offer }) => {
      if (remotePhone !== from || !offer) return;
      if (fromSocketId) remoteSocketId = fromSocketId;

      try {
        if (!peerConnection) {
          peerConnection = createPeerConnection();
        }
        await peerConnection.setRemoteDescription(new RTCSessionDescription(offer));
        remoteDescSet = true;
        await flushPendingIceCandidates();

        const answer = await peerConnection.createAnswer();
        await peerConnection.setLocalDescription(answer);

        socket.emit('webrtc-answer', {
          to: remotePhone,
          targetSocketId: remoteSocketId,
          answer: peerConnection.localDescription,
        });
      } catch (err) {
        console.error('[WEBRTC ANSWER ERROR]', err);
        showToast('Failed to negotiate call audio.', 'error');
        hangUpActiveCall();
      }
    });

    socket.on('webrtc-answer', async ({ from, fromSocketId, answer }) => {
      if (remotePhone !== from || !answer || !peerConnection) return;
      if (fromSocketId) remoteSocketId = fromSocketId;

      try {
        await peerConnection.setRemoteDescription(new RTCSessionDescription(answer));
        remoteDescSet = true;
        await flushPendingIceCandidates();
      } catch (err) {
        console.error('[SET REMOTE ANSWER ERROR]', err);
        showToast('Failed to complete voice connection.', 'error');
        hangUpActiveCall();
      }
    });

    socket.on('ice-candidate', async ({ from, candidate }) => {
      if (remotePhone !== from || !candidate) return;
      if (peerConnection && remoteDescSet) {
        try {
          await peerConnection.addIceCandidate(new RTCIceCandidate(candidate));
        } catch (err) {
          console.warn('[ICE ADD ERROR]', err);
        }
      } else {
        pendingIceCandidates.push(candidate);
      }
    });

    socket.on('hang-up', ({ from, reason }) => {
      if (callState === 'idle') return;
      if (from && remotePhone && from !== remotePhone) return;

      if (reason === 'answered-elsewhere' || reason === 'declined-elsewhere') {
        cleanupCallResources();
        return;
      }

      if (callState === 'ringing') {
        showToast(`Missed call from ${remotePhone}.`, 'info');
        endCallLocally('missed');
        return;
      }

      if (reason === 'disconnected') {
        showToast(`${remotePhone} disconnected.`, 'info');
      } else {
        showToast('Call ended.', 'info');
      }

      endCallLocally(callDirection || 'incoming');
    });
  }

  function disconnectSocket() {
    if (socket) {
      socket.removeAllListeners();
      socket.disconnect();
      socket = null;
    }
  }

  // -------------------------------------------------------------------------
  // Authentication & View Switching
  // -------------------------------------------------------------------------
  function setAuthMode(mode) {
    authMode = mode;
    const isLogin = mode === 'login';
    tabLogin.classList.toggle('active', isLogin);
    tabLogin.setAttribute('aria-selected', String(isLogin));
    tabSignup.classList.toggle('active', !isLogin);
    tabSignup.setAttribute('aria-selected', String(!isLogin));
    authSubmitBtn.textContent = isLogin ? 'Log In' : 'Create 8-Digit Account';
    passwordInput.setAttribute('autocomplete', isLogin ? 'current-password' : 'new-password');
    authError.classList.add('hidden');
  }

  function showAuthView() {
    cleanupCallResources();
    disconnectSocket();
    dialerView.classList.add('hidden');
    authView.classList.remove('hidden');
  }

  function showDialerView(phoneNumber) {
    myNumber = phoneNumber;
    myNumberDisplay.textContent = phoneNumber;
    authView.classList.add('hidden');
    dialerView.classList.remove('hidden');
    renderCallHistory();
    connectSocket();
    updatePermissionBanner();
  }

  function logout() {
    localStorage.removeItem(TOKEN_KEY);
    token = '';
    myNumber = '';
    dialInput.value = '';
    showAuthView();
  }

  async function verifyStoredSession() {
    if (!token) {
      showAuthView();
      return;
    }
    try {
      const res = await fetch('/api/me', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        logout();
        return;
      }
      const data = await res.json();
      showDialerView(data.phoneNumber);
    } catch {
      showToast('Unable to reach server. Retrying...', 'error');
      showAuthView();
    }
  }

  tabLogin.addEventListener('click', () => setAuthMode('login'));
  tabSignup.addEventListener('click', () => setAuthMode('signup'));

  phoneInput.addEventListener('input', () => {
    phoneInput.value = sanitizeDigits(phoneInput.value);
  });

  authForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    authError.classList.add('hidden');

    const phoneNumber = sanitizeDigits(phoneInput.value);
    const password = passwordInput.value;

    if (!PHONE_REGEX.test(phoneNumber)) {
      authError.textContent = 'Phone number must be exactly 8 digits.';
      authError.classList.remove('hidden');
      return;
    }
    if (password.length < 6) {
      authError.textContent = 'Password must be at least 6 characters.';
      authError.classList.remove('hidden');
      return;
    }

    authSubmitBtn.disabled = true;
    try {
      const endpoint = authMode === 'signup' ? '/api/signup' : '/api/login';
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phoneNumber, password }),
      });
      const data = await res.json();
      if (!res.ok) {
        authError.textContent = data.error || 'Authentication failed.';
        authError.classList.remove('hidden');
        return;
      }

      token = data.token;
      localStorage.setItem(TOKEN_KEY, token);
      passwordInput.value = '';
      showDialerView(data.phoneNumber);
      showToast(
        authMode === 'signup' ? 'Account created! You are online.' : 'Logged in successfully.',
        'success'
      );
    } catch {
      authError.textContent = 'Network error. Please check your connection.';
      authError.classList.remove('hidden');
    } finally {
      authSubmitBtn.disabled = false;
    }
  });

  // -------------------------------------------------------------------------
  // Dialer & Call Control Event Bindings
  // -------------------------------------------------------------------------
  btnLogout.addEventListener('click', logout);

  dialInput.addEventListener('input', () => {
    dialInput.value = sanitizeDigits(dialInput.value);
  });

  dialInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      startOutgoingCall();
    }
  });

  keypadBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      if (dialInput.value.length < 8) {
        dialInput.value += btn.dataset.digit;
      }
    });
  });

  btnClearDial.addEventListener('click', () => {
    dialInput.value = '';
  });

  btnBackspace.addEventListener('click', () => {
    dialInput.value = dialInput.value.slice(0, -1);
  });

  btnCall.addEventListener('click', startOutgoingCall);

  btnClearHistory.addEventListener('click', () => {
    if (!myNumber) return;
    localStorage.removeItem(getHistoryKey());
    renderCallHistory();
    showToast('Call history cleared.', 'info');
  });

  btnAcceptCall.addEventListener('click', acceptIncomingCall);
  btnDeclineCall.addEventListener('click', declineIncomingCall);
  btnHangUp.addEventListener('click', hangUpActiveCall);

  btnMuteRingtone.addEventListener('click', () => {
    isRingtoneMuted = !isRingtoneMuted;
    btnMuteRingtone.classList.toggle('active', isRingtoneMuted);
    muteRingtoneLabel.textContent = isRingtoneMuted ? 'Unmute Ring' : 'Mute Ring';
    if (isRingtoneMuted) {
      stopRingtone();
      stopVibration();
    } else if (callState === 'ringing') {
      startRingtone();
      startVibration();
    }
  });

  btnMuteMic.addEventListener('click', () => {
    if (!localStream) return;
    isMicMuted = !isMicMuted;
    for (const track of localStream.getAudioTracks()) {
      track.enabled = !isMicMuted;
    }
    btnMuteMic.classList.toggle('active', isMicMuted);
    muteMicLabel.textContent = isMicMuted ? 'Unmute Mic' : 'Mute Mic';
  });

  volumeSlider.addEventListener('input', () => {
    const val = Number(volumeSlider.value);
    volumeValue.textContent = `${val}%`;
    remoteAudio.volume = val / 100;
  });

  // -------------------------------------------------------------------------
  // Initialize App
  // -------------------------------------------------------------------------
  updatePermissionBanner();
  verifyStoredSession();
})();
