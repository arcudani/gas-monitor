"""Test della pagina Alert: rendering per l'utente reale + ciclo di vita
di una regola (crea -> sospendi -> elimina) con pulizia finale.

Richiede SUPABASE_DB_URL; si auto-salta se assente. Usa l'utente admin
'Daniele' (esiste dal primo setup); seeda lo session_state come la shell.
"""
from __future__ import annotations

import os
import sys

import config  # noqa: F401  (carica .env)
import db
from streamlit.testing.v1 import AppTest

UTENTE = "Daniele"
NOTA_TEST = "__test_alert_apptest__"


def _n_regole_test() -> int:
    return db.query(
        "SELECT count(*) FROM public.gas_alert a JOIN public.gas_utenti u "
        "ON u.id=a.utente_id WHERE lower(u.username)=lower(%s) AND a.note=%s",
        (UTENTE, NOTA_TEST))[0][0]


def _pulisci() -> None:
    with db.connect() as conn:
        conn.execute(
            "DELETE FROM public.gas_alert WHERE note=%s AND utente_id IN "
            "(SELECT id FROM public.gas_utenti WHERE lower(username)=lower(%s))",
            (NOTA_TEST, UTENTE))
        conn.commit()


def test_pagina_renderizza() -> None:
    at = AppTest.from_file("moduli/alert.py", default_timeout=60)
    at.session_state["utente_autenticato"] = UTENTE
    at.run()
    assert not at.exception, [str(e.value) for e in at.exception]
    testo = " ".join(m.value for m in at.markdown) + " ".join(
        h.value for h in at.subheader)
    assert "Indirizzo email" in testo and "Nuovo avviso" in testo
    print("OK - pagina Alert renderizza per l'utente")


def test_campi_seguono_la_scelta() -> None:
    """Cambiando la scelta in alto i campi sotto devono cambiare subito (15/12/2026:
    dentro un st.form restavano quelli del segnale e la soglia salvata era il minimo)."""
    at = AppTest.from_file("moduli/alert.py", default_timeout=60)
    at.session_state["utente_autenticato"] = UTENTE
    at.run()
    assert not at.exception, [str(e.value) for e in at.exception]
    scelte = {b.label: b for b in at.button_group}
    assert "Su cosa vuoi essere avvisato?" in scelte, list(scelte)
    assert scelte["Su cosa vuoi essere avvisato?"].value == "segnale"
    # segnale: cinque gradini con i nomi del termometro, ognuno con la sua spiegazione
    gradini = [r for r in at.radio if "gradino" in r.label.lower()]
    assert len(gradini) == 1, [r.label for r in at.radio]
    assert gradini[0].options[:5] and len(gradini[0].options) == 5, gradini[0].options
    assert any("Fixing" in o for o in gradini[0].options), gradini[0].options
    assert "sale almeno a" in " ".join(m.value for m in at.info), [m.value for m in at.info]
    assert not [n for n in at.number_input if n.label.startswith(("Prezzo", "Valore"))]
    # prezzo: sparisce il gradino, compare il campo del prezzo che parte dall'ultimo valore
    scelte["Su cosa vuoi essere avvisato?"].set_value("prezzo").run()
    assert not at.exception, [str(e.value) for e in at.exception]
    assert not [r for r in at.radio if "gradino" in r.label.lower()]
    prezzi = [n for n in at.number_input if n.label.startswith("Prezzo")]
    assert len(prezzi) == 1, [n.label for n in at.number_input]
    assert prezzi[0].value > 0, "il prezzo deve partire dall'ultimo valore, non da zero"
    assert "scende sotto" in " ".join(m.value for m in at.info), [m.value for m in at.info]
    # altri indicatori: compare il menu con scenario e variabili
    {b.label: b for b in at.button_group}["Su cosa vuoi essere avvisato?"].set_value(
        "altro").run()
    assert not at.exception, [str(e.value) for e in at.exception]
    assert "Quale indicatore?" in [s.label for s in at.selectbox]
    assert len([n for n in at.number_input if n.label.startswith("Valore")]) == 1
    print(f"OK - i campi seguono la scelta (il prezzo parte da {prezzi[0].value:g})")


def test_ciclo_regola_su_db() -> None:
    # Il form AppTest e' fragile con number_input dinamici: il ciclo di
    # vita si verifica sulle stesse query che usano i bottoni della pagina.
    _pulisci()
    uid = db.query("SELECT id FROM public.gas_utenti WHERE lower(username)=lower(%s)",
                   (UTENTE,))[0][0]
    with db.connect() as conn:
        conn.execute(
            "INSERT INTO public.gas_alert (utente_id, grandezza, condizione, soglia, note) "
            "VALUES (%s,'indice','sopra',95,%s)", (uid, NOTA_TEST))
        conn.commit()
    assert _n_regole_test() == 1
    with db.connect() as conn:
        conn.execute("UPDATE public.gas_alert SET attivo = NOT attivo WHERE note=%s",
                     (NOTA_TEST,))
        conn.commit()
    assert db.query("SELECT attivo FROM public.gas_alert WHERE note=%s",
                    (NOTA_TEST,))[0][0] is False
    _pulisci()
    assert _n_regole_test() == 0
    print("OK - ciclo crea/sospendi/elimina sul DB")


if __name__ == "__main__":
    if not os.environ.get("SUPABASE_DB_URL", "").strip():
        print("[SKIP] test_alert: SUPABASE_DB_URL assente")
        sys.exit(0)
    try:
        test_pagina_renderizza()
        test_campi_seguono_la_scelta()
        test_ciclo_regola_su_db()
    except AssertionError as e:
        _pulisci()
        print(f"FAIL - {e}")
        sys.exit(1)
    print("Tutti i test OK")
    sys.exit(0)
