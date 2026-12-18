# Operación

## Wasm en testnet

| Campo | Valor |
|---|---|
| Hash del Wasm | `6a08a7518d0d6251d79b81ec2bff57bb67f62d054e755d7b2b1fc2fbf6c439ec` |
| Subido con | identidad local `boveda-deployer` de Stellar CLI |
| Configurado en | `web/src/lib/config.ts` (`VAULT_WASM_HASH`) |

Cada bóveda es una instancia propia de ese Wasm, creada desde la app con `createCustomContract`.

## Publicar una versión nueva del contrato

```sh
cargo test
stellar contract build
stellar contract upload \
  --wasm target/wasm32v1-none/release/boveda_vault.wasm \
  --source-account boveda-deployer --network testnet
```

Copiar el hash que imprime en `VAULT_WASM_HASH` y correr `npm run e2e` desde `web/`. Las bóvedas ya creadas siguen con el Wasm anterior: el contrato no tiene función de actualización a propósito (nadie puede cambiar las reglas de una bóveda existente).

## TTL del código

El contrato solo extiende el TTL de su propia instancia (`extend_ttl_for_contract_instance`), no el del código Wasm compartido. Así ningún usuario paga la renta del código de todos. La primera versión sí lo hacía y el primer deploy costó 101 XLM.

El operador mantiene vivo el código:

```sh
stellar contract extend \
  --wasm-hash 6a08a7518d0d6251d79b81ec2bff57bb67f62d054e755d7b2b1fc2fbf6c439ec \
  --ledgers-to-extend 2073600 --durability persistent \
  --source-account boveda-deployer --network testnet
```

Si el código llegara a archivarse, la simulación de la siguiente transacción lo restaura automáticamente.
