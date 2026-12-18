# Bóveda

Ahorro en Stellar protegido con criptografía postcuántica.

Bóveda es una bóveda de ahorro de largo plazo: una cuenta de contrato en Stellar que solo acepta órdenes firmadas con **ML-DSA-65** (NIST FIPS 204), verificadas de forma nativa por la red desde el Protocolo 30 (CAP-87). Además del cambio de firma, agrega dos protecciones prácticas:

- **Tiempo de espera:** todo retiro o cambio de reglas queda en cola durante un tiempo configurable (de 1 minuto a 30 días) antes de poder ejecutarse.
- **Guardián:** una dirección de confianza puede vetar acciones en espera. Nunca puede mover fondos.

> Estado: prototipo en **testnet**, sin auditoría. No usar con fondos reales.

## Por qué

Una dirección `G…` de Stellar es su clave pública Ed25519, visible en la red desde el primer día. Una computadora cuántica suficientemente grande podría derivar la clave privada con el algoritmo de Shor. Hoy no existe, pero el dinero que se guarda por años es el que más tiempo queda expuesto. Bóveda permite proteger ese ahorro hoy, con lo que la red ya ofrece.

## Cómo funciona

```
 Navegador                                   Stellar (Soroban)
 ─────────                                   ─────────────────
 Semilla de 32 bytes ──► clave ML-DSA-65
                         │
 "Retirar 10 XLM" ──► firma ML-DSA sobre ──► Vault.queue(Withdraw)
                      el payload de auth       └─ __check_auth: solo queue/cancel,
                                                  verifica ml_dsa_65_verify
                                                  ─► acción en cola (unlock_at)
 (espera)                                    Guardián puede Vault.veto(id)
 "Ejecutar" ────────────────────────────────► Vault.execute(id)
                                                └─ transfiere el token
```

Reglas clave del contrato (`contracts/vault/src/lib.rs`):

1. `__check_auth` rechaza cualquier contexto que no sea `queue` o `cancel` sobre la propia bóveda, **antes** de verificar la firma. La clave ML-DSA nunca puede autorizar una transferencia directa del token ni saltarse la espera.
2. Toda `Action` (`Withdraw`, `RotateKey`, `SetGuardian`, `SetDelay`) espera `delay` segundos.
3. `execute` no necesita firma: la acción ya fue autorizada al encolarla.
4. El guardián solo puede llamar `veto`. Si alguien roba su clave, lo peor es una demora, no un robo.
5. Las firmas usan el contexto FIPS 204 `boveda-vault/v1`, así que firmas hechas para otras apps no sirven aquí.

## Estructura

```
contracts/vault/     Contrato Soroban (Rust, soroban-sdk 30)
  src/lib.rs         Bóveda, __check_auth con ML-DSA-65
  src/test.rs        21 tests (firmas reales con el crate ml-dsa)
web/                 App web (Vite + TypeScript)
  src/lib/boveda.ts  Cliente: deploy, firma ML-DSA de auth entries, lecturas
  src/main.ts        UI: escáner, creación de bóveda, panel
  scripts/e2e.ts     Prueba end-to-end contra testnet
  scripts/costs.ts   Simula el costo de crear una bóveda
docs/                Seguridad, operación y costos
```

## Uso

Requisitos: Rust con target `wasm32v1-none`, Stellar CLI 30+, Node 20+.

```sh
# Contrato
cargo test
stellar contract build

# App web
cd web
npm install
npm run dev        # http://localhost:5173
npm run e2e        # flujo completo en testnet (unos 2 min)
```

## Costos medidos en testnet

| Operación | Comisión |
|---|---|
| Crear bóveda | 2.28 XLM |
| Depositar | 0.057 XLM |
| Pedir retiro (firma ML-DSA) | 0.028 XLM |
| Cancelar (firma ML-DSA) | 0.0017 XLM |
| Ejecutar | 0.0010 XLM |
| Veto del guardián | 0.0006 XLM |

Detalle en [docs/costs.md](docs/costs.md).

## Límites

- La comisión de cada transacción la firma una cuenta Ed25519 (en la app, una cuenta de prueba creada en el navegador). Esa cuenta no puede tocar los fondos de la bóveda.
- Si se pierde la semilla, la bóveda no se puede recuperar.
- Por ahora la app maneja XLM. El contrato acepta cualquier token SEP-41.

Ver [docs/security.md](docs/security.md) y [docs/operations.md](docs/operations.md).
