import "./style.css";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import * as B from "./lib/boveda";
import { EXPLORER_URL } from "./lib/config";

// ---------------------------------------------------------------------------
// Local storage
// ---------------------------------------------------------------------------
// The fee payer is a throwaway testnet account created in this browser. The
// ML-DSA seed only lives in sessionStorage (gone when the tab closes); the
// user keeps it in the backup file.

interface Activity {
  label: string;
  hash: string;
  fee: string;
  at: number;
}

const store = {
  payer(): Keypair | null {
    const s = localStorage.getItem("boveda.payer");
    return s ? Keypair.fromSecret(s) : null;
  },
  setPayer(k: Keypair) {
    localStorage.setItem("boveda.payer", k.secret());
  },
  vault(): string | null {
    return localStorage.getItem("boveda.vault");
  },
  setVault(v: string | null) {
    if (v) localStorage.setItem("boveda.vault", v);
    else localStorage.removeItem("boveda.vault");
  },
  key(): B.PqKey | null {
    const s = sessionStorage.getItem("boveda.seed");
    return s ? B.pqKeyFromSeed(B.parseSeed(s)) : null;
  },
  setSeed(seed: Uint8Array | null) {
    if (seed) sessionStorage.setItem("boveda.seed", B.toHex(seed));
    else sessionStorage.removeItem("boveda.seed");
  },
  activity(): Activity[] {
    return JSON.parse(localStorage.getItem("boveda.activity") ?? "[]");
  },
  addActivity(label: string, res: B.TxResult) {
    const list = [{ label, hash: res.hash, fee: B.formatXlm(res.feeCharged), at: Date.now() }, ...store.activity()];
    localStorage.setItem("boveda.activity", JSON.stringify(list.slice(0, 30)));
  },
  clearVault() {
    store.setVault(null);
    store.setSeed(null);
    localStorage.removeItem("boveda.activity");
  },
};

// ---------------------------------------------------------------------------
// UI state
// ---------------------------------------------------------------------------

type View = "scan" | "vault" | "how";

interface Draft {
  owner: B.PqKey;
  /** Only when creating a vault: recovering keeps the existing one. */
  recovery: B.PqKey | null;
  /** Word positions (0 based) the user must type back to prove the backup. */
  check: { owner: number; recovery: number };
}

const ui = {
  view: (location.hash.slice(1) as View) || "scan",
  busy: null as string | null,
  error: null as string | null,
  notice: null as string | null,
  payerXlm: null as string | null,
  vault: null as B.VaultState | null,
  scan: null as (B.Exposure & { contract?: boolean }) | null,
  /** Keys being created, not yet stored on the network. */
  draft: null as Draft | null,
  importing: false,
  recovering: false,
};

