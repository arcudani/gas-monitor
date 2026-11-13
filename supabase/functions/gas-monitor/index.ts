// Edge Function `gas-monitor` — pipeline giornaliera dell'Energy Market Monitor (gas + energia elettrica).
//
// Raccoglie le variabili (RF-06) e ricalcola l'indice sintetico 0-100:
//  - METEO: Open-Meteo, T media giornaliera del paniere citta' IT pesate per
//    consumo gas (MI 30, TO 15, BO 15, RM 20, FI 10, VE 10) -> gas_serie
//  - STOCCAGGI: GIE AGSI+ (IT): % riempimento, iniezione, erogazione
//  - LNG: GIE ALSI (IT): send-out e giacenza
//  - GEOPOLITICA: GPR daily Caldara-Iacoviello (file .xls, storico completo)
//  - PRODUZIONE EE + RINNOVABILI: ENTSO-E Transparency (delegato a
//    gas-monitor-entsoe), per la commodity 'ee'
//  - PREZZO: gia' in indici_mercato (MGP_GAS e PUN_INDEX_GME, job
//    dati-mercato di App_Offerte) — non toccato
//  - INDICE + SEGNALE: RPC gas_ricalcola_indice + gas_ricalcola_segnale
//    (gas e, dal 21/08/2026, anche 'ee')
//
// Scheduling: pg_cron ogni 30' 04:00-07:30 UTC; gate interno Europe/Rome
// 06:30-09:30 + skip se gia' 'ok' oggi -> una sola esecuzione buona al
// giorno, con retry automatici fino alle 09:30 (RF-06).
// Log: public.task_runs (task_id 'gas-monitor'), visibile nel Monitor ERP.
//
// Parametri (Authorization: Bearer anon/service key):
//   ?force=1                       bypassa gate orario e skip
//   ?backfill=meteo&dal=&al=       backfill archivio ERA5 (senza ricalcolo)
//   ?backfill=stoccaggi&dal=&al=   backfill AGSI+
//   ?backfill=lng&dal=&al=         backfill ALSI
//   ?backfill=geopolitica&dal=&al= backfill GPR daily
//   ?backfill=produzione&dal=&al=  backfill ENTSO-E (produzione + rinnovabili)
//   ?ricalcola=1&dal=&al=          solo ricalcolo indice
//
// Deploy: MCP deploy_edge_function — SEMPRE get_edge_function e confronto
// prima (regola repo). Sorgente versionato in C:\Code\Gas_Monitor.

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const GIE_KEY = Deno.env.get("GIE_API_KEY") ?? "";

// Paniere citta' (pesi % consumo gas, requisiti v1.4)
const CITTA = [
  { nome: "Milano",  lat: 45.464, lon: 9.190,  peso: 30 },
  { nome: "Torino",  lat: 45.070, lon: 7.686,  peso: 15 },
  { nome: "Bologna", lat: 44.494, lon: 11.343, peso: 15 },
  { nome: "Roma",    lat: 41.893, lon: 12.483, peso: 20 },
  { nome: "Firenze", lat: 43.771, lon: 11.248, peso: 10 },
  { nome: "Venezia", lat: 45.438, lon: 12.318, peso: 10 },
];

// ---------------------------------------------------------------- REST helper
// Ritenta i guasti TRANSITORI del gateway REST: rete caduta, 5xx e il 401
// PGRST303 "JWT issued at future" (sfasamento d'orologio lato Supabase, non
// una credenziale sbagliata). I tre incidenti in due mesi — PGRST303 il
// 26/08, 504 Gateway Timeout il 09 e il 10/09 — hanno colpito tutti la PRIMA
// chiamata dopo l'avvio del worker, mai la query in se' (la SELECT di guardia
// gira in ~1 ms su 750 righe indicizzate). Ritentare e' sicuro: le scritture
// che passano di qui sono upsert idempotenti (on_conflict) o ricalcoli.
const PAUSE_RETRY_MS = [1000, 3000];

