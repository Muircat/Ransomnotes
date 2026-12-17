// ============================================================
//  RANSOM NOTES — game logic
//  Read top to bottom: settings → state → helpers → screens →
//  talking to Supabase → things players do → timer → start.
//
//  The rules (who can see what, scoring) live in the database,
//  in supabase-setup.sql. This file draws the screens and calls
//  those database functions.
// ============================================================

import { SUPABASE_URL, SUPABASE_KEY } from './supabase-config.js';
import { PROMPTS, WORDS, HAND_MIX, CLEAN_PROMPTS, CLEAN_SKIP, CLEAN_SKIP_PHRASES, CLEAN_EXTRAS } from './words.js';
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.1/+esm';


// ---------- 1. Settings (change these to tweak the game) ----------

const MAX_PLAYERS = 6;       // also set in supabase-setup.sql (join_room)
const WIN_SCORE = 5;         // also set in supabase-setup.sql (advance)
const WRITE_SECONDS = 90;
const VOTE_SECONDS = 45;
const CODE_LENGTH = 5;
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I or O, they look like 1 and 0

// Turn the space-separated word piles into lists once, at load time.
const toList = (words) => Array.isArray(words) ? words : words.trim().split(/\s+/);
const PILES = {};
for (const [pile, words] of Object.entries(WORDS)) PILES[pile] = toList(words);

// The family friendly piles: same words minus the rude ones, plus a few extras.
const skip = new Set([...CLEAN_SKIP, ...CLEAN_SKIP_PHRASES]);
const CLEAN_PILES = {};
for (const [pile, words] of Object.entries(PILES)) {
  CLEAN_PILES[pile] = [...words.filter((w) => !skip.has(w)), ...toList(CLEAN_EXTRAS[pile] || [])];
}


// ---------- 2. State: everything the screen is drawn from ----------

const params = new URLSearchParams(location.search);
const cleanCode = (text = '') => text.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);

const state = {
  uid: null,          // this browser's anonymous player id
  code: null,         // room code we're in (null = home screen)
  room: null,         // host, phase, round, prompt, deadline…
  players: [],        // everyone in the room, in joining order
  hand: null,         // MY word pile + note (only I can see it)
  notes: [],          // the notes, once voting starts
  myVote: null,       // id of the note I voted for
  solo: null,         // solo game: { prompt, note, done } — lives only on this phone
  cleanPref: localStorage.getItem('rn_clean') === '1', // family friendly switch on the home screen
  here: new Set(),    // ids of players whose page is open right now
  hereKnown: false,   // false until we've heard who's here
  ready: false,       // connected and signed in
  busy: false,
  error: '',
  form: {
    name: localStorage.getItem('rn_name') || '',
    code: cleanCode(params.get('room') || ''),
  },
};

let sb = null;          // the Supabase client
let channel = null;     // live connection to the current room
let serverOffset = 0;   // difference between our clock and the server's
let hostDidStep = '';   // stops the host doing the same automatic step twice
let draftTimer = null;
let unsavedEdits = 0;   // word moves not yet saved
let autoSentRound = 0;


// ---------- 3. Little helpers ----------

const $ = (selector) => document.querySelector(selector);
const now = () => Date.now() + serverOffset;
const pick = (list) => list[Math.floor(Math.random() * list.length)];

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

function makeHand(clean) {
  const piles = clean ? CLEAN_PILES : PILES;
  const hand = [];
  for (const [pile, count] of Object.entries(HAND_MIX)) {
    for (let i = 0; i < count; i++) hand.push(pick(piles[pile]));
  }
  return hand.sort(() => Math.random() - 0.5);
}

function newPrompt(last, clean) {
  const prompts = clean ? CLEAN_PROMPTS : PROMPTS;
  let prompt = pick(prompts);
  while (prompt === last && prompts.length > 1) prompt = pick(prompts);
  return prompt;
}

// The family friendly on/off switch. Only the host can flip it in a room.
function cleanSwitch(on, canFlip = true) {
  return `
    <button class="switch" role="switch" aria-checked="${on}" data-act="toggle-clean" ${canFlip ? '' : 'disabled'}>
      <span class="knob"></span>
      <span class="switch-text"><b>Family friendly</b><small>${on ? 'No swearing, nothing rude' : 'Off: anything goes'}</small></span>
    </button>`;
}

