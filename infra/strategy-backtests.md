# Despliegue de backtests aislados (VPS Linux)

El API no evalúa fuentes recibidas por HTTP. Los backtests que incluyen código
se aceptan solo cuando hay un token de API, un runner listo y una imagen fijada
por digest; en cualquier otro caso la ruta responde `503`. No hay fallback a
ejecución local. Las solicitudes sin estrategia ni indicadores siguen usando
el flujo síncrono existente.

Instala dependencias del engine y runner en el checkout del VPS:

```sh
(cd bin/strategy-lab/engine && bun install --frozen-lockfile)
(cd bin/strategy-lab/runner && bun install --frozen-lockfile)
```

## Preparación

1. Instala Docker Engine y gVisor con `sudo bash infra/gvisor`. El script reinicia
   Docker y termina con error si `docker info` no anuncia `runsc`.
2. Prueba manualmente el runtime:

   ```sh
   docker run --rm --runtime=runsc --network=none alpine:3.21 uname -a
   ```

3. Construye y publica la imagen desde la raíz del repo. El árbol
   `bin/shared/open-charts` debe estar disponible en el checkout porque el
   engine lo usa para los contratos de indicadores:

   ```sh
   docker buildx build --platform linux/amd64 --push \
     --tag registry.example/backtest-worker:2026-01 \
     --file bin/strategy-lab/engine/Dockerfile.worker .
   docker buildx imagetools inspect registry.example/backtest-worker:2026-01
   ```

   Configura `BACKTEST_WORKER_IMAGE` con el nombre y digest `@sha256:…` del
   manifiesto publicado, nunca con una etiqueta mutable. Descarga esa referencia
   antes de iniciar el runner.
4. Crea usuarios de sistema `backtest-engine` y `backtest-runner`; concede al
   segundo acceso al grupo `docker`. Ese permiso equivale a privilegios muy
   amplios sobre el host. No concedas acceso al socket Docker al engine ni
   expongas una API TCP de Docker. La API y el runner no se deben ejecutar como
   root.
5. Crea `/var/lib/backtesting/engine` y
   `/var/tmp/strategy-backtest-jobs` con propietario y permisos restrictivos.
   El directorio de datasets debe ser legible por el runner, pero no escribible
   por este.

## Configuración

Instala las unidades `infra/systemd/strategy-engine.service` y
`infra/systemd/strategy-runner.service` en `/etc/systemd/system/`. Configura
`/etc/backtesting/engine.env`:

```sh
BACKTEST_DATABASE_FILE=/var/lib/backtesting/engine/backtests.sqlite
BACKTEST_JOBS_DIR=/var/lib/backtesting/engine/jobs
BACKTEST_API_TOKEN=<secreto aleatorio de al menos 32 caracteres>
BACKTEST_INTERNAL_PORT=8788
BACKTEST_RUNNER_HEALTH_URL=http://127.0.0.1:8789/health
INDICATORS_SERVICE_URL=http://127.0.0.1:3003
NATS_URL=nats://127.0.0.1:4222
```

Y `/etc/backtesting/runner.env`:

```sh
BACKTEST_INTERNAL_URL=http://127.0.0.1:8788
BACKTEST_RUNNER_HEALTH_PORT=8789
BACKTEST_WORKER_IMAGE=registry.example/backtest-worker@sha256:<digest>
BACKTEST_DATASET_DIR=/opt/backtesting/bin/strategy-lab/engine/dataset
BACKTEST_RUNNER_WORK_DIR=/var/tmp/strategy-backtest-jobs
NATS_URL=nats://127.0.0.1:4222
```

El token de API es un bearer compartido para este despliegue inicial; introdúcelo
cuando la UI lo solicite. No lo incluyas en el bundle del navegador ni en el
repositorio. Para varios usuarios o tenants, conecta este gate con el sistema de
identidad/autorización del gateway antes de habilitar el endpoint. La cola limita
los trabajos pendientes/en ejecución a 16 y el consumidor mantiene una ejecución
global a la vez.

Genera el token de API con un generador criptográfico (por ejemplo,
`openssl rand -hex 32`) y deja ambos archivos `*.env` propiedad de root con modo
`0600`.

Activa ambos procesos después de verificar variables y permisos:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now strategy-runner.service strategy-engine.service
sudo systemctl status strategy-runner.service strategy-engine.service
curl --fail http://127.0.0.1:8789/health
```

El runner crea el stream durable de JetStream si falta. NATS mantiene solamente
el UUID del job; el input permanece en el directorio privado del engine. Los
endpoints internos escuchan sin autenticación en loopback en `8788`; por eso
Nginx debe denegar `/api/strategy-lab/engine/internal/` y no se debe cambiar el
listener interno para que escuche en una interfaz pública. La creación y las
consultas públicas siguen requiriendo el bearer de API.
El consumidor no descarta mensajes por límite de entregas: los fallos transitorios
se reintentan y los errores permanentes se registran como jobs fallidos.

Los servicios escriben eventos JSON estructurados en el journal de systemd.
Consulta el ciclo de los jobs y los motivos técnicos con:

```sh
sudo journalctl -u strategy-engine.service -u strategy-runner.service -f
```

El runner registra la fase del worker, su duración y la clase de error permitida;
el engine registra cola, recepción/validación del artefacto, persistencia y
reintentos. La salida libre y los mensajes/stack traces de estrategias e
indicadores no se copian al journal.

## Límites y operación

El runner aplica `runsc`, red deshabilitada, usuario no root, filesystem de solo
lectura, capabilities eliminadas, `no-new-privileges`, 1 GiB de memoria, 1 CPU,
64 procesos, 30 minutos y un único job concurrente. El input agregado se limita
a 2 MB; el worker devuelve solo el artefacto calculado, no vuelve a transferir
las velas reproducibles. El API las reconstruye desde el dataset autorizado y
valida alineación/schema antes de persistir. El artefacto se transfiere
comprimido (48 MB máximo) y se expande con límite de 128 MB. Ajusta estos valores
en el código/despliegue solo después de medir datasets reales y reservar recursos
para el API y el VPS. gVisor no reemplaza una VM; para tenants mutuamente no
confiables usa un runner en otro host.

Los contenedores no reciben red, secretos, variables del host, socket Docker ni
acceso a la base de datos. Solo montan el dataset resuelto por el catálogo, input
de solo lectura y salida del job. El runner elimina el contenedor y su workspace
al finalizar; al reiniciar elimina contenedores marcados como jobs y workspaces
UUID abandonados. Los resultados terminales quedan en SQLite y el input privado
se elimina.

Comprueba periódicamente:

- `docker info --format '{{json .Runtimes}}'` incluye `runsc`.
- El health del runner devuelve `{"ready":true}` y la imagen por digest existe.
- Los puertos NATS cliente/monitor siguen ligados a loopback y NATS no acepta
  payloads de jobs completos.
- Los logs no contienen fuentes de estrategia, código de indicadores ni tokens;
  las fases del worker solo aceptan nombres y clases de error de una lista fija.
- Un timeout, OOM, redelivery y reinicio limpian contenedor/workspace sin
  duplicar la identidad del resultado.
