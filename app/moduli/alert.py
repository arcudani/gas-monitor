"""
Modulo Alert — soglie email per utente (RF-04), multi-commodity (g008).

Ogni utente vede e gestisce SOLO le proprie regole (filtro lato server
sullo username autenticato) della commodity selezionata. Le regole sono
valutate ogni mattina dalla pipeline dopo il ricalcolo; una sola email per
utente e commodity raggruppa tutte le soglie raggiunte, con anti-duplicato
per giorno e cooldown configurabile.
"""
from __future__ import annotations

import math

import pandas as pd
import streamlit as st

import commodity
import db

COM = commodity.corrente()
INFO = commodity.info(COM)
VARS = commodity.variabili(COM)

st.title(f"🔔 Alert — {INFO['nome']}")
st.caption("Ricevi un'email quando il segnale di fixing o il prezzo arrivano dove ti "
           "interessa. Il controllo avviene ogni mattina, dopo l'aggiornamento dei dati; "
           "l'email riporta sempre la situazione del giorno.")

utente = st.session_state.get("utente_autenticato", "")
if not utente:
    st.warning("Utente non riconosciuto.")
    st.stop()

# Gradini del segnale: gli STESSI nomi del termometro "Forza del segnale" in
# Dashboard (GRADINI in moduli/dashboard.py), cosi' il cliente ritrova qui le parole
# che vede li'. Il valore salvato resta il numero 0-5 letto dalla funzione
# gas-monitor-alert ("sopra" = almeno quel gradino, "sotto" = sotto quel gradino).
GRADINI = ["Nessun segnale", "Osservare", "Occasione", "Primo segnale", "Fixing",
           "Finestra ampia"]
GRADINI_COSA = {
    1: "Il contesto è favorevole, ma il prezzo non è ancora in flessione.",
    2: "Prezzo in netta flessione, oppure condizioni favorevoli appena comparse: "
       "possibile tranche tattica.",
    3: "Prezzo tra i più bassi degli ultimi mesi, oppure condizioni favorevoli da "
       "qualche giorno: si può valutare una prima tranche.",
    4: "Contesto favorevole e prezzo sotto i trend da più giorni: finestra utile "
       "per le coperture.",
    5: "Condizioni favorevoli consolidate: coperture più consistenti.",
}
# codice del segnale -> gradino (stessa mappa di LIVELLI in gas-monitor-alert)
GRADINO_CODICE = {"attesa": 0, "chiusa": 0, "monitorare": 1, "opportunita": 2, "prime": 2,
                  "minimo": 3, "iniziale": 3, "fixing": 4, "trend": 5}

# grandezza -> (etichetta, udm, min, max, passo) — dall'anagrafica della commodity
GRANDEZZE = {
    "segnale":  ("🎯 Segnale di fixing", "", 0.0, 5.0, 1.0),
    "scenario": ("🧭 Scenario di approvvigionamento", "/100", 0.0, 100.0, 1.0),
    "prezzo":   (f"{INFO['icona']} Prezzo {INFO['prezzo_label']}", INFO["prezzo_udm"],
                 *commodity.range_soglia(INFO["prezzo_udm"])),
}
for v in VARS:
    GRANDEZZE[v["variabile"]] = (f"{v['icona']} {v['etichetta']}",
                                 "" if v["udm"] == "indice" else v["udm"],
                                 *commodity.range_soglia(v["udm"]))
if COM == "gas":   # grandezza storica, solo per le regole gia' esistenti
    GRANDEZZE["indice"] = ("📉 Indice di pressione (storico)", "/100", 0.0, 100.0, 1.0)
COND = {"sopra": "sale sopra", "sotto": "scende sotto"}
COND_SEGNALE = {"sopra": "sale almeno a", "sotto": "scende sotto"}


# =============================================================================
# Dati utente
# =============================================================================

def _utente_row():
    rows = db.query(
        "SELECT id, email FROM public.gas_utenti WHERE lower(username)=lower(%s)",
        (utente,))
    return rows[0] if rows else None