const player = (id) => state.players.find((p) => p.id === id);
const nameOf = (id) => player(id)?.name || 'Someone';
const scoreOf = (id) => player(id)?.score || 0;
const isHere = (id) => !state.hereKnown || state.here.has(id);
const isHost = () => state.room?.host === state.uid;
const phase = () => state.room?.phase || 'lobby';
const me = () => player(state.uid);
const secondsLeft = () => Math.max(0, Math.ceil((Date.parse(state.room?.deadline || 0) - now()) / 1000));
const myNote = () => (state.hand?.round === state.room?.round ? state.hand : null);

// Notes with the most votes win the round (several can tie).
function winningNotes() {
  const top = Math.max(0, ...state.notes.map((n) => n.votes || 0));
  return top > 0 ? state.notes.filter((n) => n.votes === top) : [];
}

function isConfigured() {
  return Boolean(SUPABASE_URL && SUPABASE_KEY && !SUPABASE_URL.includes('YOUR-') && !SUPABASE_KEY.includes('PASTE_'));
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
    const screen = state.solo ? 'solo' : !state.code || !state.room ? 'home' : phase();
    document.body.dataset.phase = state.solo ? (state.solo.done ? 'results' : 'writing') : screen;
    const draw = { solo: soloScreen, home: homeScreen, lobby: lobbyScreen, writing: writingScreen, voting: votingScreen, results: resultsScreen, gameover: resultsScreen }[screen] || lobbyScreen;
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

    <div class="home-switch">${cleanSwitch(state.cleanPref)}</div>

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

    <p class="solo-link">No mates about? <button class="linkish" data-act="solo">Play on your own</button></p>

    ${saved && state.ready ? `<p class="rejoin">Left in a hurry? <button class="linkish" data-act="rejoin" data-code="${esc(saved)}">Get back into room ${esc(saved)}</button></p>` : ''}

    ${!isConfigured() ? `<div class="card setup"><h2>Nearly there</h2><p>The game needs a free Supabase project before rooms work. Paste your project URL and key into <code>supabase-config.js</code>. <code>README.md</code> walks you through it in about ten minutes.</p></div>` : ''}

    <ol class="how">
      <li><span class="num">1</span>Everyone gets the same awkward situation and their own pile of 75 words.</li>
      <li><span class="num">2</span>Tap words to glue them into a note. You've got ${WRITE_SECONDS} seconds.</li>
      <li><span class="num">3</span>Notes go up anonymously. Vote for the best one. First to ${WIN_SCORE} wins.</li>
    </ol>`;
}

function roomTop() {
  const round = state.room.gameRound ? `Round ${state.room.gameRound}` : 'Lobby';
  const live = channel?.state === 'joined';
  return `
    <header class="room-top">
      <a class="mini-logo" href="./" aria-label="Ransom Notes home">${cutout('RN')}</a>
      <button class="room-chip" data-act="copy" title="Copy invite link">Room <b>${esc(state.code)}</b></button>
      <span class="round-chip">${round}</span>
      <span class="conn ${live ? 'on' : ''}" title="${live ? 'Connected' : 'Reconnecting…'}"></span>
      <button class="linkish leave" data-act="leave">Leave</button>
    </header>`;
}

function playersBox() {
  const colours = ['#ffd23f', '#2ed47a', '#ff7eb6', '#57b8ff', '#ff8a3d', '#c59bff'];
  const rows = state.players.map((p, i) => {
    const away = !isHere(p.id);
    let note = '';
    if (p.id === state.room.host) note = 'host';
    if (phase() === 'writing' && p.sent) note = 'done!';
    if (phase() === 'voting' && p.voted) note = 'voted';
    if (away) note = 'gone quiet';
    const controls = isHost() && p.id !== state.uid
      ? (away ? `<button class="tiny" data-act="kick" data-uid="${p.id}">kick</button>` : `<button class="tiny" data-act="make-host" data-uid="${p.id}">make host</button>`)
      : '';
    return `
      <li class="player ${away ? 'offline' : ''}">
        <span class="face" style="--face:${colours[i % colours.length]}; --r:${(hash(p.id) % 9) - 4}deg">${esc(p.name.slice(0, 1).toUpperCase())}</span>
        <span class="who"><b>${esc(p.name)}${p.id === state.uid ? ' <small>(you)</small>' : ''}</b>${note ? `<i>${note}</i>` : ''}</span>
        <span class="pts">${p.score}</span>
        ${controls}
      </li>`;
  }).join('');
  return `
    <aside class="players card">
      <h3>Players <small>${state.players.length}/${MAX_PLAYERS}</small></h3>
      <ul>${rows}</ul>
      ${!isHost() && !isHere(state.room.host) ? '<button class="btn small" data-act="take-host">Host vanished — take over</button>' : ''}
    </aside>`;
}

function promptCard(text = state.room.prompt) {
  return `<section class="prompt"><p>${esc(text)}</p></section>`;
}

// The note board, the word pile and a bar along the bottom.
// Used by both the online writing screen and solo play.
function noteBuilder(note, bar) {
  const words = note.answer;
  return `
    <div class="board">
      <div class="board-head"><h2>Your note</h2>${words.length ? '<button class="linkish" data-act="clear">start again</button>' : ''}</div>
      <div class="note-words">${words.length
        ? words.map((w, i) => clip(w, `data-act="unpick" data-i="${i}" title="Tap to take it back"`, 'button')).join('')
        : '<p class="empty">Tap words below to stick them here. Tap a stuck word to peel it off.</p>'}</div>
    </div>
    <div class="pile">${note.hand.map((w, i) => clip(w, `data-act="pick" data-i="${i}"`, 'button')).join('')}</div>
    <div class="send-bar">${bar}</div>`;
}

function lobbyScreen() {
  const count = state.players.length;
  const action = isHost()
    ? `<h2>Everyone in?</h2>
       <p>You need at least 2 players. Up to ${MAX_PLAYERS} can play.</p>
       ${cleanSwitch(Boolean(state.room.clean))}
       <button class="btn go big" data-act="start" ${count < 2 || state.busy ? 'disabled' : ''}>${count < 2 ? 'Waiting for mates…' : "Everybody's in!"}</button>`
    : `<h2>Sit tight</h2><p>${esc(nameOf(state.room.host))} starts the game when everyone's here.</p>${cleanSwitch(Boolean(state.room.clean), false)}`;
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
  const done = state.players.filter((p) => p.sent).length;
  const timer = `<span class="timer" id="timer">${secondsLeft()}</span>`;
  let body;

  if (me()?.sent) {
    body = `
      <div class="card waiting">
        ${timer}
        <h2>Sealed and sent.</h2>
        <p>${done} of ${state.players.length} notes are in. Waiting on the slowcoaches.</p>
      </div>`;
  } else if (!note) {
    body = `<div class="card waiting"><h2>Cutting up magazines…</h2></div>`;
  } else {
    const count = note.answer.length;
    body = noteBuilder(note, `
      ${timer}
      <span class="send-hint">${count ? `${count} word${count === 1 ? '' : 's'}` : 'Nothing yet'}</span>
      <button class="btn go" data-act="send" ${count ? '' : 'disabled'}>Send it</button>`);
  }
  return `${roomTop()}<div class="room"><section>${promptCard()}${body}</section>${playersBox()}</div>`;
}