async function sb(path: string, init: RequestInit = {}): Promise<Response> {
  let ultimo = "";
  for (let tentativo = 0; tentativo <= PAUSE_RETRY_MS.length; tentativo++) {
    if (tentativo > 0) {
      await new Promise((ok) => setTimeout(ok, PAUSE_RETRY_MS[tentativo - 1]));
    }
    let r: Response;
    try {
      r = await fetch(`${SB_URL}${path}`, {
        ...init,
        headers: {
          apikey: SB_KEY,
          Authorization: `Bearer ${SB_KEY}`,
          "Content-Type": "application/json",
          ...(init.headers ?? {}),
        },
      });
    } catch (e) {                     // rete: sempre ritentabile
      ultimo = (e as Error).message;
      continue;
    }
    if (r.ok) return r;
    const corpo = await r.text();
    ultimo = `${r.status} ${corpo}`;
    const transitorio = r.status >= 500 ||
      (r.status === 401 && corpo.includes("PGRST303"));
    if (!transitorio) break;          // 4xx vero: ritentare non serve
  }
  throw new Error(`REST ${path}: ${ultimo}`);
}

// --------------------------------------------------------- fonti esterne
// Ritenta i guasti TRANSITORI delle fonti (rete, 429, 5xx). Open-Meteo risponde
// "503 The service is overloaded" con regolarita': 25 run falliti in 30 giorni
// (settembre 2026), quasi tutti rientrati al tentativo del cron successivo. Un
// disturbo che dura pochi secondi non deve costare mezz'ora di attesa e
// un'email di alert. Su un 4xx vero (chiave o parametri sbagliati) si esce
// subito: ritentare non servirebbe.
const PAUSE_FONTE_MS = [1500, 4000];

async function fetchFonte(etichetta: string, url: string,
                          init: RequestInit = {}): Promise<Response> {
  let ultimo = "";
  for (let tentativo = 0; tentativo <= PAUSE_FONTE_MS.length; tentativo++) {
    if (tentativo > 0) {
      await new Promise((ok) => setTimeout(ok, PAUSE_FONTE_MS[tentativo - 1]));
    }
    let r: Response;
    try {
      r = await fetch(url, init);
    } catch (e) {                     // rete: sempre ritentabile
      ultimo = (e as Error).message;
      continue;
    }
    if (r.ok) return r;
    ultimo = `${r.status} ${(await r.text()).slice(0, 200)}`;
    if (r.status < 500 && r.status !== 429) break;
  }
  throw new Error(`${etichetta}: ${ultimo}`);
}

type Riga = {
  data: string; commodity?: string; variabile: string;
  metrica: string; valore: number; fonte: string;
};

async function upsertSerie(righe: Riga[]): Promise<number> {
  let n = 0;
  for (let i = 0; i < righe.length; i += 1000) {
    const blocco = righe.slice(i, i + 1000);
    await sb(
      "/rest/v1/gas_serie?on_conflict=data,commodity,variabile,metrica",
      {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify(blocco),
      },
    );
    n += blocco.length;
  }
  return n;
}

// ---------------------------------------------------------------- sorgenti
async function fetchMeteo(dal: string, al: string, archivio: boolean): Promise<Riga[]> {
  // archivio=true: archive-api (ERA5, per il backfill; ~5 gg di ritardo)
  // archivio=false: forecast-api con past_days (per il run giornaliero)
  const lats = CITTA.map((c) => c.lat).join(",");
  const lons = CITTA.map((c) => c.lon).join(",");
  const base = archivio
    ? `https://archive-api.open-meteo.com/v1/archive?start_date=${dal}&end_date=${al}`
    : `https://api.open-meteo.com/v1/forecast?past_days=10&forecast_days=1`;
  const url = `${base}&latitude=${lats}&longitude=${lons}` +
    `&daily=temperature_2m_mean&timezone=Europe%2FRome`;
  const r = await fetchFonte("Open-Meteo", url);
  const js = await r.json();
  const serie = Array.isArray(js) ? js : [js];   // multi-citta' -> array
  if (serie.length !== CITTA.length) {
    throw new Error(`Open-Meteo: attese ${CITTA.length} serie, ricevute ${serie.length}`);
  }
  const giorni: string[] = serie[0].daily.time;
  const righe: Riga[] = [];
  const oggi = new Date().toISOString().slice(0, 10);
  for (let g = 0; g < giorni.length; g++) {
    if (giorni[g] >= oggi) continue;             // solo giorni chiusi
    let somma = 0, pesoTot = 0;
    for (let c = 0; c < CITTA.length; c++) {
      const t = serie[c].daily.temperature_2m_mean[g];
      if (t === null || t === undefined) { pesoTot = 0; break; }
      somma += t * CITTA[c].peso;
      pesoTot += CITTA[c].peso;
    }
    if (pesoTot !== 100) continue;               // paniere incompleto -> salta il giorno
    righe.push({
      data: giorni[g], variabile: "meteo", metrica: "t_media_paniere",
      valore: Math.round(somma) / 100,
      fonte: archivio ? "Open-Meteo ERA5" : "Open-Meteo",
    });
  }
  return righe;
}