const app = document.querySelector<HTMLDivElement>("#app")!;

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const short = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-6)}` : a);

function duration(seconds: number): string {
  if (seconds <= 0) return "listo";
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (d) return `${d} d ${h} h`;
  if (h) return `${h} h ${m} min`;
  if (m) return `${m} min ${s.toString().padStart(2, "0")} s`;
  return `${s} s`;
}

function describe(a: B.Action): string {
  switch (a.kind) {
    case "Withdraw": {
      const asset = a.token === B.XLM_CONTRACT ? "XLM" : short(a.token);
      return `Retiro de <b>${B.formatXlm(a.amount)} ${asset}</b> a <code>${short(a.to)}</code>`;
    }
    case "RotateKey":
      return `Cambio de clave postcuántica a <code>${B.fingerprint(a.keyHash)}</code>`;
    case "SetGuardian":
      return a.guardian ? `Nuevo guardián <code>${short(a.guardian)}</code>` : "Quitar el guardián";
    case "SetDelay":
      return `Nuevo tiempo de espera: <b>${duration(Number(a.seconds))}</b>`;
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function render() {
  app.innerHTML = `
    <header class="top">
      <a class="brand" href="#scan" data-view="scan">
        <svg viewBox="0 0 32 32" aria-hidden="true"><path d="M9 14v-2a7 7 0 0 1 14 0v2" /><rect x="7" y="14" width="18" height="12" rx="3" /></svg>
        <span>Bóveda</span>
      </a>
      <nav>
        ${tab("scan", "Escáner")}
        ${tab("vault", "Mi bóveda")}
        ${tab("how", "Cómo funciona")}
      </nav>
      <span class="net">Testnet</span>
    </header>
    ${ui.error ? `<div class="banner error" role="alert">${esc(ui.error)}<button data-action="dismiss" aria-label="Cerrar">×</button></div>` : ""}
    ${ui.notice ? `<div class="banner ok" role="status">${ui.notice}<button data-action="dismiss" aria-label="Cerrar">×</button></div>` : ""}
    <main>${ui.view === "scan" ? scanView() : ui.view === "vault" ? vaultView() : howView()}</main>
    <footer>Prototipo en testnet, sin auditar. No uses fondos reales.</footer>
    ${ui.busy ? `<div class="busy" role="status"><div class="spinner"></div><p>${esc(ui.busy)}</p></div>` : ""}
  `;
}

const tab = (v: View, label: string) =>
  `<a href="#${v}" data-view="${v}" class="${ui.view === v ? "active" : ""}">${label}</a>`;

function scanView(): string {
  const r = ui.scan;
  return `
    <section class="hero">
      <h1>¿Tus ahorros en Stellar están expuestos a una computadora cuántica?</h1>
      <p>Una dirección <code>G…</code> es tu clave pública Ed25519, visible en la red desde el día en que se creó la cuenta. Es justo lo que necesitaría una computadora cuántica grande para calcular tu clave privada con el algoritmo de Shor.</p>
      <form data-form="scan" class="row">
        <input name="address" placeholder="Pega una dirección G… o C…" autocomplete="off" spellcheck="false" required />
        <button class="primary">Analizar</button>
      </form>
    </section>
    ${r ? scanResult(r) : ""}
  `;
}

function scanResult(r: B.Exposure & { contract?: boolean }): string {
  if (r.contract) {
    return `<section class="card result safe">
      <h2>Cuenta de contrato</h2>
      <p>Las direcciones <code>C…</code> no exponen una clave Ed25519: quien firma lo decide el contrato. Desde el Protocolo 30 un contrato puede exigir firmas postcuánticas ML-DSA, como lo hace Bóveda.</p>
    </section>`;
  }
  if (!r.exists) {
    return `<section class="card result"><h2>Cuenta sin crear</h2><p>Esta dirección todavía no existe en testnet.</p></section>`;
  }
  const xlm = r.balances.find((b) => b.asset === "XLM")?.amount ?? "0";
  return `<section class="card result exposed">
    <div class="pill warn">Clave pública expuesta</div>
    <h2>${short(r.address)}</h2>
    <dl class="facts">
      <div><dt>Tipo de firma</dt><dd>Ed25519 (vulnerable a Shor)</dd></div>
      <div><dt>Firmantes con peso</dt><dd>${r.signers.length}</dd></div>
      <div><dt>Saldo XLM</dt><dd>${esc(xlm)}</dd></div>
      <div><dt>Otros activos</dt><dd>${r.balances.length - 1}</dd></div>
    </dl>
    <p>Hoy no existe una computadora cuántica capaz de esto y nadie ha falsificado una firma Ed25519. El riesgo es a futuro: lo que guardes por años queda protegido solo mientras Ed25519 aguante. Stellar planea firmantes postcuánticos para cuentas <code>G…</code> desde el primer trimestre de 2027.</p>
    <p><b>Lo que puedes hacer hoy:</b> mover tus ahorros de largo plazo a una bóveda que solo se abre con una firma ML-DSA (FIPS 204), con tiempo de espera y un guardián que puede frenar retiros sospechosos.</p>
    <a class="button primary" href="#vault" data-view="vault">Crear mi bóveda</a>
  </section>`;
}

function vaultView(): string {
  const payer = store.payer();
  if (!payer) {
    return `<section class="card narrow">
      <h2>Prepara tu cuenta de prueba</h2>
      <p>En testnet, las comisiones de red las paga una cuenta de prueba que se crea en este navegador y se fondea gratis con Friendbot. Esa cuenta firma con Ed25519 solo la comisión: el dinero de la bóveda solo se mueve con tu firma postcuántica.</p>
      <button class="primary" data-action="payer">Crear cuenta de prueba</button>
    </section>`;
  }
  const vault = store.vault();
  if (!vault) return ui.recovering ? recoverView(null) : ui.importing ? importView() : createView();
  return ui.recovering ? recoverView(vault) : dashboard(vault, payer);
}

function payerLine(payer: Keypair): string {
  return `<p class="muted small">Cuenta de prueba para comisiones: <code>${short(payer.publicKey())}</code>${ui.payerXlm ? ` · ${esc(ui.payerXlm)} XLM` : ""}</p>`;
}

function keyCard(role: "owner" | "recovery", key: B.PqKey, title: string, text: string): string {
  const words = B.seedToWords(key.seed).split(" ");
  return `<div class="keycard">
    <h3>${title}</h3>
    <p>${text}</p>
    <p class="muted small">Huella: <code class="fp">${B.fingerprint(key.keyHash)}</code></p>
    <details class="secret"><summary>Mostrar las 24 palabras</summary><ol class="words">${words.map((w) => `<li>${w}</li>`).join("")}</ol></details>
    <button type="button" data-action="backup" data-role="${role}">Descargar respaldo</button>
    <label>Para confirmar, escribe la palabra ${ui.draft!.check[role] + 1} de este respaldo
      <input name="check-${role}" autocomplete="off" autocapitalize="none" spellcheck="false" required />
    </label>
  </div>`;
}

function createView(): string {
  const payer = store.payer()!;
  const draft = ui.draft;
  if (!draft?.recovery) {
    return `<section class="card narrow">
      <h2>Crea tu bóveda</h2>
      <p>Tu bóveda es una cuenta de contrato en Stellar que solo acepta órdenes firmadas con <b>ML-DSA-65</b>, el estándar postcuántico de NIST (FIPS 204). Las claves se generan aquí, en tu navegador, y nunca salen de él.</p>
      <ol class="steps"><li>Generar tus dos claves: la diaria y la de recuperación</li><li>Guardar cada respaldo en un lugar distinto</li><li>Elegir tiempo de espera y guardián</li></ol>
      <div class="row">
        <button class="primary" data-action="draft">Generar mis claves</button>
        <button class="ghost" data-action="import">Ya tengo una bóveda</button>
      </div>
      ${payerLine(payer)}
    </section>`;
  }
  return `<form data-form="deploy" class="stack">
  <section class="card narrow">
    <h2>1. Tus claves postcuánticas</h2>
    ${keyCard("owner", draft.owner, "Clave diaria", "Pide y cancela retiros. Si alguien la roba, solo puede pedir retiros que esperan en la cola.")}
    ${keyCard("recovery", draft.recovery, "Clave de recuperación", "Guárdala fuera de línea y lejos de la otra. Reemplaza la clave diaria si la pierdes o te la roban, y vacía la cola. Si pierdes las dos, nadie puede recuperar la bóveda.")}
  </section>
  <section class="card narrow">
    <h2>2. Reglas de la bóveda</h2>
      <label>Tiempo de espera para retiros y cambios
        <select name="delay">
          <option value="60">1 minuto (para probar)</option>
          <option value="3600">1 hora</option>
          <option value="86400">24 horas</option>
          <option value="172800" selected>48 horas</option>
          <option value="604800">7 días</option>
        </select>
      </label>
      <fieldset>
        <legend>Guardián (puede frenar retiros, nunca mover dinero)</legend>
        <label class="check"><input type="radio" name="guardian" value="payer" checked /> Mi cuenta de prueba (para probar el veto aquí)</label>
        <label class="check"><input type="radio" name="guardian" value="custom" /> Otra dirección G…</label>
        <input name="guardianAddress" placeholder="G…" spellcheck="false" />
        <label class="check"><input type="radio" name="guardian" value="none" /> Sin guardián</label>
      </fieldset>
      <button class="primary">Crear bóveda</button>
      <p class="muted small">Crear la bóveda cuesta cerca de 0.5 XLM de testnet.</p>
  </section></form>`;
}

function recoverView(vault: string | null): string {
  return `<form data-form="recover" class="stack"><section class="card narrow">
    <h2>Recuperar la bóveda</h2>
    <p>Úsalo si perdiste tu clave diaria o crees que alguien la tiene. La clave de recuperación pone una clave diaria nueva y borra todo lo que esté en espera, de inmediato.</p>
    ${keyCard("owner", ui.draft!.owner, "Tu nueva clave diaria", "Guarda este respaldo antes de continuar. La clave anterior dejará de funcionar.")}
    <label>Dirección de la bóveda<input name="vault" placeholder="C…" value="${vault ?? ""}" spellcheck="false" required /></label>
    <label>Las 24 palabras de tu clave de recuperación<textarea name="recovery" rows="3" spellcheck="false" autocomplete="off" autocapitalize="none" required></textarea></label>
    <div class="row"><button class="primary">Recuperar bóveda</button><button type="button" class="ghost" data-action="back">Volver</button></div>
  </section></form>`;
}

function importView(): string {
  return `<section class="card narrow">
    <h2>Abrir una bóveda existente</h2>
    <form data-form="import">
      <label>Dirección de la bóveda<input name="vault" placeholder="C…" spellcheck="false" required /></label>
      <label>Las 24 palabras de tu clave diaria<textarea name="seed" rows="3" spellcheck="false" autocomplete="off" autocapitalize="none" required></textarea></label>
      <div class="row"><button class="primary">Abrir</button><button type="button" class="ghost" data-action="back">Volver</button></div>
      <p class="small"><button type="button" class="link" data-action="recover">Perdí mi clave diaria o me la robaron</button></p>
    </form>
  </section>`;
}

function dashboard(vault: string, payer: Keypair): string {
  const v = ui.vault;
  const key = store.key();
  const keyOk = key && v && B.sameBytes(key.keyHash, v.owner);
  const now = Math.floor(Date.now() / 1000);
  const isGuardian = v?.guardian === payer.publicKey();
  const activity = store.activity();

  return `
  <section class="card vault-head">
    <div>
      <div class="muted small">Saldo protegido</div>
      <div class="balance">${v ? B.formatXlm(v.xlmStroops) : "…"} <span>XLM</span></div>
      <div class="addr"><code>${vault}</code> <button class="link" data-action="copy" data-value="${vault}">Copiar</button> <a class="link" href="${EXPLORER_URL}/contract/${vault}" target="_blank" rel="noopener">Explorador</a></div>
    </div>
    <dl class="facts">
      <div><dt>Firma</dt><dd>ML-DSA-65 · <code>${v ? B.fingerprint(v.owner) : "…"}</code></dd></div>
      <div><dt>Tiempo de espera</dt><dd>${v ? duration(v.delaySeconds) : "…"}</dd></div>
      <div><dt>Guardián</dt><dd>${v ? (v.guardian ? `<code>${short(v.guardian)}</code>${isGuardian ? " (tu cuenta de prueba)" : ""}` : "ninguno") : "…"}</dd></div>
      <div><dt>Clave en este navegador</dt><dd>${keyOk ? "cargada" : key ? "no corresponde" : "no cargada"}</dd></div>
    </dl>
    <div class="row"><button class="ghost small" data-action="refresh">Actualizar</button><button class="ghost small" data-action="recover">Recuperar bóveda</button></div>
  </section>

  ${
    keyOk
      ? ""
      : `<section class="card"><h3>Carga tu clave para firmar</h3><p>Para pedir retiros o cancelarlos necesitas las 24 palabras de tu clave diaria. Solo se guardan en esta pestaña.</p>
         <form data-form="loadkey" class="row"><input name="seed" placeholder="24 palabras" spellcheck="false" autocomplete="off" required /><button>Cargar</button></form></section>`
  }

  <div class="grid">
    <section class="card">
      <h3>Depositar</h3>
      <p class="muted small">Desde tu cuenta de prueba${ui.payerXlm ? ` (${esc(ui.payerXlm)} XLM)` : ""}. También sirve cualquier wallet que pueda enviar a direcciones <code>C…</code>.</p>
      <form data-form="deposit" class="row">
        <input name="amount" inputmode="decimal" placeholder="Monto XLM" required />
        <button class="primary">Depositar</button>
      </form>
    </section>
    <section class="card">
      <h3>Pedir un retiro</h3>
      <p class="muted small">Se firma con ML-DSA y espera ${v ? duration(v.delaySeconds) : "el tiempo configurado"} antes de poder ejecutarse.</p>
      <form data-form="withdraw">
        <input name="to" placeholder="Destino G…" value="${payer.publicKey()}" spellcheck="false" required />
        <div class="row"><input name="amount" inputmode="decimal" placeholder="Monto XLM" required /><button class="primary" ${keyOk ? "" : "disabled"}>Firmar y pedir</button></div>
      </form>
    </section>
  </div>

  <section class="card">
    <h3>En espera</h3>
    ${
      v && v.pending.length
        ? `<ul class="pending">${v.pending
            .map((p) => {
              const left = p.unlockAt - now;
              return `<li>
                <div>${describe(p.action)}<div class="muted small">#${p.id} · <span data-unlock="${p.unlockAt}">${left > 0 ? `faltan ${duration(left)}` : "lista para ejecutar"}</span></div></div>
                <div class="actions">
                  <button class="primary small" data-action="execute" data-id="${p.id}" ${left > 0 ? "disabled" : ""} data-unlock-btn="${p.unlockAt}">Ejecutar</button>
                  <button class="small" data-action="cancel" data-id="${p.id}" ${keyOk ? "" : "disabled"}>Cancelar</button>
                  ${isGuardian && p.action.kind !== "SetGuardian" ? `<button class="small danger" data-action="veto" data-id="${p.id}">Vetar (guardián)</button>` : ""}
                </div>
              </li>`;
            })
            .join("")}</ul>`
        : `<p class="muted">No hay acciones en espera.</p>`
    }
  </section>

  <section class="card">
    <h3>Cambiar guardián</h3>
    <p class="muted small">Se firma con ML-DSA y pasa por la misma espera. El guardián actual no puede vetarlo. Deja el campo vacío para quitar al guardián.</p>
    <form data-form="guardian" class="row">
      <input name="guardian" placeholder="Nueva dirección G…" spellcheck="false" />
      <button ${keyOk ? "" : "disabled"}>Firmar y pedir</button>
    </form>
  </section>

  <section class="card">
    <h3>Actividad</h3>
    ${
      activity.length
        ? `<ul class="activity">${activity
            .map(
              (a) =>
                `<li><span>${esc(a.label)}</span><span class="muted small">${new Date(a.at).toLocaleString("es")} · comisión ${a.fee} XLM · <a href="${EXPLORER_URL}/tx/${a.hash}" target="_blank" rel="noopener">ver</a></span></li>`,
            )
            .join("")}</ul>`
        : `<p class="muted">Sin actividad todavía.</p>`
    }
    <div class="row end"><button class="ghost small" data-action="backup-vault" ${keyOk ? "" : "disabled"}>Descargar respaldo de la clave diaria</button><button class="ghost small danger" data-action="forget">Olvidar esta bóveda en este navegador</button></div>
  </section>
  ${payerLine(payer)}`;
}

function howView(): string {
  return `
  <section class="hero"><h1>Cómo funciona Bóveda</h1>
  <p>Una bóveda de ahorro en Stellar que se abre con criptografía postcuántica, y que además te da tiempo para reaccionar si algo sale mal.</p></section>
  <div class="grid">
    <section class="card"><h3>Firma postcuántica</h3><p>La bóveda es una cuenta de contrato que verifica firmas <b>ML-DSA-65</b> (NIST FIPS 204) con la función nativa que Stellar agregó en el Protocolo 30. Tu clave se genera en el navegador con <code>@noble/post-quantum</code>.</p></section>
    <section class="card"><h3>Tiempo de espera</h3><p>Todo retiro o cambio de reglas queda en cola durante el tiempo que elegiste. Después cualquiera puede ejecutarlo. Tu clave no puede mover fondos de forma directa: el contrato rechaza cualquier autorización que no sea encolar o cancelar.</p></section>
    <section class="card"><h3>Guardián</h3><p>Una dirección de confianza (por ejemplo, tu wallet de todos los días) puede vetar retiros en espera. Nunca puede mover dinero. Si alguien toma el control del guardián puede bloquear retiros, pero solo hasta que lo reemplaces: ese cambio no lo puede vetar.</p></section>
    <section class="card"><h3>Clave de recuperación</h3><p>Una segunda clave ML-DSA que guardas fuera de línea. Si pierdes la clave diaria o te la roban, pone una nueva y vacía la cola al instante. No puede pedir retiros.</p></section>
    <section class="card"><h3>Por qué ahora</h3><p>Las direcciones <code>G…</code> muestran su clave pública desde el primer día. Lo que piensas guardar por años es lo que más tiempo queda expuesto. Bóveda protege ese ahorro hoy, sin esperar cambios en la red.</p></section>
  </div>
  <section class="card"><h3>Límites honestos</h3>
    <ul class="plain">
      <li>Es un prototipo en testnet y no tiene auditoría.</li>
      <li>La comisión de cada transacción la sigue firmando una cuenta Ed25519. Esa cuenta no puede tocar los fondos de la bóveda.</li>
      <li>Si pierdes la clave diaria y la de recuperación, nadie puede recuperar la bóveda.</li>
      <li>Si alguien roba la clave de recuperación, puede dejarte sin clave diaria. Tú puedes revertirlo con la misma clave, pero hoy no se puede cambiar.</li>
      <li>El guardián protege mientras estés atento: revisa la cola durante el tiempo de espera.</li>
    </ul>
  </section>`;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function run(label: string, fn: () => Promise<void>): Promise<boolean> {
  ui.busy = label;
  ui.error = null;
  ui.notice = null;
  render();
  let ok = true;
  try {
    await fn();
  } catch (e) {
    console.error(e);
    ui.error = (e as Error)?.message ?? String(e);
    ok = false;
  }
  ui.busy = null;
  render();
  if (ui.error || ui.notice) window.scrollTo({ top: 0 });
  return ok;
}

function newDraft(withRecovery: boolean): Draft {
  const word = () => crypto.getRandomValues(new Uint8Array(1))[0] % 24;
  return {
    owner: B.pqKeyFromSeed(B.newSeed()),
    recovery: withRecovery ? B.pqKeyFromSeed(B.newSeed()) : null,
    check: { owner: word(), recovery: word() },
  };
}

/** Makes sure the user really has each backup before funds depend on it. */
function checkBackup(data: FormData, role: "owner" | "recovery", key: B.PqKey) {
  const expected = B.seedToWords(key.seed).split(" ")[ui.draft!.check[role]];
  if (String(data.get(`check-${role}`)).trim().toLowerCase() !== expected) {
    const name = role === "owner" ? "clave diaria" : "clave de recuperación";
    throw new Error(`La palabra de confirmación de la ${name} no coincide con el respaldo.`);
  }
}

async function refresh() {
  const payer = store.payer();
  if (!payer) return;
  const acct = await B.scanAccount(payer.publicKey()).catch(() => null);
  ui.payerXlm = acct?.balances.find((b) => b.asset === "XLM")?.amount ?? null;
  const vault = store.vault();
  ui.vault = null;
  ui.vault = vault ? await B.readVault(payer.publicKey(), vault) : null;
}

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  a.click();
  URL.revokeObjectURL(url);
}

function backupText(role: "owner" | "recovery", key: B.PqKey, vault: string | null): string {
  const owner = role === "owner";
  return [
    `BÓVEDA: RESPALDO DE LA ${owner ? "CLAVE DIARIA" : "CLAVE DE RECUPERACIÓN"} (ML-DSA-65)`,
    "",
    "Red: Stellar testnet",
    `Bóveda: ${vault ?? "(anota aquí la dirección C... cuando la crees)"}`,
    `Huella: ${B.fingerprint(key.keyHash)}`,
    `Fecha: ${new Date().toISOString()}`,
    "",
    "Las 24 palabras, en orden:",
    B.seedToWords(key.seed),
    "",
    owner
      ? "Quien tenga estas palabras puede pedir retiros de tu bóveda."
      : "Quien tenga estas palabras puede reemplazar la clave diaria. Guárdalas fuera de línea.",
    "Solo funcionan en Bóveda: otras wallets derivan claves distintas.",
  ].join("\r\n");
}

const handlers: Record<string, (el: HTMLElement) => unknown> = {
  dismiss: () => {
    ui.error = null;
    ui.notice = null;
    render();
  },
  payer: () =>
    run("Creando y fondeando tu cuenta de prueba…", async () => {
      const k = Keypair.random();
      await B.fundWithFriendbot(k.publicKey());
      store.setPayer(k);
      await refresh();
    }),
  draft: () => {
    ui.draft = newDraft(true);
    render();
  },
  backup: (el) => {
    const role = el.dataset.role as "owner" | "recovery";
    const key = ui.draft?.[role];
    if (key) download(role === "owner" ? "boveda-clave-diaria.txt" : "boveda-clave-recuperacion.txt", backupText(role, key, ui.recovering ? store.vault() : null));
  },
  "backup-vault": () => {
    const key = store.key();
    if (key) download("boveda-clave-diaria.txt", backupText("owner", key, store.vault()));
  },
  import: () => {
    ui.importing = true;
    render();
  },
  recover: () => {
    ui.draft = newDraft(false);
    ui.recovering = true;
    render();
  },
  back: () => {
    ui.importing = ui.recovering && !store.vault();
    ui.recovering = false;
    ui.draft = null;
    render();
  },
  refresh: () => run("Leyendo la bóveda…", refresh),
  copy: async (el) => {
    await navigator.clipboard.writeText(el.dataset.value ?? "");
    ui.notice = "Dirección copiada.";
    render();
  },
  execute: (el) =>
    run("Ejecutando la acción…", async () => {
      const res = await B.executeAction(store.payer()!, store.vault()!, Number(el.dataset.id));
      store.addActivity(`Acción #${el.dataset.id} ejecutada`, res);
      await refresh();
      ui.notice = "Acción ejecutada.";
    }),
  cancel: (el) =>
    run("Firmando la cancelación con ML-DSA…", async () => {
      const res = await B.cancelAction(store.payer()!, store.vault()!, Number(el.dataset.id), store.key()!);
      store.addActivity(`Acción #${el.dataset.id} cancelada (firma ML-DSA)`, res);
      await refresh();
      ui.notice = "Acción cancelada.";
    }),
  veto: (el) =>
    run("Enviando el veto del guardián…", async () => {
      const res = await B.vetoAction(store.payer()!, store.vault()!, Number(el.dataset.id));
      store.addActivity(`Acción #${el.dataset.id} vetada por el guardián`, res);
      await refresh();
      ui.notice = "El guardián vetó la acción.";
    }),
  forget: () => {
    if (!window.confirm("¿Olvidar esta bóveda en este navegador? Los fondos siguen en la red y puedes volver a abrirla con tu respaldo.")) return;
    store.clearVault();
    ui.vault = null;
    ui.draft = null;
    render();
  },
};