function votingScreen() {
  const voted = me()?.voted;
  const count = state.players.filter((p) => p.voted).length;
  const canPickOwn = state.notes.length < 3; // with only 2 notes, voting for yourself is allowed
  const cards = state.notes.map((n) => {
    const chosen = state.myVote === n.id;
    const blocked = voted || (n.mine && !canPickOwn);
    return `
      <button class="paper ${chosen ? 'chosen' : ''}" data-act="vote" data-note="${n.id}" ${blocked ? 'disabled' : ''}>
        ${n.mine ? '<span class="scrawl yours">yours</span>' : ''}
        <span class="paper-words">${n.words.map((w) => clip(w)).join('')}</span>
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
        <p class="sub">${count} of ${state.players.length} have voted. Nobody sees who wrote what until the end.</p>
        <div class="papers">${cards || '<div class="card"><h2>Nobody wrote anything.</h2><p>Bold strategy.</p></div>'}</div>
      </section>
      ${playersBox()}
    </div>`;
}

function resultsScreen() {
  const over = phase() === 'gameover';
  const winners = winningNotes();
  const winnerNames = [...new Set(winners.map((n) => nameOf(n.author)))].map(esc).join(' &amp; ');
  const sorted = [...state.notes].sort((a, b) => b.votes - a.votes);

  const banner = winners.length
    ? `<p class="scrawl">${winners.length > 1 ? "It's a tie!" : 'This round goes to'}</p><h2 class="winner-name">${winnerNames}</h2>`
    : '<h2>Nobody voted.</h2><p>No points. Shameful.</p>';

  const champs = state.players.filter((p) => p.score >= WIN_SCORE).map((p) => esc(p.name)).join(' &amp; ');
  const gameOverBanner = over ? `
    <div class="card champ">
      <p class="scrawl">and the winner is</p>
      <h1>${champs || 'Everyone?'}</h1>
      <p>${WIN_SCORE} points. No apologies.</p>
      ${isHost() ? '<button class="btn go big" data-act="new-game">Play again</button>' : `<p class="sub">Waiting for ${esc(nameOf(state.room.host))} to start another game.</p>`}
    </div>` : '';

  const cards = sorted.map((n) => {
    const won = winners.includes(n);
    return `
      <div class="paper ${won ? 'won' : ''}">
        <span class="paper-words">${n.words.map((w) => clip(w)).join('')}</span>
        <span class="by"><span class="scrawl">— ${esc(nameOf(n.author))}</span><b>${n.votes} vote${n.votes === 1 ? '' : 's'}</b></span>
        ${won ? '<span class="stamp">WINNER</span>' : ''}
      </div>`;
  }).join('');

  const next = over ? '' : isHost()
    ? '<button class="btn go big" data-act="start">Next round</button>'
    : `<p class="sub">${esc(nameOf(state.room.host))} starts the next round.</p>`;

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


// Solo play: no room, no timer, no votes. Just you and the words.
function soloScreen() {
  const { prompt, note, done } = state.solo;
  const top = `
    <header class="room-top">
      <a class="mini-logo" href="./" aria-label="Ransom Notes home">${cutout('RN')}</a>
      <span class="round-chip">Solo</span>
      <button class="linkish leave" data-act="solo-quit">Back</button>
    </header>`;

  if (done) {
    return `${top}
      <section class="solo">
        ${promptCard(prompt)}
        <div class="papers solo-paper">
          <div class="paper won">
            <span class="paper-words">${note.answer.map((w) => clip(w)).join('')}</span>
          </div>
        </div>
        <div class="solo-buttons">
          <button class="btn go big" data-act="solo-new">Another one</button>
          <button class="btn" data-act="solo-copy">Copy it</button>
          <button class="linkish" data-act="solo-edit">Keep fiddling</button>
        </div>
      </section>`;
  }

  const count = note.answer.length;
  return `${top}
    <section class="solo">
      ${promptCard(prompt)}
      ${noteBuilder(note, `
        <button class="btn small" data-act="solo-new">Skip</button>
        <span class="send-hint">${count ? `${count} word${count === 1 ? '' : 's'}` : 'Nothing yet'}</span>
        <button class="btn go" data-act="solo-done" ${count ? '' : 'disabled'}>Done</button>`)}
    </section>`;
}

function startSolo() {
  const clean = state.cleanPref;
  state.solo = { prompt: newPrompt(state.solo?.prompt, clean), note: { hand: makeHand(clean), answer: [] }, done: false };
  state.error = '';
  render();
  scrollTo(0, 0);
}

async function copySolo() {
  const text = `${state.solo.prompt}\n\n"${state.solo.note.answer.join(' ')}"`;
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied. Go on, send it to someone.');
  } catch {
    toast("Couldn't copy on this browser.");
  }
}


// ---------- 5. Talking to Supabase ----------

// Runs one of the game functions from supabase-setup.sql.
async function call(name, args = {}) {
  const { data, error } = await sb.rpc(name, { p_code: state.code, ...args });
  if (error) throw new Error(error.message);
  return data;
}

// Fetch everything I'm allowed to see. If several updates arrive at
// once, this only runs once more after the current fetch finishes.
let loading = null;
let loadAgain = false;
function refresh() {
  if (!state.code) return;
  if (loading) { loadAgain = true; return; }
  loading = (async () => {
    do {
      loadAgain = false;
      try { applyState(await call('get_state')); }
      catch (err) {
        if (/removed|closed/.test(err.message)) return goHome(err.message);
        showError(err);
      }
    } while (loadAgain && state.code);
  })().finally(() => { loading = null; });
}

function applyState(data) {
  serverOffset = Date.parse(data.now) - Date.now();
  state.room = data.room;
  state.players = data.players;
  state.notes = data.notes;
  state.myVote = data.myVote;
  // Keep my own unsaved word moves rather than jumping back to the saved copy.
  if (!unsavedEdits) state.hand = data.hand ? { ...data.hand, hand: data.hand.hand || [], answer: data.hand.answer || [] } : null;
  makeHandIfNeeded();
  hostAutopilot();
  render();
}

// Open a live line to the room. The database bumps the room row on every
// change, Realtime tells us, and we fetch the new state. "Presence" shows
// whose page is open, so we can tell when someone's gone quiet.
function connectToRoom(code) {
  if (channel) sb.removeChannel(channel);
  channel = sb.channel(`room-${code}`, { config: { presence: { key: state.uid } } });
  channel
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'rooms', filter: `code=eq.${code}` }, refresh)
    .on('presence', { event: 'sync' }, () => {
      state.here = new Set(Object.keys(channel.presenceState()));
      state.hereKnown = true;
      render();
    })
    .subscribe((status) => {
      if (status === 'SUBSCRIBED') {
        channel.track({ joined: Date.now() });
        refresh(); // catch anything we missed while connecting
      }
      render();
    });
}

