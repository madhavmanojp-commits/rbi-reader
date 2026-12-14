"""
Extras made once per circular by the update job:

- AI audio of each circular's key points (site/audio/<id>.mp3). An audio file
  plays on iPhone even when the phone's silent switch is on, unlike the
  phone's built-in reading voice.
- Slides (.pptx) of each circular's key points (site/slides/<id>.pptx), plus one
  deck of all the latest circulars (site/slides/latest.pptx).

Each file is only rebuilt when its content changes, and files for circulars
that have dropped off the feed are deleted, so the repo doesn't keep growing.
Everything here is optional: any failure just leaves the app on its fallbacks.
"""

import hashlib
import re
import time
from datetime import datetime, timezone
from pathlib import Path

AUDIO_PER_RUN = 3        # new key-point recordings per run (keeps the free AI quota safe)
AUDIO_TIME_BUDGET = 150  # seconds per run spent on recordings
SAFE_ID = re.compile(r"^[A-Za-z0-9_-]{4,40}$")


def _digest(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:12]


def nice_date(iso: str) -> str:
    try:
        d = datetime.strptime(iso, "%Y-%m-%d")
    except (TypeError, ValueError):
        return ""
    return f"{d.day} {d.strftime('%B %Y')}"


def when_label(dl: dict) -> str:
    if dl.get("date"):
        return nice_date(dl["date"]) or dl["date"]
    if re.search(r"immediate", dl.get("what", "") + " " + dl.get("quote", ""), re.I):
        return "Immediately"
    return "Time limit"


def key_points_text(it: dict) -> str:
    """Same wording the app uses when it reads key points aloud."""
    a = it["ai"]
    t = f"{it['title']}. In short: {a['gist']} "
    if a.get("applies_to"):
        t += "This applies to " + ", ".join(a["applies_to"]) + ". "
    for dl in a.get("deadlines", []):
        if dl.get("date"):
            t += f"On {nice_date(dl['date'])}: {dl['what']}. "
        elif when_label(dl) == "Immediately":
            t += f"With immediate effect: {dl['what']}. "
        else:
            t += f"Time limit: {dl['what']}. "
    if a.get("actions"):
        t += "What to do: " + ". ".join(x["text"] for x in a["actions"]) + ". "
    return t.strip()


# ---------------------------------------------------------------- audio

def add_item_audio(items, prev, site_dir: Path, api_key: str, voice: str, tts, log) -> None:
    """Attach audio/<id>.mp3 to each circular that has a breakdown."""
    audio_dir = site_dir / "audio"
    audio_dir.mkdir(exist_ok=True)
    old = {it.get("id"): it.get("audio") for it in (prev.get("items") or []) if isinstance(it, dict)}
    keep, made, start = set(), 0, time.monotonic()
    for it in items:
        if not it.get("ai") or not SAFE_ID.match(it.get("id", "")):
            continue
        text = key_points_text(it)
        digest = _digest(text + voice)
        prev_audio = str(old.get(it["id"]) or "")
        name = prev_audio.split("?")[0]
        if prev_audio.endswith("v=" + digest) and name and (site_dir / name).is_file():
            it["audio"] = prev_audio
            keep.add(Path(name).name)
            continue
        if not api_key or made >= AUDIO_PER_RUN or time.monotonic() - start > AUDIO_TIME_BUDGET:
            continue
        try:
            audio = tts(text, api_key, voice)
            ext = "wav" if audio[:4] == b"RIFF" else "mp3"
            fname = f"{it['id']}.{ext}"
            (audio_dir / fname).write_bytes(audio)
            it["audio"] = f"audio/{fname}?v={digest}"
            keep.add(fname)
            made += 1
            log(f"Recorded key points for '{it['title'][:50]}' ({len(audio) // 1024} KB)")
        except Exception as e:
            log(f"WARNING: key-point audio failed ({type(e).__name__}: {e}); stopping recordings this run")
            break
    for f in audio_dir.iterdir():
        if f.is_file() and f.name not in keep:
            f.unlink()
    log(f"Key-point audio: {made} new, {len(keep)} total")


# ---------------------------------------------------------------- slides

