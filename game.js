// ============================================================
//  RANSOM NOTES — game logic
//  Read top to bottom: settings → state → helpers → screens →
//  live updates from Firebase → things players do → timer → start.
// ============================================================

import { firebaseConfig } from './firebase-config.js';
import { PROMPTS, WORDS, HAND_MIX } from './words.js';
import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js';
import { getAuth, signInAnonymously, connectAuthEmulator } from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js';
import {
  getDatabase, ref, get, update, remove, onValue, onDisconnect, connectDatabaseEmulator
} from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-database.js';


// ---------- 1. Settings (change these to tweak the game) ----------

const MAX_PLAYERS = 6;
const WIN_SCORE = 5;
const WRITE_SECONDS = 90;
const VOTE_SECONDS = 45;
const CODE_LENGTH = 5;
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I or O, they look like 1 and 0

// Turn the space-separated word piles into lists once, at load time.
const PILES = {};
for (const [pile, words] of Object.entries(WORDS)) {
  PILES[pile] = Array.isArray(words) ? words : words.trim().split(/\s+/);
}


// ---------- 2. State: everything the screen is drawn from ----------

const params = new URLSearchParams(location.search);
const cleanCode = (text = '') => text.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);

const state = {
  uid: null,          // this browser's anonymous Firebase id
  code: null,         // room code we're in (null = home screen)
  meta: null,         // room info: host, phase, round, prompt, deadline…
  players: {},        // everyone in the room
  mine: null,         // MY private hand + note (nobody else can read it)
  mineLoaded: false,
  submitted: {},      // who has sent a note this round
  voted: {},          // who has voted this round
  submissions: {},    // the notes (only readable once voting starts)
  votes: {},          // the votes (only readable once results start)
  votesLoaded: false,
  notesLoaded: false,
  myVote: null,       // who I voted for (votes stay secret on the server until results)
  online: false,
  ready: false,       // Firebase connected and signed in
  busy: false,
  error: '',
  form: {
    name: localStorage.getItem('rn_name') || '',
    code: cleanCode(params.get('room') || ''),
  },
};

let auth, db;
let serverOffset = 0;   // difference between our clock and Firebase's clock
let roomListeners = [];
let phaseListeners = [];
let phaseKey = '';
let hostDidStep = '';   // stops the host doing the same automatic step twice
let draftTimer = null;
let autoSentRound = 0;


// ---------- 3. Little helpers ----------

const $ = (selector) => document.querySelector(selector);
const now = () => Date.now() + serverOffset;
const pick = (list) => list[Math.floor(Math.random() * list.length)];
const roomRef = (...path) => ref(db, ['rooms', state.code, ...path].join('/'));