function makeHandIfNeeded() {
  const round = state.room?.round;
  if (phase() !== 'writing' || state.hand?.round === round || me()?.sent) return;
  state.hand = { round, hand: makeHand(state.room.clean), answer: [] };
  unsavedEdits++;
  saveDraft();
}

// The host's browser quietly moves the game along: when everyone's done
// (or time runs out) it opens voting, then shows results. The database
// adds up the points itself.
function hostAutopilot() {
  if (!isHost() || !state.room) return;
  const { phase: current, round, deadline } = state.room;
  const late = deadline && now() > Date.parse(deadline) + 2500; // small grace so last-second notes land
  let from = null;
  if (current === 'writing' && (late || state.players.every((p) => p.sent))) from = 'writing';
  if (current === 'voting' && (late || !state.notes.length || state.players.every((p) => p.voted))) from = 'voting';

  const step = `${current}:${round}`;
  if (!from || hostDidStep === step) return;
  hostDidStep = step;
  call('advance', { p_from: from, p_seconds: VOTE_SECONDS }).catch((err) => { hostDidStep = ''; showError(err); });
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
  const { error } = await sb.rpc('create_room', { p_code: code, p_name: name });
  if (error) throw new Error(error.message);
  enterRoom(code);
  if (state.cleanPref) await setClean(true);
}

