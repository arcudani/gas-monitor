"""Apre le app Streamlit Cloud con un browser vero e aspetta che siano
renderizzate; se trova la pagina del sonno preme il bottone di risveglio.
Un ping HTTP non basta (ai client non-browser la piattaforma risponde con
un redirect alla pagina di login senza toccare l'app)."""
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


def sveglia(page, url: str) -> str:
    t0 = time.time()
    page.goto(url, wait_until="domcontentloaded", timeout=60_000)
    premuto = False
    while time.time() - t0 < ATTESA_MAX_S:
        if page.locator(SEL_APP).count() > 0:
            stato = "gia' sveglia" if time.time() - t0 < 20 and not premuto else "risvegliata"
            return f"{stato} in {time.time() - t0:.0f}s"
        if not premuto and page.locator(SEL_SVEGLIA).count() > 0:
            page.locator(SEL_SVEGLIA).first.click()
            premuto = True
        page.wait_for_timeout(5_000)
    page.screenshot(path="errore.png", full_page=True)
    testo = page.inner_text("body")[:300].replace("\n", " | ")
    raise RuntimeError(f"app non renderizzata entro {ATTESA_MAX_S}s: {url} — pagina: {testo}")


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
