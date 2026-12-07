// Helm's screens: sign in, your teams, and one chat per team with that team's Helm.
// Joining a team is opening its invite link and signing in. Nothing else.
const sb = window.supabase.createClient(window.HELM.url, window.HELM.key);
const FILES = window.HELM_FILES || '';   // this version's folder
const TOUCH = matchMedia('(pointer: coarse)').matches;
const toastEl = document.getElementById('toast');

const state = {
  ready: false, session: null, me: null,
  teams: [],                 // the teams I am in
  team: null,                // the id of the one that is open
  members: new Map(),        // team id -> [{ person, handle, role, name, avatar }]
  threads: new Map(),        // team id -> { asks, items, reactions }
  unread: new Set(),         // team ids with something new since they were last open
  invite: null,              // { token, team, invited_by } while an invite link is being followed
  sheet: null,               // 'invite' | 'new-team' | null
  link: null,                // the invite link being shown
  fresh: new Map(),          // message id -> when it arrived, so it can come in with a flourish
  busy: false,
  // Only in the Mac app: the Helm on this computer, which is yours alone.
  local: { on: false, tier: 1, approval: 'manual', claude: true, connected: false, history: [], cards: [], thinking: false, unread: false },
};
const LOCAL = 'local';   // stands in for a team's id when your own Helm's chat is open

// ---------------------------------------------------------------- small helpers

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid);
  return el;
}
const svg = (inner, size = 18) => { const s = h('span', { 'aria-hidden': 'true', style: 'line-height:0;display:inline-grid' }); s.innerHTML = `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`; return s; };
const ICON = {
  thumb: '<path d="M7 10v11"/><path d="M15 5.9 14 10h5.8a2 2 0 0 1 1.9 2.5l-2.3 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.8a2 2 0 0 0 1.8-1.1L12 2a3.1 3.1 0 0 1 3 3.9Z"/>',
  sent: '<path d="M21.5 2.5 2.5 10l7.5 3.5 3.5 7.5 8-18.5Z" fill="currentColor"/>',
  up: '<path d="M12 19V5M5.5 11.5 12 5l6.5 6.5"/>',
  clip: '<path d="m21 11-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.9-8.9a3.7 3.7 0 0 1 5.2 5.2l-8.8 8.8a1.8 1.8 0 0 1-2.6-2.6l8-8"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"/><path d="M14 3v5h5"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
};

