# Modelo de seguridad

## Qué protege

| Amenaza | Protección |
|---|---|
| Computadora cuántica deriva una clave Ed25519 | La bóveda solo se abre con ML-DSA-65 (FIPS 204). Su dirección `C…` no expone ninguna clave Ed25519. |
| Robo de la semilla ML-DSA | El ladrón solo puede encolar retiros. El dueño (con la misma semilla) o el guardián pueden cancelarlos durante la espera. |
| Robo de la clave del guardián | El guardián solo puede vetar. Lo peor es que bloquee acciones, nunca que mueva fondos. El dueño puede cambiar de guardián (con espera). |
| Robo de la cuenta que paga comisiones | No tiene ningún permiso sobre la bóveda. |
| Reutilizar una firma de otra app | Las firmas usan el contexto FIPS 204 `boveda-vault/v1`. El payload firmado incluye red, nonce, ledger de expiración y el árbol completo de la invocación. |
| Saltarse la espera con la clave del dueño | `__check_auth` solo acepta contextos `queue` y `cancel` sobre la propia bóveda. Una autorización para `transfer` del token, otro contrato o un deploy se rechaza antes de verificar la firma. |

## Qué no protege (todavía)

- **Semilla robada sin reacción a tiempo.** Si alguien roba la semilla, cada retiro que encole tiene que ser cancelado (por el dueño o el guardián) antes de que termine la espera. El ladrón también puede cancelar la rotación de clave que intente el dueño. El resultado es un empate: los fondos no salen mientras alguien cancele a tiempo, pero tampoco se pueden rescatar. Hace falta una salida de emergencia (por ejemplo, que el guardián pueda congelar la bóveda y forzar la rotación con una espera larga).
- **Dueño distraído.** El guardián y el dueño tienen que revisar la cola durante la espera. Faltan notificaciones (correo, Telegram, push).
- **Pérdida de la semilla.** No hay recuperación social.
- **Comisiones con Ed25519.** El sobre de la transacción lo firma una cuenta clásica. En la Etapa 2 del plan de Stellar (Q1 2027) las cuentas `G…` podrán tener firmantes postcuánticos.
- **Navegador comprometido.** La semilla se genera y usa en el navegador (en `sessionStorage` mientras la pestaña está abierta).
- **Sin auditoría.** Ni el contrato ni el cliente están auditados.

## Antes de mainnet

1. Auditoría del contrato.
2. Salida de emergencia para semilla robada (ver arriba).
3. Notificaciones de acciones en cola.
4. Firma de comisiones desde la wallet del usuario (Freighter u otra) en lugar de una cuenta de prueba.
5. Respaldo de la semilla con verificación.
6. Soporte de USDC y otros tokens en la UI.
