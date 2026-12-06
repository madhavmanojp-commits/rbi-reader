'use strict';

// RBI Updates: plays a daily AI summary (AI audio when available) and reads
// full RBI circulars aloud with the phone's voice.
// Security: no third-party code, no HTML injection (textContent only),
// links limited to https://*.rbi.org.in, audio only from this site,
// only preferences (speed, voice) stored on the phone.

(function () {
  const $ = (id) => document.getElementById(id);
  const synth = window.speechSynthesis;
  const player = $('player');
  const state = { data: null, rate: 1, voice: null, voiceURI: '', paused: false, mode: null, deferredPrompt: null };

  // ---------- small helpers ----------
  function str(v, max) {
    return typeof v === 'string' ? v.slice(0, max) : '';
  }

  function safeLink(link) {
    try {
      const u = new URL(link);
      const h = u.hostname.toLowerCase();
      if (u.protocol === 'https:' && (h === 'rbi.org.in' || h.endsWith('.rbi.org.in'))) return u.href;
    } catch (e) { /* ignore */ }
    return '';
  }

  function safeAudio(path) {
    return /^briefing\.(mp3|m4a|wav)(\?v=[A-Za-z0-9_-]{1,40})?$/.test(path || '') ? path : '';
  }

  function niceDate(iso) {
    if (!iso) return '';
    const d = new Date(iso.length === 10 ? iso + 'T00:00:00' : iso);
    if (isNaN(d)) return '';
    return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' });
  }

  function getPref(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function setPref(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } }

  // ---------- voices ----------
  // iPhone ships joke and very robotic voices; keep them out of the list.
  const NOVELTY = /^(Albert|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Good News|Jester|Organ|Superstar|Trinoids|Whisper|Wobble|Zarvox|Junior|Kathy|Fred|Ralph)\b/i;
  const ELOQUENCE = /^(Eddy|Flo|Grandma|Grandpa|Reed|Rocko|Sandy|Shelley)\b/i;

  function voiceScore(v) {
    let s = 0;
    const lang = (v.lang || '').toLowerCase().replace('_', '-');
    if (lang === 'en-in') s += 30; else if (lang === 'en-gb') s += 20; else if (lang.startsWith('en')) s += 10;
    if (/premium/i.test(v.name)) s += 50;
    else if (/enhanced/i.test(v.name)) s += 40;
    else if (/neural|natural|google|online/i.test(v.name)) s += 35;
    if (ELOQUENCE.test(v.name)) s -= 25;
    return s;
  }

  function englishVoices() {
    if (!synth) return [];
    return synth.getVoices()
      .filter((v) => (v.lang || '').toLowerCase().startsWith('en') && !NOVELTY.test(v.name))
      .sort((a, b) => voiceScore(b) - voiceScore(a));
  }

  function refreshVoices() {
    const vs = englishVoices();
    const sel = $('voiceSel');
    sel.textContent = '';
    if (!vs.length) {
      const o = document.createElement('option');
      o.textContent = 'Default voice';
      o.value = '';
      sel.appendChild(o);
      state.voice = null;
      return;
    }
    vs.forEach((v) => {
      const o = document.createElement('option');
      o.value = v.voiceURI;
      o.textContent = v.name + ' (' + v.lang + ')';
      sel.appendChild(o);
    });
    const saved = vs.find((v) => v.voiceURI === state.voiceURI);
    state.voice = saved || vs[0];
    sel.value = state.voice.voiceURI;
  }

  // ---------- speech ----------
  // Split long text into short pieces; iPhone speech is more reliable that way.
  function chunk(text) {
    const sentences = text.replace(/\s+/g, ' ').match(/[^.!?;]+[.!?;]*\s*/g) || [text];
    const out = [];
    let buf = '';
    for (let s of sentences) {
      s = s.trim();
      while (s.length > 240) {
        let cut = s.lastIndexOf(',', 240);
        if (cut < 80) cut = s.lastIndexOf(' ', 240);
        if (cut < 80) cut = 240;
        out.push(s.slice(0, cut + 1));
        s = s.slice(cut + 1).trim();
      }
      if ((buf + ' ' + s).length > 240) { if (buf) out.push(buf); buf = s; }
      else buf = buf ? buf + ' ' + s : s;
    }
    if (buf) out.push(buf);
    return out.filter((p) => p.trim().length);
  }

  function setPlaying(on, label, mode) {
    state.mode = on ? mode : null;
    $('pauseBtn').disabled = !on;
    $('stopBtn').disabled = !on;
    $('pauseBtn').textContent = 'Pause';
    state.paused = false;
    $('nowPlaying').textContent = on ? 'Now playing: ' + label : label || '';
  }

  function stopAll() {
    if (synth) synth.cancel();
    if (!player.paused) player.pause();
    player.removeAttribute('src');
  }

  function speak(text, label) {
    if (!synth) { $('nowPlaying').textContent = 'Sorry, this phone cannot read aloud.'; return; }
    stopAll();
    const parts = chunk(text);
    if (!parts.length) return;
    parts.forEach((p, i) => {
      const u = new SpeechSynthesisUtterance(p);
      if (state.voice) { u.voice = state.voice; u.lang = state.voice.lang; } else { u.lang = 'en-IN'; }
      u.rate = state.rate;
      if (i === parts.length - 1) u.onend = () => setPlaying(false, 'Finished.');
      synth.speak(u);
    });
    setPlaying(true, label, 'speech');
  }

  function playAudio(src, label, fallbackText) {
    stopAll();
    player.src = src;
    player.playbackRate = state.rate;
    player.onended = () => setPlaying(false, 'Finished.');
    player.onerror = () => speak(fallbackText, label);
    const p = player.play();
    if (p && p.catch) p.catch(() => speak(fallbackText, label));
    setPlaying(true, label, 'audio');
  }

  function togglePause() {
    if (state.mode === 'audio') {
      if (state.paused) { player.play(); } else { player.pause(); }
    } else if (synth) {
      if (state.paused) synth.resume(); else synth.pause();
    }
    state.paused = !state.paused;
    $('pauseBtn').textContent = state.paused ? 'Resume' : 'Pause';
  }


  // ---------- topics (keyword matching on title + opening text) ----------
  const TOPICS = [
    { key: 'kyc', name: 'KYC & AML', color: '#ff3d4e', re: /know your customer|\bkyc\b|money mule|anti-money|\baml\b|terrorist financing/ },
    { key: 'forex', name: 'Forex', color: '#2f6bff', re: /foreign exchange|\bfema\b|a\.p\. \(dir|authorised persons?|authorised dealer|money changing|overseas|external commercial|export|import/ },
    { key: 'markets', name: 'Money markets', color: '#8fb0ff', re: /money market|call, notice|\brepo\b|government securit|g-sec|treasury bill|bond|derivative|liquidity/ },
    { key: 'payments', name: 'Payments', color: '#ffe58a', re: /payment system|payments? bank|\bupi\b|prepaid|card|wallet|\bneft\b|\brtgs\b|digital payment/ },
    { key: 'coop', name: 'Co-op & rural banks', color: '#ffd23f', re: /co-operative|cooperative|\bucbs?\b|rural bank|local area bank/ },
    { key: 'lending', name: 'Loans & credit', color: '#ff8a94', re: /\bloans?\b|credit|lending|\bnpa\b|priority sector|advances|interest rate/ },
  ];
  const OTHER = { key: 'other', name: 'Other', color: 'rgba(245,247,251,0.45)' };
  state.filter = 'all';

  function topicOf(it) {
    const hay = (it.title + ' ' + it.text.slice(0, 400)).toLowerCase();
    return TOPICS.find((t) => t.re.test(hay)) || OTHER;
  }

  function renderTopics(items) {
    const card = $('topicCard');
    if (!items.length) { card.hidden = true; return; }
    const counts = new Map();
    items.forEach((it) => counts.set(it.topic.key, (counts.get(it.topic.key) || 0) + 1));
    const used = TOPICS.concat([OTHER]).filter((t) => counts.get(t.key))
      .sort((a, b) => counts.get(b.key) - counts.get(a.key));

    const bar = $('topicBar');
    bar.textContent = '';
    used.forEach((t) => {
      const seg = document.createElement('span');
      seg.style.flexGrow = String(counts.get(t.key));
      seg.style.background = t.color;
      seg.dataset.key = t.key;
      bar.appendChild(seg);
    });

    const chips = $('topicChips');
    chips.textContent = '';
    const mk = (key, name, n, color) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'tchip';
      b.setAttribute('aria-pressed', String(state.filter === key));
      if (color) { const dot = document.createElement('i'); dot.style.background = color; b.appendChild(dot); }
      b.appendChild(document.createTextNode(name + ' '));
      const c = document.createElement('b'); c.textContent = String(n); b.appendChild(c);
      b.addEventListener('click', () => { state.filter = (state.filter === key && key !== 'all') ? 'all' : key; applyFilter(); });
      chips.appendChild(b);
    };
    mk('all', 'All', items.length, null);
    used.forEach((t) => mk(t.key, t.name, counts.get(t.key), t.color));
    $('topicTotal').textContent = used.length + (used.length === 1 ? ' topic' : ' topics');
    card.hidden = false;
  }

  function applyFilter() {
    const f = state.filter;
    document.querySelectorAll('#list li[data-topic]').forEach((li) => { li.hidden = f !== 'all' && li.dataset.topic !== f; });
    document.querySelectorAll('#topicChips .tchip').forEach((b, i) => {
      const keys = ['all'].concat([...document.querySelectorAll('#topicBar span')].map((s) => s.dataset.key));
      b.setAttribute('aria-pressed', String(keys[i] === f));
    });
    const bar = $('topicBar');
    bar.classList.toggle('filtered', f !== 'all');
    bar.querySelectorAll('span').forEach((s) => s.classList.toggle('on', s.dataset.key === f));
    const shown = document.querySelectorAll('#list li[data-topic]:not([hidden])').length;
    $('listHint').textContent = f === 'all' ? 'Tap to hear it in full' : shown + ' shown · tap chip to clear';
  }

  // ---------- "new since you last opened" ----------
  function markNew(items) {
    let seen = null;
    try { seen = JSON.parse(getPref('seenIds') || 'null'); } catch (e) { seen = null; }
    const first = !Array.isArray(seen);
    const seenSet = new Set(first ? [] : seen.filter((x) => typeof x === 'string'));
    items.forEach((it) => { it.isNew = !first && it.id && !seenSet.has(it.id); });
    const n = items.filter((it) => it.isNew).length;
    const badge = $('newBadge');
    badge.hidden = n === 0;
    badge.textContent = n + ' new';
    // Remember everything shown now, so next time only fresh circulars light up.
    const merged = items.map((it) => it.id).filter(Boolean).concat([...seenSet]);
    setPref('seenIds', JSON.stringify([...new Set(merged)].slice(0, 200)));
  }


  // ---------- freshness status ----------
  function dayDiff(a, b) {
    const da = new Date(a.getFullYear(), a.getMonth(), a.getDate());
    const db = new Date(b.getFullYear(), b.getMonth(), b.getDate());
    return Math.round((db - da) / 86400000);
  }

  function relDay(d, now) {
    const n = dayDiff(d, now);
    if (n <= 0) return 'today';
    if (n === 1) return 'yesterday';
    return n + ' days ago';
  }

  function renderStatus(d) {
    const now = new Date();
    const dates = d.items.map((it) => it.date).filter(Boolean).sort();
    const latest = dates.length ? new Date(dates[dates.length - 1] + 'T00:00:00') : null;
    const checked = d.updated ? new Date(d.updated) : null;
    const box = $('updated');
    box.textContent = '';

    const line = (cls, label, value) => {
      const p = document.createElement('span');
      p.className = 'stat ' + cls;
      const i = document.createElement('i');
      const b = document.createElement('b');
      b.textContent = label + ' ';
      p.append(i, b, document.createTextNode(value));
      box.appendChild(p);
    };

    if (latest && !isNaN(latest)) {
      const short = latest.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
      line('stat-latest', 'Last RBI circular', short + ' · ' + relDay(latest, now));
    }
    if (checked && !isNaN(checked)) {
      const hrs = (now - checked) / 3600000;
      const time = checked.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
      const day = relDay(checked, now);
      const when = day === 'today' || day === 'yesterday'
        ? day + ', ' + time
        : checked.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) + ', ' + time;
      line(hrs > 26 ? 'stat-stale' : 'stat-checked', 'App checked', when);
    }
    if (latest && checked && dayDiff(latest, checked) >= 1) {
      const note = document.createElement('span');
      note.className = 'stat-note';
      note.textContent = 'No new RBI circulars since then. The app is up to date.';
      box.appendChild(note);
    }
  }

  // ---------- AI breakdown (gist, applies to, deadlines, actions) ----------
  function cleanAi(a) {
    if (!a || typeof a !== 'object') return null;
    const arr = (v, n) => (Array.isArray(v) ? v.slice(0, n) : []);
    const date = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : '');
    const out = {
      gist: str(a.gist, 400),
      applies: arr(a.applies_to, 6).map((x) => str(x, 70)).filter(Boolean),
      deadlines: arr(a.deadlines, 6).filter((x) => x && typeof x === 'object')
        .map((x) => ({ date: date(str(x.date, 10)), what: str(x.what, 200), quote: str(x.quote, 320) }))
        .filter((x) => x.what && x.quote),
      actions: arr(a.actions, 6).filter((x) => x && typeof x === 'object')
        .map((x) => ({ text: str(x.text, 220), quote: str(x.quote, 320) }))
        .filter((x) => x.text && x.quote),
    };
    return out.gist ? out : null;
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  }

  function isImmediate(dl) {
    return !dl.date && /immediate/i.test(dl.what + ' ' + dl.quote);
  }

  function dlLabel(dl, it) {
    if (dl.date) return new Date(dl.date + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
    if (isImmediate(dl)) return 'Immediately' + (it.date ? ' (' + new Date(it.date + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) + ')' : '');
    return 'Date in circular';
  }

  function quoteBox(q) {
    const b = el('blockquote', 'src-quote');
    b.appendChild(el('span', 'src-label', 'From the circular'));
    b.appendChild(document.createTextNode('“' + q + '”'));
    return b;
  }

  function buildBreakdown(it) {
    const a = it.ai;
    const wrap = el('div', 'ai-wrap');
    const gist = el('p', 'gist');
    gist.appendChild(el('span', 'ai-tag', 'AI'));
    gist.appendChild(document.createTextNode(a.gist));
    wrap.appendChild(gist);
    if (a.applies.length) {
      const row = el('div', 'applies');
      row.appendChild(el('span', 'applies-label', 'Applies to'));
      a.applies.forEach((x) => row.appendChild(el('span', 'apply-chip', x)));
      wrap.appendChild(row);
    }
    if (a.deadlines.length || a.actions.length) {
      const det = el('details', 'breakdown');
      const n = a.deadlines.length + a.actions.length;
      det.appendChild(el('summary', null, 'Dates & action points (' + n + ')'));
      if (a.deadlines.length) {
        det.appendChild(el('h4', null, 'Key dates'));
        a.deadlines.forEach((dl) => {
          const box = el('div', 'bd-item');
          const head = el('div', 'bd-head');
          head.appendChild(el('span', 'date-pill', dlLabel(dl, it)));
          head.appendChild(el('span', null, dl.what));
          box.append(head, quoteBox(dl.quote));
          det.appendChild(box);
        });
      }
      if (a.actions.length) {
        det.appendChild(el('h4', null, 'What to do'));
        a.actions.forEach((ac) => {
          const box = el('div', 'bd-item');
          box.append(el('div', 'bd-head action', ac.text), quoteBox(ac.quote));
          det.appendChild(box);
        });
      }
      det.appendChild(el('p', 'small dim', 'AI picked these out. Each one shows the exact line it came from, so check it there.'));
      wrap.appendChild(det);
    }
    return wrap;
  }

  function breakdownSpeech(it) {
    const a = it.ai;
    let t = it.title + '. In short: ' + a.gist + ' ';
    if (a.applies.length) t += 'This applies to ' + a.applies.join(', ') + '. ';
    a.deadlines.forEach((dl) => {
      t += (dl.date ? 'On ' + niceDate(dl.date) + ': ' : isImmediate(dl) ? 'With immediate effect: ' : 'Key date: ') + dl.what + '. ';
    });
    if (a.actions.length) t += 'What to do: ' + a.actions.map((x) => x.text).join('. ') + '. ';
    return t;
  }

  function renderDeadlines(items) {
    const card = $('deadlineCard');
    const list = $('deadlineList');
    list.textContent = '';
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const rows = [];
    const seen = new Set();
    items.forEach((it, idx) => {
      if (!it.ai) return;
      it.ai.deadlines.forEach((dl) => {
        let when = null;
        if (dl.date) {
          when = new Date(dl.date + 'T00:00:00');
          if (isNaN(when) || (today - when) / 86400000 > 7) return; // skip dates more than a week past
        } else if (isImmediate(dl) && it.date) {
          when = new Date(it.date + 'T00:00:00');
          if ((today - when) / 86400000 > 14) return;
        } else return;
        const key = it.title + '|' + dl.what;
        if (seen.has(key)) return;
        seen.add(key);
        rows.push({ when, dl, it, idx });
      });
    });
    rows.sort((a, b) => a.when - b.when);
    if (!rows.length) { card.hidden = true; return; }
    rows.slice(0, 8).forEach((r) => {
      const li = el('li');
      const btn = el('button', 'dl-row');
      btn.type = 'button';
      const days = Math.round((r.when - today) / 86400000);
      const pill = el('span', 'date-pill ' + (days < 0 ? 'past' : days <= 30 ? 'soon' : ''), dlLabel(r.dl, r.it));
      const body = el('span', 'dl-body');
      body.append(el('span', 'dl-what', r.dl.what), el('span', 'dl-from', r.it.title));
      btn.append(pill, body);
      btn.addEventListener('click', () => {
        state.filter = 'all';
        applyFilter();
        const target = document.querySelector('#list li[data-idx="' + r.idx + '"]');
        if (target) {
          const det = target.querySelector('details.breakdown');
          if (det) det.open = true;
          target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      });
      li.appendChild(btn);
      list.appendChild(li);
    });
    $('deadlineTotal').textContent = rows.length + (rows.length === 1 ? ' date' : ' dates');
    card.hidden = false;
  }

  // ---------- data ----------
  function validate(d) {
    if (!d || typeof d !== 'object' || !Array.isArray(d.items)) throw new Error('bad data');
    const items = d.items.slice(0, 20).map((it) => ({
      id: str(it.id, 40),
      title: str(it.title, 400),
      date: str(it.date, 10),
      link: safeLink(str(it.link, 500)),
      text: str(it.text, 60000),
      ai: cleanAi(it.ai),
    })).filter((it) => it.title);
    const b = d.briefing && typeof d.briefing === 'object' ? d.briefing : {};
    return {
      updated: str(d.updated, 40),
      briefing: {
        kind: b.kind === 'ai' ? 'ai' : 'extract',
        text: str(b.text, 4000),
        audio: safeAudio(str(b.audio, 80)),
      },
      items,
    };
  }

  function render() {
    const d = state.data;
    renderStatus(d);
    const count = $('count');
    if (count) count.textContent = String(d.items.length);
    const hasBrief = d.briefing.text.length > 0;
    $('playBriefing').disabled = !hasBrief;
    const note = $('aiNote');
    note.hidden = !hasBrief;
    note.textContent = d.briefing.kind === 'ai'
      ? 'This summary is written by AI. Listen to the full circular before acting on anything.'
      : 'AI summary unavailable today, so this reads the opening lines of each circular.';

    d.items.forEach((it) => { it.topic = topicOf(it); });
    markNew(d.items);
    renderTopics(d.items);
    renderDeadlines(d.items);

    const list = $('list');
    list.textContent = '';
    if (!d.items.length) {
      const li = document.createElement('li');
      li.textContent = 'No circulars yet. The first update will appear soon.';
      list.appendChild(li);
      return;
    }
    d.items.forEach((it, idx) => {
      const li = document.createElement('li');
      li.dataset.topic = it.topic.key;
      li.dataset.idx = String(idx);
      if (it.isNew) li.classList.add('is-new');
      const t = document.createElement('div');
      t.className = 'title';
      if (it.isNew) { const tag = document.createElement('span'); tag.className = 'tag-new'; tag.textContent = 'NEW'; t.appendChild(tag); }
      t.appendChild(document.createTextNode(it.title));
      const m = document.createElement('div');
      m.className = 'meta';
      m.textContent = [niceDate(it.date), it.topic.name].filter(Boolean).join(' · ');
      const row = document.createElement('div');
      row.className = 'row';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = '▶︎ Read full circular';
      btn.addEventListener('click', () => {
        const intro = it.title + '. ' + (it.date ? 'Dated ' + niceDate(it.date) + '. ' : '');
        speak(intro + (it.text || 'The full text is not available. Please open it on the RBI website.'), it.title);
      });
      if (it.ai) {
        const sb = document.createElement('button');
        sb.type = 'button';
        sb.className = 'ghost';
        sb.textContent = '▶︎ Hear key points';
        sb.addEventListener('click', () => speak(breakdownSpeech(it), it.title + ' (key points)'));
        row.appendChild(sb);
      }
      row.appendChild(btn);
      if (it.link) {
        const a = document.createElement('a');
        a.href = it.link;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = 'Open on RBI site';
        row.appendChild(a);
      }
      li.append(t, m);
      if (it.ai) li.appendChild(buildBreakdown(it));
      li.appendChild(row);
      list.appendChild(li);
    });
    applyFilter();
  }

  async function load() {
    try {
      const res = await fetch('data.json', { cache: 'no-cache' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      state.data = validate(await res.json());
      render();
    } catch (e) {
      $('updated').textContent = 'Could not load updates. Check your internet and reopen the app.';
    }
  }

  // ---------- install tip ----------
  function setupInstall() {
    const standalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
    if (standalone || getPref('installHidden') === '1') return;
    const ua = navigator.userAgent;
    const isIOS = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const box = $('installBox');
    const text = $('installText');

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.deferredPrompt = e;
      text.textContent = 'Add it to your home screen so it opens like an app.';
      $('installBtn').hidden = false;
      box.hidden = false;
    });

    if (isIOS) {
      text.textContent = /CriOS/.test(ua)
        ? 'Tap the Share icon in the address bar, then “Add to Home Screen”.'
        : 'Tap the Share button at the bottom, then “Add to Home Screen”.';
      box.hidden = false;
    } else if (/Android/.test(ua)) {
      text.textContent = 'Tap ⋮ at the top right, then “Install app” or “Add to Home screen”.';
      box.hidden = false;
    }

    $('installBtn').addEventListener('click', async () => {
      if (!state.deferredPrompt) return;
      state.deferredPrompt.prompt();
      try { await state.deferredPrompt.userChoice; } catch (e) { /* ignore */ }
      state.deferredPrompt = null;
      box.hidden = true;
    });
    $('installClose').addEventListener('click', () => { box.hidden = true; setPref('installHidden', '1'); });
    window.addEventListener('appinstalled', () => { box.hidden = true; });
  }

  // ---------- wire up ----------
  const r = parseFloat(getPref('rate'));
  if (r >= 0.6 && r <= 1.4) state.rate = r;
  state.voiceURI = getPref('voice') || '';
  $('speed').value = String(state.rate);
  $('speedVal').textContent = state.rate.toFixed(1) + '×';
  $('speed').addEventListener('input', (e) => {
    state.rate = Math.min(1.4, Math.max(0.6, parseFloat(e.target.value) || 1));
    $('speedVal').textContent = state.rate.toFixed(1) + '×';
    player.playbackRate = state.rate;
    setPref('rate', String(state.rate));
  });
  $('voiceSel').addEventListener('change', (e) => {
    const v = englishVoices().find((x) => x.voiceURI === e.target.value);
    if (v) { state.voice = v; state.voiceURI = v.voiceURI; setPref('voice', v.voiceURI); }
  });
  $('voiceTest').addEventListener('click', () => {
    speak('This is how full circulars will sound with this voice.', 'Voice test');
  });
  $('playBriefing').addEventListener('click', () => {
    const d = state.data;
    if (!d) return;
    const when = d.updated ? 'updated ' + niceDate(d.updated) : '';
    const text = 'Here is your RBI briefing, ' + when + '. ' + d.briefing.text;
    if (d.briefing.audio) playAudio(d.briefing.audio, "Today's RBI briefing", text);
    else speak(text, "Today's RBI briefing");
  });
  $('pauseBtn').addEventListener('click', togglePause);
  $('stopBtn').addEventListener('click', () => { stopAll(); setPlaying(false, 'Stopped.'); });

  if (synth) {
    refreshVoices();
    if (synth.addEventListener) synth.addEventListener('voiceschanged', refreshVoices);
    else synth.onvoiceschanged = refreshVoices;
  }
  setupInstall();
  load();
})();