let toastTimer;
function toast(message, bad = false) {
  toastEl.textContent = message; toastEl.className = bad ? 'bad' : ''; toastEl.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { toastEl.hidden = true; }, bad ? 6000 : 2500);
}
async function call(promise) {
  const { data, error } = await promise;
  if (error) throw new Error(error.message || 'Helm could not do that');
  return data;
}
async function act(fn) {
  if (state.busy) return;
  state.busy = true;
  try { await fn(); } catch (err) { toast(err.message, true); }
  state.busy = false;
}
const store = {   // survives the trip to Google and back; fine if the browser refuses it
  get: (k) => { try { return sessionStorage.getItem(k) || localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { sessionStorage.setItem(k, v); localStorage.setItem(k, v); } catch { /* private window */ } },
  drop: (k) => { try { sessionStorage.removeItem(k); localStorage.removeItem(k); } catch { /* private window */ } },
};
const time = (iso) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

// A person's picture: the one they chose, or a coloured circle with their initial. Helm's is the wheel.
const faces = new Map();
function avatar(person, size = 22) {
  const style = `width:${size}px;height:${size}px;font-size:${Math.round(size * 0.5)}px`;
  if (!person) return h('img', { class: 'avatar', src: FILES + 'brand/mark.svg', alt: 'Helm', style });
  if (person.avatar && faces.get(person.avatar)) return h('img', { class: 'avatar', src: faces.get(person.avatar), alt: person.name, style });
  if (person.avatar && !faces.has(person.avatar)) {
    faces.set(person.avatar, null);
    sb.storage.from('attachments').download(person.avatar).then(({ data }) => { if (data) { faces.set(person.avatar, URL.createObjectURL(data)); draw(); } else faces.delete(person.avatar); });
  }
  let hue = 0; for (const ch of person.name || '?') hue = (hue * 31 + ch.charCodeAt(0)) % 360;
  return h('span', { class: 'avatar', style: `${style};background:hsl(${hue} 45% 42%)`, role: 'img', 'aria-label': person.name }, (person.name || '?').slice(0, 1).toUpperCase());
}

// ---------------------------------------------------------------- the Helm on this computer
// The Mac app runs it and passes messages both ways. Nothing here exists on the web or the phone.

const MAC = window.HELM_SHELL?.platform === 'mac' && window.webkit?.messageHandlers?.helm;
let localSeq = 0;
const localWaiting = new Map();
function local(op, args = {}, patience = 0) {
  if (!MAC) return Promise.reject(new Error('only in the Mac app'));
  return new Promise((done, fail) => {
    const id = ++localSeq;
    localWaiting.set(id, { done, fail });
    if (patience) setTimeout(() => { if (localWaiting.delete(id)) fail(new Error('the Helm on this computer did not answer')); }, patience);
    MAC.postMessage({ ask: 'local', id, op, args });
  });
}
// Everything the Helm on this computer says comes in here: answers to what was asked, and things it
// brings up by itself.
window.helmLocal = (line) => {
  if (line.id != null) { const w = localWaiting.get(line.id); localWaiting.delete(line.id); if (w) (line.ok ? w.done(line.result) : w.fail(new Error(line.error || 'that did not work'))); return; }
  if (line.event === 'note') { tookLocal(line); if (state.team !== LOCAL) state.local.unread = true; draw(); if (state.team === LOCAL) toBottom(); }
  if (line.event === 'notify') notifyMac('Your Helm', line.text, LOCAL);
  if (line.event === 'ready' && state.session) startLocal(state.session);       // it was restarted: hand it the sign-in again
  if (line.event === 'gone') { state.local.thinking = false; for (const w of localWaiting.values()) w.fail(new Error('the Helm on this computer stopped; it is starting again')); localWaiting.clear(); draw(); }
};
// A notification on the Mac's own screen. The app shows it only while you are not looking at Helm,
// and pressing it opens the chat it came from.
function notifyMac(title, body, team) { if (MAC && body) MAC.postMessage({ ask: 'notify', title, body: String(body).slice(0, 300), team }); }
window.helmOpen = (team) => { if (team === LOCAL ? state.local.on : state.teams.some((t) => t.id === team)) open(team); };
function tookHello(hi) { Object.assign(state.local, { tier: hi.tier === 2 ? 2 : 1, approval: hi.approval === 'semi' ? 'semi' : 'manual', claude: hi.claude !== false, connected: !!hi.connected, history: hi.history || [], cards: hi.cards || [] }); }
function tookLocal(r) {
  if (r?.message && !state.local.history.some((m) => m.at === r.message.at && m.text === r.message.text)) state.local.history.push(r.message);
  if (r?.cards) state.local.cards = r.cards;
}
const handSession = (session) => local('session', session ? { accessToken: session.access_token, expiresAt: session.expires_at * 1000, userId: session.user.id } : {}).catch(() => {});
async function startLocal(session) {
  if (!MAC) return;
  await handSession(session);
  try { const hi = await local('hello', {}, 20000); state.local.on = true; tookHello(hi); }
  catch { /* the app has not started it yet; it says so when it has */ }
  draw();
  // Without Claude Code it waits, looking again every few seconds, and turns on by itself once it is there.
  clearTimeout(startLocal.again);
  if (state.local.on && !state.local.claude) startLocal.again = setTimeout(() => { if (state.session) startLocal(state.session); }, 6000);
}
function sayLocal(body) {
  const mine = { who: 'you', text: body, at: new Date().toISOString() };
  state.local.history.push(mine); state.local.thinking = true;
  draw(); toBottom();
  local('say', { text: body }).then((r) => { tookLocal(r); }, (err) => toast(err.message, true)).finally(() => { state.local.thinking = false; draw(); toBottom(); });
}
// One button does what your Helm is asking to do. Nothing it asks for happens without it.
function decide(card, yes) {
  state.local.cards = state.local.cards.filter((c) => c.id !== card.id); draw();
  local(yes ? 'approve' : 'deny', { id: card.id }).then((r) => { tookLocal(r); draw(); toBottom(); }, (err) => { toast(err.message, true); local('hello').then((hi) => { state.local.cards = hi.cards || []; draw(); }, () => {}); });
}
// How much the Helm on this Mac does. It starts at the first: the app is your team chats and no more.
const TIERS = [
  [1, 'Just messaging', 'Helm on this Mac is your team chats, the same as on your phone.'],
  [2, 'Your own Helm', 'A manager of your own on this Mac. It keeps track of your projects, tasks and Claude chats, reads what your teams send you, and can message a team or open and message a Claude chat for you. In manual it can only ask you with a button; you can switch it to semi-auto later.'],
];
function setTier(tier) {
  state.local.changing = true; draw();
  local('setTier', { tier }, 60000).then((hi) => { tookHello(hi); }, (err) => toast(err.message, true)).finally(() => { state.local.changing = false; shell.sheetKey = null; draw(); if (state.session) startLocal(state.session); });
}
function setApproval(approval) {
  state.local.approval = approval; draw();
  local('setApproval', { approval }, 20000).then((hi) => { tookHello(hi); shell.sheetKey = null; draw(); toast(approval === 'semi' ? 'Semi-auto: your Helm goes by your preferences' : 'Manual: your Helm asks before anything'); }, (err) => { toast(err.message, true); if (state.session) startLocal(state.session); });
}
function tierChoices() {
  const l = state.local;
  return h('div', { class: 'stack levels' },
    TIERS.map(([n, title, about]) => h('button', { class: 'level', disabled: !!l.changing, 'aria-pressed': String(l.tier === n), onclick: () => { if (l.tier !== n) setTier(n); } }, h('strong', {}, title), h('span', { class: 'quiet small' }, about))),
    // Said before it is done, because it changes something outside Helm.
    h('p', { class: 'small quiet' }, l.changing ? 'One moment…' : l.tier === 2
      ? 'Your own Helm is connected to Claude Code on this Mac: every Claude chat has a Helm tool, and Claude tells Helm when a chat finishes or is waiting for you. Choosing "Just messaging" takes both out again.'
      : 'Choosing "Your own Helm" connects it to Claude Code on this Mac: every Claude chat gets a Helm tool, and Claude tells Helm when a chat finishes or is waiting for you. Nothing else in your Claude setup is touched, and going back takes both out again.'));
}
function localThread() {
  const l = state.local;
  if (l.tier < 2) return [h('div', { class: 'choose' }, h('h2', {}, 'Your Helm on this Mac'), tierChoices())];
  if (!l.claude) return [h('div', { class: 'empty' }, h('img', { src: FILES + 'brand/mark.svg', alt: '' }),
    h('p', {}, 'Your own Helm works through Claude Code, and Claude Code is not on this Mac yet.'),
    h('button', { class: 'big clay', style: 'width:auto;padding:12px 24px', onclick: () => { location.href = 'https://claude.com/product/claude-code'; } }, 'Get Claude Code'),
    h('p', { class: 'small' }, 'Install it and open it once to sign in. This turns on by itself.'),
    h('button', { class: 'plain small', onclick: () => setTier(1) }, 'Go back to just messaging'))];
  if (!l.history.length && !l.cards.length) return [h('div', { class: 'empty' }, h('img', { src: FILES + 'brand/mark.svg', alt: '' }), h('p', {}, 'This is your own Helm, on this Mac. Only you see this chat. Tell it things in your own words: what to remember, what to do next, what to pass to a chat or a team. Ask it what is next.'))];
  // What it wants your say on sits in the conversation where it came up, as a message from it with the buttons under it.
  const said = (m) => (m.who === 'you' ? h('div', { class: 'msg mine' }, h('div', { class: 'text' }, linked(m.text)))
    : h('div', { class: 'msg' }, h('div', { class: 'who' }, avatar(null, 22), h('span', {}, 'Your Helm'), h('span', { class: 'when' }, time(m.at))), h('div', { class: 'text' }, linked(m.text))));
  const asks = (c) => h('div', { class: 'msg approve' }, h('div', { class: 'who' }, avatar(null, 22), h('span', {}, 'Your Helm'), h('span', { class: 'when' }, time(c.at))),
    h('div', { class: 'text' }, c.summary), c.why ? h('div', { class: 'quiet small' }, c.why) : null,
    h('div', { class: 'choice' }, h('button', { class: 'big clay', onclick: () => decide(c, true) }, 'Approve'), h('button', { class: 'plain', onclick: () => decide(c, false) }, 'Don\'t')));
  return [
    ...[...l.history.map((m) => ({ at: m.at, el: () => said(m) })), ...l.cards.map((c) => ({ at: c.at, el: () => asks(c) }))].sort((x, y) => new Date(x.at) - new Date(y.at)).map((x) => x.el()),
    l.thinking ? h('div', { class: 'msg' }, h('div', { class: 'under' }, 'Your Helm is on it…')) : null,
  ].filter(Boolean);
}

// ---------------------------------------------------------------- loading

const who = (teamId, personId) => (state.members.get(teamId) || []).find((m) => m.person === personId) || null;

async function loadTeams() {
  const [teams, memberships, people] = await Promise.all([
    call(sb.from('teams').select('id, name, worker_seen_at, machine_state').order('created_at')),
    call(sb.from('memberships').select('team_id, person, handle, role').order('joined_at')),
    call(sb.from('people').select('id, name, avatar, for_every_team')),
  ]);
  const byId = new Map(people.map((p) => [p.id, p]));
  state.me = byId.get(state.session.user.id) || state.me;
  state.mayMake = !!(await sb.rpc('may_make_teams')).data;
  state.teams = teams;
  state.members = new Map(teams.map((t) => [t.id, memberships.filter((m) => m.team_id === t.id).map((m) => ({ ...m, ...(byId.get(m.person) || { name: 'Someone' }) }))]));
  if (state.team && state.team !== LOCAL && !teams.some((t) => t.id === state.team)) state.team = null;
}

async function loadThread(teamId) {
  const [asks, items, reactions] = await Promise.all([
    call(sb.from('asks').select('*').eq('team_id', teamId).order('created_at', { ascending: false }).limit(100)),
    call(sb.from('items').select('*').eq('team_id', teamId).order('created_at', { ascending: false }).limit(100)),
    call(sb.from('reactions').select('*').eq('team_id', teamId).order('created_at')),
  ]);
  const before = state.threads.get(teamId);
  if (before) {
    const had = new Set(before.items.map((i) => i.id));
    for (const i of items) if (!had.has(i.id)) {
      state.fresh.set(i.id, Date.now()); if (teamId !== state.team) state.unread.add(teamId);
      // Helm decided, for this person and this message, whether it is worth interrupting them.
      if (i.notify) notifyMac([state.teams.find((t) => t.id === teamId)?.name, i.from_person ? who(teamId, i.from_person)?.name : null].filter(Boolean).join(' · ') || 'Helm', i.text || 'Sent you a file', teamId);
    }
  }
  const sending = (before?.asks || []).filter((a) => a.local);       // shown at once, until the hub has them
  state.threads.set(teamId, { asks: [...sending, ...asks], items, reactions });
}

async function refresh() {
  if (!state.session) return;
  await loadTeams();
  await Promise.all(state.teams.map((t) => loadThread(t.id)));
  draw();
}

let channel, timer, queued;
const soon = () => { clearTimeout(queued); queued = setTimeout(() => refresh().catch(() => {}), 150); };
function startLive() {
  stopLive();
  channel = sb.channel('mine');
  for (const table of ['items', 'asks', 'reactions', 'memberships']) channel.on('postgres_changes', { event: '*', schema: 'public', table }, soon);
  channel.subscribe();
  timer = setInterval(() => refresh().catch(() => {}), 10000);   // covers a dropped connection
}
function stopLive() { if (channel) sb.removeChannel(channel); clearInterval(timer); channel = null; }

async function enter(session) {
  state.session = session;
  if (!session) { stopLive(); state.ready = true; state.teams = []; state.team = null; state.local = { on: false, tier: 1, approval: 'manual', claude: true, connected: false, history: [], cards: [], thinking: false, unread: false }; if (MAC) handSession(null); return draw(); }
  // Anyone a team's owner added by email is in as soon as they sign in. No link needed.
  const letIn = sb.rpc('join_allowed').then(({ data }) => data || [], () => []);
  await Promise.all([letIn.then(loadTeams), startLocal(session)]);
  { const added = await letIn; if (added.length) { state.team = added[0]; toast(`You are in ${state.teams.find((t) => t.id === added[0])?.name || 'the team'}`); } }
  // Following an invite link: signing in is all it takes.
  const token = store.get('helm-join');
  if (token) {
    store.drop('helm-join'); state.invite = null;
    try { state.team = await call(sb.rpc('join_team', { token })); await loadTeams(); toast(`You are in ${state.teams.find((t) => t.id === state.team)?.name || 'the team'}`); }
    catch (err) { toast(err.message, true); }
    history.replaceState(null, '', location.pathname);
  }
  if (!state.team) state.team = store.get('helm-team') || null;
  if (!(state.team === LOCAL && state.local.on) && !state.teams.some((t) => t.id === state.team)) state.team = window.matchMedia('(max-width: 720px)').matches && state.teams.length !== 1 ? null : state.teams[0]?.id || null;
  await Promise.all(state.teams.map((t) => loadThread(t.id)));
  state.ready = true;
  startLive();
  // In the phone app: ask it for notifications, and register this phone under whoever is signed in.
  if (window.HELM_SHELL && window.webkit?.messageHandlers?.helm) {
    window.helmPushToken = (token, environment) => { state.pushToken = token; sb.rpc('register_push_token', { token, environment }).then(() => {}, () => {}); };
    window.webkit.messageHandlers.helm.postMessage({ ask: 'notifications' });
  }
  draw(); toBottom();
}

// ---------------------------------------------------------------- doing things

async function signOut() {
  if (state.pushToken) await sb.rpc('forget_push_token', { token: state.pushToken }).then(() => {}, () => {});
  await sb.auth.signOut();
}
function signIn() {
  // Inside the phone app, Google sign-in is done by the app itself and handed back here.
  if (window.webkit?.messageHandlers?.helm && window.HELM_SHELL) return window.webkit.messageHandlers.helm.postMessage({ ask: 'signin' });
  return act(async () => { await call(sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: location.origin + location.pathname } })); });
}
function open(teamId) {
  state.team = teamId; state.unread.delete(teamId);
  if (teamId === LOCAL) state.local.unread = false;
  if (teamId) store.set('helm-team', teamId);
  draw(); restoreDraft(); toBottom();
  if (!TOUCH) shell?.box.focus({ preventScroll: true });   // on a phone, the keyboard comes up when you tap the box, not before
}
// What you had typed for this team is kept as you type, so nothing (not even a new version of the
// screens arriving) can lose it.
function restoreDraft() {
  if (!shell) return;
  shell.box.value = (state.team && store.get(`helm-draft-${state.team}`)) || '';
  // An empty box keeps its natural one-line height; one with text is measured once it is on the page.
  shell.box.style.height = '';
  if (shell.box.value) requestAnimationFrame(() => { shell.box.style.height = 'auto'; shell.box.style.height = `${Math.min(shell.box.scrollHeight, 160)}px`; });
  drawFiles(); ready();
}
// ---------------------------------------------------------------- files

