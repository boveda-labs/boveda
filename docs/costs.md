# Costos

Medidos con `npm run e2e` en testnet el 2026-12-18, con una espera de 1 minuto. Es la comisión total cobrada, incluida la renta.

| Operación | v2 (XLM) | v1 (XLM) |
|---|---|---|
| Crear bóveda | 0.4595 | 2.2828 |
| Depositar 100 XLM (primer depósito) | 0.0602 | 0.0567 |
| Pedir retiro (ML-DSA) | 0.0485 | 0.0276 |
| Cancelar (ML-DSA) | 0.0021 | 0.0017 |
| Recuperar (ML-DSA) | 0.0021 | no existía |
| Ejecutar retiro | 0.0010 | 0.0010 |
| Veto del guardián | 0.0005 | 0.0006 |

## Qué cambió en la v2

- **Hash en lugar de clave.** Una clave pública ML-DSA-65 mide 1952 bytes y la renta se paga por tamaño. La bóveda guarda dos hashes de 32 bytes y recibe la clave completa con cada firma. Crear cuesta unas 5 veces menos, y cada operación firmada transporta 1952 bytes más.
- **TTL de la cola.** El TTL mínimo de testnet es de 120 960 ledgers (unos 7 días), menor que la espera máxima de 30 días. Cada acción extiende su entrada para cubrir la espera más 14 días. Por eso pedir un retiro cuesta más, y con esperas más largas la renta sube.

## Tamaños

| | Ed25519 | ML-DSA-65 |
|---|---|---|
| Clave pública | 32 bytes | 1952 bytes |
| Firma | 64 bytes | 3309 bytes |

Para simular la creación sin crear nada: `npx tsx scripts/costs.ts` desde `web/`.
