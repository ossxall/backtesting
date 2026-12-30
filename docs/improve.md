# Aislamiento de backtests en producción con Docker y gVisor

## Objetivo

Habilitar la ejecución del código TypeScript de estrategias e indicadores
publicados sin evaluarlo dentro del proceso HTTP del engine. El despliegue
objetivo inicial es un único VPS Linux con Docker Engine y gVisor (`runsc`).

## Estado actual

- `bin/strategy-lab/engine/server.ts` valida solicitudes, resuelve y verifica
  hashes de contratos publicados, guarda inputs privados y responde `202` solo
  cuando el runner está listo. La ruta falla cerrada si faltan auth, Docker,
  `runsc`, la imagen fijada por digest o JetStream.
- `bin/strategy-lab/runner/index.ts` consume IDs de JetStream, reclama jobs por
  el listener interno de loopback y crea contenedores efímeros. El engine no
  recibe acceso a Docker; el worker calcula estrategia e indicadores juntos.
- `infra/gvisor` instala `runsc`, reinicia Docker y verifica el runtime. Las
  unidades `systemd` y el procedimiento del VPS están en `infra/systemd/` y
  [`infra/strategy-backtests.md`](../infra/strategy-backtests.md).
- El engine y el runner se ejecutan en el host; no son servicios de
  `docker-compose.infra.yaml`. La UI maneja `202` y consulta el estado.
- El gate inicial usa un bearer compartido y limita globalmente la cola. Antes
  de habilitar tenants múltiples, integrar identidad/cuotas por usuario en el
  gateway y evaluar un runner en host separado.
- NATS ya tiene JetStream habilitado en `nats-server.conf`. Los puertos de
  cliente y monitor se publican en loopback (`127.0.0.1`) desde
  `docker-compose.infra.yaml`.

## Diseño recomendado

Separar las responsabilidades en tres componentes:

1. **Engine API:** autentica y valida la solicitud, resuelve los contratos,
   registra el job y expone su estado. No tiene permisos para controlar Docker
   y nunca evalúa código no confiable.
2. **Sandbox runner:** proceso pequeño del host, gestionado por `systemd`.
   Consume jobs de JetStream, prepara el input del worker y solicita a Docker
   un contenedor efímero con una política fija. Es el único componente de la
   aplicación que accede al daemon Docker.
3. **Worker:** imagen inmutable que calcula un backtest completo —estrategia e
   indicadores juntos— dentro de un contenedor ejecutado por `runsc`. Devuelve
   un resultado limitado; no tiene acceso a la base de datos ni a servicios
   internos.

El API debe responder `202 Accepted` con un `jobId`. La UI consulta el estado y
el resultado mediante endpoints de lectura. JetStream transporta solo el
`jobId`; el contenido del job y los resultados grandes no se publican en la
cola.

Como el despliegue inicial es un único VPS, el runner obtiene el input y entrega
el resultado mediante endpoints internos del engine ligados a loopback y
autenticados. Esos endpoints no se publican en Nginx. El código y los contratos
se guardan temporalmente en el almacenamiento privado de jobs; JetStream solo
notifica que hay trabajo disponible.

### Flujo

```text
 Navegador
     │ POST backtest
     ▼
 ┌───────────┐       ┌───────────────────────────────────────────── VPS ───┐
 │ Nginx     │──────▶│ Engine API                                         │
 └───────────┘       │   ├─ autentica y valida la solicitud               │
                     │   ├─ valida dataset, timeframes y límites           │
                     │   ├─ resuelve UUIDs y verifica hash/schema ─────────┼──▶
                     │   │                               Indicators Service│
                     │   ├─ registra job: queued                          │
                     │   └─ publica solo jobId                            │
                     │                │                                    │
                     │                ▼                                    │
                     │       ┌─────────────────┐                           │
                     │       │ NATS JetStream  │                           │
                     │       └────────┬────────┘                           │
                     │                │ jobId                              │
                     │                ▼                                    │
                     │       ┌─────────────────┐     acceso Docker          │
                     │       │ Runner (host)   │────────────────────┐       │
                     │       │ systemd         │                    ▼       │
                     │       └─────────────────┘             Docker Engine  │
                     │                                             │        │
                     │                          docker run --runtime=runsc  │
                     │                                             ▼        │
                     │       ┌────────────────────────────────────────┐    │
                     │       │ Worker efímero                         │    │
                     │       │ estrategia + contratos de indicadores │    │
                     │       │ sin red, secretos, DB ni socket Docker │    │
                     │       └────────────────────┬───────────────────┘    │
                     │                            │ artefacto limitado     │
                     │                            ▼                        │
                     │       Runner entrega resultado al Engine API       │
                     │                            │                        │
                     │                            ├─ valida salida         │
                     │                            ├─ persiste backtest     │
                     │                            └─ marca completed/failed│
                     └─────────────────────────────────────────────────────┘
     │
     ├─ recibe 202 + jobId
     └─ consulta estado/resultado
 ```

