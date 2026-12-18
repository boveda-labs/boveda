# Costos

Medidos con `npm run e2e` en testnet el 2026-12-17 (comisión total cobrada, incluida la renta).

| Operación | Comisión (XLM) | Qué pesa |
|---|---|---|
| Crear bóveda | 2.2828 | Renta de la instancia: ~2.2 KB, casi todo la clave pública ML-DSA-65 (1952 bytes) |
| Depositar 100 XLM | 0.0567 | Crea la entrada de saldo de la bóveda en el contrato de XLM |
| Pedir retiro (firma ML-DSA) | 0.0276 | Firma de 3309 bytes en la transacción, verificación ML-DSA y una entrada persistente nueva |
| Cambiar tiempo de espera (en cola) | 0.0222 | Igual que un retiro, con una acción más pequeña |
| Cancelar (firma ML-DSA) | 0.0017 | Firma y verificación, borra la entrada |
| Ejecutar retiro | 0.0010 | Transferencia del token, sin firma ML-DSA |
| Veto del guardián | 0.0006 | Autorización del propio emisor, sin firma ML-DSA |

## Comparación rápida

- Firma Ed25519: 64 bytes. Firma ML-DSA-65: 3309 bytes (unas 52 veces más).
- Clave pública Ed25519: 32 bytes. ML-DSA-65: 1952 bytes (61 veces más).
- Aun así, una operación firmada con ML-DSA cuesta centésimas de XLM. El costo fijo es crear la bóveda.

## Para reducir

- Usar ML-DSA-44 (clave de 1312 bytes, firma de 2420) baja la renta de creación en un tercio, con categoría de seguridad NIST 2 en lugar de 3.
- Guardar solo el hash de la clave pública y enviarla completa con cada firma. Baja la renta de creación pero sube el costo de cada operación.

Para ver la simulación de creación sin enviar nada: `npx tsx scripts/costs.ts` desde `web/`.