function esc(text = '') {
  return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Turns any text into a number. Same text → same number, so a word
// always gets the same cut-out look and doesn't jump around.
function hash(text) {
  let h = 7;
  for (const ch of String(text)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}

// One magazine-clipping word: the hash picks one of 8 looks (c0–c7),
// one of 3 cut shapes (k0–k2) and a small tilt.
function clip(word, attrs = '', tag = 'span', seed = word) {
  const h = hash(seed);
  const tilt = ((h >> 5) % 7) - 3;
  return `<${tag} class="clip c${h % 8} k${(h >> 3) % 3}" style="--r:${tilt}deg" ${attrs}>${esc(word)}</${tag}>`;
}

// Spell text out letter by letter, every letter cut from a different magazine.
function cutout(text) {
  return [...text].map((letter, i) => letter === ' ' ? '<span class="gap"></span>' : clip(letter, '', 'span', letter + i * 7)).join('');
}

function makeHand() {
  const hand = [];
  for (const [pile, count] of Object.entries(HAND_MIX)) {
    for (let i = 0; i < count; i++) hand.push(pick(PILES[pile]));
  }
  return hand.sort(() => Math.random() - 0.5);
}

function newPrompt(last) {
  let prompt = pick(PROMPTS);
  while (prompt === last && PROMPTS.length > 1) prompt = pick(PROMPTS);
  return prompt;
}

// Players sorted by when they joined, so everyone sees the same order.
function playerIds() {
  return Object.keys(state.players).sort((a, b) => (state.players[a].joinedAt || 0) - (state.players[b].joinedAt || 0));
}
const nameOf = (uid) => state.players[uid]?.name || 'Someone';
const scoreOf = (uid) => Number(state.players[uid]?.score || 0);
const isHost = () => state.meta?.hostUid === state.uid;
const phase = () => state.meta?.phase || 'lobby';
const secondsLeft = () => Math.max(0, Math.ceil((Number(state.meta?.deadline || 0) - now()) / 1000));
const myNote = () => (state.mine?.round === state.meta?.round ? state.mine : null);
const notes = () => playerIds().filter((uid) => state.submissions[uid]?.answer).map((uid) => ({ uid, words: state.submissions[uid].answer }));

// Count the votes. Everybody with the most votes wins the round.
function countVotes() {
  const tally = {};
  for (const vote of Object.values(state.votes)) {
    if (state.submissions[vote.targetUid] && state.players[vote.targetUid]) {
      tally[vote.targetUid] = (tally[vote.targetUid] || 0) + 1;
    }
  }
  const top = Math.max(0, ...Object.values(tally));
  const winners = top > 0 ? Object.keys(tally).filter((uid) => tally[uid] === top) : [];
  return { tally, winners };
}

function isConfigured() {
  const c = firebaseConfig || {};
  return Boolean(c.apiKey && c.databaseURL && !c.apiKey.includes('PASTE_') && !c.databaseURL.includes('YOUR_'));
}

let toastTimer;
function toast(message) {
  const box = $('#toast');
  box.textContent = message;
  box.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.remove('show'), 2200);
}

function showError(err) {
  state.error = err?.message || String(err || '');
  render();
}


// ---------- 4. Screens ----------
// render() redraws the page from `state`. Calls are bunched together
// into one redraw per frame, so lots of updates at once stay cheap.

let drawQueued = false;
function render() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => {
    drawQueued = false;
    const screen = !state.code || !state.meta ? 'home' : phase();
    document.body.dataset.phase = screen;
    const draw = { home: homeScreen, lobby: lobbyScreen, writing: writingScreen, voting: votingScreen, results: resultsScreen, gameover: resultsScreen }[screen] || lobbyScreen;
    $('#app').innerHTML = draw() + errorBox();
  });
}

function errorBox() {
  return state.error ? `<div class="oops" role="alert"><b>Uh oh.</b> ${esc(state.error)} <button class="x" data-act="dismiss" aria-label="Dismiss">✕</button></div>` : '';
}

function homeScreen() {
  const saved = localStorage.getItem('rn_room');
  const off = !state.ready || state.busy ? 'disabled' : '';
  return `
    <section class="hero">
      <h1 class="logo">${cutout('RANSOM NOTES')}</h1>
      <p class="tagline">Get a horrible situation. Get a pile of words. Glue together the worst possible thing to say. Your mates vote on it.</p>
    </section>

    <div class="home-cards">
      <form class="card" data-form="create">
        <h2>Host a game</h2>
        <p>You'll get a room code to send round. Everyone plays on their own phone.</p>
        <label>Your name<input name="name" maxlength="16" placeholder="Toilet Bandit" value="${esc(state.form.name)}" autocomplete="nickname" required></label>
        <button class="btn" ${off}>Make a room</button>
      </form>

      <form class="card tilt" data-form="join">
        <h2>Got a code?</h2>
        <label>Your name<input name="name" maxlength="16" placeholder="Big Steve" value="${esc(state.form.name)}" autocomplete="nickname" required></label>
        <label>Room code<input name="code" class="code-input" maxlength="8" placeholder="ABCDE" value="${esc(state.form.code)}" autocapitalize="characters" autocomplete="off" spellcheck="false" required></label>
        <button class="btn go" ${off}>Jump in</button>
      </form>
    </div>

    ${saved && state.ready ? `<p class="rejoin">Left in a hurry? <button class="linkish" data-act="rejoin" data-code="${esc(saved)}">Get back into room ${esc(saved)}</button></p>` : ''}

    ${!isConfigured() ? `<div class="card setup"><h2>Nearly there</h2><p>The game needs a free Firebase project before rooms work. Paste your settings into <code>firebase-config.js</code> — <code>README.md</code> walks you through it in about ten minutes.</p></div>` : ''}

    <ol class="how">
      <li><span class="num">1</span>Everyone gets the same awkward situation and their own pile of 75 words.</li>
      <li><span class="num">2</span>Tap words to glue them into a note. You've got ${WRITE_SECONDS} seconds.</li>
      <li><span class="num">3</span>Notes go up anonymously. Vote for the best one. First to ${WIN_SCORE} wins.</li>
    </ol>`;
}

