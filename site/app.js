'use strict';

// RBI Updates: reads a daily AI summary and full RBI circulars aloud.
// Security: no third-party code, no HTML injection (textContent only),
// links limited to https://*.rbi.org.in, no personal data stored.

(function () {
  const $ = (id) => document.getElementById(id);
  const synth = window.speechSynthesis;
  const state = { data: null, rate: 1, voice: null, paused: false };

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

  function niceDate(iso) {
    if (!iso) return '';
    const d = new Date(iso.length === 10 ? iso + 'T00:00:00' : iso);
    if (isNaN(d)) return '';
    return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' });
  }

  function loadPrefs() {
    try {
      const r = parseFloat(localStorage.getItem('rate'));
      if (r >= 0.6 && r <= 1.4) state.rate = r;
    } catch (e) { /* storage may be unavailable */ }
  }

  function savePrefs() {
    try { localStorage.setItem('rate', String(state.rate)); } catch (e) { /* ignore */ }
  }

  // ---------- speech ----------
  function pickVoice() {
    if (!synth) return;
    const vs = synth.getVoices();
    state.voice =
      vs.find((v) => v.lang === 'en-IN') ||
      vs.find((v) => v.lang === 'en-GB') ||
      vs.find((v) => v.lang && v.lang.toLowerCase().startsWith('en')) ||
      null;
  }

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

  function setPlaying(on, label) {
    $('pauseBtn').disabled = !on;
    $('stopBtn').disabled = !on;
    $('pauseBtn').textContent = 'Pause';
    state.paused = false;
    $('nowPlaying').textContent = on ? 'Now reading: ' + label : label || '';
  }

  function speak(text, label) {
    if (!synth) { $('nowPlaying').textContent = 'Sorry, this phone cannot read aloud.'; return; }
    synth.cancel();
    const parts = chunk(text);
    if (!parts.length) return;
    parts.forEach((p, i) => {
      const u = new SpeechSynthesisUtterance(p);
      u.lang = state.voice ? state.voice.lang : 'en-IN';
      if (state.voice) u.voice = state.voice;
      u.rate = state.rate;
      if (i === parts.length - 1) u.onend = () => setPlaying(false, 'Finished.');
      synth.speak(u);
    });
    setPlaying(true, label);
  }

  function togglePause() {
    if (!synth) return;
    if (state.paused) { synth.resume(); state.paused = false; $('pauseBtn').textContent = 'Pause'; }
    else { synth.pause(); state.paused = true; $('pauseBtn').textContent = 'Resume'; }
  }

  function stop() {
    if (synth) synth.cancel();
    setPlaying(false, 'Stopped.');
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
    })).filter((it) => it.title);
    const b = d.briefing && typeof d.briefing === 'object' ? d.briefing : {};
    return {
      updated: str(d.updated, 40),
      briefing: { kind: b.kind === 'ai' ? 'ai' : 'extract', text: str(b.text, 4000) },
      items,
    };
  }

  function render() {
    const d = state.data;
    $('updated').textContent = d.updated ? 'Updated ' + niceDate(d.updated) : '';
    const hasBrief = d.briefing.text.length > 0;
    $('playBriefing').disabled = !hasBrief;
    const note = $('aiNote');
    note.hidden = !hasBrief;
    note.textContent = d.briefing.kind === 'ai'
      ? 'This summary is written by AI. Listen to the full circular before acting on anything.'
      : 'AI summary unavailable today, so this reads the opening lines of each circular.';

    const list = $('list');
    list.textContent = '';
    if (!d.items.length) {
      const li = document.createElement('li');
      li.textContent = 'No circulars yet. The first update will appear soon.';
      list.appendChild(li);
      return;
    }
    d.items.forEach((it) => {
      const li = document.createElement('li');
      const t = document.createElement('div');
      t.className = 'title';
      t.textContent = it.title;
      const m = document.createElement('div');
      m.className = 'meta';
      m.textContent = niceDate(it.date);
      const row = document.createElement('div');
      row.className = 'row';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = '▶︎ Read full circular';
      btn.addEventListener('click', () => {
        const intro = it.title + '. ' + (it.date ? 'Dated ' + niceDate(it.date) + '. ' : '');
        speak(intro + (it.text || 'The full text is not available. Please open it on the RBI website.'), it.title);
      });
      row.appendChild(btn);
      if (it.link) {
        const a = document.createElement('a');
        a.href = it.link;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = 'Open on RBI site';
        row.appendChild(a);
      }
      li.append(t, m, row);
      list.appendChild(li);
    });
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

  // ---------- wire up ----------
  loadPrefs();
  $('speed').value = String(state.rate);
  $('speedVal').textContent = state.rate.toFixed(1) + '×';
  $('speed').addEventListener('input', (e) => {
    state.rate = Math.min(1.4, Math.max(0.6, parseFloat(e.target.value) || 1));
    $('speedVal').textContent = state.rate.toFixed(1) + '×';
    savePrefs();
  });
  $('playBriefing').addEventListener('click', () => {
    const d = state.data;
    if (!d) return;
    const when = d.updated ? 'updated ' + niceDate(d.updated) : '';
    speak('Here is your RBI briefing, ' + when + '. ' + d.briefing.text, "Today's RBI briefing");
  });
  $('pauseBtn').addEventListener('click', togglePause);
  $('stopBtn').addEventListener('click', stop);

  if (synth) {
    pickVoice();
    synth.addEventListener && synth.addEventListener('voiceschanged', pickVoice);
  }
  load();
})();