const forms: Record<string, (data: FormData) => Promise<void>> = {
  scan: async (data) => {
    const address = String(data.get("address")).trim();
    if (StrKey.isValidContract(address)) {
      ui.scan = { address, exists: true, signers: [], balances: [], contract: true };
      return;
    }
    if (!StrKey.isValidEd25519PublicKey(address)) throw new Error("Esa no es una dirección de Stellar válida.");
    ui.scan = await B.scanAccount(address);
  },
  deploy: async (data) => {
    const payer = store.payer()!;
    const owner = ui.draft!.owner;
    const recovery = ui.draft!.recovery!;
    checkBackup(data, "owner", owner);
    checkBackup(data, "recovery", recovery);
    const mode = String(data.get("guardian"));
    let guardian: string | null = null;
    if (mode === "payer") guardian = payer.publicKey();
    if (mode === "custom") {
      guardian = String(data.get("guardianAddress")).trim();
      if (!StrKey.isValidEd25519PublicKey(guardian)) throw new Error("La dirección del guardián no es válida.");
    }
    const res = await B.deployVault({
      payer,
      owner,
      recovery,
      delaySeconds: Number(data.get("delay")),
      guardian,
    });
    store.setVault(res.vault);
    store.setSeed(owner.seed);
    store.addActivity("Bóveda creada", res);
    ui.draft = null;
    await refresh();
    ui.notice = "Tu bóveda está lista. Anota su dirección C… junto a los dos respaldos: la necesitas para volver a abrirla.";
  },
  recover: async (data) => {
    const vault = String(data.get("vault")).trim();
    if (!StrKey.isValidContract(vault)) throw new Error("La dirección de la bóveda debe empezar con C.");
    const owner = ui.draft!.owner;
    checkBackup(data, "owner", owner);
    const payer = store.payer()!;
    const recovery = B.pqKeyFromSeed(B.parseSeed(String(data.get("recovery"))));
    const current = await B.readVault(payer.publicKey(), vault);
    if (!B.sameBytes(current.recovery, recovery.keyHash)) throw new Error("Esas palabras no son la clave de recuperación de esta bóveda.");
    const res = await B.recoverVault(payer, vault, owner, recovery);
    if (store.vault() !== vault) store.clearVault();
    store.setVault(vault);
    store.setSeed(owner.seed);
    store.addActivity("Bóveda recuperada con una clave diaria nueva", res);
    ui.draft = null;
    ui.recovering = false;
    ui.importing = false;
    await refresh();
    ui.notice = "Bóveda recuperada. La clave anterior ya no funciona y la cola quedó vacía.";
  },
  import: async (data) => {
    const vault = String(data.get("vault")).trim();
    if (!StrKey.isValidContract(vault)) throw new Error("La dirección de la bóveda debe empezar con C.");
    const key = B.pqKeyFromSeed(B.parseSeed(String(data.get("seed"))));
    const state = await B.readVault(store.payer()!.publicKey(), vault);
    if (!B.sameBytes(state.owner, key.keyHash)) throw new Error("Esas palabras no son la clave diaria de esta bóveda.");
    store.setVault(vault);
    store.setSeed(key.seed);
    ui.importing = false;
    await refresh();
  },
  loadkey: async (data) => {
    const key = B.pqKeyFromSeed(B.parseSeed(String(data.get("seed"))));
    if (ui.vault && !B.sameBytes(ui.vault.owner, key.keyHash)) {
      throw new Error("Esas palabras no son la clave diaria de esta bóveda.");
    }
    store.setSeed(key.seed);
  },
  deposit: async (data) => {
    const amount = B.parseXlm(String(data.get("amount")));
    const res = await B.depositXlm(store.payer()!, store.vault()!, amount);
    store.addActivity(`Depósito de ${B.formatXlm(amount)} XLM`, res);
    await refresh();
  },
  guardian: async (data) => {
    const guardian = String(data.get("guardian")).trim() || null;
    if (guardian && !StrKey.isValidEd25519PublicKey(guardian)) throw new Error("La dirección del guardián no es válida.");
    const res = await B.queueAction(store.payer()!, store.vault()!, { kind: "SetGuardian", guardian }, store.key()!);
    store.addActivity(`Cambio de guardián #${res.id} pedido (firma ML-DSA)`, res);
    await refresh();
    ui.notice = "Cambio de guardián firmado con ML-DSA y puesto en espera.";
  },
  withdraw: async (data) => {
    const to = String(data.get("to")).trim();
    if (!StrKey.isValidEd25519PublicKey(to) && !StrKey.isValidContract(to)) throw new Error("El destino no es una dirección válida.");
    const amount = B.parseXlm(String(data.get("amount")));
    const res = await B.queueAction(
      store.payer()!,
      store.vault()!,
      { kind: "Withdraw", token: B.XLM_CONTRACT, to, amount },
      store.key()!,
    );
    store.addActivity(`Retiro #${res.id} de ${B.formatXlm(amount)} XLM pedido (firma ML-DSA)`, res);
    await refresh();
    ui.notice = "Retiro firmado con ML-DSA y puesto en espera.";
  },
};

