/* global window, document */
(function () {
  const api = window.watchparty;

  const els = {
    connPill: document.getElementById('connPill'),
    connText: document.getElementById('connText'),
    errorBanner: document.getElementById('errorBanner'),
    errorText: document.getElementById('errorText'),
    clearErrorBtn: document.getElementById('clearErrorBtn'),
    busyBanner: document.getElementById('busyBanner'),
    busyText: document.getElementById('busyText'),
    homeView: document.getElementById('homeView'),
    roomView: document.getElementById('roomView'),
    nameInput: document.getElementById('nameInput'),
    passkeyInput: document.getElementById('passkeyInput'),
    serverUrlInput: document.getElementById('serverUrlInput'),
    vlcPathText: document.getElementById('vlcPathText'),
    createRoomBtn: document.getElementById('createRoomBtn'),
    joinRoomBtn: document.getElementById('joinRoomBtn'),
    pickVlcBtn: document.getElementById('pickVlcBtn'),
    roomPasskey: document.getElementById('roomPasskey'),
    copyPasskeyBtn: document.getElementById('copyPasskeyBtn'),
    leaveRoomBtn: document.getElementById('leaveRoomBtn'),
    logsList: document.getElementById('logsList'),
    clearLogsBtn: document.getElementById('clearLogsBtn'),
    fileMatchBadge: document.getElementById('fileMatchBadge'),
    selectedFileName: document.getElementById('selectedFileName'),
    fileMatchMessage: document.getElementById('fileMatchMessage'),
    pickVideoBtn: document.getElementById('pickVideoBtn'),
    openVlcBtn: document.getElementById('openVlcBtn'),
    overrideMatchBtn: document.getElementById('overrideMatchBtn'),
    promoteRefBtn: document.getElementById('promoteRefBtn'),
    fileSwapWarning: document.getElementById('fileSwapWarning'),
    miniTimeText: document.getElementById('miniTimeText'),
    miniSeekSlider: document.getElementById('miniSeekSlider'),
    miniBackBtn: document.getElementById('miniBackBtn'),
    miniPlayPauseBtn: document.getElementById('miniPlayPauseBtn'),
    miniFwdBtn: document.getElementById('miniFwdBtn'),
    miniBarHint: document.getElementById('miniBarHint'),
    controlModeLabel: document.getElementById('controlModeLabel'),
    controlModeToggleBtn: document.getElementById('controlModeToggleBtn'),
    memberList: document.getElementById('memberList'),
    footerInfo: document.getElementById('footerInfo'),
  };

  let currentState = null;
  let inputsInitialized = false;
  let copyTimer = null;
  let isDraggingSlider = false;
  let sliderDragValue = 0;

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
    if (bytes < 1024) return bytes + ' B';
    const units = ['KB', 'MB', 'GB', 'TB'];
    let val = bytes / 1024;
    let i = 0;
    while (val >= 1024 && i < units.length - 1) {
      val /= 1024;
      i += 1;
    }
    return val.toFixed(val >= 100 ? 0 : val >= 10 ? 1 : 2) + ' ' + units[i];
  }

  function formatDuration(sec) {
    if (sec === null || !Number.isFinite(sec) || sec <= 0) return '';
    const total = Math.floor(sec);
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const mm = String(mins).padStart(hrs > 0 ? 2 : 1, '0');
    const ss = String(s).padStart(2, '0');
    return hrs > 0 ? hrs + ':' + mm + ':' + ss : mm + ':' + ss;
  }

  function setBadge(el, text, kind) {
    el.textContent = text;
    el.className = 'badge';
    if (kind === 'green') el.classList.add('badge-green');
    else if (kind === 'red') el.classList.add('badge-red');
    else if (kind === 'amber') el.classList.add('badge-amber');
  }

  function formatClockTime(ts) {
    const d = new Date(ts);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return hh + ':' + mm + ':' + ss;
  }

  function renderLogs(items) {
    els.logsList.textContent = '';
    if (!items || items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted';
      empty.textContent = 'No events yet.';
      els.logsList.appendChild(empty);
      return;
    }
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'log-row';
      if (item.kind === 'member_disconnected' || item.kind === 'warning') {
        row.classList.add('log-warn');
      }
      const time = document.createElement('span');
      time.className = 'log-time';
      time.textContent = formatClockTime(item.ts);
      const msg = document.createElement('span');
      msg.className = 'log-msg';
      msg.textContent = item.message;
      row.appendChild(time);
      row.appendChild(msg);
      els.logsList.appendChild(row);
    }
  }

  function renderMembers(state) {
    els.memberList.textContent = '';
    const room = state.room;
    if (!room) return;

    for (const member of room.members) {
      const li = document.createElement('li');
      li.className = 'member-item';

      const left = document.createElement('div');
      left.className = 'member-left';

      const nameEl = document.createElement('span');
      nameEl.className = 'member-name';
      nameEl.textContent = member.id === state.memberId ? member.name + ' (You)' : member.name;
      left.appendChild(nameEl);

      if (member.isAuthor) {
        const ownerTag = document.createElement('span');
        ownerTag.className = 'badge-owner';
        ownerTag.textContent = 'Owner';
        left.appendChild(ownerTag);
      }

      const right = document.createElement('div');
      right.className = 'member-right';

      const statusBadge = document.createElement('span');
      if (!member.connected) {
        setBadge(statusBadge, 'Offline', 'red');
      } else if (member.fileMatch === 'mismatch') {
        setBadge(statusBadge, 'No Match', 'red');
      } else if (member.fileMatch === 'duration_match' && !member.overrideDurationMatch) {
        setBadge(statusBadge, 'Same Length', 'amber');
      } else if (member.fileMatch === 'checking') {
        setBadge(statusBadge, 'Checking', 'amber');
      } else if (member.syncStatus === 'synced') {
        setBadge(statusBadge, 'Synced', 'green');
      } else if (member.syncStatus === 'unsynced') {
        setBadge(statusBadge, 'Unsynced', 'red');
      } else {
        setBadge(statusBadge, 'Waiting', '');
      }
      if (member.syncReason) {
        statusBadge.title = member.syncReason;
      }
      right.appendChild(statusBadge);

      // Show one-click Sync button right beside the current user's Red Unsynced badge
      if (
        member.id === state.memberId &&
        member.syncStatus === 'unsynced' &&
        member.fileMatch !== 'mismatch' &&
        member.connected &&
        state.vlcRunning &&
        !state.vlcFileSwapped
      ) {
        const syncBtn = document.createElement('button');
        syncBtn.type = 'button';
        syncBtn.className = 'btn btn-sync';
        syncBtn.textContent = 'Sync';
        syncBtn.title = 'Jump VLC back to the room owner';
        syncBtn.addEventListener('click', () => {
          void api.syncNow();
        });
        right.appendChild(syncBtn);
      }

      // Allow current owner to transfer room ownership to any other connected member
      const amAuthor = room.authorId === state.memberId;
      if (amAuthor && member.id !== state.memberId && member.connected) {
        const makeOwnerBtn = document.createElement('button');
        makeOwnerBtn.type = 'button';
        makeOwnerBtn.className = 'btn btn-ghost btn-xs';
        makeOwnerBtn.textContent = 'Make Owner';
        makeOwnerBtn.title = 'Transfer room ownership and reverify all videos';
        makeOwnerBtn.addEventListener('click', () => {
          void api.transferOwnership(member.id);
        });
        right.appendChild(makeOwnerBtn);
      }

      li.appendChild(left);
      li.appendChild(right);
      els.memberList.appendChild(li);
    }
  }

  function render(state) {
    currentState = state;

    if (!inputsInitialized) {
      els.nameInput.value = state.displayName || '';
      els.serverUrlInput.value = state.serverUrl || 'wss://watchparty-server-bi7q.onrender.com';
      inputsInitialized = true;
    }

    // Connection pill
    els.connPill.dataset.state = state.connectionState;
    if (state.connectionState === 'connected') {
      els.connText.textContent = state.rttMs !== null ? 'Online • ' + state.rttMs + 'ms' : 'Online';
    } else if (state.connectionState === 'reconnecting') {
      els.connText.textContent = 'Reconnecting';
    } else if (state.connectionState === 'connecting') {
      els.connText.textContent = 'Connecting';
    } else {
      els.connText.textContent = 'Offline';
    }

    // Error & busy banners
    if (state.lastError) {
      els.errorText.textContent = state.lastError;
      els.errorBanner.classList.remove('hidden');
    } else {
      els.errorBanner.classList.add('hidden');
    }

    if (state.busyMessage) {
      els.busyText.textContent = state.busyMessage;
      els.busyBanner.classList.remove('hidden');
    } else {
      els.busyBanner.classList.add('hidden');
    }

    // VLC path
    els.vlcPathText.textContent = state.vlcPath ? state.vlcPath : 'Not found — click Locate';
    els.vlcPathText.title = state.vlcPath || '';

    // Switch Home vs Room view
    if (!state.room) {
      els.homeView.classList.remove('hidden');
      els.roomView.classList.add('hidden');
      if (state.fakeLatencyMs > 0) {
        els.footerInfo.textContent = 'Simulated delay: ' + state.fakeLatencyMs + 'ms';
        els.footerInfo.classList.remove('hidden');
      } else {
        els.footerInfo.classList.add('hidden');
      }
      return;
    }

    els.homeView.classList.add('hidden');
    els.roomView.classList.remove('hidden');

    els.roomPasskey.textContent = state.room.passkey;
    renderLogs(state.notifications);

    // File matching section
    const fm = state.fileMatch;
    if (state.localFile) {
      const dur = formatDuration(state.localFile.durationSec);
      const sizeStr = formatBytes(state.localFile.fileSize);
      els.selectedFileName.textContent =
        state.localFile.displayName + ' (' + sizeStr + (dur ? ' • ' + dur : '') + ')';
      els.selectedFileName.title = state.localFilePath || state.localFile.displayName;
    } else {
      els.selectedFileName.textContent = 'No file selected';
      els.selectedFileName.title = '';
    }

    els.fileMatchMessage.textContent = fm.message;

    if (fm.status === 'exact_match') {
      setBadge(els.fileMatchBadge, 'Matched', 'green');
    } else if (fm.status === 'duration_match') {
      setBadge(els.fileMatchBadge, fm.canSync ? 'Allowed' : 'Same Length', 'amber');
    } else if (fm.status === 'mismatch') {
      setBadge(els.fileMatchBadge, 'No Match', 'red');
    } else if (fm.status === 'checking') {
      setBadge(els.fileMatchBadge, 'Checking', 'amber');
    } else {
      setBadge(els.fileMatchBadge, 'Waiting', '');
    }

    if (fm.needsOverride) {
      els.overrideMatchBtn.classList.remove('hidden');
    } else {
      els.overrideMatchBtn.classList.add('hidden');
    }

    if (state.canPromoteLocalAsRef) {
      els.promoteRefBtn.classList.remove('hidden');
    } else {
      els.promoteRefBtn.classList.add('hidden');
    }

    if (state.vlcFileSwapped) {
      els.fileSwapWarning.classList.remove('hidden');
    } else {
      els.fileSwapWarning.classList.add('hidden');
    }

    // Mini control bar
    const durSec = state.liveDurationSec > 0 ? state.liveDurationSec : 0;
    const displayTime = isDraggingSlider ? sliderDragValue : state.liveMediaTimeSec;
    els.miniTimeText.textContent =
      (formatDuration(displayTime) || '0:00') + ' / ' + (durSec > 0 ? formatDuration(durSec) : '--:--');
    els.miniSeekSlider.max = String(durSec > 0 ? durSec : 100);
    if (!isDraggingSlider) {
      els.miniSeekSlider.value = String(Math.min(durSec > 0 ? durSec : 100, Math.max(0, displayTime)));
    }
    const ctrlEnabled = Boolean(state.canControlPlayback);
    els.miniSeekSlider.disabled = !ctrlEnabled || durSec <= 0;
    els.miniBackBtn.disabled = !ctrlEnabled;
    els.miniPlayPauseBtn.disabled = !ctrlEnabled;
    els.miniFwdBtn.disabled = !ctrlEnabled;
    els.miniPlayPauseBtn.textContent = state.liveIsPlaying ? 'Pause' : 'Play';

    if (ctrlEnabled || !state.vlcRunning) {
      els.miniBarHint.classList.add('hidden');
    } else if (state.vlcFileSwapped || fm.status === 'mismatch') {
      els.miniBarHint.textContent = 'No Match — open the room video in VLC';
      els.miniBarHint.classList.remove('hidden');
    } else if (state.room.controlMode === 'author' && state.room.authorId !== state.memberId) {
      els.miniBarHint.textContent = 'Owner controls playback';
      els.miniBarHint.classList.remove('hidden');
    } else {
      els.miniBarHint.classList.add('hidden');
    }

    els.openVlcBtn.disabled = !state.localFile;
    els.openVlcBtn.textContent = state.vlcRunning ? 'Reopen VLC' : 'Open in VLC';

    // Control mode toggle (Owner only)
    const isAuthor = state.room.authorId === state.memberId;
    els.controlModeLabel.textContent =
      state.room.controlMode === 'everyone' ? 'Everyone' : 'Owner only';
    if (isAuthor) {
      els.controlModeToggleBtn.classList.remove('hidden');
      els.controlModeToggleBtn.textContent =
        state.room.controlMode === 'everyone' ? 'Owner only' : 'Allow all';
    } else {
      els.controlModeToggleBtn.classList.add('hidden');
    }

    renderMembers(state);

    if (state.fakeLatencyMs > 0) {
      els.footerInfo.textContent = 'Simulated delay: ' + state.fakeLatencyMs + 'ms';
      els.footerInfo.classList.remove('hidden');
    } else {
      els.footerInfo.classList.add('hidden');
    }
  }

  function showLocalError(msg) {
    els.errorText.textContent = msg;
    els.errorBanner.classList.remove('hidden');
  }

  // Event bindings
  els.clearErrorBtn.addEventListener('click', () => {
    void api.clearError();
  });

  els.createRoomBtn.addEventListener('click', async () => {
    const name = els.nameInput.value.trim();
    const serverUrl = els.serverUrlInput.value.trim();
    if (!name) return showLocalError('Please enter your display name.');
    const res = await api.createRoom({ name, serverUrl });
    if (res && !res.ok && res.error) showLocalError(res.error);
  });

  els.joinRoomBtn.addEventListener('click', async () => {
    const name = els.nameInput.value.trim();
    const passkey = els.passkeyInput.value.trim();
    const serverUrl = els.serverUrlInput.value.trim();
    if (!name) return showLocalError('Please enter your display name.');
    if (!passkey) return showLocalError('Please enter the room passkey.');
    const res = await api.joinRoom({ name, passkey, serverUrl });
    if (res && !res.ok && res.error) showLocalError(res.error);
  });

  els.passkeyInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') els.joinRoomBtn.click();
  });

  els.pickVlcBtn.addEventListener('click', () => {
    void api.pickVlc();
  });

  els.leaveRoomBtn.addEventListener('click', () => {
    void api.leaveRoom();
  });

  els.copyPasskeyBtn.addEventListener('click', async () => {
    if (!currentState?.room?.passkey) return;
    await api.copyText(currentState.room.passkey);
    els.copyPasskeyBtn.textContent = 'Copied';
    if (copyTimer) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      els.copyPasskeyBtn.textContent = 'Copy';
    }, 1400);
  });

  els.pickVideoBtn.addEventListener('click', () => {
    void api.pickVideo();
  });

  els.openVlcBtn.addEventListener('click', () => {
    void api.openVlc();
  });

  els.overrideMatchBtn.addEventListener('click', () => {
    void api.acceptDurationMatch();
  });

  els.promoteRefBtn.addEventListener('click', () => {
    void api.promoteLocalFile();
  });

  els.miniPlayPauseBtn.addEventListener('click', () => {
    if (!currentState?.canControlPlayback) return;
    const action = currentState.liveIsPlaying ? 'pause' : 'play';
    void api.controlPlayback({ action });
  });

  els.miniBackBtn.addEventListener('click', () => {
    if (!currentState?.canControlPlayback) return;
    void api.controlPlayback({ action: 'seek_relative', value: -10 });
  });

  els.miniFwdBtn.addEventListener('click', () => {
    if (!currentState?.canControlPlayback) return;
    void api.controlPlayback({ action: 'seek_relative', value: 10 });
  });

  els.miniSeekSlider.addEventListener('input', () => {
    isDraggingSlider = true;
    sliderDragValue = Number(els.miniSeekSlider.value) || 0;
    const durSec = currentState?.liveDurationSec ?? 0;
    els.miniTimeText.textContent =
      (formatDuration(sliderDragValue) || '0:00') + ' / ' + (durSec > 0 ? formatDuration(durSec) : '--:--');
  });

  els.miniSeekSlider.addEventListener('change', () => {
    const target = Number(els.miniSeekSlider.value) || 0;
    isDraggingSlider = false;
    if (!currentState?.canControlPlayback) return;
    void api.controlPlayback({ action: 'seek', value: target });
  });

  els.controlModeToggleBtn.addEventListener('click', () => {
    if (!currentState?.room) return;
    const next = currentState.room.controlMode === 'everyone' ? 'author' : 'everyone';
    void api.setControlMode(next);
  });

  els.clearLogsBtn.addEventListener('click', () => {
    void api.clearLogs();
  });

  api.onStateUpdated((snapshot) => render(snapshot));
  void api.getState().then((snapshot) => render(snapshot));
})();
