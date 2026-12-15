"""Visita quotidiana "nostra" dell'app su Streamlit Cloud, per non farla
addormentare: un browser vero apre l'app, aspetta che la pagina di login sia
renderizzata e resta collegato qualche secondo; se trova la pagina del sonno
preme il bottone di risveglio.

Un ping HTTP non basta (ai client non-browser la piattaforma risponde con un
redirect alla pagina di login senza toccare l'app). L'app non sta nel
documento principale: Streamlit Cloud la serve in un iframe (/~/+/), quindi i
controlli vanno fatti su TUTTI i frame (verificato il 15/12/2026: cercando solo
nel documento principale l'app risultava "non renderizzata" anche da sveglia).
"""
from __future__ import annotations

import os
import sys
import time

from playwright.sync_api import sync_playwright

URLS = [u.strip() for u in os.environ.get(
    "SVEGLIA_URLS", "https://gas-monitor-gtspes3q3h5ry5wp3dj9rn.streamlit.app",
).split(",") if u.strip()]
SEL_APP = ", ".join(f'[data-testid="stAppViewContainer"] [data-testid="{t}"]'
                    for t in ("stTextInput", "stForm", "stButton", "stAlert"))
SEL_SVEGLIA = 'button:has-text("get this app back up")'
ATTESA_MAX_S = 300
PERMANENZA_S = 10          # resta collegato: e' la sessione che conta come visita


def _conta(page, selettore: str) -> int:
    """Occorrenze del selettore in tutti i frame (un frame che sta navigando
    puo' sparire a meta' conteggio: si ignora e si riprova al giro dopo)."""
    n = 0
    for frame in page.frames:
        try:
            n += frame.locator(selettore).count()
        except Exception:                                # noqa: BLE001
            pass
    return n


def _premi_sveglia(page) -> bool:
    for frame in page.frames:
        try:
            bottone = frame.locator(SEL_SVEGLIA)
            if bottone.count() > 0:
                bottone.first.click()
                return True
        except Exception:                                # noqa: BLE001
            pass
    return False


def sveglia(page, url: str) -> str:
    t0 = time.time()
    page.goto(url, wait_until="domcontentloaded", timeout=60_000)
    premuto = False
    while time.time() - t0 < ATTESA_MAX_S:
        if _conta(page, SEL_APP) > 0:
            dt = time.time() - t0
            stato = "gia' sveglia" if dt < 40 and not premuto else "risvegliata"
            page.wait_for_timeout(PERMANENZA_S * 1000)
            return f"{stato} in {dt:.0f}s"
        if not premuto:
            premuto = _premi_sveglia(page)
        page.wait_for_timeout(5_000)
    page.screenshot(path="errore.png", full_page=True)
    frame_visti = " | ".join(f.url[:80] for f in page.frames)
    raise RuntimeError(f"app non renderizzata entro {ATTESA_MAX_S}s: {url} - frame: {frame_visti}")


def main() -> int:
    errori = []
    with sync_playwright() as p:
        browser = p.chromium.launch()
        ctx = browser.new_context(locale="it-IT", timezone_id="Europe/Rome",
                                  viewport={"width": 1440, "height": 900})
        for url in URLS:
            page = ctx.new_page()
            try:
                print(time.strftime("%Y-%m-%d %H:%M:%S"), url, "->", sveglia(page, url), flush=True)
            except Exception as e:                       # noqa: BLE001
                print(time.strftime("%Y-%m-%d %H:%M:%S"), url, "-> ERRORE", e, flush=True)
                errori.append(str(e))
            finally:
                page.close()
        browser.close()
    return 1 if errori else 0


if __name__ == "__main__":
    sys.exit(main())