@st.cache_data(ttl=600, show_spinner=False)
def _valori_oggi(com: str) -> dict:
    """Ultimo valore di scenario, prezzo e variabili: serve da punto di partenza
    per la soglia (prima il campo partiva da 0, soglia senza senso). Se la
    lettura fallisce si torna al minimo: e' solo un aiuto alla compilazione."""
    out: dict = {}
    try:
        r = db.query("SELECT scenario, prezzo, codice FROM public.gas_segnale "
                     "WHERE commodity = %s ORDER BY data DESC LIMIT 1", (com,))
        if r:
            out["scenario"], out["prezzo"] = r[0][0], r[0][1]
            out["segnale"] = GRADINO_CODICE.get(r[0][2], 0)
        for var, val in db.query(*commodity.sql_ultimi_valori(com)):
            out[var] = val
    except Exception:                                    # noqa: BLE001
        pass
    return {k: float(v) for k, v in out.items() if v is not None}


def _regole(uid: int) -> pd.DataFrame:
    rows = db.query(
        "SELECT a.id, a.grandezza, a.condizione, a.soglia, a.attivo, a.cooldown_gg, "
        "       a.note, "
        "       (SELECT max(i.inviato_at) FROM public.gas_alert_inviati i "
        "         WHERE i.alert_id = a.id) AS ultimo_invio "
        "FROM public.gas_alert a WHERE a.utente_id = %s AND a.commodity = %s ORDER BY a.id",
        (uid, COM))
    return pd.DataFrame(rows, columns=[
        "id", "grandezza", "condizione", "soglia", "attivo", "cooldown_gg",
        "note", "ultimo_invio"])


try:
    u = _utente_row()
except Exception as e:
    st.error(f"📡 Impossibile leggere i dati: {e}")
    st.stop()
if not u:
    st.warning("Utente non trovato in anagrafica.")
    st.stop()
uid, email_att = int(u[0]), (u[1] or "")

# =============================================================================
# Email di destinazione (unica per utente, vale per tutte le commodity)
# =============================================================================
st.subheader("Indirizzo email")
with st.container(border=True, key="panel_alert_email"):
    with st.form("form_email", border=False):
        c1, c2 = st.columns([4, 1], vertical_alignment="bottom")
        nuova = c1.text_input("Le notifiche arrivano a", value=email_att,
                              placeholder="nome@azienda.it")
        if c2.form_submit_button("Salva", width="stretch"):
            nuova = nuova.strip()
            if nuova and ("@" not in nuova or "." not in nuova.split("@")[-1]):
                st.error("Indirizzo email non valido.")
            else:
                with db.connect() as conn:
                    conn.execute(
                        "UPDATE public.gas_utenti SET email=%s, updated_at=now() WHERE id=%s",
                        (nuova, uid))
                    conn.commit()
                st.session_state["_alert_flash"] = ("Email aggiornata." if nuova else
                                                    "Email rimossa: non riceverai notifiche.")
                st.rerun()
if not email_att:
    st.info("ℹ️ Inserisci un indirizzo email per ricevere le notifiche.")

# =============================================================================
# Nuovo avviso
# =============================================================================
# NIENTE st.form qui (15/12/2026): dentro un form il cambio di scelta non rilancia
# lo script e i campi che ne dipendono restano quelli vecchi (la soglia veniva
# salvata al minimo). Il modulo e' costruito attorno alle DUE scelte che contano
# per il cliente, segnale di fixing (indicatore principale) e prezzo: gli altri
# indicatori restano disponibili dietro la terza voce. Parole semplici al posto
# di "grandezza / condizione / livello", che al cliente non dicevano nulla.

def _it(x: float, dec: int | None = None) -> str:
    return (f"{x:g}" if dec is None else f"{x:.{dec}f}").replace(".", ",")


def _con_udm(x: float, udm: str, dec: int | None = None) -> str:
    """'77,5 €/MWh' ma '43/100' (lo scenario non vuole lo spazio)."""
    return _it(x, dec) + ("" if not udm else udm if udm.startswith("/") else f" {udm}")


def _senza_icona(etichetta: str) -> str:
    return etichetta.split(" ", 1)[1] if " " in etichetta else etichetta


def _regola_txt(g: str, cond: str, soglia: float) -> str:
    """La regola in una frase, uguale nel riepilogo e nell'elenco degli avvisi."""
    nome, udm, *_ = GRANDEZZE.get(g, (g, "", 0, 0, 1))
    if g == "segnale":
        k = int(soglia)
        gradino = GRADINI[k] if 0 <= k < len(GRADINI) else str(k)
        return f"il **segnale di fixing** {COND_SEGNALE[cond]} **{gradino}**"
    sogg = {"prezzo": f"il **prezzo {INFO['prezzo_label']}**",
            "scenario": "lo **scenario di approvvigionamento**"}.get(
                g, f"**{_senza_icona(nome)}**")
    return f"{sogg} {COND[cond]} **{_con_udm(float(soglia), udm)}**"