// What is waiting to go with your next message, per team. Kept only until it is sent.
const pending = new Map();
const waitingFiles = () => pending.get(state.team) || [];
const ready = () => { if (shell) shell.send.disabled = !(shell.box.value.trim() || waitingFiles().length); };
function addFiles(list) {
  const teamId = state.team, files = [...(list || [])].filter((f) => f && f.size != null);
  if (!files.length) return;
  if (!teamId || teamId === LOCAL) return toast('Files go to a team. Open a team first.', true);
  const have = [...waitingFiles()];
  for (const f of files) {
    if (f.size > 20 * 1024 * 1024) { toast(`${f.name} is over 20 MB, which is the most Helm takes.`, true); continue; }
    if (have.length >= 10) { toast('Ten files at a time is the most.', true); break; }
    have.push({ file: f, name: f.name || 'file', type: f.type || '', preview: /^(image|video)\//.test(f.type || '') ? URL.createObjectURL(f) : null });
  }
  pending.set(teamId, have); drawFiles(); ready();
  if (!TOUCH) shell?.box.focus({ preventScroll: true });
}
function drawFiles() {
  if (!shell) return;
  const files = waitingFiles();
  shell.files.hidden = !files.length;
  shell.files.replaceChildren(...files.map((f, i) => h('span', { class: 'chip' }, f.preview ? h('img', { src: f.preview, alt: '' }) : svg(ICON.file, 18), h('span', { class: 'name' }, f.name),
    h('button', { class: 'tap', 'aria-label': `Take ${f.name} off`, onclick: () => { const left = waitingFiles().filter((_, j) => j !== i); pending.set(state.team, left); drawFiles(); ready(); } }, svg(ICON.x, 14)))));
}
// A file someone sent. Pictures show in the chat; anything else is a name you press to open.
const players = new Map();   // path -> the video player for it
const shown = new Map();   // path -> a picture's or video's address on this page, or null while it loads
// A message's words, with every web address in them made into a link that opens in the browser.
function linked(text) {
  const out = []; let last = 0;
  for (const m of String(text || '').matchAll(/\b(?:https?:\/\/|www\.)[^\s<>"']+/g)) {
    const url = m[0].replace(/[.,;:!?)\]]+$/, '');
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(h('a', { href: /^www\./.test(url) ? `https://${url}` : url, target: '_blank', rel: 'noopener noreferrer' }, url));
    last = m.index + url.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
function openFile(a) {
  if (a.local) return;
  call(sb.storage.from('attachments').createSignedUrl(a.path, 120, { download: a.name || true })).then((d) => { h('a', { href: d.signedUrl, target: '_blank', rel: 'noopener' }).click(); }, (err) => toast(err.message, true));
}
function filesOf(m) {
  const list = m.attachments || [];
  if (!list.length) return null;
  return h('div', { class: 'files' }, list.map((a) => {
    const picture = (a.type || '').startsWith('image/');
    const video = (a.type || '').startsWith('video/');
    if (picture && a.preview) return h('img', { class: 'pic', src: a.preview, alt: a.name });
    // A video plays where it is. It is streamed from a short-lived address, not fetched whole first.
    if (video && a.preview) return h('video', { class: 'pic', src: a.preview, controls: true, preload: 'metadata', playsinline: true, title: a.name });
    if (video && !a.local) {
      if (!shown.has(a.path)) { shown.set(a.path, null); sb.storage.from('attachments').createSignedUrl(a.path, 6 * 3600).then(({ data }) => { if (data?.signedUrl) { shown.set(a.path, data.signedUrl); draw(); } else shown.delete(a.path); }); }
      // The same player is kept across redraws, so a new message arriving does not stop a video that is playing.
      if (shown.get(a.path)) { if (!players.has(a.path)) players.set(a.path, h('video', { class: 'pic', src: shown.get(a.path), controls: true, preload: 'metadata', playsinline: true, title: a.name })); return players.get(a.path); }
    }
    if (picture && !a.local) {
      if (!shown.has(a.path)) { shown.set(a.path, null); sb.storage.from('attachments').download(a.path).then(({ data }) => { if (data) { shown.set(a.path, URL.createObjectURL(data)); draw(); } else shown.delete(a.path); }); }
      if (shown.get(a.path)) return h('img', { class: 'pic', src: shown.get(a.path), alt: a.name, title: a.name, onclick: () => openFile(a) });
    }
    return h('button', { class: 'chip', onclick: () => openFile(a) }, svg(ICON.file, 18), h('span', { class: 'name' }, a.name || 'file'));
  }));
}

function send() {
  const box = document.querySelector('.composer textarea');
  const body = (box?.value || '').trim(), teamId = state.team;
  const files = teamId === LOCAL ? [] : waitingFiles();
  if ((!body && !files.length) || !teamId) return;
  if (teamId === LOCAL) { if (state.local.thinking || !state.local.claude || state.local.tier < 2) return; box.value = ''; box.style.height = ''; store.drop(`helm-draft-${teamId}`); return sayLocal(body); }
  // Show it in the chat at once, so sending feels instant. It is swapped for the real one when the hub has it.
  const local = { id: `local-${crypto.randomUUID()}`, local: true, team_id: teamId, person: state.me.id, text: body, state: 'waiting', created_at: new Date().toISOString(),
    attachments: files.map((f) => ({ name: f.name, type: f.type, preview: f.preview, local: true })) };
  const thread = state.threads.get(teamId) || { asks: [], items: [], reactions: [] };
  state.threads.set(teamId, { ...thread, asks: [local, ...thread.asks] });
  box.value = ''; box.style.height = '';
  store.drop(`helm-draft-${teamId}`);
  pending.delete(teamId); drawFiles();
  if (TOUCH) box.blur();   // on a phone, put the keyboard away so the answer is not hidden
  draw(); toBottom();
  const drop = () => { const t = state.threads.get(teamId); state.threads.set(teamId, { ...t, asks: t.asks.filter((a) => a.id !== local.id) }); };
  // Files go up first, into the team's own folder, then the message that carries them.
  (async () => {
    const attachments = [];
    for (const f of files) {
      const path = `${teamId}/${crypto.randomUUID()}/${(f.name || 'file').replace(/[^\w.\- ]+/g, '_').slice(-120)}`;
      await call(sb.storage.from('attachments').upload(path, f.file, { contentType: f.type || 'application/octet-stream' }));
      attachments.push({ path, name: f.name, type: f.type });
    }
    await call(sb.rpc('ask', { team: teamId, body, attachments }));
  })().then(async () => { drop(); await loadThread(teamId); draw(); toBottom(); },
    (err) => { drop(); if (!box.value) box.value = body; if (files.length && !waitingFiles().length) pending.set(teamId, files); draw(); drawFiles(); ready(); toast(`That did not send. ${err.message}`, true); });
}

// ---------------------------------------------------------------- screens

// Not signed in. With an invite link: who invited you to what, and one button.
function gate() {
  const inv = state.invite;
  return h('main', { class: 'single' },
    h('img', { class: 'mark', src: FILES + 'brand/mark.svg', alt: '' }),
    inv ? [h('h1', {}, `Join ${inv.team}`), h('p', { class: 'quiet' }, `${inv.invited_by} invited you. Sign in with the Google account they added.`)]
        : [h('h1', {}, 'Helm'), h('p', { class: 'quiet' }, 'One chat for your whole team.')],
    h('button', { class: 'big', onclick: signIn }, 'Continue with Google'),
    window.HELM.local ? h('form', { class: 'stack', onsubmit: (e) => { e.preventDefault(); const f = e.target; act(async () => { await call(sb.auth.signInWithPassword({ email: f.email.value.trim(), password: f.password.value })); }); } },
      h('p', { class: 'quiet small' }, 'Test hub: sign in with a test account'),
      h('input', { class: 'field', name: 'email', type: 'email', placeholder: 'Email', 'aria-label': 'Email', autocomplete: 'username' }),
      h('input', { class: 'field', name: 'password', type: 'password', placeholder: 'Password', 'aria-label': 'Password', autocomplete: 'current-password' }),
      h('button', { class: 'big clay' }, 'Sign in')) : null,
    h('p', { class: 'quiet small' }, 'Tell Helm what you need. It answers, passes messages and tasks to the right person on your team, and keeps track of who is doing what.'),
    h('p', { class: 'small' }, h('a', { href: FILES + 'privacy.html', style: 'color:inherit' }, 'Privacy')));
}

// Signed in, in no team yet: make one by naming it.
function firstTeam() {
  return h('main', { class: 'single' },
    h('img', { class: 'mark', src: FILES + 'brand/mark.svg', alt: '' }),
    h('h1', {}, `Welcome, ${(state.me?.name || '').split(' ')[0] || 'you'}`),
    state.mayMake ? [h('p', { class: 'quiet' }, 'Make a team by naming it. Then send its link to whoever should be in it.'), newTeamForm(),
        h('p', { class: 'quiet small' }, 'Were you sent a link? Open it and you are in.')]
      : h('p', { class: 'quiet' }, 'You are not in a team yet. Ask whoever runs your team to add the email you signed in with.'),
    h('button', { class: 'plain small', onclick: signOut }, 'Sign out'));
}
function newTeamForm() {
  // While the team is being made the button says so and cannot be pressed twice, and the name stays put.
  return h('form', { class: 'stack', onsubmit: async (e) => {
      e.preventDefault();
      const form = e.target, name = form.team.value.trim(), button = form.querySelector('button');
      if (!name || button.disabled) return;
      button.disabled = true; form.team.readOnly = true; button.textContent = 'Making the team…';
      try {
        const id = await call(sb.rpc('create_team', { team_name: name }));
        state.sheet = null; await refresh(); open(id); showInvite();
      } catch (err) {
        toast(err.message, true);
        button.disabled = false; form.team.readOnly = false; button.textContent = 'Make the team';
      }
    } },
    h('input', { class: 'field', name: 'team', placeholder: 'Team name', 'aria-label': 'Team name', maxLength: 80, autofocus: true }),
    h('button', { class: 'big clay' }, 'Make the team'));
}

async function showInvite() {
  const role = who(state.team, state.me.id)?.role;
  state.link = null; state.allowed = null; state.sheet = 'invite'; draw();
  if (role !== 'owner') return;
  loadAllowed();
  try { state.link = `${location.origin}${location.pathname}?join=${await call(sb.rpc('create_invite', { team: state.team }))}`; draw(); }
  catch (err) { toast(err.message, true); }
}

// Who may use this team's link: only the addresses its owner adds here.
async function loadAllowed() { try { state.allowed = await call(sb.rpc('allowed_emails', { team: state.team })); } catch (err) { toast(err.message, true); } draw(); }
function allowForm() {
  const add = (e) => { e.preventDefault(); const f = e.target, email = f.email.value.trim(); if (!email) return;
    act(async () => { await call(sb.rpc('allow_email', { team: state.team, email })); f.email.value = ''; await loadAllowed(); }); };
  return [
    h('p', { class: 'quiet' }, 'Add the email each person signs in to Google with. They are in as soon as they sign in to Helm.'),
    h('div', { class: 'stack' }, (state.allowed || []).map((a) => h('div', { class: 'row' }, h('span', { class: 'name small' }, a.email),
      a.joined ? h('span', { class: 'quiet small', style: 'flex:none' }, 'joined')
        : h('button', { class: 'tap', 'aria-label': `Take ${a.email} off`, onclick: () => act(async () => { await call(sb.rpc('disallow_email', { team: state.team, email: a.email })); await loadAllowed(); }) }, svg(ICON.x, 16))))),
    h('form', { class: 'row', onsubmit: add }, h('input', { class: 'field', name: 'email', type: 'email', placeholder: 'name@gmail.com', 'aria-label': 'Email to add', autocomplete: 'off', style: 'flex:1;min-width:0' }),
      h('button', { class: 'big', style: 'width:auto;padding:12px 18px;font-size:16px' }, 'Add')),
  ];
}

// An owner takes someone out of the team. The first press asks, the second does it.
function removeMember(m) {
  if (state.removing !== m.person) { state.removing = m.person; return draw(); }
  state.removing = null;
  act(async () => { await call(sb.rpc('remove_member', { team: state.team, who: m.person })); await refresh(); toast(`${m.name || 'They'} is out of the team`); });
}

function sheet() {
  if (!state.sheet) return null;
  const close = () => { state.sheet = null; state.removing = null; draw(); };
  const team = state.teams.find((t) => t.id === state.team);
  const card = state.sheet === 'local' ? [h('h2', {}, 'Your Helm on this Mac'), tierChoices(), h('button', { class: 'plain', onclick: close }, 'Done')]
    : state.sheet === 'new-team'
    ? [h('h2', {}, 'New team'), newTeamForm(), h('button', { class: 'plain', onclick: close }, 'Cancel')]
    : [h('h2', {}, team?.name || ''),
       state.link ? [
         allowForm(),
         h('p', { class: 'quiet' }, 'This link takes them to Helm. You are told when each one joins.'),
         h('div', { class: 'linkbox' }, state.link),
         h('button', { class: 'big clay', onclick: () => (navigator.share ? navigator.share({ title: `Join ${team.name} on Helm`, url: state.link }).catch(() => {}) : navigator.clipboard.writeText(state.link).then(() => toast('Link copied'), () => toast('Could not copy', true))) }, navigator.share ? 'Share the link' : 'Copy the link'),
         navigator.share ? h('button', { class: 'plain', onclick: () => navigator.clipboard.writeText(state.link).then(() => toast('Link copied'), () => toast('Could not copy', true)) }, 'Copy it instead') : null,
       ] : who(state.team, state.me.id)?.role === 'owner' ? h('p', { class: 'quiet' }, 'Making the link…') : h('p', { class: 'quiet' }, 'Ask an owner of this team for its invite link.'),
       h('div', { class: 'stack' }, (state.members.get(state.team) || []).map((m) => h('div', { class: 'row' }, avatar(m, 30), h('span', { class: 'name' }, m.name), m.role === 'owner' ? h('span', { class: 'quiet small', style: 'flex:none' }, 'owner')
         : who(state.team, state.me.id)?.role === 'owner' ? h('button', { class: 'plain small', style: 'flex:none;color:var(--bad)', onclick: () => removeMember(m) }, state.removing === m.person ? `Remove ${(m.name || 'them').split(' ')[0]}?` : 'Remove') : null))),
       h('button', { class: 'plain', onclick: close }, 'Done')];
  return h('div', { class: 'sheet', onclick: (e) => { if (e.target === e.currentTarget) close(); } }, h('div', { class: 'card', role: 'dialog', 'aria-modal': 'true' }, card));
}

function bubble(m, teamId, thread) {
  if (m.mine) {
    const marks = thread.reactions.filter((r) => r.ask === m.id || r.about_ask === m.id);
    const sent = marks.filter((r) => r.kind === 'sent').map((r) => who(teamId, r.to_person)).filter(Boolean);
    const thumbs = [...new Map(marks.filter((r) => r.kind === 'thumbs-up').map((r) => [r.person || 'helm', r.person ? who(teamId, r.person) : null])).values()];
    const team = state.teams.find((t) => t.id === teamId);
    const on = team?.worker_seen_at && Date.now() - new Date(team.worker_seen_at).getTime() < 90_000;
    return h('div', { class: 'msg mine' }, m.text ? h('div', { class: 'text' }, linked(m.text)) : null, filesOf(m),
      sent.length || thumbs.length || m.state !== 'settled' ? h('div', { class: 'under' },
        sent.length ? h('span', { class: 'mark', role: 'img', 'aria-label': `Sent to ${sent.map((p) => p.name).join(', ')}` }, svg(ICON.sent, 14), h('span', { class: 'faces' }, sent.map((p) => avatar(p, 20)))) : null,
        thumbs.length ? h('span', { class: 'mark', role: 'img', 'aria-label': `Thumbs up: ${thumbs.map((p) => (p ? p.name : 'Helm')).join(', ')}` }, svg(ICON.thumb, 14), h('span', { class: 'faces' }, thumbs.map((p) => avatar(p, 20)))) : null,
        m.state !== 'settled' ? h('span', {}, on ? 'Helm is on it…' : team?.machine_state === 'failed' ? 'This team\'s Helm could not start. Tell Emilio.' : 'Helm is starting up for this team…') : null) : null);
  }
  const from = m.from_person ? who(teamId, m.from_person) : null;
  const mine = thread.reactions.some((r) => r.item === m.id && r.person === state.me.id);
  const age = state.fresh.has(m.id) ? Date.now() - state.fresh.get(m.id) : null;
  const arriving = age != null && age < 4000;
  return h('div', { class: `msg${arriving ? ' arrive' : ''}`, style: arriving ? `animation-delay:-${age}ms` : null },
    h('div', { class: 'who' }, avatar(from, 22), h('span', {}, from ? from.name : 'Helm'), h('span', { class: 'when' }, time(m.created_at))),
    m.text ? h('div', { class: 'text' }, linked(m.text)) : null, filesOf(m),
    h('div', { class: 'under' }, h('button', { class: `tap${mine ? ' on' : ''}`, disabled: mine, 'aria-pressed': String(mine), 'aria-label': 'Thumbs up', title: 'Thumbs up',
      onclick: () => act(async () => { thread.reactions.push({ item: m.id, person: state.me.id, kind: 'thumbs-up' }); draw(); await call(sb.rpc('react', { item_id: m.id })); }) }, svg(ICON.thumb, 18))));
}

// ---------------------------------------------------------------- drawing
// The signed-in screen is built once and then only its parts are redrawn, so the box you are typing
// in is never replaced under your hands.

let shell = null;
function buildShell() {
  const box = h('textarea', { rows: 1, placeholder: 'Message Helm', 'aria-label': 'Message',
    oninput: (e) => { e.target.style.height = 'auto'; e.target.style.height = `${Math.min(e.target.scrollHeight, 160)}px`; ready(); if (state.team) (e.target.value ? store.set : store.drop)(`helm-draft-${state.team}`, e.target.value); },
    onkeydown: (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); ready(); } },
    // A picture or file pasted in goes with the message.
    onpaste: (e) => { if (e.clipboardData?.files?.length) { e.preventDefault(); addFiles(e.clipboardData.files); } } });
  const picker = h('input', { type: 'file', multiple: true, hidden: true, onchange: (e) => { addFiles(e.target.files); e.target.value = ''; } });
  const attach = h('button', { class: 'tap attach', 'aria-label': 'Add a file, picture or video', title: 'Add a file, picture or video', onclick: () => picker.click() }, svg(ICON.clip, 20));
  const sendBtn = h('button', { class: 'send', 'aria-label': 'Send', title: 'Send', disabled: true, onclick: () => { send(); ready(); } }, svg(ICON.up, 20));
  shell = {
    root: h('main', { class: 'app' }), teams: h('nav', { class: 'teams', 'aria-label': 'Your teams' }), me: h('div', { class: 'me' }),
    title: h('h1', {}), thread: h('section', { class: 'thread', id: 'thread' }), send: sendBtn, box, attach, files: h('div', { class: 'attached', hidden: true }), over: h('div', {}),
  };
  const thread = shell.thread;
  let atBottom = true, startY = 0;
  thread.addEventListener('scroll', () => { atBottom = thread.scrollHeight - thread.clientHeight - thread.scrollTop < 80; }, { passive: true });
  new ResizeObserver(() => { if (atBottom) thread.scrollTop = thread.scrollHeight; }).observe(thread);
  // Dragging the chat down puts the keyboard away, as in any chat app.
  thread.addEventListener('touchstart', (e) => { startY = e.touches[0].clientY; }, { passive: true });
  thread.addEventListener('touchmove', (e) => { if (document.activeElement === box && e.touches[0].clientY - startY > 24) box.blur(); }, { passive: true });
  // Dropping files anywhere on the chat adds them to the message being written.
  let over = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  shell.root.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); over++; shell.root.classList.add('dropping'); });
  shell.root.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  shell.root.addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; over = Math.max(0, over - 1); if (!over) shell.root.classList.remove('dropping'); });
  shell.root.addEventListener('drop', (e) => { if (!hasFiles(e)) return; e.preventDefault(); over = 0; shell.root.classList.remove('dropping'); addFiles(e.dataTransfer.files); });
  shell.root.append(
    h('aside', { class: 'side' },
      h('header', {}, h('img', { src: FILES + 'brand/mark.svg', alt: '' }), h('strong', {}, 'Helm')),
      shell.teams,
      h('footer', {}, shell.newTeam = h('button', { class: 'plain', onclick: () => { state.sheet = 'new-team'; draw(); } }, 'New team'),
        // In a browser on a Mac: where to get the app.
        !window.HELM_SHELL && /Mac/.test(navigator.platform || '') && !TOUCH ? h('a', { class: 'plain small', href: 'https://github.com/HelmBeta/app/releases/latest/download/Helm.dmg' }, 'Get the Mac app') : null,
        shell.me)),
    h('section', { class: 'pane' },
      h('header', {}, h('button', { class: 'back', 'aria-label': 'Back to your teams', onclick: () => open(null) }, svg('<path d="M15 5l-7 7 7 7"/>', 24)), shell.title,
        shell.invite = h('button', { class: 'plain', onclick: showInvite }, 'Invite'),
        // Manual or semi-auto: one switch, always in view while you talk to your Helm.
        shell.approval = h('button', { class: 'switch', hidden: true, role: 'switch', onclick: () => setApproval(state.local.approval === 'semi' ? 'manual' : 'semi') }, h('span', { class: 'knob', 'aria-hidden': 'true' }), h('span', { class: 'label' })),
        shell.settings = h('button', { class: 'plain', hidden: true, onclick: () => { state.sheet = 'local'; draw(); } }, 'Settings')),
      shell.thread,
      h('div', { class: 'composer' }, shell.files, h('div', { class: 'box' }, attach, picker, box, sendBtn))),
    shell.over);
}