async function fetchGie(api: "agsi" | "alsi", dal: string, al: string): Promise<Riga[]> {
  if (!GIE_KEY) throw new Error("GIE_API_KEY assente nei secrets");
  const righe: Riga[] = [];
  let pagina = 1;
  while (pagina < 100) {                          // guardia anti-loop
    const url = `https://${api}.gie.eu/api?country=IT&from=${dal}&to=${al}` +
      `&size=300&page=${pagina}`;
    const r = await fetchFonte(`GIE ${api}`, url, { headers: { "x-key": GIE_KEY } });
    const js = await r.json();
    const dati = js.data ?? [];
    for (const d of dati) {
      const giorno = d.gasDayStart;
      if (!giorno) continue;
      const num = (v: unknown) => {
        const x = Number(v);
        return Number.isFinite(x) ? x : null;
      };
      if (api === "agsi") {
        const full = num(d.full), inj = num(d.injection), wit = num(d.withdrawal);
        if (full !== null) righe.push({ data: giorno, variabile: "stoccaggi", metrica: "riempimento_pct", valore: full, fonte: "GIE AGSI+" });
        if (inj !== null) righe.push({ data: giorno, variabile: "stoccaggi", metrica: "iniezione", valore: inj, fonte: "GIE AGSI+" });
        if (wit !== null) righe.push({ data: giorno, variabile: "stoccaggi", metrica: "erogazione", valore: wit, fonte: "GIE AGSI+" });
      } else {
        // inventory e' un oggetto {lng, gwh}: si salva la giacenza in GWh
        const so = num(d.sendOut), inv = num(d.inventory?.gwh);
        if (so !== null) righe.push({ data: giorno, variabile: "lng", metrica: "lng_sendout", valore: so, fonte: "GIE ALSI" });
        if (inv !== null) righe.push({ data: giorno, variabile: "lng", metrica: "lng_giacenza", valore: inv, fonte: "GIE ALSI" });
      }
    }
    if (pagina >= Number(js.last_page ?? 1)) break;
    pagina++;
  }
  return righe;
}

async function delegaEntsoe(dal: string, al: string): Promise<number> {
  // Produzione elettrica e quota rinnovabili (commodity 'ee'): funzione
  // dedicata come il GPR, il parsing XML e' pesante (token ENTSO-E 21/08/2026).
  const r = await fetchFonte("ENTSO-E",
    `${SB_URL}/functions/v1/gas-monitor-entsoe?dal=${dal}&al=${al}`,
    { headers: { Authorization: `Bearer ${SB_KEY}`, apikey: SB_KEY } },
  );
  return Number(((await r.json()) as { righe: number }).righe);
}

async function delegaGpr(dal: string, al: string): Promise<number> {
  // Il parsing dell'.xls GPR e' avido di memoria: vive nella funzione
  // DEDICATA gas-monitor-gpr (slug diverso = worker/memoria propri; una
  // sub-invocazione dello stesso slug riusa l'isolate e va in
  // WORKER_RESOURCE_LIMIT — visto il 18/08/2026).
  const r = await fetchFonte("GPR",
    `${SB_URL}/functions/v1/gas-monitor-gpr?dal=${dal}&al=${al}`,
    { headers: { Authorization: `Bearer ${SB_KEY}`, apikey: SB_KEY } },
  );
  return Number(((await r.json()) as { righe: number }).righe);
}