st.subheader(f"Nuovo avviso · {INFO['nome'].lower()}")
if _msg := st.session_state.pop("_alert_flash", None):
    st.success(_msg)
_n = st.session_state.setdefault("_alert_n", 0)   # cambia a ogni aggiunta: azzera i campi
_oggi = _valori_oggi(COM)
_altri = [k for k in GRANDEZZE if k not in ("segnale", "prezzo", "indice")]
_TIPI = {"segnale": GRANDEZZE["segnale"][0], "prezzo": GRANDEZZE["prezzo"][0],
         "altro": "Altri indicatori"}
_DESCR = {"scenario": "Punteggio da 0 a 100 del contesto di mercato: più è alto, più "
                      "favorisce chi compra."}
for v in VARS:
    _DESCR[v["variabile"]] = (v.get("spiegazione") or "").split(". ")[0].rstrip(".") + "."

with st.container(border=True, key="panel_alert_nuova"):
    tipo = st.segmented_control("Su cosa vuoi essere avvisato?", list(_TIPI),
                                default="segnale", required=True,
                                format_func=lambda k: _TIPI[k], key=f"al_t_{_n}") or "segnale"
    g = tipo
    if tipo == "altro":
        g = st.selectbox("Quale indicatore?", _altri,
                         format_func=lambda k: GRANDEZZE[k][0], key=f"al_g_{_n}")
    nome_g, udm, vmin, vmax, step = GRANDEZZE[g]
    oggi = _oggi.get(g)

    if g == "segnale":
        liv_oggi = None if oggi is None else int(oggi)
        st.caption("È l'indicatore principale, quello in evidenza nella Dashboard: dice "
                   "in sei gradini quanto il momento è favorevole per fissare il prezzo."
                   + ("" if liv_oggi is None else f" Ultimo dato: **{GRADINI[liv_oggi]}**."))
        cond = st.segmented_control("Avvisami quando il segnale", list(COND_SEGNALE),
                                    default="sopra", required=True,
                                    format_func=lambda k: COND_SEGNALE[k],
                                    key=f"al_c_seg_{_n}") or "sopra"
        st.caption("Ti avvisiamo appena il segnale arriva al gradino scelto, o più su: "
                   "serve per sapere quando si apre un momento favorevole."
                   if cond == "sopra" else
                   "Ti avvisiamo quando il segnale torna più in basso del gradino scelto: "
                   "serve per sapere quando il momento favorevole è finito.")
        _gradini = [1, 2, 3, 4, 5]
        soglia = float(st.radio(
            "Quale gradino?" if cond == "sopra" else "Sotto quale gradino?", _gradini,
            index=2,
            format_func=lambda k: GRADINI[k] + ("  :blue-badge[oggi siamo qui]"
                                                if k == liv_oggi else ""),
            captions=[GRADINI_COSA[k] for k in _gradini], key=f"al_l_{_n}"))
        gia_vera = (None if liv_oggi is None else
                    (liv_oggi >= soglia if cond == "sopra" else liv_oggi < soglia))
        oggi_txt = "" if liv_oggi is None else f"Ultimo dato: **{GRADINI[liv_oggi]}**"
    else:
        st.caption(
            (f"Il prezzo {INFO['prezzo_label']} giornaliero." if g == "prezzo"
             else _DESCR.get(g, ""))
            + ("" if oggi is None else f" Ultimo valore: **{_con_udm(oggi, udm, 2)}**."))
        _ordine = ["sotto", "sopra"] if g == "prezzo" else ["sopra", "sotto"]
        cond = st.segmented_control(
            "Avvisami quando il prezzo" if g == "prezzo" else "Avvisami quando il valore",
            _ordine, default=_ordine[0], required=True, format_func=lambda k: COND[k],
            key=f"al_c_{g}_{_n}") or _ordine[0]
        # si parte dall'ultimo valore, arrotondato dalla parte "non ancora vera" della
        # condizione proposta: l'avviso appena aperto non deve risultare gia' scattato
        _arr = math.floor if _ordine[0] == "sotto" else math.ceil
        partenza = vmin if oggi is None else min(vmax, max(vmin, _arr(oggi / step) * step))
        soglia = st.columns([2, 3])[0].number_input(
            (f"Prezzo ({udm})" if g == "prezzo" else
             "Valore (da 0 a 100)" if udm == "/100" else f"Valore ({udm})" if udm else "Valore"),
            min_value=vmin, max_value=vmax, value=partenza, step=step,
            key=f"al_s_{g}_{_n}")
        gia_vera = (None if oggi is None else
                    (oggi > soglia if cond == "sopra" else oggi < soglia))
        oggi_txt = "" if oggi is None else f"Ultimo valore: **{_con_udm(oggi, udm, 2)}**"

    cooldown = st.columns([2, 3])[0].number_input(
        "Dopo un avviso, non ripeterlo per (giorni)", min_value=1, max_value=60, value=7,
        help="Se la condizione resta vera, l'email non viene rimandata ogni giorno: "
             "l'avviso torna a farsi sentire dopo i giorni indicati.",
        key=f"al_p_{_n}")

    # Riepilogo in chiaro: cosa succede, a chi arriva e come stanno le cose oggi
    _esito = ("" if gia_vera is None else
              ", quindi la condizione è già vera: se resta così, l'email parte al "
              "prossimo controllo del mattino" if gia_vera else
              ", quindi l'avviso resta in attesa")
    st.info(
        "**In pratica** · " + (f"Ti scriviamo a **{email_att}**" if email_att
                               else "Ti scriviamo")
        + f" quando {_regola_txt(g, cond, soglia)}. "
        + (f"{oggi_txt}{_esito}. " if oggi_txt else "")
        + f"Dopo un'email, questo avviso tace per **{int(cooldown)} giorni**.",
        icon=":material/mail:")
    if not email_att:
        st.warning("Manca l'indirizzo email: inseriscilo qui sopra, altrimenti l'avviso "
                   "non può arrivare.", icon=":material/warning:")
    if st.button("Aggiungi avviso", type="primary", icon=":material/add:",
                 key="al_aggiungi"):
        with db.connect() as conn:
            conn.execute(
                "INSERT INTO public.gas_alert "
                "(utente_id, commodity, grandezza, condizione, soglia, cooldown_gg) "
                "VALUES (%s,%s,%s,%s,%s,%s)", (uid, COM, g, cond, soglia, cooldown))
            conn.commit()
        st.session_state["_alert_flash"] = "Avviso aggiunto."
        st.session_state["_alert_n"] = _n + 1
        st.rerun()