async function joinRoom(name, code) {
  name = rememberName(name);
  code = cleanCode(code);
  if (code.length < 4) throw new Error('Room codes are at least 4 letters.');
  const { error } = await sb.rpc('join_room', { p_code: code, p_name: name });
  if (error) throw new Error(error.message);
  enterRoom(code);
}

function enterRoom(code) {
  state.code = code;
  localStorage.setItem('rn_room', code);
  setRoomInUrl(code);
  connectToRoom(code);
  refresh();
}

// Keep ?room=CODE in the address bar so a refresh drops you back in.
function setRoomInUrl(code) {
  const url = new URL(location.href);
  if (code) url.searchParams.set('room', code);
  else url.searchParams.delete('room');
  history.replaceState(null, '', url);
}

function goHome(message = '') {
  if (channel) sb.removeChannel(channel);
  channel = null;
  Object.assign(state, { code: null, room: null, players: [], hand: null, notes: [], hereKnown: false, error: message });
  localStorage.removeItem('rn_room');
  setRoomInUrl(null);
  render();
}

async function setClean(on) {
  try {
    await call('set_clean', { p_on: on });
  } catch (err) {
    // The database is missing the family friendly update from supabase-setup.sql.
    if (/set_clean|schema cache/.test(err.message)) throw new Error('Family friendly mode needs the latest supabase-setup.sql run in Supabase.');
    throw err;
  }
}

function toggleClean() {
  if (state.code) return setClean(!state.room.clean);
  state.cleanPref = !state.cleanPref;
  localStorage.setItem('rn_clean', state.cleanPref ? '1' : '0');
  render();
}

async function leaveRoom() {
  await call('leave_room');
  goHome();
}

async function startRound() {
  hostDidStep = '';
  await call('start_round', { p_prompt: newPrompt(state.room.prompt, state.room.clean), p_seconds: WRITE_SECONDS });
}

// Move a word between my pile and my note. Shows instantly, then
// saves a moment later, so tapping fast doesn't spam the database.
function moveWord(from, to, index) {
  const note = state.solo ? state.solo.note : myNote();
  if (!note || (!state.solo && me()?.sent)) return;
  const source = [...note[from]];
  const target = [...note[to]];
  if (source[index] === undefined) return;
  target.push(...source.splice(index, 1));
  if (state.solo) {               // solo notes stay on this phone, nothing to save
    state.solo.note = { [from]: source, [to]: target };
    return render();
  }
  state.hand = { ...note, [from]: source, [to]: target };
  unsavedEdits++;
  render();
  clearTimeout(draftTimer);
  draftTimer = setTimeout(saveDraft, 400);
}