function roomTop() {
  const round = state.meta.gameRound ? `Round ${state.meta.gameRound}` : 'Lobby';
  return `
    <header class="room-top">
      <a class="mini-logo" href="./" aria-label="Ransom Notes home">${cutout('RN')}</a>
      <button class="room-chip" data-act="copy" title="Copy invite link">Room <b>${esc(state.code)}</b></button>
      <span class="round-chip">${round}</span>
      <span class="conn ${state.online ? 'on' : ''}" title="${state.online ? 'Connected' : 'Reconnecting…'}"></span>
      <button class="linkish leave" data-act="leave">Leave</button>
    </header>`;
}

function playersBox() {
  const colours = ['#ffd23f', '#2ed47a', '#ff7eb6', '#57b8ff', '#ff8a3d', '#c59bff'];
  const rows = playerIds().map((uid, i) => {
    const p = state.players[uid];
    const offline = p.online === false;
    let note = '';
    if (uid === state.meta.hostUid) note = 'host';
    if (phase() === 'writing' && state.submitted[uid]) note = 'done!';
    if (phase() === 'voting' && state.voted[uid]) note = 'voted';
    if (offline) note = 'gone quiet';
    const controls = isHost() && uid !== state.uid
      ? (offline ? `<button class="tiny" data-act="kick" data-uid="${uid}">kick</button>` : `<button class="tiny" data-act="make-host" data-uid="${uid}">make host</button>`)
      : '';
    return `
      <li class="player ${offline ? 'offline' : ''}">
        <span class="face" style="--face:${colours[i % colours.length]}; --r:${(hash(uid) % 9) - 4}deg">${esc(nameOf(uid).slice(0, 1).toUpperCase())}</span>
        <span class="who"><b>${esc(nameOf(uid))}${uid === state.uid ? ' <small>(you)</small>' : ''}</b>${note ? `<i>${note}</i>` : ''}</span>
        <span class="pts">${scoreOf(uid)}</span>
        ${controls}
      </li>`;
  }).join('');
  const hostGone = state.players[state.meta.hostUid]?.online === false;
  return `
    <aside class="players card">
      <h3>Players <small>${playerIds().length}/${MAX_PLAYERS}</small></h3>
      <ul>${rows}</ul>
      ${hostGone && !isHost() ? '<button class="btn small" data-act="take-host">Host vanished — take over</button>' : ''}
    </aside>`;
}

function promptCard() {
  return `<section class="prompt"><span class="tape"></span><p>${esc(state.meta.prompt)}</p></section>`;
}

function lobbyScreen() {
  const count = playerIds().length;
  const action = isHost()
    ? `<h2>Everyone in?</h2>
       <p>You need at least 2 players. Up to ${MAX_PLAYERS} can play.</p>
       <button class="btn go big" data-act="start" ${count < 2 || state.busy ? 'disabled' : ''}>${count < 2 ? 'Waiting for mates…' : "Everybody's in!"}</button>`
    : `<h2>Sit tight</h2><p>${esc(nameOf(state.meta.hostUid))} starts the game when everyone's here.</p>`;
  return `${roomTop()}
    <div class="room">
      <section>
        <div class="card code-card">
          <p class="scrawl">Tell your mates to type in</p>
          <div class="big-code">${cutout(state.code)}</div>
          <button class="btn small" data-act="copy">Copy invite link</button>
        </div>
        <div class="card">${action}</div>
      </section>
      ${playersBox()}
    </div>`;
}