async function ricalcola(dal: string, al: string): Promise<number> {
  // indice di pressione (storico, g003) + SEGNALE scenario/prezzo/finestra
  // (g005, requisiti v1.6): il segnale e' la fonte della dashboard e degli
  // alert; l'indice resta per confronto. Il segnale parte 180 gg prima per
  // avere i trend completi e il conteggio dei giorni consecutivi corretto.
  const r1 = await sb("/rest/v1/rpc/gas_ricalcola_indice", {
    method: "POST", body: JSON.stringify({ p_dal: dal, p_al: al }),
  });
  const n1 = Number(await r1.text());
  const r2 = await sb("/rest/v1/rpc/gas_ricalcola_segnale", {
    method: "POST", body: JSON.stringify({ p_dal: isoAddDays(dal, -180), p_al: al }),
  });
  return n1 + Number(await r2.text());
}

// ---------------------------------------------------------------- alert interno
const BREVO_API_KEY = Deno.env.get("BREVO_API_KEY") ?? "";
async function alertInterno(problemi: string[], dettagli: Record<string, number>) {
  if (!BREVO_API_KEY) return;
  try {
    const esc = (x: unknown) => String(x ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;");
    const html = `<div style="font-family:Inter,Arial,sans-serif;max-width:640px;color:#0f172a">
      <h2 style="color:#C00000;border-bottom:3px solid #C00000;padding-bottom:8px">Energy Market Monitor — aggiornamento dati con problemi</h2>
      <p>Il controllo giornaliero ha rilevato:</p>
      <ul>${problemi.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>
      <p style="font-size:13px;color:#475569">Righe aggiornate: ${esc(JSON.stringify(dettagli))}</p>
      <p style="font-size:12px;color:#64748b">Dettagli in Admin → Stato pipeline. Il prossimo tentativo automatico e' entro 30 minuti (fino alle 09:30).</p>
    </div>`;
    await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": BREVO_API_KEY, "content-type": "application/json" },
      body: JSON.stringify({
        sender: { name: "Bros Consulenza", email: "energia@brosconsulenza.com" },
        to: [{ email: "energia@brosconsulenza.com" }],
        subject: "[ALERT] Energy Market Monitor — dati non aggiornati o errore pipeline",
        htmlContent: html,
      }),
    });
  } catch (_e) { /* l'alert non deve mai far fallire il run */ }
}

// ---------------------------------------------------------------- run log
async function logRun(inizio: Date, status: string, errore: string | null) {
  const fine = new Date();
  try {
    await sb("/rest/v1/task_runs", {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        task_id: "gas-monitor",
        started_at: inizio.toISOString(),
        ended_at: fine.toISOString(),
        status,
        error: errore,
        duration_s: Math.round((fine.getTime() - inizio.getTime()) / 1000),
      }),
    });
  } catch (_e) { /* il log non deve mai far fallire il run */ }
}