function draw() {
  if (!state.ready) return;
  if (!state.session) { shell = null; return document.getElementById('app').replaceWith(Object.assign(gate(), { id: 'app' })); }
  if (!state.teams.length && !state.local.on) { shell = null; if (document.querySelector('#app form button:disabled')) return; return document.getElementById('app').replaceWith(Object.assign(firstTeam(), { id: 'app' })); }
  if (!shell) { buildShell(); shell.root.id = 'app'; document.getElementById('app').replaceWith(shell.root); restoreDraft(); }
  shell.root.classList.toggle('in-team', !!state.team);
  shell.newTeam.hidden = !state.mayMake;
  const mine = state.team === LOCAL;
  shell.invite.hidden = mine || !state.team;
  shell.settings.hidden = !mine || state.local.tier < 2;
  shell.approval.hidden = !mine || state.local.tier < 2 || !state.local.claude;
  shell.approval.setAttribute('aria-checked', String(state.local.approval === 'semi'));
  shell.approval.lastChild.textContent = state.local.approval === 'semi' ? 'Semi-auto' : 'Manual';
  shell.approval.title = state.local.approval === 'semi' ? 'Semi-auto: your Helm goes by your preferences and asks when they say to' : 'Manual: your Helm can only ask you with a button';
  shell.root.classList.toggle('no-composer', mine && (state.local.tier < 2 || !state.local.claude));
  shell.attach.hidden = mine;
  shell.box.placeholder = mine ? 'Message your Helm' : 'Message Helm';
  shell.teams.replaceChildren(...(state.local.on ? [h('button', { class: 'team yours', 'aria-current': String(mine), onclick: () => open(LOCAL) },
    h('img', { src: FILES + 'brand/mark.svg', alt: '' }), h('span', {}, 'Your Helm'), !mine && state.local.tier > 1 && (state.local.unread || state.local.cards.length) ? h('span', { class: 'dot', role: 'img', 'aria-label': 'something new' }) : null)] : []), ...state.teams.map((t) => h('button', { class: 'team', 'aria-current': String(t.id === state.team), onclick: () => open(t.id) },
    h('span', {}, t.name), state.unread.has(t.id) ? h('span', { class: 'dot', role: 'img', 'aria-label': 'new messages' }) : null)));
  shell.me.replaceChildren(avatar(state.me, 30), h('span', { class: 'name' }, state.me?.name || ''), h('button', { class: 'plain small', onclick: signOut }, 'Sign out'));
  const team = state.teams.find((t) => t.id === state.team);
  shell.title.textContent = mine ? 'Your Helm' : team?.name || '';
  const thread = state.threads.get(state.team) || { asks: [], items: [], reactions: [] };
  const all = [...thread.asks.map((a) => ({ ...a, mine: true })), ...thread.items].sort((x, y) => new Date(x.created_at) - new Date(y.created_at));
  const at = shell.thread.scrollTop, pinned = shell.thread.scrollHeight - shell.thread.clientHeight - at < 80;
  shell.thread.replaceChildren(...(mine ? localThread() : all.length ? all.map((m) => bubble(m, state.team, thread))
    : [h('div', { class: 'empty' }, h('img', { src: FILES + 'brand/mark.svg', alt: '' }), h('p', {}, team ? `This is ${team.name}'s chat with Helm. What do you need?` : 'Pick a team.'))]));
  shell.thread.scrollTop = pinned ? shell.thread.scrollHeight : at;
  // A sheet that is open is left alone unless what it shows has changed, so a refresh in the background
  // never wipes what is being typed in it or takes the keyboard away.
  const sheetKey = state.sheet ? [state.sheet, state.link, state.team, state.local.tier, state.local.approval, state.local.changing, state.removing, (state.allowed || []).map((a) => a.email + a.joined).join(), (state.members.get(state.team) || []).map((m) => m.person + m.name).join()].join('|') : '';
  if (sheetKey !== shell.sheetKey) { shell.sheetKey = sheetKey; shell.over.replaceChildren(...[sheet()].filter(Boolean)); }
}
function toBottom() { const t = document.getElementById('thread'); if (t) t.scrollTop = t.scrollHeight; }

