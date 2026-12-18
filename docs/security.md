# Modelo de seguridad

## Claves y permisos

La bóveda guarda el SHA-256 de dos claves públicas ML-DSA-65. `__check_auth` identifica cuál firmó y solo le permite sus propias funciones:

| Clave | Funciones permitidas |
|---|---|
| Diaria | `queue`, `cancel` |
| Recuperación | `recover` |

Cualquier otro contexto (un `transfer` del token, otro contrato, un deploy) se rechaza antes de verificar la firma. Las firmas usan el contexto FIPS 204 `boveda-vault/v1`, y el payload incluye la red, un nonce, el ledger de expiración y el árbol completo de la invocación.

## Qué pasa si...

| Situación | Resultado |
|---|---|
| Una computadora cuántica rompe Ed25519 | Las claves de la bóveda son ML-DSA. Las cuentas Ed25519 que la rodean (guardián y quien paga comisiones) no pueden mover sus fondos. |
| Roban la clave diaria | El ladrón solo puede encolar y cancelar. `recover` pone una clave nueva y vacía la cola al instante. |
| Se pierde la clave diaria | `recover` pone una clave nueva. |
| Comprometen al guardián | Puede vetar retiros, pero no su propio reemplazo. El dueño encola `SetGuardian`, espera y lo saca. |
| Roban la clave diaria y comprometen al guardián | `recover` saca al ladrón. Después se reemplaza al guardián. |
| Comprometen la cuenta que paga comisiones | No tiene permisos sobre la bóveda. En la app de prueba esa cuenta suele ser también el guardián: ver la fila anterior. |

## Límites conocidos

- **Robo de la clave de recuperación.** El ladrón puede poner su propia clave diaria y pedir retiros. El dueño lo revierte con la misma clave y el guardián puede vetar, pero el ladrón puede repetirlo y vaciar la cola del dueño cada vez. Los fondos no salen mientras alguien reaccione dentro de la espera, pero pueden quedar bloqueados. La clave de recuperación no se puede cambiar todavía.
- **Pérdida de las dos claves.** Nadie puede recuperar la bóveda.
- **Dueño distraído.** Toda la protección depende de que alguien revise la cola durante la espera. Faltan notificaciones.
- **Navegador comprometido.** Las claves se generan en el navegador. La diaria queda en `sessionStorage` mientras la pestaña está abierta.
- **Respaldo propio.** Las 24 palabras codifican directamente la semilla de 32 bytes, con el checksum de BIP-39. No es la derivación de una wallet BIP-39.
- **Sin auditoría.** Ni el contrato ni el cliente están auditados.

## Antes de mainnet

1. Auditoría externa.
2. Rotación de la clave de recuperación.
3. Notificaciones de acciones en cola.
4. Comisiones pagadas desde la wallet del usuario.

## Historial

- **v2 (2026-12-18):** clave de recuperación; el guardián ya no puede vetar su reemplazo. En la v1 un guardián comprometido podía congelar los fondos para siempre, y una clave diaria robada terminaba en empate. Las bóvedas v1 no son compatibles con la app actual.
- **v1 (2026-12-17):** primera versión.