def add_slides(items, prev, site_dir: Path, log) -> dict | None:
    """Make slides/<id>.pptx per circular and slides/latest.pptx. Returns the latest deck info."""
    try:
        from pptx import Presentation  # installed by the workflow
    except ImportError:
        log("WARNING: python-pptx not installed; skipping slides")
        return None
    slides_dir = site_dir / "slides"
    slides_dir.mkdir(exist_ok=True)
    old = {it.get("id"): it.get("slides") for it in (prev.get("items") or []) if isinstance(it, dict)}
    keep = set()
    with_ai = [it for it in items if it.get("ai") and SAFE_ID.match(it.get("id", ""))]

    for it in with_ai:
        digest = _digest(repr((it["title"], it["date"], it["link"], it["ai"])) + DECK_STYLE)
        prev_s = str(old.get(it["id"]) or "")
        fname = f"{it['id']}.pptx"
        if prev_s.endswith("v=" + digest) and (slides_dir / fname).is_file():
            it["slides"] = prev_s
        else:
            try:
                build_deck([it], slides_dir / fname, single=True)
                it["slides"] = f"slides/{fname}?v={digest}"
            except Exception as e:
                log(f"WARNING: slides failed for '{it['title'][:40]}' ({type(e).__name__}: {e})")
                continue
        keep.add(fname)

    latest = None
    if with_ai:
        digest = _digest(repr([(it["title"], it["date"], it["ai"]) for it in with_ai]) + DECK_STYLE)
        prev_deck = (prev.get("deck") or {}) if isinstance(prev.get("deck"), dict) else {}
        if str(prev_deck.get("file", "")).endswith("v=" + digest) and (slides_dir / "latest.pptx").is_file():
            latest = prev_deck
        else:
            try:
                build_deck(with_ai, slides_dir / "latest.pptx", single=False)
                latest = {"file": f"slides/latest.pptx?v={digest}", "count": len(with_ai)}
            except Exception as e:
                log(f"WARNING: combined slides failed ({type(e).__name__}: {e})")
        if latest:
            keep.add("latest.pptx")

    for f in slides_dir.iterdir():
        if f.is_file() and f.name not in keep:
            f.unlink()
    log(f"Slides: {len(keep)} decks")
    return latest


DECK_STYLE = "v1"  # bump to rebuild every deck after a design change