// ---------------------------------------------------------------- start

const joining = new URLSearchParams(location.search).get('join');
if (joining) {
  store.set('helm-join', joining);
  sb.rpc('invite_info', { token: joining }).then(({ data, error }) => {
    if (error) { store.drop('helm-join'); toast(error.message, true); history.replaceState(null, '', location.pathname); }
    else if (!state.session) { state.invite = { token: joining, ...data }; draw(); }
  });
}
sb.auth.onAuthStateChange((event, session) => {
  if (event === 'TOKEN_REFRESHED') { if (MAC && session) handSession(session); return; }
  if (event !== 'INITIAL_SESSION' && !!session === !!state.session && session?.user?.id === state.session?.user?.id) return;
  // Hub calls made inside this callback would wait on the sign-in lock, so step out of it first.
  setTimeout(() => enter(session).catch((err) => { toast(err.message, true); state.ready = true; draw(); }), 0);
});

// ---------------------------------------------------------------- new versions of the screens
// The screens you are looking at are one numbered version. When a newer one is put in use, this page
// moves to it, but only at a quiet moment: not while you are typing, sending, or have something open.
let newer = false;
const quiet = () => !(shell?.box.value || '').trim() && document.activeElement !== shell?.box && !state.sheet && !state.busy && !state.local.thinking
  && ![...state.threads.values()].some((t) => t.asks.some((a) => a.local));
async function watchScreens() {
  if (!window.HELM_SCREENS) return;
  if (!newer) { const { data } = await sb.rpc('screens'); newer = !!data && data !== window.HELM_SCREENS; }
  if (newer && quiet()) { try { localStorage.setItem('helm-screens', ''); } catch { /* private window */ } location.reload(); }
}
setInterval(() => watchScreens().catch(() => {}), 15000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) watchScreens().catch(() => {}); });
