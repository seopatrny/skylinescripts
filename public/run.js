/* Run Tour mode: live timers, notes and a flow log during the boat tour.
   The run lives on this device (localStorage) first and syncs to the server
   whenever there is a connection, so a dropped signal on the river loses nothing. */
(function () {
  const LS_RUN = 'ss-run-current';
  const LS_DIRTY = 'ss-run-dirty';
  const QUICK_EVENTS = ['Boat turned around', 'Bridge lift', 'Mic / audio problem', 'Interruption', 'Waiting on boat'];

  let run = null; // the run being driven on this device
  let root = null; // element the console is drawn into
  let offline = false; // drawn without the guide app (no connection at load)
  let tick = null;
  let syncTimer = null;
  let syncing = false;
  let syncMsg = '';
  let tab = 'now'; // phone layout: which pane is showing (now / order / log)
  let wakeLock = null;
  const buzzed = new Set();
  const isMobile = () => window.matchMedia('(max-width: 760px)').matches;
  const buzz = (pattern) => { try { if (navigator.vibrate) navigator.vibrate(pattern); } catch {} };

  // ---------- small helpers ----------
  const S = () => window.SS;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const now = () => Date.now();
  const secsBetween = (a, b) => (a ? Math.max(0, ((b || now()) - a) / 1000) : 0);
  function clock(sec, long) {
    sec = Math.max(0, Math.round(sec));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = String(sec % 60).padStart(2, '0');
    return h || long ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
  }
  const signed = (sec) => `${sec < 0 ? '−' : '+'}${clock(Math.abs(sec))}`;
  const timeOfDay = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const uid = () => Math.random().toString(36).slice(2, 9);
  function toast(msg) { if (S()) S().toast(msg); }

  function readLocal() {
    try { return JSON.parse(localStorage.getItem(LS_RUN) || 'null'); } catch { return null; }
  }
  function writeLocal(dirty) {
    try {
      localStorage.setItem(LS_RUN, JSON.stringify(run));
      if (dirty) localStorage.setItem(LS_DIRTY, '1');
    } catch {}
  }
  const isDirty = () => { try { return localStorage.getItem(LS_DIRTY) === '1'; } catch { return true; } };
  const clearDirty = () => { try { localStorage.removeItem(LS_DIRTY); } catch {} };

  // ---------- run model ----------
  const liveItem = () => run.items.find((i) => i.status === 'live');
  const openTransition = () => run.transitions.find((t) => !t.end);
  // Free agents: unscheduled students who fill transition time. Only when and how long.
  const freeAgents = () => (run.freeAgents ||= []);
  const openFreeAgent = () => freeAgents().find((f) => !f.end);
  function stopFreeAgent() {
    const f = openFreeAgent();
    if (!f) return;
    f.end = now();
    logEvent('free-agent', `Free agent spoke ${clock(secsBetween(f.start, f.end))}`);
  }
  function toggleFreeAgent() {
    if (openFreeAgent()) return stopFreeAgent();
    ensureTourStarted();
    freeAgents().push({ start: now(), end: null });
    logEvent('free-agent', 'Free agent started');
    buzz(40);
  }
  const itemById = (id) => run.items.find((i) => i.id === id);
  const speakSecs = (i) => (i.start ? secsBetween(i.start, i.end) : 0);
  const nextPending = (fromId) => {
    const start = fromId ? run.items.findIndex((i) => i.id === fromId) + 1 : 0;
    return run.items.slice(start).find((i) => i.status === 'pending') || run.items.find((i) => i.status === 'pending') || null;
  };
  const current = () => itemById(run.currentId) || liveItem() || nextPending() || run.items[run.items.length - 1] || null;

  function changed() {
    run.updatedAt = new Date().toISOString();
    writeLocal(true);
    scheduleSync(800);
  }
  function logEvent(type, text) {
    run.events.push({ id: uid(), t: now(), type, text: text || '' });
  }
  function ensureTourStarted() {
    if (!run.tourStart) {
      run.tourStart = now();
      logEvent('tour', 'Tour started');
    }
  }
  function endTransition() {
    const t = openTransition();
    if (t) t.end = now();
  }

  function startSpeaker(item) {
    if (item.status === 'done' && !confirm(`${item.name} already has a time (${clock(speakSecs(item))}). Start their timing over?`)) return;
    ensureTourStarted();
    stopFreeAgent();
    const t = openTransition();
    if (t) { t.end = now(); t.before = item.id; } // credit the gap to whoever actually spoke next
    const live = liveItem();
    if (live && live !== item) stopSpeaker(live, { noTransition: true });
    item.start = now();
    item.end = null;
    item.status = 'live';
    run.currentId = item.id;
    buzz(40);
  }
  function stopSpeaker(item, { noTransition } = {}) {
    if (!noTransition) buzz([30, 60, 30]);
    item.end = now();
    item.status = 'done';
    const next = nextPending(item.id);
    run.currentId = next ? next.id : item.id;
    if (!noTransition && run.autoTransition && next && !run.tourEnd) run.transitions.push({ start: now(), end: null, after: item.id, before: next.id });
  }
  function markItem(item, status) {
    if (item.status === 'live') item.end = now();
    if (status === 'pending') { item.start = null; item.end = null; }
    item.status = status;
    if (status !== 'pending') {
      const next = nextPending(item.id);
      if (next && (run.currentId === item.id || !itemById(run.currentId))) run.currentId = next.id;
      logEvent(status, `${item.name} ${status === 'absent' ? 'marked absent' : 'skipped'}`);
    }
  }
  function moveLater(item) {
    const from = run.items.indexOf(item);
    const after = run.items.slice(from + 1).find((i) => i.status === 'pending');
    if (!after) return toast('Nobody left after them to swap with.');
    run.items.splice(from, 1);
    run.items.splice(run.items.indexOf(after) + 1, 0, item);
    logEvent('swap', `${item.name} moved after ${after.name}`);
    if (run.currentId === item.id) run.currentId = after.id;
  }
  function toggleTransition() {
    const open = openTransition();
    if (open) { open.end = now(); return; }
    ensureTourStarted();
    const live = liveItem();
    if (live) stopSpeaker(live, { noTransition: true });
    const cur = current();
    const lastDone = [...run.items].reverse().find((i) => i.status === 'done');
    run.transitions.push({ start: now(), end: null, after: lastDone ? lastDone.id : null, before: cur && cur.status === 'pending' ? cur.id : null });
  }
  function endTour() {
    if (!confirm('End the tour? This stops all timers. You can reopen it if needed.')) return;
    const live = liveItem();
    if (live) stopSpeaker(live, { noTransition: true });
    endTransition();
    stopFreeAgent();
    run.tourEnd = now();
    logEvent('tour', 'Tour ended');
  }

  async function buildRun(name) {
    const SS = S();
    await SS.loadAdmin();
    const ix = SS.index();
    const items = [];
    for (const leg of SS.state.admin.legs) {
      for (const id of SS.state.admin.layout[leg.id] || []) {
        const { st, seg } = ix.segs.get(id);
        const stop = SS.stopById(seg.stopId);
        const g = SS.groupById(st.group);
        const team = SS.teamOf(st.id);
        items.push({
          id, sid: st.id, n: ix.order.get(id).n, name: st.name, stop: stop ? stop.name : seg.title || 'Stop',
          legId: leg.id, leg: leg.name, group: g.name, team: team ? team.name : '', goal: g.targetSeconds,
          text: seg.text || '', status: 'pending', start: null, end: null, note: '',
        });
      }
    }
    return {
      id: `run-${Date.now().toString(36)}-${uid().slice(0, 4)}`, name, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      tourStart: null, tourEnd: null, autoTransition: true, items, transitions: [], events: [], currentId: items[0] ? items[0].id : null,
    };
  }

  // ---------- syncing to the server ----------
  function scheduleSync(ms) {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(sync, ms);
  }
  async function sync() {
    if (!run || syncing || !isDirty()) return;
    syncing = true;
    try {
      // Plain fetch (not the app's api helper) so an expired login never yanks
      // the guide off the tour screen.
      const res = await fetch(`/api/admin/runs/${encodeURIComponent(run.id)}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(run), credentials: 'same-origin',
      });
      if (res.status === 401 || res.status === 403) syncMsg = 'Saved on this device · log in again to sync';
      else if (!res.ok) syncMsg = 'Saved on this device · server error, will retry';
      else { clearDirty(); syncMsg = `Synced ${timeOfDay(now())}`; }
    } catch {
      syncMsg = 'Offline · saved on this device';
    } finally {
      syncing = false;
      paintSync();
      if (isDirty()) scheduleSync(15000);
    }
  }
  window.addEventListener('online', () => scheduleSync(300));

  // ---------- drawing ----------
  function paintSync() {
    const el = root && root.querySelector('[data-sync]');
    if (!el) return;
    const msg = isDirty() ? (syncMsg && !syncMsg.startsWith('Synced') ? syncMsg : 'Saving…') : syncMsg || 'Synced';
    // Phones get a short label; the full one is in the tooltip.
    const short = !isDirty() ? '✓ Synced' : /offline/i.test(msg) ? 'Offline · saved' : /log in/i.test(msg) ? 'Log in to sync' : /error/i.test(msg) ? 'Retrying…' : 'Saving…';
    el.textContent = isMobile() ? short : msg;
    el.title = msg;
    root.querySelectorAll('[data-sync-text]').forEach((t) => { t.textContent = msg; t.className = `rt-sync-text ${isDirty() ? 'pending' : 'ok'}`; });
    el.className = `rt-sync ${isDirty() ? 'pending' : 'ok'}`;
  }

  function totals() {
    const speaking = run.items.reduce((a, i) => a + speakSecs(i), 0);
    const trans = run.transitions.reduce((a, t) => a + secsBetween(t.start, t.end), 0);
    const tour = run.tourStart ? secsBetween(run.tourStart, run.tourEnd) : 0;
    const count = (st) => run.items.filter((i) => i.status === st).length;
    const fa = freeAgents().reduce((a, f) => a + secsBetween(f.start, f.end), 0);
    return { speaking, trans, tour, fa, faCount: freeAgents().length, other: Math.max(0, tour - speaking - trans), done: count('done'), absent: count('absent'), skipped: count('skipped') };
  }

  function draw() {
    if (!root || !run) return;
    const cur = current();
    const live = liveItem();
    const open = openTransition();
    const after = cur ? nextPending(cur.id) : null;
    const upNext = after && cur && after.id !== cur.id ? after : null;
    const t = totals();
    const noteFocus = document.activeElement && document.activeElement.matches('[data-note]') ? document.activeElement.dataset.note : null;
    const scrollTop = root.querySelector('.rt-items') ? root.querySelector('.rt-items').scrollTop : 0;

    const swaps = cur ? `
                <button class="btn small" data-a="absent">Absent</button>
                <button class="btn small" data-a="skip">Skip</button>
                <button class="btn small" data-a="later">Move later</button>
                ${cur.status !== 'pending' ? '<button class="btn small ghost" data-a="reset">Reset</button>' : ''}` : '';
    const goBtn = !cur ? '' : cur.status === 'live'
      ? '<button class="btn rt-big danger-solid rt-main-btn" data-a="stop">■ Done speaking <kbd>Space</kbd></button>'
      : `<button class="btn primary rt-big rt-main-btn" data-a="go" ${run.tourEnd ? 'disabled' : ''}>▶ ${cur.status === 'done' ? 'Restart timing' : 'Start speaking'} <kbd>Space</kbd></button>`;
    root.innerHTML = `
      <div class="rt rt-tab-${tab}">
        <div class="rt-head">
          <input class="rt-name" data-f="name" value="${esc(run.name)}" aria-label="Run name">
          <div class="rt-clock"><span>Tour clock</span><b data-clock="tour">${clock(t.tour, true)}</b></div>
          ${!run.tourStart ? '<button class="btn primary rt-big" data-a="start-tour">▶ Start<span class="rt-w"> tour</span></button>'
            : !run.tourEnd ? '<button class="btn rt-big danger-solid" data-a="end-tour">■ End<span class="rt-w"> tour</span></button>'
            : '<button class="btn" data-a="reopen">Reopen tour</button>'}
          <span class="rt-sync" data-sync></span>
          <span class="rt-spacer"></span>
          <button class="btn small rt-desk" data-a="report">🖨 Report</button>
          <button class="btn small rt-desk" data-a="runs">All runs</button>
        </div>

        <div class="rt-grid">
          <div class="rt-left">
            <section class="panel rt-now" data-pane="now">
              ${cur ? `
                <div class="rt-pos">Stop ${cur.n ?? '–'} · ${esc(cur.leg)}${cur.status !== 'pending' && cur.status !== 'live' ? ` · <span class="rt-chip ${cur.status}">${cur.status}</span>` : ''}</div>
                <h2 class="rt-speaker">${esc(cur.name)}</h2>
                <div class="rt-stop">${esc(cur.stop)} · ${esc(cur.group)}${cur.team ? ` · ${esc(cur.team)}` : ''}</div>
                <div class="rt-timer ${cur.status === 'live' ? 'live' : ''}">
                  <b data-clock="speaker">${clock(speakSecs(cur))}</b><span>goal ${clock(cur.goal)}</span>
                  <div class="rt-bar"><i data-bar style="width:${Math.min(100, (speakSecs(cur) / cur.goal) * 100)}%"></i></div>
                </div>
                <div class="rt-actions">${goBtn}<span class="rt-swaps">${swaps}</span>
                  <button class="btn small rt-mob" data-a="more" aria-label="More options for ${esc(cur.name)}">⋯ More</button></div>`
              : '<p class="muted">No speakers on the run of show.</p>'}

              <div class="rt-trans ${open ? 'live' : ''}">
                <div><span class="lbl">Transition<span class="rt-desk"> / dead space</span></span><b data-clock="trans">${open ? clock(secsBetween(open.start)) : '–'}</b></div>
                <button class="btn small ${open ? 'danger-solid' : ''}" data-a="trans" ${run.tourEnd ? 'disabled' : ''}>${open ? '■ End' : '▶ Start'}<span class="rt-desk"> transition</span> <kbd>T</kbd></button>
                <label class="rt-auto"><input type="checkbox" data-f="auto" ${run.autoTransition ? 'checked' : ''}> <span class="rt-desk">Start automatically when a speaker finishes</span><span class="rt-mob">Auto</span></label>
                ${(() => { const fa = openFreeAgent(); return `<button class="btn rt-fa ${fa ? 'live' : ''}" data-a="fa" ${run.tourEnd ? 'disabled' : ''} title="Time a free agent (unscheduled speaker filling transition time) · F">
                  ${fa ? '■ End free agent' : '🎤 Free agent'}${fa ? ` <b data-clock="fa">${clock(secsBetween(fa.start))}</b>` : ''}<kbd>F</kbd></button>`; })()}
              </div>

              <div class="rt-upnext">${upNext ? `<span class="muted">Up next</span> <b>${esc(upNext.name)}</b> · ${esc(upNext.stop)}` : 'Nobody else is waiting.'}</div>

              ${cur ? `<label class="field rt-note">Notes on ${esc(cur.name.split(' ')[0])} <kbd>N</kbd>
                <textarea data-note="${esc(cur.id)}" rows="3" placeholder="Voice, eye contact, pace, what to practice…">${esc(cur.note)}</textarea></label>
              ${cur.text ? `<details class="rt-script"><summary>Show script</summary><pre>${esc(cur.text)}</pre></details>` : ''}` : ''}
            </section>

            <section class="panel rt-logp" data-pane="log">
              <div class="rt-pane-head rt-mob"><h3>Flow log</h3><span class="muted">Tap to stamp the tour time</span></div>
              <div class="rt-log-btns">${QUICK_EVENTS.map((e) => `<button class="btn small" data-ev="${esc(e)}">${esc(e)}</button>`).join('')}
                <button class="btn small" data-a="ev-note">+ Something happened…</button></div>
              <ol class="rt-events">${[...run.events].reverse().map((e) => `<li><span class="rt-ev-t">${run.tourStart && e.t >= run.tourStart ? clock(secsBetween(run.tourStart, e.t), true) : timeOfDay(e.t)}</span>
                <span>${esc(e.type === 'note' ? e.text : e.text || e.type)}</span><button class="rt-x" data-del-ev="${esc(e.id)}" aria-label="Delete">×</button></li>`).join('') || '<li class="muted">Flow events will appear here with the tour time.</li>'}</ol>
              <div class="rt-mob rt-run-opts">
                <span data-sync-text></span>
                <input type="text" class="rt-name-m" data-f="name" value="${esc(run.name)}" aria-label="Run name">
                <button class="btn" data-a="report">🖨 Report</button>
                <button class="btn" data-a="runs">All runs</button>
              </div>
            </section>
          </div>

          <section class="panel rt-list" data-pane="order">
            <div class="rt-list-head"><h3>Run order</h3>
              <span class="muted">${t.done}/${run.items.length} done${t.absent ? ` · ${t.absent} absent` : ''}${t.skipped ? ` · ${t.skipped} skipped` : ''}</span></div>
            <div class="rt-stats">
              <div><span>Speaking</span><b data-clock="speaking">${clock(t.speaking)}</b></div>
              <div><span>Transitions</span><b data-clock="transitions">${clock(t.trans)}</b></div>
              <div><span>Other time</span><b data-clock="other">${clock(t.other)}</b></div>
              <div><span>Free agents${t.faCount ? ` (${t.faCount})` : ''}</span><b data-clock="fatotal">${clock(t.fa)}</b></div>
            </div>
            <ol class="rt-items">${run.items.map((i) => {
              const s = speakSecs(i);
              const over = i.status === 'done' && s > i.goal * 1.15;
              return `<li class="rt-item ${i.status} ${cur && cur.id === i.id ? 'current' : ''}" data-id="${esc(i.id)}">
                <span class="rt-n">${i.n ?? ''}</span>
                <div class="rt-who"><b>${esc(i.name)}</b><small>${esc(i.stop)}</small></div>
                <div class="rt-it-time"><b ${i.status === 'live' ? `data-live="${esc(i.id)}"` : ''} class="${over ? 'over' : ''}">${i.start ? clock(s) : '–'}</b><small>/ ${clock(i.goal)}</small></div>
                <span class="rt-chip ${i.status}">${i.status === 'pending' ? '' : i.status}</span>
                ${i.note ? '<span class="rt-has-note" title="Has notes">✎</span>' : ''}
                <span class="rt-grip rt-mob" aria-label="Drag to reorder">≡</span>
              </li>`;
            }).join('')}</ol>
            <p class="rt-keys muted"><span class="rt-desk">Drag to change the order · click a speaker to pick them · <kbd>Space</kbd> start/stop · <kbd>T</kbd> transition · <kbd>F</kbd> free agent · <kbd>↑</kbd><kbd>↓</kbd> choose speaker</span><span class="rt-mob">Tap a speaker for options · drag ≡ to reorder</span></p>
          </section>
        </div>

        <nav class="rt-tabs" aria-label="Run tour sections">
          <button data-tab="now" class="${tab === 'now' ? 'on' : ''}"><b>●</b>Now</button>
          <button data-tab="order" class="${tab === 'order' ? 'on' : ''}"><b>${t.done}/${run.items.length}</b>Order</button>
          <button data-tab="log" class="${tab === 'log' ? 'on' : ''}"><b>${run.events.length}</b>Log</button>
        </nav>
      </div>`;

    const list = root.querySelector('.rt-items');
    if (list) {
      list.scrollTop = scrollTop;
      if (window.Sortable) {
        Sortable.create(list, {
          animation: 150, forceFallback: true, fallbackTolerance: 6,
          handle: isMobile() ? '.rt-grip' : undefined, // on phones only the ≡ handle drags, so scrolling stays safe
          onEnd: () => {
            const order = [...list.querySelectorAll('[data-id]')].map((li) => li.dataset.id);
            run.items.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
            changed();
            draw();
          },
        });
      }
      const curLi = list.querySelector('.current');
      if (curLi && !scrollTop && !isMobile()) curLi.scrollIntoView({ block: 'nearest' });
    }
    if (noteFocus) {
      const ta = root.querySelector(`[data-note="${CSS.escape(noteFocus)}"]`);
      if (ta) { ta.focus(); ta.selectionStart = ta.selectionEnd = ta.value.length; }
    }
    paintSync();
  }

  // Update only the running numbers, so typing in notes is never interrupted.
  function update() {
    if (!root || !document.contains(root)) { clearInterval(tick); tick = null; return; }
    const t = totals();
    const cur = current();
    const set = (k, v) => { const el = root.querySelector(`[data-clock="${k}"]`); if (el) el.textContent = v; };
    set('tour', clock(t.tour, true));
    set('speaking', clock(t.speaking));
    set('transitions', clock(t.trans));
    set('other', clock(t.other));
    const open = openTransition();
    set('trans', open ? clock(secsBetween(open.start)) : '–');
    const fa = openFreeAgent();
    if (fa) set('fa', clock(secsBetween(fa.start)));
    set('fatotal', clock(t.fa));
    if (cur) {
      const s = speakSecs(cur);
      set('speaker', clock(s));
      const key = `${cur.id}:${cur.start}`;
      if (cur.status === 'live' && s >= cur.goal && !buzzed.has(key)) { buzzed.add(key); buzz([150, 90, 150]); }
      const bar = root.querySelector('[data-bar]');
      if (bar) {
        bar.style.width = `${Math.min(100, (s / cur.goal) * 100)}%`;
        bar.parentElement.className = `rt-bar ${s > cur.goal * 1.15 ? 'over' : s > cur.goal ? 'near' : ''}`;
      }
    }
    root.querySelectorAll('[data-live]').forEach((el) => { const i = itemById(el.dataset.live); if (i) el.textContent = clock(speakSecs(i)); });
  }

  function act(fn) {
    fn();
    changed();
    draw();
    manageWakeLock();
  }

  function bind() {
    root.addEventListener('click', (e) => {
      const tb = e.target.closest('[data-tab]');
      if (tb) return showTab(tb.dataset.tab);
      if (e.target.closest('.rt-grip')) return;
      const b = e.target.closest('[data-a],[data-ev],[data-del-ev]');
      const li = e.target.closest('.rt-item');
      if (!b && li) {
        if (isMobile()) return openSheet(itemById(li.dataset.id));
        return act(() => { run.currentId = li.dataset.id; });
      }
      if (!b) return;
      const cur = current();
      if (b.dataset.ev) return act(() => { ensureTourStarted(); logEvent('flow', b.dataset.ev); });
      if (b.dataset.delEv) return act(() => { run.events = run.events.filter((x) => x.id !== b.dataset.delEv); });
      switch (b.dataset.a) {
        case 'start-tour': return act(ensureTourStarted);
        case 'end-tour': return act(endTour);
        case 'reopen': return act(() => { run.tourEnd = null; logEvent('tour', 'Tour reopened'); });
        case 'go': return cur && act(() => startSpeaker(cur));
        case 'stop': return cur && act(() => stopSpeaker(cur));
        case 'absent': return cur && act(() => markItem(cur, 'absent'));
        case 'skip': return cur && act(() => markItem(cur, 'skipped'));
        case 'reset': return cur && act(() => markItem(cur, 'pending'));
        case 'later': return cur && act(() => moveLater(cur));
        case 'trans': return act(toggleTransition);
        case 'fa': return act(toggleFreeAgent);
        case 'more': return cur && openSheet(cur);
        case 'ev-note': {
          const text = prompt('What happened?');
          if (text && text.trim()) act(() => { ensureTourStarted(); logEvent('note', text.trim()); });
          return;
        }
        case 'report': return printReport(run);
        case 'runs':
          // Opened without a connection: reload into the full guide app once signal is back.
          if (offline) return navigator.onLine ? (sync().finally(() => location.reload())) : toast('No connection yet. Everything is saved on this device.');
          return showLanding();
      }
    });
    root.addEventListener('input', (e) => {
      if (e.target.dataset.note) {
        const i = itemById(e.target.dataset.note);
        if (i) {
          i.note = e.target.value;
          changed();
          // Show/hide the ✎ marker in place; redrawing here would swallow the next click.
          const li = root.querySelector(`.rt-item[data-id="${CSS.escape(i.id)}"]`);
          const mark = li && li.querySelector('.rt-has-note');
          if (li && i.note && !mark) li.insertAdjacentHTML('beforeend', '<span class="rt-has-note" title="Has notes">✎</span>');
          if (mark && !i.note) mark.remove();
        }
        return;
      }
      if (e.target.dataset.f === 'name') { run.name = e.target.value; changed(); }
    });
    root.addEventListener('change', (e) => {
      if (e.target.dataset.f === 'auto') act(() => { run.autoTransition = e.target.checked; });
    });
  }

  function showTab(name) {
    tab = name;
    const el = root.querySelector('.rt');
    if (el) el.className = `rt rt-tab-${tab}`;
    root.querySelectorAll('.rt-tabs [data-tab]').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
    window.scrollTo({ top: 0 });
  }

  // Bottom sheet with everything you can do to one speaker (phones, and "More" on the Now tab).
  function openSheet(item) {
    if (!item) return;
    document.querySelector('.rt-sheet-wrap')?.remove();
    const live = liveItem();
    const wrap = document.createElement('div');
    wrap.className = 'rt-sheet-wrap';
    const canStart = !run.tourEnd && item.status !== 'live';
    wrap.innerHTML = `<div class="rt-sheet" role="dialog" aria-label="Options for ${esc(item.name)}">
      <div class="rt-sheet-head"><b>${esc(item.name)}</b><span class="muted">#${item.n ?? '–'} · ${esc(item.stop)}${item.start ? ` · ${clock(speakSecs(item))}` : ''}</span></div>
      ${canStart ? `<button class="btn primary" data-s="start">▶ Start ${esc(item.name.split(' ')[0])} now${live && live !== item ? `<small>stops ${esc(live.name.split(' ')[0])}'s timer</small>` : ''}</button>` : ''}
      ${item.status === 'live' ? '<button class="btn danger-solid" data-s="stop">■ Done speaking</button>' : ''}
      ${run.currentId !== item.id ? '<button class="btn" data-s="select">Make them the current speaker</button>' : ''}
      <div class="rt-sheet-row">
        <button class="btn" data-s="absent">Absent</button>
        <button class="btn" data-s="skip">Skip</button>
        <button class="btn" data-s="later">Move later</button>
      </div>
      ${item.status !== 'pending' ? '<button class="btn ghost" data-s="reset">Reset their timing</button>' : ''}
      <button class="btn ghost" data-s="close">Cancel</button>
    </div>`;
    document.body.appendChild(wrap);
    requestAnimationFrame(() => wrap.classList.add('on'));
    const close = () => wrap.remove();
    wrap.addEventListener('click', (e) => {
      if (e.target === wrap) return close();
      const b = e.target.closest('[data-s]');
      if (!b) return;
      const a = b.dataset.s;
      close();
      if (a === 'close') return;
      act(() => {
        if (a === 'start') { startSpeaker(item); tab = 'now'; }
        if (a === 'stop') stopSpeaker(item);
        if (a === 'select') { run.currentId = item.id; tab = 'now'; }
        if (a === 'absent') markItem(item, 'absent');
        if (a === 'skip') markItem(item, 'skipped');
        if (a === 'later') moveLater(item);
        if (a === 'reset') markItem(item, 'pending');
      });
    });
  }

  // Keep the screen on while the tour is running (phones and laptops that support it).
  async function manageWakeLock() {
    const want = run && run.tourStart && !run.tourEnd && root && document.contains(root) && document.visibilityState === 'visible';
    try {
      if (want && !wakeLock && navigator.wakeLock) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      } else if (!want && wakeLock) {
        await wakeLock.release();
        wakeLock = null;
      }
    } catch { wakeLock = null; }
  }
  document.addEventListener('visibilitychange', manageWakeLock);

  function onKey(e) {
    if (!root || !document.contains(root) || !run) return document.removeEventListener('keydown', onKey);
    const typing = e.target.matches('input, textarea, select');
    if (e.key === 'Escape' && typing) return e.target.blur();
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
    const cur = current();
    if (e.code === 'Space') {
      e.preventDefault();
      if (!cur || run.tourEnd) return;
      return act(() => (cur.status === 'live' ? stopSpeaker(cur) : startSpeaker(cur)));
    }
    if (e.key === 't' || e.key === 'T') { e.preventDefault(); if (!run.tourEnd) act(toggleTransition); }
    if (e.key === 'f' || e.key === 'F') { e.preventDefault(); if (!run.tourEnd) act(toggleFreeAgent); }
    if (e.key === 'n' || e.key === 'N') { e.preventDefault(); const ta = root.querySelector('[data-note]'); if (ta) ta.focus(); }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const idx = run.items.indexOf(cur);
      const to = run.items[idx + (e.key === 'ArrowDown' ? 1 : -1)];
      if (to) act(() => { run.currentId = to.id; });
    }
  }

  window.addEventListener('beforeunload', (e) => {
    if (run && run.tourStart && !run.tourEnd && root && document.contains(root)) { e.preventDefault(); e.returnValue = ''; }
  });

  function openConsole() {
    if (!root.dataset.bound) { bind(); root.dataset.bound = '1'; }
    draw();
    manageWakeLock();
    if (!tick) tick = setInterval(update, 250);
    document.removeEventListener('keydown', onKey);
    document.addEventListener('keydown', onKey);
    scheduleSync(500);
  }

  // ---------- report ----------
  function reportHTML(r) {
    const R = r;
    const sp = (i) => (i.start ? secsBetween(i.start, i.end) : 0);
    const tour = R.tourStart ? secsBetween(R.tourStart, R.tourEnd) : 0;
    const speaking = R.items.reduce((a, i) => a + sp(i), 0);
    const trans = R.transitions.reduce((a, t) => a + secsBetween(t.start, t.end), 0);
    const FA = R.freeAgents || [];
    const faTotal = FA.reduce((a, f) => a + secsBetween(f.start, f.end), 0);
    const goalTotal = R.items.filter((i) => i.status === 'done').reduce((a, i) => a + i.goal, 0);
    const name = (id) => (R.items.find((i) => i.id === id) || {}).name || '';
    const date = new Date(R.tourStart || R.createdAt).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
    const tclock = (t) => (R.tourStart && t >= R.tourStart ? clock(secsBetween(R.tourStart, t), true) : timeOfDay(t));
    let lastLeg = '';
    const rows = R.items.map((i) => {
      const s = sp(i);
      const legRow = i.leg !== lastLeg ? `<tr class="p-leg"><td colspan="7">${esc(i.leg)}</td></tr>` : '';
      lastLeg = i.leg;
      return `${legRow}<tr><td>${i.n ?? ''}</td><td>${esc(i.name)}</td><td>${esc(i.stop)}</td><td>${clock(i.goal)}</td>
        <td>${i.start ? clock(s) : '–'}</td><td>${i.status === 'done' ? signed(s - i.goal) : ''}</td><td>${i.status === 'pending' ? 'not reached' : esc(i.status)}</td></tr>`;
    }).join('');
    const transRows = R.transitions.map((t) => `<tr><td>${tclock(t.start)}</td><td>${esc(name(t.after) || 'Start')}</td><td>${esc(name(t.before) || '–')}</td><td>${clock(secsBetween(t.start, t.end))}</td></tr>`).join('');
    const notes = R.items.filter((i) => i.note && i.note.trim());
    return `<div class="p-doc">
      <section class="p-cover">
        <div class="p-kicker">Skyline Speakers · Tour run report</div>
        <h1>${esc(R.name)}</h1>
        <p class="p-sub">${esc(date)}${R.tourStart ? ` · ${timeOfDay(R.tourStart)}–${R.tourEnd ? timeOfDay(R.tourEnd) : 'not ended'}` : ' · not started'}</p>
        <table class="p-table rt-sum"><tbody>
          <tr><td>Total tour time</td><td><b>${clock(tour, true)}</b></td></tr>
          <tr><td>Speaking</td><td><b>${clock(speaking, true)}</b> (goal for those who spoke ${clock(goalTotal, true)})</td></tr>
          <tr><td>Transitions / dead space</td><td><b>${clock(trans, true)}</b> across ${R.transitions.length}</td></tr>
          <tr><td>Free agents</td><td><b>${clock(faTotal, true)}</b> across ${FA.length} (during transitions; not taken out of other totals)</td></tr>
          <tr><td>Other time</td><td><b>${clock(Math.max(0, tour - speaking - trans), true)}</b></td></tr>
          <tr><td>Speakers</td><td>${R.items.filter((i) => i.status === 'done').length} spoke · ${R.items.filter((i) => i.status === 'absent').length} absent · ${R.items.filter((i) => i.status === 'skipped').length} skipped · ${R.items.filter((i) => i.status === 'pending').length} not reached</td></tr>
        </tbody></table>
        <h2 class="p-h">Speakers</h2>
        <table class="p-table"><thead><tr><th>#</th><th>Speaker</th><th>Stop</th><th>Goal</th><th>Actual</th><th>+/−</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>
        ${transRows ? `<h2 class="p-h">Transitions</h2><table class="p-table"><thead><tr><th>Tour time</th><th>After</th><th>Before</th><th>Length</th></tr></thead><tbody>${transRows}</tbody></table>` : ''}
        ${FA.length ? `<h2 class="p-h">Free agents</h2><table class="p-table"><thead><tr><th>#</th><th>Tour time</th><th>Clock time</th><th>Length</th></tr></thead><tbody>${FA.map((f, k) => `<tr><td>${k + 1}</td><td>${tclock(f.start)}</td><td>${timeOfDay(f.start)}</td><td>${f.end ? clock(secsBetween(f.start, f.end)) : 'not stopped'}</td></tr>`).join('')}</tbody></table>` : ''}
        ${notes.length ? `<h2 class="p-h">Notes on speakers</h2>${notes.map((i) => `<p class="rt-rnote"><b>${esc(i.name)}</b> · ${esc(i.stop)}<br>${esc(i.note).replace(/\n/g, '<br>')}</p>`).join('')}` : ''}
        ${R.events.length ? `<h2 class="p-h">Flow log</h2><table class="p-table"><tbody>${R.events.map((e) => `<tr><td style="width:90px">${tclock(e.t)}</td><td>${esc(e.text || e.type)}</td></tr>`).join('')}</tbody></table>` : ''}
      </section></div>`;
  }
  function printReport(r) {
    if (!S()) return window.print();
    S().printHTML(reportHTML(r));
  }

  // ---------- landing: start a run, resume, past runs ----------
  async function showLanding() {
    tab = 'now'; // a run opened from here always starts on the Now tab
    const local = readLocal();
    if (!root) return;
    root.innerHTML = `<div class="rt-landing">
      <section class="panel rt-start">
        <h2>Run the tour</h2>
        <p class="muted">Loads the current run of show in order. Start the tour clock when the boat leaves, then start and stop each speaker. Everything saves on this device first and syncs when there is signal.</p>
        ${local && !local.tourEnd ? `<div class="note">You have a run in progress on this device: <b>${esc(local.name)}</b>. <button class="btn primary small" data-l="resume">Open it</button></div>` : ''}
        <div class="rt-new"><input type="text" data-l="name" value="Tour run · ${esc(new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))}" aria-label="Name for this run">
          <button class="btn primary" data-l="new">▶ Start a new run</button></div>
        <p class="pp-hint">Tip: name it for what it is, e.g. "CP2 boat rehearsal" or "Alpha Test".</p>
      </section>
      <section class="panel rt-past"><div class="rt-list-head"><h3>Saved runs</h3></div><div data-l="list" class="muted" style="padding:12px 16px">Loading…</div></section>
    </div>`;
    root.querySelector('[data-l="new"]').onclick = async () => {
      if (local && local.tourStart && !local.tourEnd && !confirm(`"${local.name}" is still running on this device. Start a new run anyway? The old one stays in Saved runs.`)) return;
      if (local && isDirty()) await sync();
      run = await buildRun(root.querySelector('[data-l="name"]').value.trim() || 'Tour run');
      if (!run.items.length) toast('The run of show is empty. Place stops on the Tour & river tab first.');
      writeLocal(true);
      openConsole();
    };
    const resume = root.querySelector('[data-l="resume"]');
    if (resume) resume.onclick = () => { run = local; openConsole(); };
    let runs = [];
    try { runs = await S().api('GET', '/api/admin/runs'); } catch { root.querySelector('[data-l="list"]').textContent = 'Could not load saved runs (offline?).'; return; }
    const box = root.querySelector('[data-l="list"]');
    box.classList.remove('muted');
    box.innerHTML = runs.length ? `<table class="students"><thead><tr><th>Run</th><th>Date</th><th>Length</th><th>Speakers</th><th></th></tr></thead><tbody>${runs.map((r) => `
      <tr data-run="${esc(r.id)}"><td><b>${esc(r.name)}</b></td>
      <td>${esc(new Date(r.tourStart || r.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))}${r.tourStart ? ` · ${timeOfDay(r.tourStart)}` : ''}</td>
      <td>${r.tourStart ? clock(secsBetween(r.tourStart, r.tourEnd || Date.parse(r.updatedAt)), true) : 'not started'}${r.tourStart && !r.tourEnd ? ' (not ended)' : ''}</td>
      <td>${r.done}/${r.speakers}</td>
      <td style="white-space:nowrap"><button class="btn small" data-r="report">🖨 Report</button> <button class="btn small" data-r="open">Open</button> <button class="btn small ghost danger" data-r="del" aria-label="Delete run">✕</button></td></tr>`).join('')}</tbody></table>`
      : '<p class="muted" style="margin:0">No saved runs yet.</p>';
    box.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-r]');
      if (!b) return;
      const id = b.closest('[data-run]').dataset.run;
      try {
        if (b.dataset.r === 'del') {
          if (!confirm('Delete this saved run and its report? This cannot be undone.')) return;
          await S().api('DELETE', `/api/admin/runs/${encodeURIComponent(id)}`);
          if (local && local.id === id) { try { localStorage.removeItem(LS_RUN); clearDirty(); } catch {} }
          return showLanding();
        }
        const r = local && local.id === id && isDirty() ? local : await S().api('GET', `/api/admin/runs/${encodeURIComponent(id)}`);
        if (b.dataset.r === 'report') return printReport(r);
        if (local && local.id !== id && isDirty()) await sync();
        run = r;
        writeLocal(false);
        openConsole();
      } catch (ex) { toast(ex.message); }
    });
  }

  // ---------- entry points ----------
  window.SSRun = {
    hasLocalRun: () => !!readLocal(),
    render(view) {
      offline = false;
      root = view;
      root.classList.add('rt-root');
      const local = readLocal();
      if (local && local.tourStart && !local.tourEnd) { run = local; openConsole(); }
      else showLanding();
    },
    // No connection when the page loaded: run from what this device saved.
    renderOffline(app) {
      offline = true;
      run = readLocal();
      app.innerHTML = `<header class="topbar"><div class="brand"><span>Skyline Speakers · Run tour</span></div><div class="spacer"></div>
        <span class="who">No connection · working from this device</span></header><main class="rt-root" id="rt-offline"></main>`;
      root = app.querySelector('#rt-offline');
      document.body.classList.add('on-run');
      syncMsg = 'Offline · saved on this device';
      openConsole();
    },
  };
})();
