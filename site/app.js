'use strict';

// RBI Updates: plays a daily AI summary (AI audio when available), shows an
// AI breakdown per circular, and reads full circulars aloud with the phone's voice.
// Security: no third-party code, no HTML injection (textContent only),
// links limited to https://*.rbi.org.in, audio only from this site,
// only preferences (speed, voice, seen circulars) stored on the phone.

(function () {
  const $ = (id) => document.getElementById(id);
  const synth = window.speechSynthesis;
  const player = $('player');
  const state = {
    data: null, rate: 1, voice: null, voiceURI: '', paused: false, mode: null,
    deferredPrompt: null, filter: 'all', open: -1, view: 'list',
  };

  // ---------- small helpers ----------
  function str(v, max) { return typeof v === 'string' ? v.slice(0, max) : ''; }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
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

  function safeItemFile(path, dir, ext) {
    const re = new RegExp('^' + dir + '/[A-Za-z0-9_-]{4,40}\\.(' + ext + ')(\\?v=[A-Za-z0-9_-]{1,40})?$');
    return re.test(path || '') ? path : '';
  }

  function day(iso) { return new Date(iso + 'T00:00:00'); }

  function niceDate(iso) {
    if (!iso) return '';
    const d = new Date(iso.length === 10 ? iso + 'T00:00:00' : iso);
    if (isNaN(d)) return '';
    return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' });
  }

  function shortDate(iso) {
    const d = day(iso);
    return isNaN(d) ? '' : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
  }

  function getPref(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function setPref(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } }

  function icon(kind) {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('width', '16'); s.setAttribute('height', '16');
    s.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('fill', 'none'); p.setAttribute('stroke', 'currentColor'); p.setAttribute('stroke-width', '2');
    p.setAttribute('stroke-linecap', 'round'); p.setAttribute('stroke-linejoin', 'round');
    p.setAttribute('d', kind === 'mail'
      ? 'M3 6h18v12H3zM3 7l9 6 9-6'
      : 'M4 4h16v11H4zM8 20l4-5 4 5M8 9h8M8 12h5');
    s.appendChild(p);
    return s;
  }

  function chevron() {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('width', '18'); s.setAttribute('height', '18');
    s.setAttribute('class', 'chev'); s.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', 'M6 9l6 6 6-6'); p.setAttribute('fill', 'none');
    p.setAttribute('stroke', 'currentColor'); p.setAttribute('stroke-width', '2');
    p.setAttribute('stroke-linecap', 'round'); p.setAttribute('stroke-linejoin', 'round');
    s.appendChild(p);
    return s;
  }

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
      const o = el('option', null, 'Default voice');
      o.value = '';
      sel.appendChild(o);
      state.voice = null;
      return;
    }
    vs.forEach((v) => {
      const o = el('option', null, v.name + ' (' + v.lang + ')');
      o.value = v.voiceURI;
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

  function setPauseIcon() {
    $('pauseIcon').hidden = state.paused;
    $('resumeIcon').hidden = !state.paused;
    $('pauseBtn').setAttribute('aria-label', state.paused ? 'Resume' : 'Pause');
  }

  function setPlaying(on, label, mode) {
    state.mode = on ? mode : null;
    state.paused = false;
    setPauseIcon();
    $('mini').hidden = !on;
    if (on) {
      $('nowPlaying').textContent = label;
      $('miniHint').textContent = mode === 'speech' ? 'Phone voice · no sound? turn off silent mode' : 'Now playing';
    }
  }

  function stopAll() {
    if (synth) synth.cancel();
    if (!player.paused) player.pause();
    player.removeAttribute('src');
  }

  // Playing a short silent clip first moves iPhone audio to "playback" mode,
  // so the phone voice can be heard even when the silent switch is on.
  const unlocker = new Audio('silent.mp3');
  function unlockAudio() {
    try { const p = unlocker.play(); if (p && p.catch) p.catch(() => {}); } catch (e) { /* ignore */ }
  }

  function speak(text, label) {
    if (!synth) { alertLine('Sorry, this phone cannot read aloud.'); return; }
    stopAll();
    unlockAudio();
    const parts = chunk(text);
    if (!parts.length) return;
    const voice = state.voice && synth.getVoices().some((v) => v.voiceURI === state.voice.voiceURI) ? state.voice : null;
    setPlaying(true, label, 'speech');
    const token = (state.token = (state.token || 0) + 1);
    // iPhone drops speech queued straight after cancel(), so give it a moment.
    setTimeout(() => {
      if (token !== state.token) return;
      parts.forEach((p, i) => {
        const u = new SpeechSynthesisUtterance(p);
        if (voice) { u.voice = voice; u.lang = voice.lang; } else { u.lang = 'en-IN'; }
        u.rate = state.rate;
        if (i === parts.length - 1) u.onend = () => { if (token === state.token) setPlaying(false); };
        synth.speak(u);
      });
      if (synth.paused) synth.resume();
    }, 150);
  }

  function playAudio(src, label, fallbackText) {
    stopAll();
    state.token = (state.token || 0) + 1;
    player.src = src;
    player.playbackRate = state.rate;
    player.onended = () => setPlaying(false);
    player.onerror = () => speak(fallbackText, label);
    const p = player.play();
    if (p && p.catch) p.catch(() => speak(fallbackText, label));
    setPlaying(true, label, 'audio');
  }

  function togglePause() {
    if (state.mode === 'audio') {
      if (state.paused) player.play(); else player.pause();
    } else if (synth) {
      if (state.paused) synth.resume(); else synth.pause();
    }
    state.paused = !state.paused;
    setPauseIcon();
  }

  function alertLine(msg) { $('status').textContent = msg; }

  function setRate(r) {
    state.rate = Math.min(1.4, Math.max(0.6, Math.round(r * 10) / 10 || 1));
    const label = state.rate.toFixed(1) + '×';
    $('speedVal').textContent = label;
    $('speedBtn').textContent = label;
    $('speed').value = String(state.rate);
    player.playbackRate = state.rate;
    setPref('rate', String(state.rate));
  }

  // ---------- topics (keyword matching on title + opening text) ----------
  const TOPICS = [
    { key: 'kyc', name: 'KYC & AML', color: '#ff4757', re: /know your customer|\bkyc\b|money mule|anti-money|\baml\b|terrorist financing/ },
    { key: 'forex', name: 'Forex', color: '#3b74ff', re: /foreign exchange|\bfema\b|a\.p\. \(dir|authorised persons?|authorised dealer|money changing|overseas|external commercial|export|import/ },
    { key: 'markets', name: 'Money markets', color: '#8fb0ff', re: /money market|call, notice|\brepo\b|government securit|g-sec|treasury bill|bond|derivative|liquidity/ },
    { key: 'payments', name: 'Payments', color: '#ffe58a', re: /payment system|payments? bank|\bupi\b|prepaid|card|wallet|\bneft\b|\brtgs\b|digital payment/ },
    { key: 'coop', name: 'Co-op banks', color: '#ffd23f', re: /co-operative|cooperative|\bucbs?\b|rural bank|local area bank/ },
    { key: 'lending', name: 'Loans & credit', color: '#ff8a94', re: /\bloans?\b|credit|lending|\bnpa\b|priority sector|advances|interest rate/ },
  ];
  const OTHER = { key: 'other', name: 'Other', color: 'rgba(243,244,247,0.4)' };

  function topicOf(it) {
    const hay = (it.title + ' ' + it.text.slice(0, 400)).toLowerCase();
    return TOPICS.find((t) => t.re.test(hay)) || OTHER;
  }

  function renderChips(items) {
    const box = $('chips');
    box.textContent = '';
    const counts = new Map();
    items.forEach((it) => counts.set(it.topic.key, (counts.get(it.topic.key) || 0) + 1));
    const used = TOPICS.concat([OTHER]).filter((t) => counts.get(t.key))
      .sort((a, b) => counts.get(b.key) - counts.get(a.key));
    const mk = (key, name, n, color) => {
      const b = el('button', 'chip');
      b.type = 'button';
      b.dataset.key = key;
      b.setAttribute('aria-pressed', String(state.filter === key));
      if (color) { const dot = el('i'); dot.style.background = color; b.appendChild(dot); }
      b.appendChild(document.createTextNode(name + ' '));
      b.appendChild(el('b', null, String(n)));
      b.addEventListener('click', () => {
        state.filter = (state.filter === key && key !== 'all') ? 'all' : key;
        applyFilter();
      });
      box.appendChild(b);
    };
    mk('all', 'All', items.length, null);
    used.forEach((t) => mk(t.key, t.name, counts.get(t.key), t.color));
    box.hidden = used.length < 2;
  }

  function applyFilter() {
    const f = state.filter;
    document.querySelectorAll('#list .item').forEach((li) => { li.hidden = f !== 'all' && li.dataset.topic !== f; });
    document.querySelectorAll('#chips .chip').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.key === f)));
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
    const latest = dates.length ? day(dates[dates.length - 1]) : null;
    const checked = d.updated ? new Date(d.updated) : null;
    const box = $('status');
    box.textContent = '';
    if (checked && !isNaN(checked)) {
      const hrs = (now - checked) / 3600000;
      const dot = el('i', 'dot' + (hrs > 26 ? ' stale' : ''));
      const time = checked.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
      const rd = relDay(checked, now);
      const when = (rd === 'today' || rd === 'yesterday' ? rd : shortDate(checked.toISOString().slice(0, 10))) + ' ' + time;
      const l1 = el('span', 'status-line1');
      l1.append(dot, el('span', null, 'Checked ' + when));
      box.appendChild(l1);
    }
    if (latest && !isNaN(latest)) {
      const fresh = checked && dayDiff(latest, checked) >= 1 ? ' · nothing newer yet' : '';
      box.appendChild(el('span', 'status-line2', 'Last RBI circular ' + shortDate(dates[dates.length - 1]) + fresh));
    }
  }

  // ---------- AI breakdown ----------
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

  function isImmediate(dl) { return !dl.date && /immediate/i.test(dl.what + ' ' + dl.quote); }

  function whenLabel(dl) {
    if (dl.date) return day(dl.date).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
    if (isImmediate(dl)) return 'Immediately';
    return 'Time limit';
  }

  function breakdownSpeech(it) {
    const a = it.ai;
    let t = it.title + '. In short: ' + a.gist + ' ';
    if (a.applies.length) t += 'This applies to ' + a.applies.join(', ') + '. ';
    a.deadlines.forEach((dl) => {
      t += (dl.date ? 'On ' + niceDate(dl.date) + ': ' : isImmediate(dl) ? 'With immediate effect: ' : 'Time limit: ') + dl.what + '. ';
    });
    if (a.actions.length) t += 'What to do: ' + a.actions.map((x) => x.text).join('. ') + '. ';
    return t;
  }

  // ---------- slides + email ----------
  const blobs = new Map();
  function prefetch(url) {
    if (!url || blobs.has(url)) return;
    blobs.set(url, fetch(url).then((r) => (r.ok ? r.blob() : null)).catch(() => null));
  }

  function downloadFile(url, name) {
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  // Opens the phone's share sheet (Mail, WhatsApp, Outlook, Files...) with the slides attached.
  async function shareSlides(url, name, title) {
    prefetch(url);
    const blob = await blobs.get(url);
    if (blob && navigator.canShare) {
      const file = new File([blob], name, { type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' });
      if (navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title }); return; } catch (e) {
          if (e && e.name === 'AbortError') return;
        }
      }
    }
    downloadFile(url, name);
  }

  function emailTo(subject, body) {
    const b = body.length > 1800 ? body.slice(0, 1790) + '…' : body;
    window.location.href = 'mailto:?subject=' + encodeURIComponent(subject) + '&body=' + encodeURIComponent(b);
  }

  function fileName(title) {
    return (title.replace(/[^A-Za-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'RBI circular') + '.pptx';
  }

  function pointsText(it) {
    const a = it.ai;
    const lines = [it.title, it.date ? 'Dated ' + niceDate(it.date) : ''];
    if (a) {
      lines.push('', 'In short: ' + a.gist);
      if (a.applies.length) lines.push('Applies to: ' + a.applies.join(', '));
      if (a.deadlines.length) {
        lines.push('', 'Key dates:');
        a.deadlines.forEach((dl) => lines.push('- ' + whenLabel(dl) + ': ' + dl.what));
      }
      if (a.actions.length) {
        lines.push('', 'What to do:');
        a.actions.forEach((x) => lines.push('- ' + x.text));
      }
    }
    if (it.link) lines.push('', 'Circular: ' + it.link);
    lines.push('', 'AI summary from the RBI Updates app. Please check the official circular before acting.');
    return lines.filter((l, i, arr) => !(l === '' && arr[i - 1] === '')).join('\n');
  }

  function summaryText(d) {
    const lines = ["RBI updates: today's briefing", '', d.briefing.text, ''];
    d.items.slice(0, 10).forEach((it, i) => {
      lines.push((i + 1) + '. ' + it.title + (it.date ? ' (' + shortDate(it.date) + ')' : ''));
      if (it.ai) lines.push('   ' + it.ai.gist);
    });
    lines.push('', 'AI summary from the RBI Updates app. Please check the official circulars before acting.');
    return lines.join('\n');
  }

  function point(whenText, text, quote) {
    const p = el('div', 'point');
    const head = el('div', 'point-head');
    if (whenText) head.appendChild(el('span', 'when', whenText));
    head.appendChild(el('span', null, text));
    p.append(head, el('p', 'quote', '“' + quote + '”'));
    return p;
  }

  function buildBody(it) {
    const body = el('div', 'item-body');
    const a = it.ai;
    if (a && a.applies.length) {
      const row = el('div', 'applies');
      a.applies.forEach((x) => row.appendChild(el('span', 'tag', x)));
      body.appendChild(row);
    }
    if (a && a.deadlines.length) {
      body.appendChild(el('p', 'sec', 'Key dates'));
      a.deadlines.forEach((dl) => body.appendChild(point(whenLabel(dl), dl.what, dl.quote)));
    }
    if (a && a.actions.length) {
      body.appendChild(el('p', 'sec', 'What to do'));
      a.actions.forEach((ac) => body.appendChild(point('', ac.text, ac.quote)));
    }
    if (a) body.appendChild(el('p', 'fine', 'AI summary. Quotes are copied from the circular, so check them there before acting.'));

    const acts = el('div', 'actions');
    if (a) {
      const k = el('button', 'pill-btn primary', '▶︎ Key points');
      k.type = 'button';
      k.addEventListener('click', () => {
        if (it.audio) playAudio(it.audio, it.title + ' · key points', breakdownSpeech(it));
        else speak(breakdownSpeech(it), it.title + ' · key points');
      });
      acts.appendChild(k);
    }
    const full = el('button', 'pill-btn' + (a ? '' : ' primary'), '▶︎ Full circular');
    full.type = 'button';
    full.addEventListener('click', () => {
      const intro = it.title + '. ' + (it.date ? 'Dated ' + niceDate(it.date) + '. ' : '');
      speak(intro + (it.text || 'The full text is not available. Please open it on the RBI website.'), it.title);
    });
    acts.appendChild(full);
    if (it.link) {
      const l = el('a', 'text-link', 'RBI site');
      l.href = it.link;
      l.target = '_blank';
      l.rel = 'noopener noreferrer';
      acts.appendChild(l);
    }
    body.appendChild(acts);

    const share = el('div', 'actions share');
    if (it.slides) {
      prefetch(it.slides);
      const sb = el('button', 'pill-btn sm', 'Slides');
      sb.type = 'button';
      sb.prepend(icon('slides'));
      sb.addEventListener('click', () => shareSlides(it.slides, fileName(it.title), it.title));
      share.appendChild(sb);
    }
    const eb = el('button', 'pill-btn sm', 'Email');
    eb.type = 'button';
    eb.prepend(icon('mail'));
    eb.addEventListener('click', () => emailTo('RBI circular: ' + it.title, pointsText(it)));
    share.appendChild(eb);
    body.appendChild(share);
    return body;
  }

  function toggleItem(idx, forceOpen) {
    const items = document.querySelectorAll('#list .item');
    const was = state.open;
    state.open = forceOpen || was !== idx ? idx : -1;
    items.forEach((li) => {
      const i = Number(li.dataset.idx);
      const on = i === state.open;
      li.classList.toggle('open', on);
      li.querySelector('.item-head').setAttribute('aria-expanded', String(on));
      const body = li.querySelector('.item-body');
      if (on && !body) li.appendChild(buildBody(state.data.items[i]));
      if (!on && body) body.remove();
    });
  }

  // ---------- views ----------
  function setView(v) {
    state.view = v;
    $('viewList').hidden = v !== 'list';
    $('viewDates').hidden = v !== 'dates';
    $('tabList').setAttribute('aria-selected', String(v === 'list'));
    $('tabDates').setAttribute('aria-selected', String(v === 'dates'));
  }

  function renderDates(items) {
    const list = $('dateList');
    list.textContent = '';
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const rows = [];
    const seen = new Set();
    items.forEach((it, idx) => {
      if (!it.ai) return;
      it.ai.deadlines.forEach((dl) => {
        let when = null;
        if (dl.date) {
          when = day(dl.date);
          if (isNaN(when) || (today - when) / 86400000 > 7) return;
        } else if (isImmediate(dl) && it.date) {
          when = day(it.date);
          if ((today - when) / 86400000 > 14) return;
        } else return;
        const key = it.title + '|' + dl.what;
        if (seen.has(key)) return;
        seen.add(key);
        rows.push({ when, dl, it, idx });
      });
    });
    rows.sort((a, b) => a.when - b.when);
    $('datesCount').textContent = rows.length ? String(rows.length) : '';
    if (!rows.length) {
      list.appendChild(el('li', 'item empty', 'No upcoming dates in the latest circulars.'));
      return;
    }
    rows.slice(0, 12).forEach((r) => {
      const li = el('li', 'item');
      const btn = el('button', 'date-row');
      btn.type = 'button';
      const box = el('span', 'date-box' + (r.dl.date ? '' : ' now'));
      if (r.dl.date) {
        box.append(el('b', null, String(r.when.getDate())),
          el('small', null, r.when.toLocaleDateString('en-IN', { month: 'short' })));
      } else {
        box.append(el('b', null, 'NOW'), el('small', null, shortDate(r.it.date)));
      }
      const txt = el('span', 'date-text');
      txt.append(el('span', 'date-what', r.dl.what), el('span', 'date-from', r.it.title));
      btn.append(box, txt);
      btn.addEventListener('click', () => {
        setView('list');
        state.filter = 'all';
        applyFilter();
        toggleItem(r.idx, true);
        const target = document.querySelector('#list .item[data-idx="' + r.idx + '"]');
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
      li.appendChild(btn);
      list.appendChild(li);
    });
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
      audio: safeItemFile(str(it.audio, 120), 'audio', 'mp3|wav'),
      slides: safeItemFile(str(it.slides, 120), 'slides', 'pptx'),
    })).filter((it) => it.title);
    const dk = d.deck && typeof d.deck === 'object' ? d.deck : {};
    const deck = /^slides\/latest\.pptx(\?v=[A-Za-z0-9_-]{1,40})?$/.test(str(dk.file, 80)) ? str(dk.file, 80) : '';
    const b = d.briefing && typeof d.briefing === 'object' ? d.briefing : {};
    return {
      updated: str(d.updated, 40),
      briefing: { kind: b.kind === 'ai' ? 'ai' : 'extract', text: str(b.text, 4000), audio: safeAudio(str(b.audio, 80)) },
      items,
      deck,
    };
  }

  function render() {
    const d = state.data;
    renderStatus(d);
    const hasBrief = d.briefing.text.length > 0;
    $('playBriefing').disabled = !hasBrief;
    $('playSub').textContent = d.briefing.kind === 'ai'
      ? 'AI summary of the latest ' + Math.min(5, d.items.length) + ' circulars'
      : 'Opening lines of the latest circulars';
    const note = $('aiNote');
    note.hidden = !hasBrief;
    note.textContent = d.briefing.kind === 'ai'
      ? 'Written by AI. Check the full circular before acting.'
      : 'AI summary unavailable right now, so this reads the opening lines instead.';

    const deckBtn = $('deckBtn');
    deckBtn.hidden = !d.deck;
    if (d.deck) {
      $('deckLabel').textContent = 'Slides · all ' + d.items.filter((x) => x.ai).length;
      prefetch(d.deck);
    }
    $('shareRow').hidden = !hasBrief && !d.deck;

    d.items.forEach((it) => { it.topic = topicOf(it); });
    markNew(d.items);
    renderChips(d.items);
    renderDates(d.items);

    const list = $('list');
    list.textContent = '';
    if (!d.items.length) {
      list.appendChild(el('li', 'item empty', 'No circulars yet. The first update will appear soon.'));
      return;
    }
    d.items.forEach((it, idx) => {
      const li = el('li', 'item');
      li.dataset.topic = it.topic.key;
      li.dataset.idx = String(idx);
      const head = el('button', 'item-head');
      head.type = 'button';
      head.setAttribute('aria-expanded', 'false');
      const top = el('div', 'item-top');
      top.append(el('span', 'num n' + (idx % 3), String(idx + 1).padStart(2, '0')), el('span', 'item-title', it.title), chevron());
      const meta = el('div', 'meta');
      if (it.isNew) meta.appendChild(el('span', 'new-dot', 'NEW ·'));
      const dot = el('i'); dot.style.background = it.topic.color;
      meta.append(dot, el('span', null, [shortDate(it.date), it.topic.name].filter(Boolean).join(' · ')));
      head.append(top, meta);
      if (it.ai) head.appendChild(el('p', 'gist', it.ai.gist));
      head.addEventListener('click', () => toggleItem(idx));
      li.appendChild(head);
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
      alertLine('Could not load updates. Check your internet and reopen the app.');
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
      text.textContent = 'Add it to your home screen to open it like an app.';
      $('installBtn').hidden = false;
      box.hidden = false;
    });

    if (isIOS) {
      text.textContent = /CriOS/.test(ua)
        ? 'Install: tap Share in the address bar, then “Add to Home Screen”.'
        : 'Install: tap Share below, then “Add to Home Screen”.';
      box.hidden = false;
    } else if (/Android/.test(ua)) {
      text.textContent = 'Install: tap ⋮ at the top right, then “Install app”.';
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
  setRate(r >= 0.6 && r <= 1.4 ? r : 1);
  state.voiceURI = getPref('voice') || '';

  $('speed').addEventListener('input', (e) => setRate(parseFloat(e.target.value)));
  $('speedBtn').addEventListener('click', () => {
    const steps = [0.8, 1, 1.2, 1.4];
    const next = steps.find((s) => s > state.rate + 0.01) || steps[0];
    setRate(next); // audio changes at once; phone speech picks it up on the next item
  });
  $('voiceSel').addEventListener('change', (e) => {
    const v = englishVoices().find((x) => x.voiceURI === e.target.value);
    if (v) { state.voice = v; state.voiceURI = v.voiceURI; setPref('voice', v.voiceURI); }
  });
  $('voiceTest').addEventListener('click', () => speak('This is how full circulars will sound with this voice.', 'Voice test'));

  const openSheet = (on) => { $('sheet').hidden = !on; };
  $('settingsBtn').addEventListener('click', () => openSheet(true));
  $('sheetClose').addEventListener('click', () => openSheet(false));
  $('sheet').addEventListener('click', (e) => { if (e.target === $('sheet')) openSheet(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') openSheet(false); });

  $('tabList').addEventListener('click', () => setView('list'));
  $('tabDates').addEventListener('click', () => setView('dates'));

  $('playBriefing').addEventListener('click', () => {
    const d = state.data;
    if (!d) return;
    const when = d.updated ? 'updated ' + niceDate(d.updated) : '';
    const text = 'Here is your RBI briefing, ' + when + '. ' + d.briefing.text;
    if (d.briefing.audio) playAudio(d.briefing.audio, "Today's briefing", text);
    else speak(text, "Today's briefing");
  });
  $('deckBtn').addEventListener('click', () => {
    const d = state.data;
    if (d && d.deck) shareSlides(d.deck, 'RBI circulars ' + new Date().toISOString().slice(0, 10) + '.pptx', 'Latest RBI circulars');
  });
  $('mailBtn').addEventListener('click', () => {
    const d = state.data;
    if (d) emailTo("RBI updates: today's briefing", summaryText(d));
  });
  $('pauseBtn').addEventListener('click', togglePause);
  $('stopBtn').addEventListener('click', () => { stopAll(); setPlaying(false); });

  if (synth) {
    refreshVoices();
    if (synth.addEventListener) synth.addEventListener('voiceschanged', refreshVoices);
    else synth.onvoiceschanged = refreshVoices;
  }
  setupInstall();
  load();
})();