def build_deck(items, path: Path, single: bool) -> None:
    from pptx import Presentation
    from pptx.dml.color import RGBColor
    from pptx.enum.shapes import MSO_SHAPE
    from pptx.enum.text import PP_ALIGN, MSO_ANCHOR
    from pptx.util import Inches, Pt

    NAVY = RGBColor(0x0B, 0x10, 0x24)
    INK = RGBColor(0x14, 0x18, 0x2B)
    GREY = RGBColor(0x5B, 0x63, 0x77)
    LIGHT = RGBColor(0xF4, 0xF6, 0xFB)
    BLUE = RGBColor(0x2F, 0x6B, 0xFF)
    YELLOW = RGBColor(0xFF, 0xD2, 0x3F)
    RED = RGBColor(0xFF, 0x3D, 0x4E)
    WHITE = RGBColor(0xFF, 0xFF, 0xFF)

    prs = Presentation()
    prs.slide_width, prs.slide_height = Inches(13.333), Inches(7.5)
    blank = prs.slide_layouts[6]
    W, H = prs.slide_width, prs.slide_height

    def rect(slide, x, y, w, h, color, shape=MSO_SHAPE.RECTANGLE):
        s = slide.shapes.add_shape(shape, x, y, w, h)
        s.fill.solid()
        s.fill.fore_color.rgb = color
        s.line.fill.background()
        s.shadow.inherit = False
        return s

    def text(slide, x, y, w, h, runs, size=18, color=INK, bold=False, anchor=MSO_ANCHOR.TOP, align=PP_ALIGN.LEFT):
        tb = slide.shapes.add_textbox(x, y, w, h)
        tf = tb.text_frame
        tf.word_wrap = True
        tf.vertical_anchor = anchor
        for m in ("margin_left", "margin_right", "margin_top", "margin_bottom"):
            setattr(tf, m, 0)
        paras = runs if isinstance(runs, list) else [runs]
        for i, p_spec in enumerate(paras):
            if isinstance(p_spec, str):
                p_spec = {"text": p_spec}
            p = tf.paragraphs[0] if i == 0 else tf.add_paragraph()
            p.alignment = align
            p.space_after = Pt(p_spec.get("after", 6))
            r = p.add_run()
            r.text = p_spec["text"]
            f = r.font
            f.size = Pt(p_spec.get("size", size))
            f.bold = p_spec.get("bold", bold)
            f.italic = p_spec.get("italic", False)
            f.color.rgb = p_spec.get("color", color)
            f.name = "Calibri"
        return tb

    def bars(slide, x, y, scale=1.0):
        for i, (c, hgt) in enumerate(((RED, 0.32), (YELLOW, 0.56), (BLUE, 0.44))):
            rect(slide, x + Inches(0.2 * i * scale), y + Inches((0.56 - hgt) * scale),
                 Inches(0.14 * scale), Inches(hgt * scale), c, MSO_SHAPE.ROUNDED_RECTANGLE)

    def footer(slide, it=None):
        note = "AI summary from RBI Updates. Check the official circular before acting."
        if it and it.get("link"):
            note += "  Source: " + it["link"]
        text(slide, Inches(0.7), H - Inches(0.55), W - Inches(1.4), Inches(0.3), note, size=10, color=GREY)

    def cover(title, subtitle, sub2):
        s = prs.slides.add_slide(blank)
        rect(s, 0, 0, W, H, NAVY)
        rect(s, W - Inches(4.2), -Inches(1.2), Inches(5), Inches(5), BLUE, MSO_SHAPE.OVAL)
        rect(s, W - Inches(2.4), H - Inches(2.2), Inches(3.4), Inches(3.4), RED, MSO_SHAPE.OVAL)
        rect(s, W - Inches(5.6), H - Inches(0.95), Inches(1.5), Inches(1.5), YELLOW, MSO_SHAPE.OVAL)
        bars(s, Inches(0.8), Inches(0.8), 1.2)
        text(s, Inches(1.65), Inches(0.82), Inches(5), Inches(0.6), "RBI Updates", size=22, color=WHITE, bold=True,
             anchor=MSO_ANCHOR.MIDDLE)
        text(s, Inches(0.8), Inches(2.3), Inches(9.4), Inches(2.6), title, size=36, color=WHITE, bold=True,
             anchor=MSO_ANCHOR.BOTTOM)
        text(s, Inches(0.8), Inches(5.05), Inches(9.4), Inches(1.2),
             [{"text": subtitle, "size": 18, "color": YELLOW, "bold": True}, {"text": sub2, "size": 14, "color": LIGHT}])

    def content(heading, kicker, bullets, it, accent=BLUE):
        """bullets: list of (lead, body, quote) tuples; lead and quote may be ''."""
        s = prs.slides.add_slide(blank)
        rect(s, 0, 0, W, H, WHITE)
        rect(s, 0, 0, Inches(0.22), H, accent)
        text(s, Inches(0.7), Inches(0.45), W - Inches(1.4), Inches(0.35), kicker.upper(), size=12, color=GREY,
             bold=True)
        text(s, Inches(0.7), Inches(0.8), W - Inches(1.4), Inches(1.0), heading, size=28, color=INK, bold=True)
        y = Inches(2.0)
        room = H - Inches(0.9) - y
        per = room / max(1, len(bullets))
        for lead, body, quote in bullets:
            x = Inches(0.7)
            if lead:
                pill = rect(s, x, y + Inches(0.02), Inches(2.2), Inches(0.42), LIGHT, MSO_SHAPE.ROUNDED_RECTANGLE)
                pill.text_frame.text = lead
                p = pill.text_frame.paragraphs[0]
                p.alignment = PP_ALIGN.CENTER
                p.runs[0].font.size = Pt(13)
                p.runs[0].font.bold = True
                p.runs[0].font.color.rgb = accent if accent != YELLOW else INK
                x = Inches(3.1)
            else:
                rect(s, x, y + Inches(0.12), Inches(0.16), Inches(0.16), accent, MSO_SHAPE.OVAL)
                x = Inches(1.05)
            paras = [{"text": body, "size": 18, "bold": True, "after": 4}]
            if quote:
                paras.append({"text": "“" + quote + "”", "size": 12, "color": GREY, "italic": True})
            text(s, x, y, W - x - Inches(0.7), per, paras)
            y += per
        footer(s, it)

    def gist_slide(it, n=None):
        a = it["ai"]
        kicker = (f"Circular {n} · " if n else "") + (nice_date(it["date"]) or "")
        s = prs.slides.add_slide(blank)
        rect(s, 0, 0, W, H, WHITE)
        rect(s, 0, 0, Inches(0.22), H, BLUE)
        text(s, Inches(0.7), Inches(0.45), W - Inches(1.4), Inches(0.35), kicker.upper(), size=12, color=GREY,
             bold=True)
        text(s, Inches(0.7), Inches(0.8), W - Inches(1.4), Inches(1.4), it["title"], size=26, color=INK, bold=True)
        box = rect(s, Inches(0.7), Inches(2.45), W - Inches(1.4), Inches(2.0), LIGHT, MSO_SHAPE.ROUNDED_RECTANGLE)
        box.adjustments[0] = 0.08
        text(s, Inches(1.05), Inches(2.7), W - Inches(2.1), Inches(1.6),
             [{"text": "IN SHORT", "size": 12, "color": BLUE, "bold": True}, {"text": a["gist"], "size": 20}])
        y = Inches(4.75)
        if a.get("applies_to"):
            text(s, Inches(0.7), y, Inches(2), Inches(0.4), "APPLIES TO", size=12, color=GREY, bold=True)
            x = Inches(0.7)
            y2 = y + Inches(0.45)
            for lab in a["applies_to"]:
                wdt = Inches(min(4.5, 0.35 + 0.11 * len(lab)))
                if x + wdt > W - Inches(0.7):
                    x, y2 = Inches(0.7), y2 + Inches(0.55)
                chip = rect(s, x, y2, wdt, Inches(0.42), BLUE, MSO_SHAPE.ROUNDED_RECTANGLE)
                chip.text_frame.text = lab
                p = chip.text_frame.paragraphs[0]
                p.alignment = PP_ALIGN.CENTER
                p.runs[0].font.size = Pt(13)
                p.runs[0].font.bold = True
                p.runs[0].font.color.rgb = WHITE
                x += wdt + Inches(0.15)
        if not single:
            dl, ac = len(a.get("deadlines", [])), len(a.get("actions", []))
            text(s, Inches(0.7), H - Inches(1.1), W - Inches(1.4), Inches(0.4),
                 f"{dl} key date{'s' if dl != 1 else ''} · {ac} action point{'s' if ac != 1 else ''}",
                 size=13, color=GREY)
        footer(s, it)

    def detail_slides(it):
        a = it["ai"]
        if a.get("deadlines"):
            content("Key dates", it["title"][:90],
                    [(when_label(d), d["what"], d["quote"]) for d in a["deadlines"][:4]], it, accent=YELLOW)
        if a.get("actions"):
            content("What to do", it["title"][:90],
                    [("", x["text"], x["quote"]) for x in a["actions"][:4]], it, accent=RED)

    today = nice_date(datetime.now(timezone.utc).strftime("%Y-%m-%d"))
    if single:
        it = items[0]
        cover(it["title"], "Key points", "Circular dated " + (nice_date(it["date"]) or "not stated"))
        gist_slide(it)
        detail_slides(it)
    else:
        dates = sorted(i["date"] for i in items if i.get("date"))
        span = f"{nice_date(dates[0])} to {nice_date(dates[-1])}" if dates else ""
        cover("Latest RBI circulars", f"{len(items)} circulars · key points", (span + " · " if span else "")
              + "made " + today)
        # agenda
        s = prs.slides.add_slide(blank)
        rect(s, 0, 0, W, H, WHITE)
        rect(s, 0, 0, Inches(0.22), H, BLUE)
        text(s, Inches(0.7), Inches(0.55), W - Inches(1.4), Inches(0.8), "In this deck", size=28, bold=True)
        colors = (BLUE, RED, YELLOW)
        rows = items[:10]
        rh = (H - Inches(2.4)) / max(1, len(rows))
        for i, it in enumerate(rows):
            y = Inches(1.6) + rh * i
            n = rect(s, Inches(0.7), y, Inches(0.42), Inches(0.36), colors[i % 3], MSO_SHAPE.ROUNDED_RECTANGLE)
            n.text_frame.text = f"{i + 1:02d}"
            p = n.text_frame.paragraphs[0]
            p.alignment = PP_ALIGN.CENTER
            p.runs[0].font.size = Pt(11)
            p.runs[0].font.bold = True
            p.runs[0].font.color.rgb = INK if colors[i % 3] == YELLOW else WHITE
            text(s, Inches(1.35), y, W - Inches(3.5), rh, it["title"], size=14, bold=True)
            text(s, W - Inches(2.0), y, Inches(1.3), rh, nice_date(it["date"]), size=12, color=GREY,
                 align=PP_ALIGN.RIGHT)
        footer(s)
        for n, it in enumerate(items, 1):
            gist_slide(it, n)
            detail_slides(it)
    prs.save(str(path))