async function saveDraft() {
  clearTimeout(draftTimer);
  if (!state.hand) return;
  const { round, hand, answer } = state.hand;
  const edits = unsavedEdits;
  try {
    await call('save_hand', { p_round: round, p_hand: hand, p_answer: answer });
    unsavedEdits = Math.max(0, unsavedEdits - edits);
  } catch (err) { showError(err); }
}

function clearNote() {
  if (state.solo) {
    const { hand, answer } = state.solo.note;
    state.solo.note = { hand: [...hand, ...answer], answer: [] };
    return render();
  }
  const note = myNote();
  if (!note) return;
  state.hand = { ...note, hand: [...note.hand, ...note.answer], answer: [] };
  unsavedEdits++;
  render();
  saveDraft();
}

async function sendNote() {
  const words = myNote()?.answer || [];
  if (!words.length || me()?.sent) return;
  await call('send_note', { p_words: words });
  toast('Sealed and sent.');
}

async function castVote(noteId) {
  if (me()?.voted) return;
  state.myVote = noteId;
  await call('cast_vote', { p_note: noteId });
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
  await call('kick_player', { p_user: uid });
}

// Every button with data-act="…" runs one of these.
const actions = {
  start: startRound,
  'new-game': () => call('new_game'),
  pick: (btn) => moveWord('hand', 'answer', Number(btn.dataset.i)),
  unpick: (btn) => moveWord('answer', 'hand', Number(btn.dataset.i)),
  clear: clearNote,
  send: sendNote,
  vote: (btn) => castVote(Number(btn.dataset.note)),
  copy: copyInvite,
  leave: leaveRoom,
  rejoin: (btn) => joinRoom(state.form.name || 'Player', btn.dataset.code),
  kick: (btn) => kick(btn.dataset.uid),
  'make-host': (btn) => call('make_host', { p_user: btn.dataset.uid }).then(() => toast(`${nameOf(btn.dataset.uid)} is in charge now.`)),
  'take-host': () => call('take_host').then(() => toast("You're the host now.")),
  dismiss: () => { state.error = ''; render(); },
  'toggle-clean': toggleClean,
  solo: startSolo,
  'solo-new': startSolo,
  'solo-done': () => { state.solo.done = true; render(); scrollTo(0, 0); },
  'solo-edit': () => { state.solo.done = false; render(); },
  'solo-copy': copySolo,
  'solo-quit': () => { state.solo = null; render(); },
};

// Word taps are instant and local; everything else waits for the
// database and shows the buttons as disabled meanwhile.
const instant = new Set(['pick', 'unpick', 'clear', 'dismiss', 'copy', 'solo', 'solo-new', 'solo-done', 'solo-edit', 'solo-copy', 'solo-quit']);

async function run(task) {
  if (state.busy) return;
  state.busy = true;
  state.error = '';
  render();
  try {
    await task();
    refresh();
  } catch (err) {
    state.error = err?.message || String(err);
  } finally {
    state.busy = false;
    render();
  }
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
  if (!state.room || !['writing', 'voting'].includes(phase())) return;
  const left = secondsLeft();
  const timer = $('#timer');
  if (timer) {
    timer.textContent = left;
    timer.classList.toggle('hurry', left <= 10);
  }
  const round = state.room.round;
  if (phase() === 'writing' && left === 0 && autoSentRound !== round && !me()?.sent && myNote()?.answer.length) {
    autoSentRound = round;
    sendNote().then(refresh).catch(showError);
  }
  hostAutopilot();
}, 500);

// A slow safety net in case a live update ever goes missing.
setInterval(refresh, 15000);


// ---------- 8. Start up ----------

async function start() {
  render();
  if (!isConfigured()) return;
  try {
    sb = createClient(SUPABASE_URL, SUPABASE_KEY);
    let { data: { session } } = await sb.auth.getSession();
    if (!session) {
      const { data, error } = await sb.auth.signInAnonymously();
      if (error) throw error;
      session = data.session;
    }
    state.uid = session.user.id;
    state.ready = true;

    // Refreshed the page mid-game? Hop straight back in.
    const saved = localStorage.getItem('rn_room');
    const linked = state.form.code;
    if (saved && (!linked || linked === saved) && state.form.name) {
      await joinRoom(state.form.name, saved).catch(() => localStorage.removeItem('rn_room'));
    }
  } catch (err) {
    state.error = `Couldn't connect to Supabase (${err.message}). Check supabase-config.js and the README setup steps.`;
  }
  render();
}

start();