### Despliegue en un VPS

- Instalar Docker Engine y `runsc` en el host. Verificar en el arranque que
  Docker anuncia el runtime `runsc`; si no está disponible, el runner no debe
  ejecutar código ni sustituirlo por ejecución local.
- Ejecutar el engine y el runner como servicios `systemd`. El engine no debe
  pertenecer al grupo `docker` ni recibir `/var/run/docker.sock`.
- El runner necesita acceso al daemon Docker; ese permiso es equivalente a
  privilegios muy amplios sobre el host. Mantener el runner mínimo, no exponer
  Docker por TCP y limitar su interfaz a jobs con un formato fijo.
- El runner host puede conectar a NATS por `127.0.0.1:4222`. Mantener NATS,
  PostgreSQL, Redis y el monitor de NATS fuera de las interfaces públicas.
  Configurar un consumidor durable de JetStream, reintentos acotados y
  tratamiento de jobs fallidos.
- Añadir endpoints internos del engine para que el runner reclame un job,
  descargue su input y entregue el artefacto. Ligarlos a loopback, autenticarlos
  entre procesos y excluirlos explícitamente de las rutas públicas del gateway.
- Mantener una imagen worker fijada por digest y descargarla durante el
  despliegue, no al procesar cada job.
- Crear un directorio de trabajo por job con permisos restrictivos y una
  política de retención/limpieza. El runner resuelve el ID de dataset contra
  el catálogo; nunca acepta una ruta del cliente.
- No hace falta un servicio worker permanente en Compose: el runner crea y
  elimina un contenedor Docker por backtest. No montar el socket de Docker en
  el API ni en el worker.

JetStream ya está habilitado y `nats-server.conf` establece un máximo de
payload de 64 MiB. La cola debe llevar solamente IDs de job; no aumentar ese
límite para transferir contratos o resultados. Si en el futuro el runner se
mueve a otro host, se necesitará un canal privado de transferencia de inputs y
artefactos.

### Política del contenedor

Cada backtest usa un contenedor nuevo. El runner fija la imagen, el entrypoint,
las rutas montadas y los límites; no permite que el cliente los controle.

Requisitos mínimos:

- `--runtime=runsc`, `--network=none` y usuario no root.
- Root filesystem de solo lectura, `--cap-drop=ALL` y
  `--security-opt=no-new-privileges`.
- Límites de memoria, CPU, procesos, tiempo de pared, tamaño de salida y
  concurrencia global.
- Montar solo el dataset seleccionado como lectura y el input del job como
  lectura. Dar al worker un espacio temporal y un directorio de salida
  exclusivos del job.
- No pasar variables de entorno con secretos, credenciales, sockets,
  dispositivos ni otros montajes del host.
- Aplicar timeout desde el runner; al vencer, terminar y eliminar el
  contenedor, registrar el fallo y limpiar el espacio temporal.

Los valores concretos de recursos deben configurarse según la memoria, CPU y
datasets del VPS. gVisor es una capa de aislamiento adicional, no equivale a
una VM dedicada ni elimina el riesgo del runner que controla Docker. Si se
requiere una frontera más fuerte o se ejecuta código de múltiples tenants no
confiables, mover el runner a un VPS separado.

## Cambios necesarios

### 1. Instalación y configuración del host

- Ajustar `infra/gvisor` para verificar la instalación y disponibilidad del
  runtime, y documentar el reinicio requerido de Docker.
- Añadir documentación de despliegue y unidades `systemd` para el engine y el
  runner.
- Mantener el daemon Docker sin API TCP pública. No añadir el socket Docker a
  los contenedores de API, NATS o worker.

### 2. Imagen y contrato del worker

- Añadir una imagen versionada, por ejemplo
  `bin/strategy-lab/engine/Dockerfile.worker`, con runtime, engine y
  dependencias mínimas.