function oraRoma(): { hhmm: number; data: string } {
  const parti = new Intl.DateTimeFormat("it-IT", {
    timeZone: "Europe/Rome", year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date());
  const p = (t: string) => parti.find((x) => x.type === t)?.value ?? "00";
  return {
    hhmm: Number(p("hour")) * 100 + Number(p("minute")),
    data: `${p("year")}-${p("month")}-${p("day")}`,
  };
}

// GUARDIE (controlli accessori, non dati): se il gateway non risponde nemmeno
// dopo i retry, una guardia non deve MAI dichiarare guasta una pipeline che sta
// funzionando — prima di questa modifica un 504 sulla riga qui sotto scriveva
// status='error' in task_runs e faceva comparire un'anomalia inesistente nel
// digest (09 e 10/09/2026, mentre il run delle 4:30 era andato a buon fine).
// Si prosegue col default meno dannoso:
//   giaOkOggi -> false: al massimo si rifa' lavoro gia' fatto (le scritture
//     sono upsert e gli alert utente hanno il dedup giornaliero a DB);
//   erroriOggi -> []: meglio una mail di alert doppia che una persa.
async function giaOkOggi(dataRoma: string): Promise<boolean> {
  try {
    const r = await sb(
      `/rest/v1/task_runs?task_id=eq.gas-monitor&status=eq.success` +
      `&started_at=gte.${dataRoma}T00:00:00%2B02:00&select=id&limit=1`,
    );
    return ((await r.json()) as unknown[]).length > 0;
  } catch (_e) {
    return false;
  }
}

// Testi degli errori gia' registrati oggi. Servono a NON ripetere l'email di
// alert interna a ogni tentativo del cron (21/08/2026: GPR stantio = 5
// tentativi = 5 email): si avvisa una volta al giorno, i run successivi
// restano comunque in task_runs. Storico illeggibile -> [] (meglio una mail
// doppia che una persa).
async function erroriOggi(dataRoma: string): Promise<string[]> {
  try {
    const r = await sb(
      `/rest/v1/task_runs?task_id=eq.gas-monitor&status=eq.error` +
      `&started_at=gte.${dataRoma}T00:00:00%2B02:00&select=error&limit=20`,
    );
    return ((await r.json()) as { error: string | null }[]).map((x) => x.error ?? "");
  } catch (_e) {
    return [];
  }
}

// Un errore fatto SOLO di fonti ferme: logRun unisce i problemi con " | " e la
// voce "dati non aggiornati" e' sempre l'ultima, quindi se il testo comincia
// cosi' non c'e' nient'altro.
const PREFISSO_FERME = "dati non aggiornati: ";
const soloFontiFerme = (errore: string) => errore.startsWith(PREFISSO_FERME);

// FONTE FERMA = EPISODIO (13/11/2026): il GPR fermo al 02/11 mandava la stessa
// email ogni mattina. Un episodio e' "stessa serie, stesso ultimo dato": si
// avvisa il primo giorno e poi ogni 7 giorni finche' la fonte non riparte.
// Ritorna la data (YYYY-MM-DD) del primo run in errore che cita la chiave PRIMA
// di oggi, null se non c'e' (episodio nuovo) o se lo storico non si legge
// (meglio una mail in piu' che una persa).
async function primaSegnalazione(chiave: string, dataRoma: string): Promise<string | null> {
  try {
    const r = await sb(
      `/rest/v1/task_runs?task_id=eq.gas-monitor&status=eq.error` +
      `&error=like.${encodeURIComponent(`*${chiave}*`)}` +
      `&started_at=lt.${dataRoma}T00:00:00%2B02:00` +
      `&select=started_at&order=started_at.asc&limit=1`,
    );
    const righe = (await r.json()) as { started_at: string }[];
    return righe.length ? righe[0].started_at.slice(0, 10) : null;
  } catch (_e) {
    return null;
  }
}

function isoAddDays(iso: string, giorni: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + giorni);
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- handler
Deno.serve(async (req: Request) => {
  const inizio = new Date();
  const url = new URL(req.url);
  const force = url.searchParams.get("force") === "1";
  const backfill = url.searchParams.get("backfill");
  const soloRicalcolo = url.searchParams.get("ricalcola") === "1";
  const { hhmm, data: oggiRoma } = oraRoma();
  const ieri = isoAddDays(oggiRoma, -1);

  try {
    // ---- modalita' backfill (manuale, senza gate ne' log task_runs) ----
    if (backfill) {
      const dal = url.searchParams.get("dal") ?? "2015-01-01";
      const al = url.searchParams.get("al") ?? ieri;
      let righe: Riga[] = [];
      if (backfill === "meteo") righe = await fetchMeteo(dal, al, true);
      else if (backfill === "stoccaggi") righe = await fetchGie("agsi", dal, al);
      else if (backfill === "lng") righe = await fetchGie("alsi", dal, al);
      else if (backfill === "geopolitica") {
        return Response.json({ backfill, dal, al, righe: await delegaGpr(dal, al) });
      }
      else if (backfill === "produzione") {
        return Response.json({ backfill, dal, al, righe: await delegaEntsoe(dal, al) });
      }
      else return new Response(`backfill sconosciuto: ${backfill}`, { status: 400 });
      const n = await upsertSerie(righe);
      return Response.json({ backfill, dal, al, righe: n });
    }

    if (soloRicalcolo) {
      const dal = url.searchParams.get("dal") ?? isoAddDays(oggiRoma, -10);
      const al = url.searchParams.get("al") ?? ieri;
      const n = await ricalcola(dal, al);
      return Response.json({ ricalcolo: n, dal, al });
    }

    // ---- run giornaliero: gate orario + una sola esecuzione buona ----
    if (!force) {
      if (hhmm < 630 || hhmm > 930) {
        return Response.json({ skip: `fuori finestra (${hhmm})` });
      }
      if (await giaOkOggi(oggiRoma)) {
        return Response.json({ skip: "gia' eseguito con esito ok oggi" });
      }
    }

    const dal = isoAddDays(oggiRoma, -10);
    const dettagli: Record<string, number> = {};
    const problemi: string[] = [];

    const sorgenti: [string, () => Promise<number>][] = [
      ["meteo", async () => upsertSerie(await fetchMeteo(dal, ieri, false))],
      ["stoccaggi", async () => upsertSerie(await fetchGie("agsi", dal, ieri))],
      ["lng", async () => upsertSerie(await fetchGie("alsi", dal, ieri))],
      // GPR: finestra larga (190 gg, come il ricalcolo del segnale) perche' gli
      // autori RIVEDONO i valori giornalieri anche a distanza di mesi (10/11/2026:
      // 151 giorni diversi dal file, fino a 30 punti di punteggio sul singolo giorno).
      ["geopolitica", () => delegaGpr(isoAddDays(oggiRoma, -190), ieri)],
      ["produzione_ee", () => delegaEntsoe(dal, ieri)],
    ];
    for (const [nome, fn] of sorgenti) {
      try {
        dettagli[nome] = await fn();
      } catch (e) {
        problemi.push(`${nome}: ${(e as Error).message}`.slice(0, 200));
      }
    }
    dettagli.indice = await ricalcola(dal, ieri);

    // Energia elettrica (g008, 21/08/2026): stesso motore, commodity 'ee'
    // (prezzo PUN + variabili condivise meteo/GPR/gas; produzione e rinnovabili
    // da ENTSO-E quando la chiave sara' disponibile). Best-effort: un problema
    // sull'EE non blocca il gas, ma viene segnalato.
    try {
      const r = await sb("/rest/v1/rpc/gas_ricalcola_segnale", {
        method: "POST",
        body: JSON.stringify({ p_commodity: "ee", p_dal: isoAddDays(dal, -180), p_al: ieri }),
      });
      dettagli.segnale_ee = Number(await r.text());
    } catch (e) {
      problemi.push(`ee: ${(e as Error).message}`.slice(0, 200));
    }

    // Alert soglie utenti (RF-04): funzione dedicata, DOPO il ricalcolo.
    // Best-effort: un problema negli alert non deve far fallire il run
    // dati (ma viene segnalato).
    try {
      const r = await fetch(`${SB_URL}/functions/v1/gas-monitor-alert?data=${ieri}`,
        { headers: { Authorization: `Bearer ${SB_KEY}`, apikey: SB_KEY } });
      if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
      dettagli.alert_inviati = Number(((await r.json()) as { scattate: number }).scattate);
    } catch (e) {
      problemi.push(`alert: ${(e as Error).message}`.slice(0, 200));
    }

    // ---- Controllo FRESCHEZZA (richiesta utente 19/08): ogni serie deve avere
    // un dato recente; oltre la tolleranza il run e' errore anche se le
    // chiamate sono andate bene, e parte un'email interna di alert.
    // Tolleranze in giorni (le fonti pubblicano con 1-2 gg di ritardo fisiologico).
    // GPR a 10: il file .xls e' aggiornato A MANO dagli autori, di norma una volta
    // a settimana (lunedi' sera, dati fino al lunedi'): a 7 l'alert scattava al primo
    // giorno di ritardo (10/11/2026). Puo' saltare
    // anche 4-6 giorni (fermo dal 17 al 21/08/2026); il motore fa fill-forward
    // e la variabile pesa il 20%, quindi qualche giorno di ritardo non e' critico.
    const TOLLERANZA: Record<string, number> = {
      "prezzo MGP_GAS": 2, "segnale": 2, "meteo t_media_paniere": 3,
      "stoccaggi riempimento_pct": 3, "lng lng_sendout": 3, "geopolitica gpr": 10,
    };
    const stantii: { chiave: string; testo: string }[] = [];
    try {
      const r = await sb("/rest/v1/rpc/gas_freschezza");
      const righe = (await r.json()) as { serie: string; ultimo: string; giorni_fa: number }[];
      for (const x of righe) {
        const tol = TOLLERANZA[x.serie] ?? 3;
        if (Number(x.giorni_fa) > tol) {
          const chiave = `${x.serie}: ultimo dato ${x.ultimo}`;
          stantii.push({ chiave, testo: `${chiave} (${x.giorni_fa} gg fa, tolleranza ${tol})` });
        }
      }
      // EE: la funzione generica porta la tolleranza dall'anagrafica (gas_variabili);
      // le serie condivise col gas (meteo, GPR) non vengono ripetute.
      const r2 = await sb("/rest/v1/rpc/gas_freschezza", {
        method: "POST", body: JSON.stringify({ p_commodity: "ee" }),
      });
      const righe2 = (await r2.json()) as { serie: string; ultimo: string; giorni_fa: number; tolleranza: number }[];
      for (const x of righe2) {
        if (x.serie.startsWith("meteo") || x.serie.startsWith("geopolitica")) continue;
        const tol = Number(x.tolleranza ?? 3);
        if (Number(x.giorni_fa) > tol) {
          const chiave = `EE ${x.serie}: ultimo dato ${x.ultimo}`;
          stantii.push({ chiave, testo: `${chiave} (${x.giorni_fa} gg fa, tolleranza ${tol})` });
        }
      }
    } catch (e) {
      problemi.push(`freschezza: ${(e as Error).message}`.slice(0, 200));
    }
    // Problemi diversi dalle fonti ferme (fetch falliti, ricalcolo, alert...):
    // quelli si segnalano sempre, il giorno stesso.
    const altriProblemi = problemi.length > 0;
    // Fonti ferme: da segnalare solo se l'episodio e' nuovo o se cade il
    // promemoria settimanale (7, 14, ... giorni dalla prima segnalazione).
    let fermeDaSegnalare = false;
    const vociFerme: string[] = [];
    for (const s of stantii) {
      const prima = await primaSegnalazione(s.chiave, oggiRoma);
      const giorni = prima
        ? Math.round((Date.parse(oggiRoma) - Date.parse(prima)) / 86400000)
        : 0;
      if (!prima || (giorni > 0 && giorni % 7 === 0)) fermeDaSegnalare = true;
      vociFerme.push(prima
        ? `${s.testo}, gia' segnalato il ${prima.slice(8, 10)}/${prima.slice(5, 7)}`
        : s.testo);
    }
    // Il testo registrato in task_runs resta quello di sempre (primaSegnalazione
    // lo cerca per chiave); la nota "gia' segnalato" va solo nell'email.
    const problemiEmail = [...problemi];
    if (stantii.length) {
      problemi.push(`${PREFISSO_FERME}${stantii.map((s) => s.testo).join("; ")}`);
      problemiEmail.push(`${PREFISSO_FERME}${vociFerme.join("; ")}`);
    }

    // task_runs ha un CHECK: gli esiti ammessi sono 'success' | 'error'
    const status = problemi.length ? "error" : "success";
    // Prima di registrare il run: cosa e' gia' stato registrato oggi? L'email di
    // oggi e' gia' partita se un run precedente aveva qualcosa da segnalare:
    // un problema diverso dalle fonti ferme, oppure le stesse fonti ferme in un
    // giorno in cui vanno segnalate.
    const precedenti = problemi.length ? await erroriOggi(oggiRoma) : [];
    const giaAvvisato = precedenti.length > 0 &&
      (fermeDaSegnalare || precedenti.some((e) => !soloFontiFerme(e)));
    const daSegnalare = altriProblemi || fermeDaSegnalare;
    await logRun(inizio, status, problemi.length ? problemi.join(" | ") : null);

    // Email interna di alert (energia@) se qualcosa non va: chi deve
    // intervenire lo sa subito, senza aprire l'app. Best-effort.
    // UNA sola email al giorno, e per una fonte ferma una per episodio piu'
    // un promemoria ogni 7 giorni.
    let avviso = "nessuno";
    if (problemi.length) {
      if (!daSegnalare) avviso = "non inviato: fonte ferma gia' segnalata";
      else if (giaAvvisato) avviso = "non inviato: gia' inviato oggi";
      else {
        await alertInterno(problemiEmail, dettagli);
        avviso = "inviato";
      }
    }
    return Response.json({ status, dettagli, problemi, avviso });
  } catch (e) {
    await logRun(inizio, "error", String(e).slice(0, 500));
    return new Response(`errore: ${e}`, { status: 500 });
  }
});