function writingScreen() {
  const note = myNote();
  const sent = state.submitted[state.uid];
  const ids = playerIds();
  const done = ids.filter((uid) => state.submitted[uid]).length;
  const timer = `<span class="timer" id="timer">${secondsLeft()}</span>`;
  let body;

  if (sent) {
    body = `
      <div class="card waiting">
        ${timer}
        <h2>Sealed and sent.</h2>
        <p>${done} of ${ids.length} notes are in. Waiting on the slowcoaches.</p>
      </div>`;
  } else if (!note) {
    body = `<div class="card waiting"><h2>Cutting up magazines…</h2></div>`;
  } else {
    const words = note.answer || [];
    const hand = note.hand || [];
    body = `
      <div class="board">
        <div class="board-head"><h2>Your note</h2>${words.length ? '<button class="linkish" data-act="clear">start again</button>' : ''}</div>
        <div class="note-words">${words.length
          ? words.map((w, i) => clip(w, `data-act="unpick" data-i="${i}" title="Tap to take it back"`, 'button')).join('')
          : '<p class="empty">Tap words below to stick them here. Tap a stuck word to peel it off.</p>'}</div>
      </div>
      <div class="pile">${hand.map((w, i) => clip(w, `data-act="pick" data-i="${i}"`, 'button')).join('')}</div>
      <div class="send-bar">
        ${timer}
        <span class="send-hint">${words.length ? `${words.length} word${words.length === 1 ? '' : 's'}` : 'Nothing yet'}</span>
        <button class="btn go" data-act="send" ${words.length ? '' : 'disabled'}>Send it</button>
      </div>`;
  }
  return `${roomTop()}<div class="room"><section>${promptCard()}${body}</section>${playersBox()}</div>`;
}

function votingScreen() {
  const all = notes();
  const voted = state.voted[state.uid];
  const ids = playerIds();
  const count = ids.filter((uid) => state.voted[uid]).length;
  const canPickOwn = all.length < 3; // with only 2 notes, voting for yourself is allowed
  const cards = all.map(({ uid, words }) => {
    const mineNote = uid === state.uid;
    const chosen = state.myVote === uid;
    const blocked = voted || (mineNote && !canPickOwn);
    return `
      <button class="paper ${chosen ? 'chosen' : ''}" data-act="vote" data-uid="${uid}" ${blocked ? 'disabled' : ''}>
        ${mineNote ? '<span class="scrawl yours">yours</span>' : ''}
        <span class="paper-words">${words.map((w) => clip(w)).join('')}</span>
        ${chosen ? '<span class="stamp">MY VOTE</span>' : ''}
      </button>`;
  }).join('');
  return `${roomTop()}
    <div class="room">
      <section>
        ${promptCard()}
        <div class="vote-head">
          <h2>${voted ? 'Vote locked in.' : 'Pick the best one.'}</h2>
          <span class="timer" id="timer">${secondsLeft()}</span>
        </div>
        <p class="sub">${count} of ${ids.length} have voted. Nobody sees who wrote what until the end.</p>
        <div class="papers">${cards || '<div class="card"><h2>Nobody wrote anything.</h2><p>Bold strategy.</p></div>'}</div>
      </section>
      ${playersBox()}
    </div>`;
}