const busyLabel: Record<string, string> = {
  scan: "Analizando la cuenta…",
  deploy: "Creando tu bóveda en Stellar…",
  import: "Verificando la bóveda y tu clave…",
  recover: "Recuperando la bóveda con ML-DSA…",
  loadkey: "Cargando la clave…",
  deposit: "Depositando…",
  guardian: "Firmando el cambio con ML-DSA…",
  withdraw: "Firmando el retiro con ML-DSA…",
};

app.addEventListener("click", (e) => {
  const target = e.target as HTMLElement;
  const viewLink = target.closest<HTMLElement>("[data-view]");
  if (viewLink) {
    e.preventDefault();
    go(viewLink.dataset.view as View);
    return;
  }
  const actionEl = target.closest<HTMLElement>("[data-action]");
  if (actionEl) {
    handlers[actionEl.dataset.action!]?.(actionEl);
  }
});

app.addEventListener("submit", (e) => {
  e.preventDefault();
  const form = e.target as HTMLFormElement;
  const name = form.dataset.form!;
  const data = new FormData(form);
  void run(busyLabel[name] ?? "Procesando…", () => forms[name](data)).then((ok) => {
    if (!ok) refill(name, data);
  });
});

/** Rendering replaces the form, so put back what was typed after an error. */
function refill(name: string, data: FormData) {
  const form = app.querySelector<HTMLFormElement>(`[data-form="${name}"]`);
  for (const [field, value] of data) {
    const el = form?.elements.namedItem(field);
    if (el && "value" in el) el.value = String(value);
  }
}

function go(view: View) {
  ui.view = view;
  history.replaceState(null, "", `#${view}`);
  render();
  if (view === "vault" && store.payer() && !ui.vault) run("Leyendo la bóveda…", refresh);
}

// Live countdowns for queued actions.
setInterval(() => {
  const now = Math.floor(Date.now() / 1000);
  app.querySelectorAll<HTMLElement>("[data-unlock]").forEach((el) => {
    const left = Number(el.dataset.unlock) - now;
    el.textContent = left > 0 ? `faltan ${duration(left)}` : "lista para ejecutar";
  });
  app.querySelectorAll<HTMLButtonElement>("[data-unlock-btn]").forEach((b) => {
    b.disabled = Number(b.dataset.unlockBtn) > now;
  });
}, 1000);

render();
if (ui.view === "vault" && store.payer()) run("Leyendo la bóveda…", refresh);
