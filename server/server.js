// server/server.js
import express from "express";
import http from "http";
import { Server } from "socket.io";
import fs from "fs";
import path from "path";

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

app.use(express.static(path.join(process.cwd(), "public")));
const ROLES = JSON.parse(fs.readFileSync(path.join(process.cwd(), "server", "roles.json"), "utf8"));

// In-memory rooms
const rooms = {}; // roomId -> { hostId, config, players: [ {id,name,socketId,roleId,alive,remainingUses,guardLastProtected} ], phase, timers, nightActions, votes }

app.get("/roles", (req, res) => res.json(ROLES));

io.on("connection", socket => {
  console.log("conn", socket.id);

  socket.on("createRoom", ({ roomId, name, maxPlayers = 8, password = null, selectedRoles = null, nightDuration = 60, dayDuration = 120, voteDuration = 40 }) => {
    if (!roomId) return socket.emit("errorMsg", "roomId required");
    if (rooms[roomId]) return socket.emit("errorMsg", "room exists");
    // store room
    rooms[roomId] = {
      hostId: socket.id,
      config: { maxPlayers, password, selectedRoles, nightDuration, dayDuration, voteDuration },
      players: [],
      phase: "lobby",
      timers: {},
      nightActions: {},
      votesByVoter: {},
      votes: {},
      chat: []
    };
    joinRoom(socket, roomId, name);
    socket.emit("roomCreated", { roomId });
  });

  socket.on("joinRoom", ({ roomId, name, password = null }) => {
    const r = rooms[roomId];
    if (!r) return socket.emit("errorMsg", "room not found");
    if (r.config.password && r.config.password !== password) return socket.emit("errorMsg", "wrong password");
    if (r.players.length >= r.config.maxPlayers) return socket.emit("errorMsg", "room full");
    joinRoom(socket, roomId, name);
  });

  socket.on("startGame", ({ roomId }) => {
    const r = rooms[roomId];
    if (!r) return socket.emit("errorMsg", "no room");
    if (socket.id !== r.hostId) return socket.emit("errorMsg", "only host");
    if (r.players.length < 3) return socket.emit("errorMsg", "need at least 3 players");
    assignRoles(r);
    r.phase = "night";
    r.nightActions = {};
    io.to(roomId).emit("gameStarted", { phase: "night", nightDuration: r.config.nightDuration });
    // send private role to each
    r.players.forEach(p => io.to(p.socketId).emit("yourRole", { roleId: p.roleId, roleDef: ROLES[p.roleId], remainingUses: p.remainingUses }));
    startNightTimer(roomId);
  });

  socket.on("useNightAction", ({ roomId, action, targetId }) => {
    const r = rooms[roomId];
    if (!r) return;
    const player = r.players.find(p => p.socketId === socket.id);
    if (!player || !player.alive) return;
    const roleDef = ROLES[player.roleId];
    if (!roleDef || roleDef.phase !== "night") return socket.emit("abilityFailed", "No night ability");
    // check remaining uses
    if (player.remainingUses !== Infinity) {
      if (player.remainingUses <= 0) return socket.emit("abilityFailed", "No uses left");
      player.remainingUses -= 1;
    }
    // guard-specific: cooldown rule no-same-target-consecutive
    if (roleDef.nightAction === "protect" && roleDef.cooldownRule === "no-same-target-consecutive") {
      if (player.guardLastProtected && player.guardLastProtected === targetId) {
        return socket.emit("abilityFailed", "Cannot protect same target as last night");
      }
      player.guardLastProtected = targetId;
    }
    // record action: allow multiple different actions; last wins per actor
    r.nightActions[player.id] = { actorId: player.id, role: player.roleId, action, targetId };
    // notify counts
    const nightPlayers = r.players.filter(p => p.alive && ROLES[p.roleId] && ROLES[p.roleId].phase === "night");
    io.to(roomId).emit("nightActionsCount", { acted: Object.keys(r.nightActions).length, total: nightPlayers.length });
    // if all acted -> resolve early
    if (Object.keys(r.nightActions).length >= nightPlayers.length) {
      clearTimeout(r.timers.nightTimer);
      resolveNight(roomId);
    } else {
      // notify actor of remainingUses update
      io.to(player.socketId).emit("remainingUses", player.remainingUses === Infinity ? "∞" : player.remainingUses);
    }
  });

  socket.on("sendChat", ({ roomId, channel, text }) => {
    const r = rooms[roomId]; if (!r) return;
    const p = r.players.find(x=>x.socketId===socket.id); if (!p) return;
    // enforce chat permissions
    if (channel === "wolf") {
      if (!(p.roleId && ROLES[p.roleId] && ROLES[p.roleId].privateChat)) return; // only roles with privateChat true
      // only alive wolves/role holders
      r.players.filter(x=>x.alive && ROLES[x.roleId] && ROLES[x.roleId].team === "werewolf").forEach(x => io.to(x.socketId).emit("chatMessage", { channel, sender: p.name, text }));
      // also echo to sender
      io.to(p.socketId).emit("chatMessage", { channel, sender: p.name, text });
      return;
    }
    // day chat: only allowed in day (but spec: day chat for all when day)
    if (channel === "day") {
      io.to(roomId).emit("chatMessage", { channel, sender: p.name, text });
      return;
    }
    // dead chat
    if (channel === "dead") {
      r.players.filter(x=>!x.alive).forEach(x=>io.to(x.socketId).emit("chatMessage", { channel, sender: p.name, text }));
      return;
    }
  });

  socket.on("vote", ({ roomId, targetId }) => {
    const r = rooms[roomId]; if (!r) return;
    const voter = r.players.find(p=>p.socketId===socket.id); if (!voter || !voter.alive) return;
    // track by voter
    const prev = r.votesByVoter[voter.id];
    if (prev) { r.votes[prev] = Math.max(0,(r.votes[prev]||0)-1); }
    r.votesByVoter[voter.id] = targetId;
    r.votes[targetId] = (r.votes[targetId]||0) + 1;
    io.to(roomId).emit("votesUpdate", r.votes);
    // if all alive voted -> resolve
    const aliveCount = r.players.filter(p=>p.alive).length;
    const voteCount = Object.keys(r.votesByVoter).length;
    if (voteCount >= aliveCount) {
      clearTimeout(r.timers.votingTimer);
      resolveVoting(roomId);
    }
  });

  socket.on("leaveRoom", ({ roomId }) => {
    leaveRoom(socket, roomId);
  });

  socket.on("disconnect", () => {
    // remove from any room
    Object.keys(rooms).forEach(roomId => {
      const r = rooms[roomId];
      const idx = r.players.findIndex(p=>p.socketId===socket.id);
      if (idx !== -1) {
        r.players.splice(idx,1);
        io.to(roomId).emit("playersUpdate", r.players.map(p=>({ id:p.id, name:p.name, alive:p.alive })));
        if (r.hostId === socket.id && r.players.length) {
          r.hostId = r.players[0].socketId;
          io.to(roomId).emit("hostChanged", { hostId: r.hostId, hostName: r.players[0].name });
        }
        if (r.players.length === 0) {
          // clear timers and delete
          if (r.timers) Object.values(r.timers).forEach(t=>clearTimeout(t));
          delete rooms[roomId];
        }
      }
    });
  });

  // Helper functions inside connection
  function joinRoom(socket, roomId, name) {
    const r = rooms[roomId];
    socket.join(roomId);
    const player = { id: socket.id, name: name || "Player", socketId: socket.id, alive: true, roleId: null, remainingUses: 0, guardLastProtected: null };
    r.players.push(player);
    io.to(roomId).emit("playersUpdate", r.players.map(p=>({ id:p.id, name:p.name, alive:p.alive })));
    socket.emit("joined", { roomId, you: player, config: r.config });
    io.to(roomId).emit("roomInfo", { hostId: r.hostId, players: r.players.length });
  }

  function assignRoles(r) {
    const sel = r.config.selectedRoles || {};
    // build deck from selectedRoles (roleId->count), fill rest with villager
    const deck = [];
    Object.entries(sel).forEach(([roleId, c])=>{
      const n = Math.max(0, parseInt(c)||0);
      for (let i=0;i<n;i++) deck.push(roleId);
    });
    // fill with villager
    while (deck.length < r.players.length) deck.push("villager");
    // trim to players length
    deck.length = r.players.length;
    // shuffle
    for (let i=deck.length-1;i>0;i--){ const j=Math.floor(Math.random()*(i+1)); [deck[i],deck[j]]=[deck[j],deck[i]]; }
    // assign
    r.players.forEach((p, idx) => {
      p.roleId = deck[idx];
      p.alive = true;
      // remainingUses
      const def = ROLES[p.roleId];
      p.remainingUses = (def && def.maxUses === "inf") ? Infinity : (def && def.maxUses ? Number(def.maxUses) : 0);
    });
  }

  function startNightTimer(roomId) {
    const r = rooms[roomId];
    if (!r) return;
    r.phase = "night";
    io.to(roomId).emit("phase", { phase: "night", duration: r.config.nightDuration });
    if (r.timers.nightTimer) clearTimeout(r.timers.nightTimer);
    r.timers.nightTimer = setTimeout(()=> resolveNight(roomId), r.config.nightDuration*1000);
  }

  function resolveNight(roomId) {
    const r = rooms[roomId];
    if (!r) return;
    // evaluate actions simultaneously
    const kills = [];
    const heals = [];
    const reveals = [];
    Object.values(r.nightActions || {}).forEach(a => {
      if (!a) return;
      if (a.action === "kill" || a.action === "kill-strong") kills.push(a.targetId);
      if (a.action === "protect" || a.action === "protect-die") heals.push(a.targetId);
      if (a.action === "reveal" || a.action === "reveal-wolf") reveals.push(a);
      if (a.action.startsWith("potion")) {
        // witch's logic (potion: healX or poisonY). For demo skip details.
      }
    });
    // choose kill target by majority
    let executed = null;
    if (kills.length > 0) {
      const counts = {};
      kills.forEach(t => counts[t] = (counts[t]||0)+1);
      let max=0, chosen=null;
      Object.entries(counts).forEach(([k,v])=>{ if (v>max){ max=v; chosen=k;}});
      // if healed -> prevented
      if (!heals.includes(chosen)) {
        const victim = r.players.find(p=>p.id===chosen);
        if (victim) { victim.alive = false; executed = { id:victim.id, name:victim.name }; }
      }
    }
    // send seer reveals privately
    reveals.forEach(rv => {
      const actor = r.players.find(p=>p.id===rv.actorId);
      const target = r.players.find(p=>p.id===rv.targetId);
      if (actor && target) {
        io.to(actor.socketId).emit("seerResult", { targetId: target.id, roleId: target.roleId, name: target.name });
      }
    });
    // clear night actions
    r.nightActions = {};
    // broadcast night result
    io.to(roomId).emit("nightResult", { killed: executed });
    // go to day (discussion)
    r.phase = "day";
    io.to(roomId).emit("phase", { phase: "day", duration: r.config.dayDuration });
    // after discussion -> start voting automatically
    if (r.timers.dayTimer) clearTimeout(r.timers.dayTimer);
    r.timers.dayTimer = setTimeout(()=> startVoting(roomId), r.config.dayDuration*1000);
  }

  function startVoting(roomId) {
    const r = rooms[roomId];
    if (!r) return;
    r.phase = "voting";
    r.votes = {}; r.votesByVoter = {};
    io.to(roomId).emit("phase", { phase: "voting", duration: r.config.voteDuration });
    io.to(roomId).emit("votesUpdate", r.votes);
    if (r.timers.votingTimer) clearTimeout(r.timers.votingTimer);
    r.timers.votingTimer = setTimeout(()=> resolveVoting(roomId), r.config.voteDuration*1000);
  }

  function resolveVoting(roomId) {
    const r = rooms[roomId];
    if (!r) return;
    const counts = r.votes || {};
    let max = 0, chosen = null;
    Object.entries(counts).forEach(([k,v]) => { if (v > max) { max = v; chosen = k; } else if (v === max) { /* tie handling next */ }});
    // tie or skip majority -> no one dies
    // find if skip has highest
    const skipCount = counts["__skip__"] || 0;
    let multiMax = Object.values(counts).filter(v=>v===max).length;
    if (skipCount > 0 && skipCount >= max) {
      io.to(roomId).emit("voteResult", { killed: null, reason: "skip" });
    } else if (multiMax > 1) {
      io.to(roomId).emit("voteResult", { killed: null, reason: "tie" });
    } else if (chosen) {
      const victim = r.players.find(p=>p.id===chosen);
      if (victim) { victim.alive = false; io.to(roomId).emit("voteResult", { killed: { id:victim.id, name:victim.name } }); }
    } else {
      io.to(roomId).emit("voteResult", { killed: null });
    }
    // check end or next night
    checkEndOrNextNight(roomId);
  }

  function checkEndOrNextNight(roomId) {
    const r = rooms[roomId]; if (!r) return;
    const alive = r.players.filter(p=>p.alive);
    const wolves = alive.filter(p=>ROLES[p.roleId] && ROLES[p.roleId].team === "werewolf");
    const villagers = alive.filter(p=>!(ROLES[p.roleId] && ROLES[p.roleId].team === "werewolf"));
    if (wolves.length === 0) { r.phase = "ended"; io.to(roomId).emit("gameEnded", { winner: "Villagers" }); return; }
    if (wolves.length >= villagers.length) { r.phase = "ended"; io.to(roomId).emit("gameEnded", { winner: "Werewolves" }); return; }
    // else next night after short delay
    setTimeout(()=> startNightTimer(roomId), 1500);
  }

  function leaveRoom(socket, roomId) {
    const r = rooms[roomId];
    if (!r) return;
    const idx = r.players.findIndex(p=>p.socketId===socket.id);
    if (idx !== -1) {
      r.players.splice(idx,1);
      io.to(roomId).emit("playersUpdate", r.players.map(p=>({ id:p.id, name:p.name, alive:p.alive })));
      if (r.players.length === 0) {
        if (r.timers) Object.values(r.timers).forEach(t=>clearTimeout(t));
        delete rooms[roomId];
      } else {
        if (r.hostId === socket.id) { r.hostId = r.players[0].socketId; io.to(roomId).emit("hostChanged", { hostId: r.hostId, hostName: r.players[0].name }); }
      }
    }
  }

}); // end connection

const PORT = process.env.PORT || 3000;
server.listen(PORT, ()=> console.log("Server on", PORT));