function resultsScreen() {
  const over = phase() === 'gameover';
  const counted = state.meta.scoredRound === state.meta.round;
  const { tally, winners } = countVotes();
  const sorted = notes().sort((a, b) => (tally[b.uid] || 0) - (tally[a.uid] || 0));

  let banner;
  if (!counted) banner = '<h2>Counting votes…</h2>';
  else if (!winners.length) banner = '<h2>Nobody voted.</h2><p>No points. Shameful.</p>';
  else banner = `<p class="scrawl">${winners.length > 1 ? "It's a tie!" : 'This round goes to'}</p><h2 class="winner-name">${winners.map((uid) => esc(nameOf(uid))).join(' &amp; ')}</h2>`;

  const champs = playerIds().filter((uid) => scoreOf(uid) >= WIN_SCORE);
  const gameOverBanner = over ? `
    <div class="card champ">
      <p class="scrawl">and the winner is</p>
      <h1>${champs.map((uid) => esc(nameOf(uid))).join(' &amp; ') || 'Everyone?'}</h1>
      <p>${WIN_SCORE} points. No apologies.</p>
      ${isHost() ? '<button class="btn go big" data-act="new-game">Play again</button>' : `<p class="sub">Waiting for ${esc(nameOf(state.meta.hostUid))} to start another game.</p>`}
    </div>` : '';

  const cards = sorted.map(({ uid, words }) => `
    <div class="paper ${winners.includes(uid) && counted ? 'won' : ''}">
      <span class="paper-words">${words.map((w) => clip(w)).join('')}</span>
      <span class="by"><span class="scrawl">— ${esc(nameOf(uid))}</span><b>${tally[uid] || 0} vote${tally[uid] === 1 ? '' : 's'}</b></span>
      ${winners.includes(uid) && counted ? '<span class="stamp">WINNER</span>' : ''}
    </div>`).join('');

  const next = !over && counted
    ? (isHost() ? '<button class="btn go big" data-act="start">Next round</button>' : `<p class="sub">${esc(nameOf(state.meta.hostUid))} starts the next round.</p>`)
    : '';

  return `${roomTop()}
    <div class="room">
      <section>
        ${gameOverBanner}
        ${promptCard()}
        <div class="card banner">${banner}</div>
        <div class="papers">${cards}</div>
        ${next}
      </section>
      ${playersBox()}
    </div>`;
}


// ---------- 5. Live updates from Firebase ----------

function stopListening() {
  [...roomListeners, ...phaseListeners].forEach((off) => off());
  roomListeners = [];
  phaseListeners = [];
  phaseKey = '';
}

function listenToRoom(code) {
  stopListening();
  Object.assign(state, { code, meta: null, players: {}, mine: null, mineLoaded: false, submitted: {}, voted: {}, submissions: {}, votes: {}, votesLoaded: false, error: '', myVote: null });

  roomListeners = [
    onValue(roomRef('meta'), (snap) => {
      state.meta = snap.val();
      if (!state.meta) return goHome('That room has closed.');
      followPhase();
      makeHandIfNeeded();
      hostAutopilot();
      render();
    }, showError),

    onValue(roomRef('players'), (snap) => {
      state.players = snap.val() || {};
      if (!state.players[state.uid]) return goHome('You were removed from the room.');
      hostAutopilot();
      render();
    }, showError),

    onValue(roomRef('private', state.uid), (snap) => {
      state.mine = snap.val();
      state.mineLoaded = true;
      makeHandIfNeeded();
      render();
    }, showError),
  ];
}

// Some data only becomes readable in certain phases (the security rules
// keep notes and votes secret until it's time). So each time the phase
// or round changes, we swap what we're listening to.
function followPhase() {
  const { phase: current, round } = state.meta;
  const key = `${current}:${round}`;
  if (key === phaseKey) return;
  phaseKey = key;
  phaseListeners.forEach((off) => off());
  phaseListeners = [];
  Object.assign(state, { submitted: {}, voted: {}, submissions: {}, votes: {}, votesLoaded: false, notesLoaded: false });
  if (current === 'writing') state.myVote = null;
  if (!round) return;

  const listen = (path, onData) => phaseListeners.push(onValue(roomRef(path, round), (snap) => {
    onData(snap.val() || {});
    hostAutopilot();
    render();
  }, showError));

  listen('submitted', (data) => { state.submitted = data; });
  listen('voted', (data) => { state.voted = data; });
  if (['voting', 'results', 'gameover'].includes(current)) listen('submissions', (data) => { state.submissions = data; state.notesLoaded = true; });
  if (['results', 'gameover'].includes(current)) listen('votes', (data) => { state.votes = data; state.votesLoaded = true; });
}