- Añadir un entrypoint de worker que reciba un job validado, ejecute cálculo y
  emita un artefacto de resultado bajo un límite de tamaño.
- Refactorizar `bin/strategy-lab/engine/src/indicators.ts` y
  `bin/strategy-lab/engine/src/strategy.ts` para poder entregar al cálculo
  implementaciones inyectadas por el job. El código remoto solo se importa
  dentro del worker; no se habilita fallback a contratos locales.
- Mantener el cálculo determinista y actualizar la identidad del backtest para
  incluir hash de estrategia e ID/hash/schema de cada indicador.

### 3. Runner de host

- Añadir un runner pequeño, por ejemplo bajo
  `bin/strategy-lab/runner/`, que consuma JetStream y gestione el ciclo de vida
  de los contenedores.
- Usar invocación de proceso con argumentos separados, no shell con strings
  provenientes del job.
- Aplicar una política Docker fija, verificar que el contenedor use `runsc`,
  recoger solo el artefacto esperado y limpiar al terminar.
- Hacer las operaciones idempotentes para tolerar redelivery de JetStream,
  reinicios del VPS y jobs que hayan quedado en estado `running`.

### 4. API y estado de jobs

- En `bin/strategy-lab/engine/server.ts`, reemplazar el `503` por creación de
  job asíncrona cuando la ejecución aislada esté lista. Mantener el `503` hasta
  que runner, runtime y worker pasen sus verificaciones de disponibilidad.
- Añadir almacenamiento persistente del estado del job y endpoints para
  consultar estado y resultado. La base de datos del engine es la fuente de
  verdad; NATS solo despierta al runner.
- Añadir autenticación, cuotas, límite de concurrencia y límites de tamaño
  agregado para los contratos resueltos, además de los límites actuales de la
  solicitud y de cada contrato.
- Guardar temporalmente el input del job con permisos restrictivos y retención
  corta. Persistir hashes y metadatos de reproducibilidad; no convertir el
  runner en un catálogo local de indicadores.
- Validar independientemente el artefacto antes de persistir: esquema, IDs,
  series alineadas, valores serializables y límite de tamaño. El worker no
  accede a la base de datos.

### 5. UI y gateway

- Actualizar `strategy-lab/ui` para manejar `202`, conservar el `jobId`,
  consultar estado y presentar errores/resultados.
- Revisar los timeouts de `bin/gateway/nginx/api-locations.conf`; el endpoint
  de creación debe responder rápido y el tiempo del backtest lo controla el
  runner, no la conexión HTTP abierta.
- Asegurar que rutas públicas de creación/consulta están autenticadas y que
  las rutas internas usadas por el runner no quedan expuestas en Nginx.

### 6. Persistencia y limpieza

- Añadir almacenamiento temporal por job y una política de expiración para
  inputs, logs y resultados intermedios.
- Persistir el resultado final usando la ruta de persistencia del engine; no
  montar el archivo de base de datos en el worker.
- Registrar métricas y eventos de creación, ejecución, timeout, OOM, reintento,
  fallo y limpieza. No registrar fuentes completas ni secretos en logs.

## Orden de implementación

1. Preparar el VPS, instalar `runsc` y probar un contenedor mínimo; aún dejar
   bloqueada la ejecución de contratos en el API.
2. Definir formato/versionado del job y del artefacto, límites globales y
   política del contenedor.
3. Construir la imagen worker y ejecutar una prueba manual de un job
   representativo con `--runtime=runsc`.
4. Implementar runner, consumidor durable, control de concurrencia, timeout,
   limpieza y recuperación tras reinicio.
5. Implementar almacenamiento/API de jobs, validación de resultados y
   persistencia.
6. Conectar la UI al flujo `202`/polling y habilitarlo solo después de pasar
   las pruebas de integración en el VPS objetivo.

## Pruebas y criterios de aceptación

- El VPS confirma que `runsc` está registrado y cada worker se ejecuta con ese
  runtime. Si falta, la API falla cerrado.
- El worker no puede acceder a red, secretos, base de datos, socket Docker ni
  archivos del host distintos del dataset autorizado.
- Un loop infinito, exceso de memoria, exceso de procesos, salida demasiado
  grande o resultado inválido terminan de forma controlada y liberan recursos.
- Un reinicio o redelivery no crea resultados duplicados ni deja contenedores
  y directorios de job abandonados.
- Contratos con distintos hashes producen identidades distintas; un contrato
  inválido, hash incorrecto o schema no soportado nunca se ejecuta.