# =============================================================================
# Avvisi esistenti
# =============================================================================
st.subheader(f"I tuoi avvisi · {INFO['nome'].lower()}")
df = _regole(uid)
if df.empty:
    st.caption("Nessun avviso impostato per questa commodity.")
    st.stop()

for _, r in df.iterrows():
    testo = _regola_txt(r["grandezza"], r["condizione"], float(r["soglia"]))
    ult = ("mai" if pd.isna(r["ultimo_invio"]) else
           pd.Timestamp(r["ultimo_invio"]).tz_convert("Europe/Rome").strftime("%d/%m/%Y %H:%M"))
    stato = "🟢 attivo" if r["attivo"] else "⚪ sospeso"
    c1, c3, c4 = st.columns([6, 1.6, 1.6], vertical_alignment="center")
    c1.markdown(
        f"Quando {testo}  \n"
        f"<span style='color:#64748b;font-size:.85rem'>{stato} · dopo un'email tace "
        f"{int(r['cooldown_gg'])} gg · ultimo invio: {ult}</span>",
        unsafe_allow_html=True)
    if c3.button("Sospendi" if r["attivo"] else "Riattiva", key=f"tog_{r['id']}",
                 icon=":material/pause:" if r["attivo"] else ":material/play_arrow:",
                 width="stretch"):
        with db.connect() as conn:
            conn.execute(
                "UPDATE public.gas_alert SET attivo = NOT attivo, updated_at=now() "
                "WHERE id=%s AND utente_id=%s", (int(r["id"]), uid))
            conn.commit()
        st.rerun()
    if c4.button("Elimina", key=f"del_{r['id']}", icon=":material/delete:",
                 width="stretch"):
        with db.connect() as conn:
            conn.execute("DELETE FROM public.gas_alert WHERE id=%s AND utente_id=%s",
                         (int(r["id"]), uid))
            conn.commit()
        st.rerun()

st.divider()
st.caption("Gli avvisi sono valutati ogni mattina sul dato del giorno precedente. Una sola "
           "email al giorno per commodity raggruppa tutti gli avvisi scattati; un avviso "
           "già notificato tace per i giorni che hai indicato.")
