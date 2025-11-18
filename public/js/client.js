// public/js/client.js
(() => {
  const socket = io();

  // parse url params
  const params = new URLSearchParams(location.search);
  const room = params.get('room');
  const name = params.get('name') || 'Player';
  const maxPlayers = parseInt(params.get('maxPlayers')) || 8;
  const password = params.get('password') || null;
  const selectedRoles = params.get('selectedRoles') ? JSON.parse(decodeURIComponent(params.get('selectedRoles'))) : null;
  const nightDuration = parseInt(params.get('night')) || 60;
  const dayDuration = parseInt(params.get('day')) || 120;
  const voteDuration = parseInt(params.get('vote')) || 40;

  // UI elements
  const roomLabel = document.getElementById('roomLabel');
  const phaseLabel = document.getElementById('phaseLabel');
  const timerLabel = document.getElementById('timerLabel');
  const playersList = document.getElementById('players');
  const startBtn = document.getElementById('startBtn');
  const roleDisplay = document.getElementById('roleDisplay');
  const remainingDisplay = document.getElementById('remainingDisplay');
  const actionBox = document.getElementById('actionBox');
  const chatWindow = document.getElementById('chatWindow');
  const chatInput = document.getElementById('chatInput');
  const sendChat = document.getElementById('sendChat');
  const themeSel = document.getElementById('themeSel');

  let me = { id: null, name, roleId: null, alive: true, isHost:false, remainingUses:0 };
  let currentPhase = 'lobby';
  let phaseTimer = null;
  let votes = {};
  let currentChannel = 'day';

  // if selectedRoles present -> create room
  if (room && name) {
    if (selectedRoles) {
      socket.emit('createRoom', { roomId: room, name, maxPlayers, password, selectedRoles, nightDuration, dayDuration, voteDuration });
    } else {
      socket.emit('joinRoom', { roomId: room, name, password });
    }
  } else {
    alert('Missing room or name. Go to / to create/join.');
  }

  socket.on('joined', ({ roomId, you, config }) => {
    me.id = socket.id; me.name = you.name; me.socketId = socket.id;
    roomLabel.innerText = roomId;
    appendSystem('Joined room ' + roomId);
  });

  socket.on('playersUpdate', players => {
    renderPlayers(players);
  });

  socket.on('roomCreated', d => appendSystem('Room created: ' + d.roomId));
  socket.on('roomInfo', info => { if (info.hostId === socket.id) { me.isHost = true; appendSystem('You are host'); } });

  socket.on('gameStarted', data => {
    currentPhase = 'night'; phaseLabel.innerText = 'night';
    startTimer(data.nightDuration);
    appendSystem('Night started');
  });

  socket.on('phase', d => {
    if (d.phase) {
      currentPhase = d.phase; phaseLabel.innerText = d.phase;
      startTimer(d.duration || 0);
      appendSystem('Phase: ' + d.phase);
      actionBox.innerHTML = '';
    }
  });

  socket.on('yourRole', ({ roleId, roleDef, remainingUses }) => {
    me.roleId = roleId; me.remainingUses = remainingUses === Infinity ? '∞' : remainingUses;
    roleDisplay.innerText = `Role: ${roleDef ? roleDef.name : roleId}`;
    remainingDisplay.innerText = `Remaining: ${me.remainingUses}`;
    // if night and have ability -> render action button
    renderActionBox(roleDef);
  });

  socket.on('remainingUses', rem => { me.remainingUses = rem === Infinity ? '∞' : rem; remainingDisplay.innerText = `Remaining: ${me.remainingUses}`; });

  socket.on('nightActionsCount', c => appendSystem(`Night actions ${c.acted}/${c.total}`));

  socket.on('seerResult', r => alert(`Seer: ${r.name} is ${r.roleId}`));
  socket.on('nightResult', r => { if (r.killed) appendSystem(`${r.killed.name} was killed last night`); else appendSystem('No one was killed'); });

  socket.on('phase', d => {}); // handled

  socket.on('votesUpdate', v => {
    votes = v || {};
    document.querySelectorAll('.voteBadge').forEach(el => el.innerText = '0');
    Object.entries(votes).forEach(([id,c]) => {
      const el = document.getElementById('vote-'+id);
      if (el) el.innerText = c;
    });
  });

  socket.on('voteResult', d => {
    if (d.killed) appendSystem(`${d.killed.name} was executed by vote`);
    else appendSystem(`No one executed (${d.reason || 'none'})`);
  });

  socket.on('gameEnded', d => appendSystem('Game ended: ' + d.winner));

  socket.on('chatMessage', msg => {
    // channel filter: show current channel
    if (msg.channel === currentChannel) appendChat(msg.sender, msg.text);
  });

  socket.on('playersUpdate', players => renderPlayers(players));

  socket.on('hostChanged', info => appendSystem('Host changed to: ' + info.hostName));

  // UI actions
  startBtn.onclick = () => {
    if (!me.isHost) return alert('Only host can start');
    socket.emit('startGame', { roomId: room });
  };

  sendChat.onclick = () => {
    const text = chatInput.value.trim(); if (!text) return;
    socket.emit('sendChat', { roomId: room, channel: currentChannel, text });
    chatInput.value = '';
  };

  document.querySelectorAll('.chatTab').forEach(btn => {
    btn.onclick = () => { currentChannel = btn.dataset.channel; chatWindow.innerHTML = ''; appendSystem('Switched to ' + currentChannel + ' chat'); };
  });

  themeSel.onchange = ()=> document.body.className = themeSel.value;

  function renderPlayers(players) {
    playersList.innerHTML = '';
    players.forEach(p => {
      const li = document.createElement('li'); li.className = 'playerCard'; li.dataset.id = p.id;
      li.innerHTML = `<div class="avatar">${p.name[0] ? p.name[0].toUpperCase() : '?'}</div>
        <div class="pname">${p.name}</div>
        <div class="voteBadge" id="vote-${p.id}">0</div>
        <div class="status">${p.alive ? 'Alive' : 'Dead'}</div>`;
      li.onclick = () => {
        if (!p.alive) return;
        if (currentPhase === 'night') {
          // night action quick mapping for common roles
          if (me.roleId === 'werewolf') {
            socket.emit('useNightAction', { roomId: room, action: 'kill', targetId: p.id });
            appendSystem('Sent kill for ' + p.name);
          } else if (me.roleId === 'seer') {
            socket.emit('useNightAction', { roomId: room, action: 'reveal', targetId: p.id });
            appendSystem('Seer checked ' + p.name);
          } else if (me.roleId === 'guard') {
            socket.emit('useNightAction', { roomId: room, action: 'protect', targetId: p.id });
            appendSystem('Guard protects ' + p.name);
          } else {
            appendSystem('No night action or not your turn');
          }
        } else if (currentPhase === 'voting') {
          socket.emit('vote', { roomId: room, targetId: p.id });
          appendSystem('Voted for ' + p.name);
        }
      };
      playersList.appendChild(li);
    });
  }

  function renderActionBox(roleDef) {
    if (!roleDef) return;
    if (roleDef.phase === 'night') {
      actionBox.innerHTML = `<div>Night ability: ${roleDef.actionName || roleDef.nightAction}</div>`;
      const btn = document.createElement('button'); btn.innerText = roleDef.actionName || 'Use';
      btn.onclick = () => {
        appendSystem('Use ability via clicking a target card');
      };
      actionBox.appendChild(btn);
    } else {
      actionBox.innerHTML = `<div>No night ability</div>`;
    }
  }

  function appendChat(sender, text) {
    const e = document.createElement('div'); e.className='chatMsg'; e.innerHTML = `<b>${sender}:</b> ${text}`; chatWindow.appendChild(e); chatWindow.scrollTop = chatWindow.scrollHeight;
  }
  function appendSystem(text) {
    const e = document.createElement('div'); e.className='chatSystem'; e.innerText = text; chatWindow.appendChild(e); chatWindow.scrollTop = chatWindow.scrollHeight;
  }

  // timer
  let timerI = null;
  function startTimer(seconds) {
    clearInterval(timerI);
    if (!seconds || seconds <= 0) { timerLabel.innerText=''; return; }
    let s = seconds; timerLabel.innerText = ` (${formatTime(s)})`;
    timerI = setInterval(()=> { s--; timerLabel.innerText = ` (${formatTime(s)})`; if (s<=0) clearInterval(timerI); }, 1000);
  }
  function formatTime(s) { const mm = Math.floor(s/60); const ss = s%60; return `${mm}:${ss.toString().padStart(2,'0')}`; }

})();