- La concurrencia está acotada para que el VPS conserve recursos para el API y
  el sistema. Medir tiempos y consumo con los datasets reales antes del
  despliegue.
- No se habilita ejecución local como fallback ante fallos de Docker/gVisor.

## Guardado y autoguardado de estrategias

### Objetivo

Permitir que Strategy Lab persista las estrategias del usuario y las recupere
después de cerrar o recargar la UI. Una estrategia nueva puede mostrar sus
bloques predeterminados sin guardarse inmediatamente; al primer cambio real, la
UI solicita un nombre y comienza el guardado automático.

El alcance inicial es **single-user local**, coherente con el despliegue actual
sin autenticación. No exponer el servicio fuera de ese entorno hasta añadir
autenticación y autorización por usuario.

### Persistencia y servicio

- Crear un servicio Rust con Axum y SQLx en `bin/strategy-lab/strategies/`,
  siguiendo el patrón del servicio `bin/indicator-lab/user/`.
- Usar el PostgreSQL ya levantado por `docker-compose.infra.yaml`, en la base
  existente `backtest`. Crear el esquema independiente `strategy_lab` y un rol
  de aplicación con permisos limitados. No crear otra base de datos ni es
  necesario modificar `docker-compose.infra.yaml`.
- Añadir migraciones para una tabla de estrategias con UUID, nombre, documento
  JSON versionado, revisión y marcas de tiempo. El documento debe incluir los
  nodos, conexiones y capital inicial; no guardar estado transitorio de la UI,
  como la selección o el zoom del canvas.
- Exponer endpoints JSON para health, crear, listar, obtener, actualizar y
  borrar estrategias bajo `/api/strategy-lab/strategies`.
- Validar y normalizar los nombres y limitar el tamaño y la estructura de los
  documentos. Las actualizaciones deben aceptar `expectedRevision` y devolver
  `409 Conflict` si la revisión ya cambió.
- Añadir `Cargo.toml`, `src/`, `migrations/`, `local.sh`, `.env.example` y
  `README.md` en el nuevo servicio, incluyendo bootstrap de esquema/rol,
  configuración y arranque local.

### Gateway y despliegue

- Ejecutar el servicio en loopback, por ejemplo en `127.0.0.1:3004`.
- Añadir el upstream y el enrutamiento de `/api/strategy-lab/strategies/*` en
  `bin/gateway/nginx/gateway.conf`,
  `bin/gateway/nginx/gateway-production.conf` y
  `bin/gateway/nginx/api-locations.conf`.
- Actualizar `bin/gateway/README.md` con la ruta y el puerto.
- Si se incluye en el despliegue de producción del VPS, añadir una unidad
  `systemd` para el servicio.

### Integración de Strategy Lab

- Añadir `bin/strategy-lab/ui/src/services/strategies.ts` para consumir la API.
- Actualizar `stores/strategy.ts` y `App.vue` para conservar el ID y la revisión
  de la estrategia persistida, solicitar un nombre al primer cambio real y
  realizar actualizaciones con debounce.
- No tratar la carga de bloques predeterminados, la selección, el zoom o el
  desplazamiento del canvas como cambios que deban crear una estrategia. Si el
  layout del canvas se decide persistir, mover bloques sí debe marcarla como
  modificada.
- Serializar las escrituras y aplicar `expectedRevision` para evitar que una
  respuesta tardía o una pestaña concurrente sobrescriba silenciosamente cambios.
- Reemplazar el estado fijo “All changes saved” por estados reales de guardado,
  error y reintento.
- Añadir una forma de listar y volver a abrir las estrategias guardadas; guardar
  sin poder recuperar después las estrategias no completa el flujo de usuario.

### Pruebas y orden de implementación

1. Implementar el servicio, bootstrap, esquema `strategy_lab`, migraciones y
   pruebas de health y CRUD.
2. Cubrir validación de nombres/documentos, límites de tamaño, estrategia
   inexistente y conflictos de revisión.
3. Añadir la ruta de Nginx y documentar el arranque del servicio contra el
   PostgreSQL existente.
4. Integrar creación al primer cambio, autoguardado, estados de UI y reapertura
   de estrategias.
5. Probar que la inicialización de defaults no provoca guardado, que una edición
   sí solicita el nombre, que los errores no se presentan como guardado exitoso
   y que la estrategia se recupera tras recargar la UI.