async function makeHandIfNeeded() {
  const round = state.meta?.round;
  if (phase() !== 'writing' || !state.mineLoaded || state.mine?.round === round) return;
  state.mine = { round, hand: makeHand(), answer: [] };
  await update(roomRef('private'), { [state.uid]: state.mine }).catch(showError);
}

// The host's browser quietly moves the game along: when everyone's
// done (or time runs out) it opens voting, shows results and adds up points.
function hostAutopilot() {
  if (!isHost() || !state.meta) return;
  const { phase: current, round, deadline } = state.meta;
  const ids = playerIds();
  const late = now() > Number(deadline || 0) + 2500; // small grace so last-second notes land
  const nobodyWrote = state.notesLoaded && notes().length === 0;
  let changes = null;

  if (current === 'writing' && (late || ids.every((uid) => state.submitted[uid]))) {
    changes = { 'meta/phase': 'voting', 'meta/deadline': now() + VOTE_SECONDS * 1000 };
  } else if (current === 'voting' && (late || nobodyWrote || ids.every((uid) => state.voted[uid]))) {
    changes = { 'meta/phase': 'results' };
  } else if (current === 'results' && state.votesLoaded && state.meta.scoredRound !== round) {
    changes = { 'meta/scoredRound': round };
    for (const uid of countVotes().winners) {
      const score = scoreOf(uid) + 1;
      changes[`players/${uid}/score`] = score;
      if (score >= WIN_SCORE) changes['meta/phase'] = 'gameover';
    }
  }

  const step = `${current}:${round}`;
  if (!changes || hostDidStep === step) return;
  hostDidStep = step;
  update(roomRef(), changes).catch((err) => { hostDidStep = ''; showError(err); });
}


// ---------- 6. Things players do ----------

function rememberName(name) {
  name = (name || '').trim().slice(0, 16);
  if (!name) throw new Error('Put your name in first.');
  localStorage.setItem('rn_name', name);
  return name;
}

async function createRoom(name) {
  name = rememberName(name);
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += pick([...CODE_LETTERS]);
  if ((await get(ref(db, `rooms/${code}/meta`))).exists()) throw new Error('Clash of room codes. Just press it again.');
  await update(ref(db, `rooms/${code}`), {
    meta: { hostUid: state.uid, phase: 'lobby', round: 0, gameRound: 0, prompt: '', createdAt: now() },
    [`players/${state.uid}`]: { name, score: 0, joinedAt: now(), online: true },
  });
  enterRoom(code);
}

async function joinRoom(name, code) {
  name = rememberName(name);
  code = cleanCode(code);
  if (code.length < 4) throw new Error('Room codes are at least 4 letters.');
  const meta = (await get(ref(db, `rooms/${code}/meta`))).val();
  if (!meta) throw new Error(`Can't find room ${code}. Double-check the letters.`);
  const players = (await get(ref(db, `rooms/${code}/players`))).val() || {};
  const me = players[state.uid];
  if (!me && meta.phase !== 'lobby') throw new Error("That game's already started. Ask them to let you in next game.");
  if (!me && Object.keys(players).length >= MAX_PLAYERS) throw new Error(`That room's full (${MAX_PLAYERS} max).`);
  await update(ref(db, `rooms/${code}/players/${state.uid}`), me ? { name, online: true } : { name, score: 0, joinedAt: now(), online: true });
  enterRoom(code);
}

function enterRoom(code) {
  localStorage.setItem('rn_room', code);
  setRoomInUrl(code);
  listenToRoom(code);
  markOnline();
}

// If this tab closes or loses signal, Firebase marks us "gone quiet".
// When the signal comes back, we mark ourselves as here again.
function markOnline() {
  if (!state.code || !state.online) return;
  onDisconnect(roomRef('players', state.uid, 'online')).set(false)
    .then(() => update(roomRef('players', state.uid), { online: true }))
    .catch(() => {});
}

// Keep ?room=CODE in the address bar so a refresh drops you back in.
function setRoomInUrl(code) {
  const url = new URL(location.href);
  if (code) url.searchParams.set('room', code);
  else url.searchParams.delete('room');
  history.replaceState(null, '', url);
}

