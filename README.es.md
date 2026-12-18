# Bóveda

**Ahorro en Stellar protegido con criptografía postcuántica.** [Pruébala en testnet](https://boveda-labs.github.io/boveda/) · [Read in English](README.md)

Bóveda es una cuenta de contrato que solo mueve dinero con firmas **ML-DSA-65** (NIST FIPS 204), verificadas de forma nativa por Stellar desde el Protocolo 30 ([CAP-87](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0087.md)). Todo retiro espera primero en una cola pública, así que una clave robada no es una bóveda perdida.

> **Estado:** prototipo en testnet, sin auditoría. No usar con fondos reales.

![Panel de la bóveda con un retiro en espera](docs/images/dashboard.png)

## Por qué

Una dirección `G...` de Stellar *es* una clave pública Ed25519, visible desde el día en que se crea la cuenta. Una computadora cuántica lo bastante grande podría derivar de ahí la clave privada. Hoy no existe, pero el ahorro que se guarda por años es el que más tiempo queda expuesto.

Stellar planea firmantes postcuánticos para cuentas `G...` en 2027. Bóveda funciona hoy, y sus reglas (espera, veto y recuperación) sirven con cualquier esquema de firma.

## Quién puede hacer qué

| Rol | Firma con | Puede | No puede |
|---|---|---|---|
| **Clave diaria** | ML-DSA-65 | Encolar y cancelar acciones | Saltarse la espera |
| **Clave de recuperación** (fuera de línea) | ML-DSA-65 | Reemplazar la clave diaria y vaciar la cola, al instante | Pedir retiros ni mover fondos |
| **Guardián** (opcional) | Cualquier dirección de Stellar | Vetar acciones en espera | Mover fondos ni vetar su propio reemplazo |
| **Cualquiera** | Cualquier cuenta | Ejecutar una acción después de su espera | Modificarla |

Qué pasa cuando algo sale mal:

- **Roban la clave diaria:** el ladrón solo puede encolar. Cancela o veta, y usa la clave de recuperación para dejarlo fuera.
- **Pierdes la clave diaria:** la clave de recuperación pone una nueva.
- **Comprometen al guardián** (normalmente firma con Ed25519, así que hay que asumir que es posible): puede bloquear retiros hasta que lo reemplaces, y ese cambio no lo puede vetar.

Los límites del diseño, incluido el robo de la clave de recuperación, están en [docs/security.md](docs/security.md).

## Uso

Requiere Rust con el target `wasm32v1-none`, Stellar CLI 30+ y Node 22+.

```sh
cargo test                # tests del contrato, con firmas ML-DSA reales
stellar contract build

cd web
npm install
npm run dev               # http://localhost:5173
npm run e2e               # flujo completo en testnet, unos 2 minutos
```

La app crea y fondea una cuenta de testnet desechable para las comisiones, así que no hace falta wallet.

Más detalle en [costos](docs/costs.md) y [operación](docs/operations.md).