function goHome(message = '') {
  stopListening();
  Object.assign(state, { code: null, meta: null, error: message });
  localStorage.removeItem('rn_room');
  setRoomInUrl(null);
  render();
}

async function leaveRoom() {
  const code = state.code;
  const others = playerIds().filter((uid) => uid !== state.uid);
  await onDisconnect(roomRef('players', state.uid, 'online')).cancel();
  if (isHost() && others.length) {
    const nextHost = others.find((uid) => state.players[uid].online !== false) || others[0];
    await update(roomRef('meta'), { hostUid: nextHost });
  }
  stopListening();
  await update(ref(db, `rooms/${code}`), { [`players/${state.uid}`]: null, [`private/${state.uid}`]: null });
  goHome();
}

async function startRound() {
  if (playerIds().length < 2) throw new Error('You need at least 2 players.');
  await update(roomRef('meta'), {
    phase: 'writing',
    round: (state.meta.round || 0) + 1,      // never goes back down, so old rounds never get mixed up
    gameRound: (state.meta.gameRound || 0) + 1,
    prompt: newPrompt(state.meta.prompt),
    deadline: now() + WRITE_SECONDS * 1000,
  });
}

async function newGame() {
  const changes = { 'meta/phase': 'lobby', 'meta/gameRound': 0, 'meta/prompt': '' };
  for (const uid of playerIds()) changes[`players/${uid}/score`] = 0;
  await update(roomRef(), changes);
}

// Move a word between my pile and my note. Shows instantly, then
// saves a moment later, so tapping fast doesn't spam the database.
function moveWord(from, to, index) {
  const note = myNote();
  if (!note || state.submitted[state.uid]) return;
  const source = [...(note[from] || [])];
  const target = [...(note[to] || [])];
  if (source[index] === undefined) return;
  target.push(...source.splice(index, 1));
  state.mine = { ...note, [from]: source, [to]: target };
  render();
  clearTimeout(draftTimer);
  draftTimer = setTimeout(saveDraft, 400);
}

function saveDraft() {
  clearTimeout(draftTimer);
  if (state.mine) return update(roomRef('private'), { [state.uid]: state.mine }).catch(showError);
}

function clearNote() {
  const note = myNote();
  if (!note) return;
  state.mine = { ...note, hand: [...(note.hand || []), ...(note.answer || [])], answer: [] };
  render();
  saveDraft();
}

async function sendNote() {
  const words = myNote()?.answer || [];
  if (!words.length || state.submitted[state.uid]) return;
  const round = state.meta.round;
  saveDraft();
  await update(roomRef(), {
    [`submissions/${round}/${state.uid}`]: { answer: words },
    [`submitted/${round}/${state.uid}`]: true,
  });
  toast('Sealed and sent.');
}

async function castVote(targetUid) {
  if (state.voted[state.uid]) return;
  const round = state.meta.round;
  state.myVote = targetUid; // votes are secret on the server until results, so remember ours here
  await update(roomRef(), {
    [`votes/${round}/${state.uid}`]: { targetUid },
    [`voted/${round}/${state.uid}`]: true,
  });
}

async function copyInvite() {
  const link = `${location.origin}${location.pathname}?room=${state.code}`;
  try {
    await navigator.clipboard.writeText(link);
    toast('Invite link copied. Send it to the group chat.');
  } catch {
    toast(`Room code: ${state.code}`);
  }
}

async function kick(uid) {
  if (!confirm(`Kick ${nameOf(uid)} out of the room?`)) return;
  await remove(roomRef('players', uid));
}

// Every button with data-act="…" runs one of these.
const actions = {
  start: startRound,
  'new-game': newGame,
  pick: (btn) => moveWord('hand', 'answer', Number(btn.dataset.i)),
  unpick: (btn) => moveWord('answer', 'hand', Number(btn.dataset.i)),
  clear: clearNote,
  send: sendNote,
  vote: (btn) => castVote(btn.dataset.uid),
  copy: copyInvite,
  leave: leaveRoom,
  rejoin: (btn) => joinRoom(state.form.name || 'Player', btn.dataset.code),
  kick: (btn) => kick(btn.dataset.uid),
  'make-host': (btn) => update(roomRef('meta'), { hostUid: btn.dataset.uid }).then(() => toast(`${nameOf(btn.dataset.uid)} is in charge now.`)),
  'take-host': () => update(roomRef('meta'), { hostUid: state.uid }).then(() => toast("You're the host now.")),
  dismiss: () => { state.error = ''; render(); },
};

// Word taps are instant and local; everything else waits for Firebase
// and shows the buttons as disabled meanwhile.
const instant = new Set(['pick', 'unpick', 'clear', 'dismiss', 'copy']);

async function run(task) {
  if (state.busy) return;
  state.busy = true;
  state.error = '';
  render();
  try { await task(); }
  catch (err) { state.error = err?.message || String(err); }
  finally { state.busy = false; render(); }
}

const app = $('#app');

app.addEventListener('click', (event) => {
  const btn = event.target.closest('[data-act]');
  if (!btn || btn.disabled) return;
  const action = actions[btn.dataset.act];
  if (!action) return;
  if (instant.has(btn.dataset.act)) Promise.resolve(action(btn)).catch(showError);
  else run(() => action(btn));
});

app.addEventListener('submit', (event) => {
  event.preventDefault();
  const form = event.target;
  const data = new FormData(form);
  if (form.dataset.form === 'create') run(() => createRoom(data.get('name')));
  if (form.dataset.form === 'join') run(() => joinRoom(data.get('name'), data.get('code')));
});

// Remember what's typed on the home screen so a redraw never wipes it.
app.addEventListener('input', (event) => {
  const { name, value } = event.target;
  if (name === 'code') event.target.value = state.form.code = cleanCode(value);
  else if (name === 'name') {
    state.form.name = value;
    document.querySelectorAll('input[name="name"]').forEach((input) => { if (input !== event.target) input.value = value; });
  }
});


// ---------- 7. The clock ----------
// Twice a second: update the countdown, send my note if time's up,
// and let the host's browser move the game on.

setInterval(() => {
  if (!state.meta || !['writing', 'voting'].includes(phase())) return;
  const left = secondsLeft();
  const timer = $('#timer');
  if (timer) {
    timer.textContent = left;
    timer.classList.toggle('hurry', left <= 10);
  }
  const round = state.meta.round;
  if (phase() === 'writing' && left === 0 && autoSentRound !== round && !state.submitted[state.uid] && myNote()?.answer?.length) {
    autoSentRound = round;
    sendNote().catch(showError);
  }
  hostAutopilot();
}, 500);


// ---------- 8. Start up ----------

async function start() {
  render();
  if (!isConfigured()) return;
  try {
    const firebase = initializeApp(firebaseConfig);
    auth = getAuth(firebase);
    db = getDatabase(firebase);
    // For local testing with the Firebase emulator: open http://localhost/…?emulator
    if (params.has('emulator') && ['localhost', '127.0.0.1'].includes(location.hostname)) {
      connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
      connectDatabaseEmulator(db, '127.0.0.1', 9000);
    }
    await auth.authStateReady();
    if (!auth.currentUser) await signInAnonymously(auth);
    state.uid = auth.currentUser.uid;
    onValue(ref(db, '.info/connected'), (snap) => {
      state.online = snap.val() === true;
      markOnline();
      render();
    });
    onValue(ref(db, '.info/serverTimeOffset'), (snap) => { serverOffset = snap.val() || 0; });
    state.ready = true;

    // Refreshed the page mid-game? Hop straight back in.
    const saved = localStorage.getItem('rn_room');
    const linked = state.form.code;
    if (saved && (!linked || linked === saved) && state.form.name) {
      await joinRoom(state.form.name, saved).catch(() => localStorage.removeItem('rn_room'));
    }
  } catch (err) {
    state.error = `Couldn't connect to Firebase (${err.message}). Check firebase-config.js and the README setup steps.`;
  }
  render();
}

start();
