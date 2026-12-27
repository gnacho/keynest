# Changelog

Todos los cambios notables de Keynest se documentan en este fichero.

El formato se basa en [Keep a Changelog](https://keepachangelog.com/es/1.1.0/),
y este proyecto se adhiere a [Versionado Semántico](https://semver.org/lang/es/).

> **Convención de versiones (desde v1.5.50, 6-Sep-2026):** la serie canónica de
> release es **1.x** (tags `v*` que consume el auto-updater). Las secciones `0.x`
> de este fichero (0.1.2...0.2.0, 23-Ago a 2-Sep) fueron un esquema paralelo que
> nunca se publicó con tag; se conservan como histórico. Para publicar una
> release usar `scripts/release.sh` (calcula la versión y crea el tag con el
> mensaje correcto).

## [Unreleased]

## [1.8.1] - 2026-12-27

Release de mantenimiento: no cambia nada de lo que se ve en la aplicación. Sube
quince commits de dependencias y de integración continua que llevaban parados
desde el 23 de diciembre, para que producción deje de correr versiones mayores
por detrás del repositorio.

### Changed

- **Dependencias mayores al día.** Hono 5 y web-push 4 en el servidor, i18next 27
  con react-i18next 18 y framer-motion 15 en la aplicación, y TypeScript 7 en la
  landing (#384, #386, #387, #390, #394). Las familias acopladas se toman juntas
  en un solo cambio, no una por paquete, porque subir media pareja deja el árbol
  sin resolver.
- **`@types/node` queda fijado en la 24, la misma serie que el Node que ejecuta
  el servidor (#401).** Antes Dependabot proponía la 26, y los tipos describían
  un runtime que no es el que corre.
- **Integración continua: el typecheck, el build y los tests se ejecutan también
  en los pull requests (#403).** Hasta ahora solo corrían al publicar un tag, así
  que una rotura podía llegar a una release sin que nadie la hubiera visto.
  Dependabot vigila el repositorio y agrupa las familias acopladas (#383, #397).

### Removed

- **`react-hook-form`, `@hookform/resolvers` y el `form.tsx` de shadcn que nadie
  usaba (#402).** Ningún fichero de `app/src` importaba ese envoltorio, y era el
  único que usaba `react-hook-form`; `@hookform/resolvers` no se mencionaba en
  ningún sitio. Los tres seguían generando pull requests de dependencias que
  había que revisar.

### Fixed

- **Los tests del actualizador ya no fallan a capricho de la carga de la máquina
  (#404).** Las dos suites que prueban `keynest-update.sh` y `demo-update.sh`
  ejecutan los scripts de verdad, y esos scripts esperan al health check en
  pasos de un segundo: un caso de rollback se pasa unos cuatro segundos
  durmiendo antes de poder comprobar nada, contra el límite de cinco segundos
  que vitest trae por defecto. Con menos de un segundo de margen, el resultado
  dependía de cuántos procesos tuviera la máquina en marcha. Ahora esas suites
  declaran su propio presupuesto. No es una regresión de las dependencias: en
  v1.8.0 ya fallaba uno de esos tests ejecutado en solitario.

## [1.8.0] - 2026-12-23

### Added

- **Renovar la sesión de Airbnb con menos pasos (#379).** El diálogo del código
  de emparejamiento incluye un enlace directo al login del panel de anfitrión
  de Airbnb, que se abre en otra pestaña, y un botón para copiar el código sin
  tener que teclearlo.
- **Aviso de salida adelantada (#357).** Si Airbnb adelanta la fecha de salida
  de una reserva, por el calendario iCal o por el panel, llega un push con la
  fecha anterior y la nueva y un enlace a la reserva. Las sincronizaciones
  repetidas no duplican el aviso. Tiene su interruptor en las preferencias de
  notificación.
- **Importar la sesión de Airbnb sin navegador (#364).** `scripts/import-airbnb-session.py`
  completa el flujo del código de emparejamiento a partir de las cookies de un
  navegador ya logueado, sin Playwright ni automatización. Valida la sesión
  contra Airbnb antes de gastar el código, así que una sesión muerta no consume
  el emparejamiento. Acepta un `storage_state` de Playwright, una lista de
  cookies exportada o cualquier JSON con `cookies[]`. Tests unitarios del
  normalizador en `scripts/tests/`.

### Fixed

- **Un calendario iCal vacío ya no borra reservas (#373).** Si el feed de
  Airbnb devuelve un calendario válido pero sin eventos, o uno que no se puede
  leer, se ignora en lugar de tomarlo como "todo cancelado". Además, una
  cancelación detectada por iCal se veta si el panel de Airbnb sigue mostrando
  la reserva como viva. Antes un feed vacío borraba reservas en curso con sus
  pagos y limpiezas.
- **Avisos de cobro de los plazos programados (#367).** Los plazos que Keynest
  ya conocía como programados no avisaban el día en que Airbnb los emitía y se
  quedaban como programados para siempre. Ahora se actualiza su estado y se
  envía el aviso.
- **Los avisos de cobro que no se entregan se reintentan (#368).** Un aviso
  cuyo push fallaba en todos los dispositivos quedaba marcado como enviado y se
  perdía. Ahora solo se marca si se entrega o queda en cola por las horas de
  silencio, con un tope de intentos.
- **La comprobación de actualizaciones no miente cuando GitHub no responde
  (#353).** Con la cuota de la API agotada se usa la redirección pública de la
  última release, y un fallo de la comprobación ya no se muestra como "estás al
  día".

### Changed

- La landing cuenta los clics al botón de la demo como evento de GoatCounter
  (#360).
- Dependencias actualizadas: vite 8.4.4, react-router 8.5.1, zod 4.6.7,
  @hono/node-server 2.1.6.

### Security

- es-toolkit 1.54.0 (#377): cierra GHSA-mc5p-3gj7-h877, inyección de código a
  través de las opciones de `compat/template`. Es una dependencia transitiva del
  frontend.
- hono 4.13.28 (#378): cierra GHSA-fchq-xxfc-3c5m, que solo afecta a los
  adaptadores de AWS Lambda. Keynest usa el servidor de Node y no estaba
  expuesto.
- minimatch 11 forzado (#352): cierra una alerta de denegación de servicio de
  las herramientas de build.

## [1.7.0] - 2026-11-06

### Added

- **Aviso de reserva cancelada (#340).** Cuando una reserva se cancela aparece
  un aviso rojo con el huésped, las fechas y el importe, e informa de que esas
  fechas vuelven a estar disponibles. Cada aviso se cierra por separado y no
  vuelve a mostrarse. Llega al instante por SSE y se recupera al entrar con
  `GET /api/cancellations/recent` (últimos 7 días).
- **Solicitudes pendientes enlazadas con Airbnb (#345).** El detalle de una
  reserva pendiente de confirmación muestra un aviso ámbar que recuerda que las
  fechas aún no están bloqueadas y un botón para abrir el panel de Airbnb y
  aceptarla o rechazarla.
- **Datos de demo vivos (#347).** El dataset de la demo se regenera solo cada
  día, y también al arrancar si la siembra tiene más de 24 horas. Las fechas son
  relativas a hoy e incluye una solicitud pendiente, una estancia larga con sus
  plazos y una cancelación reciente para el aviso.
- **Actualizador de la demo verificado (#327, #329).** `deploy/demo-update.sh`
  instala una release con copia de las bases verificada, comprobación de salud
  y vuelta atrás automática si algo falla, y termina con una comprobación de
  humo de la superficie pública.

### Changed

- **El cruce con el panel de Airbnb se ejecuta justo después de cada
  sincronización iCal (#330)**, y la pista de pendiente de sincronización
  explica mejor lo que falta.
- **Textos sin guiones tipográficos (#339, #349).** La interfaz, las
  notificaciones, los comentarios y la web usan guion normal. Un test de
  higiene recorre el repositorio y lo impide en adelante.

### Fixed

- **Las cancelaciones se borran en cascada y con aviso (#334).** Antes una
  reserva cancelada desaparecía sin notificación y dejaba pagos y limpiezas
  huérfanos. Ahora reserva, pagos y limpiezas se borran en una transacción,
  queda constancia en el registro de auditoría y se envía un push. Un tombstone
  de 90 días evita que un calendario desfasado la resucite.
- **Las solicitudes nunca confirmadas caducan (#331).** Si una solicitud sale
  del panel de Airbnb sin confirmarse y lleva más de 24 horas ausente, se
  elimina sin push. Una reserva confirmada nunca se borra por esta regla, y un
  scraper caído ya no marca ausencias.
- **Sesiones persistentes (#333).** Todo inicio de sesión es persistente y se
  endurece la rotación del token de recuperación y el cierre de sesión, así que
  la PWA deja de pedir credenciales tras cada despliegue.
- **La batería del teclado se puede silenciar (#335).** El aviso de batería baja
  del teclado Tedee ya tiene su interruptor en Ajustes.
- **La demo ya no acusa una sesión de Airbnb caducada (#303).** Sin fichero de
  estado del scraper no se inventa una caída, y el motivo del aviso se traduce.

## [1.6.1] - 2026-10-28

### Added

- **Copias de seguridad verificadas (#316).** La copia diaria usa la API de
  SQLite (incluye el WAL), se abre aparte y se comprueba con `quick_check` y
  las tablas esenciales antes de darse por buena. Una copia que no pasa la
  verificación se descarta y la app informa del error en lugar de anunciar un
  éxito falso.
- **Recuperación del actualizador (#316).** El actualizador solo marca la
  versión nueva cuando el servicio responde y sirve la versión esperada. Si
  algo falla, vuelve al release anterior, lo verifica y deja constancia.
- **Entrega autenticada de fotos y avatares (#321).** Los ficheros subidos
  dejan de servirse como estáticos públicos. Se entregan con sesión válida o
  con una URL firmada de 24 horas ligada a ese fichero, que es lo que reciben
  los enlaces públicos de proveedor y limpieza.

### Changed

- **Las claves de cifrado y de sesión ya no viven en la base de datos.** Una
  instalación nueva las genera en su fichero de entorno. Una instalación
  existente las migra en el primer arranque a `<DATA_DIR>/secrets.env` con
  permisos 0600, vuelve a cifrar los datos cifrados y revoca las sesiones y
  los tokens de recuperación existentes. Después de actualizar hay que volver
  a iniciar sesión.
- **Los calendarios y las suscripciones push solo admiten HTTPS y destinos
  públicos.** Una URL `http://`, una IP privada o un redirect hacia la red
  interna se rechazan antes de conectar.
- **Los límites de push son explícitos.** Como máximo 10 suscripciones por
  usuario, 30 altas por minuto, 4 envíos en paralelo y un tope de tamaño en la
  respuesta.
- **La IP del cliente respeta `TRUST_PROXY`.** Detrás de un proxy inverso hay
  que poner `TRUST_PROXY=true` para que el límite de intentos y el bloqueo de
  cuenta usen la IP real. Sin proxy, la cabecera `X-Forwarded-For` se ignora.
- **Los enlaces personales muestran solo lo asignado.** Un enlace de limpieza
  o de proveedor ve los inmuebles donde tiene trabajo activo y los campos
  necesarios para ese trabajo, sin tarifas ni datos internos.
- **El panel de sistema queda en manos de administradores.**
  `/api/system/info` deja de estar disponible para usuarios normales.
- **El build de producción ya no publica source maps.**

### Fixed

- **El borrado de fotos queda contenido (#314).** Ningún usuario puede borrar
  la foto de otro inmueble ni salir del directorio de medios mediante rutas o
  enlaces simbólicos.
- **Cambiar o resetear una contraseña invalida los enlaces de recuperación
  (#314).** Antes seguían sirviendo después del cambio.
- **Una cookie de sesión malformada ya no provoca un error del servidor.** Se
  trata como sesión ausente.
- **Las cookies de sesión llevan `Secure` cuando la instalación va por HTTPS.**
- **El código de emparejamiento de Airbnb usa un generador criptográfico y
  tiene límite de intentos.**
- **Los datos y las copias quedan con permisos restringidos.** El directorio
  de datos, las fotos, los avatares y las copias se crean y se corrigen a 0700.
  Los ficheros de base de datos y las copias quedan a 0600.
- **La página del proveedor vuelve a mostrar todo el trabajo.** Categoría,
  urgencia, notas, fecha prevista y coste quedaban fuera del resumen que
  recibía ese enlace.

### Security

- Endurecimiento derivado de la auditoría interna: revocación de credenciales,
  destinos salientes, permisos de datos, límites de recursos y entrega de
  medios. Los detalles técnicos quedan fuera del repositorio público.

## [1.6.0] - 2026-10-26

### Added

- **Estados reales de Airbnb y sincronización visible (#301).** Las reservas
  muestran por separado el estado real de Airbnb y el estado del cruce con el
  scraper. Una reserva recién llegada por iCal aparece como pendiente de
  sincronización hasta que una instantánea posterior la cruza por su código de
  confirmación. También se distinguen las reservas pendientes de confirmación
  y las pendientes de cancelación, sin inferir esos estados desde campos
  vacíos.

### Changed

- **Los datos desconocidos ya no se sustituyen por valores ficticios (#301).**
  El número de huéspedes y el importe se muestran con un guion mientras falten
  en el cruce. Antes se mostraban dos huéspedes y cero euros como si fueran
  datos reales.

### Fixed

- **Una reserva ausente de la instantánea del scraper ya no se presenta como
  confirmada (#301).** Si una reserva importada deja de aparecer en el panel de
  Airbnb, se mantiene como pendiente de sincronización en lugar de mostrarse
  como confirmada sin huéspedes ni importe.
- **La migración de las columnas de Airbnb se aplica en pasos independientes
  (#301).** Cada columna se registra por separado, de modo que una migración
  interrumpida o una columna ya creada a mano no deja el esquema a medias con
  la versión avanzada.

## [1.5.65] - 2026-10-22

### Added

- **Aviso de cada transferencia de estancias largas (#298).** Airbnb abona
  los alquileres de más de un mes en plazos mensuales, pero el aviso de pago
  salía una sola vez, 24 h después del check-in y con el total de la
  estancia, así que los plazos posteriores no se veían. Ahora la app ingiere
  cada transferencia desde el panel de anfitrión, la asocia a su reserva por
  el `listing_id` de Airbnb (no por el nombre) y avisa al dueño del inmueble
  el mismo día en que Airbnb emite el pago, con el importe real de esa
  transferencia y el inmueble. El detalle de la reserva muestra lo abonado
  hasta la fecha frente al total de la estancia. Las estancias de un mes o
  menos se comportan como antes.

## [1.5.64] - 2026-10-19

### Changed

- **Código interno migrado a TypeScript (#293).** El servidor (15 módulos),
  sus 11 suites de tests y los scripts de la landing están ahora escritos en
  TypeScript: el backend compila con `tsc` en modo estricto y arranca desde
  el JavaScript compilado (`dist/`), con la misma arquitectura que Helios.
  Los tests siguen siendo los mismos (133/133) y no hay ningún cambio
  funcional: la aplicación se comporta exactamente igual que la 1.5.63.
- **Empaquetado de la release actualizado.** Los assets llevan ahora el
  servidor compilado (`server/dist`) en lugar del código fuente, y el
  auto-actualizador entiende el nuevo layout (limpia un `src/` antiguo si
  existiera).

## [1.5.63] - 2026-10-11

### Added

- **Login persistente en el móvil (#291).** Con "Recuérdame", la aplicación
  guarda un token de re-autenticación y, si el navegador borra las cookies
  (algunos navegadores reforzados lo hacen), reconstruye la sesión sola y
  repite la petición sin que se vea pantalla de login. Al cerrar sesión el
  token queda invalidado.
- **Nacionalidad del huésped en el Resumen y en la reserva (#290).** En las
  entradas y salidas del Resumen, la bandera se muestra junto al inmueble en
  pantallas estrechas y junto al nombre del huésped cuando hay espacio
  (móvil en horizontal, fold abierto, escritorio), una sola vez por fila. Al
  abrir una reserva, el panel de detalle incluye ahora la sección "Huésped"
  con bandera y país.

### Changed

- **Mantenimiento en móvil: cierra tareas desde la ficha (#290).** Al tocar
  una tarjeta se abre su ficha, con botón "Finalizar" (o "Reabrir") en el
  pie; ya no hace falta deslizar. La ficha se organiza en dos pestañas:
  "Tarea" (título, notas y comprobaciones) y "Detalles" (inmueble,
  categoría, etiqueta, urgencia, fecha y responsable), con el pie de
  acciones siempre visible.

## [1.5.62] - 2026-10-07

### Fixed

- **Mantenimiento en móvil, sin tarjetas "sueltas" (#287).** Las tarjetas
  "desliza para finalizar" vuelven siempre a su sitio al soltar, el
  encabezado de "Asignada" ya no se queda fijo al hacer scroll y el gesto
  de deslizar ya no cambia de menú (para eso está la barra inferior
  deslizable).

### Changed

- **Tarea de pilas sin salir de Tedee (#288).** El aviso de batería baja de
  una cerradura abre ahora la tarea de pilas existente (o el alta
  pre-rellenada) en un diálogo sobre la propia vista de Tedee, sin saltar
  a Mantenimiento. El chip indica "Ver tarea de pilas" cuando ya existe.
- **Pull-to-refresh más discreto.** Hacer scroll dentro de un diálogo o de
  una lista interna ya no recarga la página.

## [1.5.61] - 2026-10-07

### Changed

- **Menú inferior deslizable en móvil (#284).** La barra de navegación inferior
  ahora muestra todas las secciones (Resumen, Calendario, Reservas, Limpieza,
  Mantenimiento, Rentabilidad, Inmuebles y Tedee) en una fila que se desliza
  horizontalmente, centrando automáticamente la pestaña activa. Adiós al
  sheet «Más».

## [1.5.60] - 2026-10-05

### Added

- **Tarea de pilas desde la cerradura (#280).** El aviso de batería baja de cada
  cerradura abre directamente la ventana de nueva tarea con el inmueble, el
  título sugerido, la categoría Cerradura/pilas, la primera fecha libre del
  inmueble y el propietario como responsable ya rellenos. El diálogo de tareas
  gana campos de fecha prevista y responsable (también al editar una tarea).
- **Batería de los teclados PIN (#279).** Cada cerradura muestra la batería de
  su teclado emparejado y avisa cuando baja del 20 %, con el mismo patrón que
  la batería de la cerradura y un aviso propio en la campana.
- **Registro de accesos: buscador y 90 días (#282).** Nuevo buscador por
  persona, inmueble o tipo de acceso (con botón para limpiar el texto) y
  ventana ampliada de 7 a 90 días: se pagina hacia atrás en la API de Tedee y
  el servidor cachea el resultado 10 minutos para no repetir el barrido en
  cada carga.
- **Actores reales en el registro (#281).** El registro identifica a quien abre
  de verdad, sin eventos inventados: el alias de PIN que coincide con una
  persona del maestro (limpieza, proveedores) muestra a esa persona con su rol
  aunque haya un inquilino alojado; las acciones hechas solo desde la app se
  etiquetan como propietario; los cierres con el botón de la cerradura o
  manual cuentan como salida.
- **Clic en una tarjeta de cerradura filtra el registro (#282).** Al tocar una
  tarjeta, el registro se filtra por ese inmueble (anillo activo y bajada al
  listado); otro clic vuelve a mostrar todos. El antiguo diálogo de detalle de
  cerradura se elimina.

## [1.5.59] - 2026-10-04

### Added

- **Tedee: solo cerraduras con inmueble y nombres de inquilinos (#277).** La
  página de Cerraduras ahora muestra únicamente las cerraduras asignadas a un
  inmueble (El resto de las que devuelva la API de Tedee quedan ocultas), y las
  alertas de offline, recuperación y batería solo se envían para esas. El
  registro de accesos resuelve el nombre del inquilino de la reserva activa en
  la fecha de cada apertura y lo muestra como protagonista; el alias del PIN de
  Tedee (en la práctica, el código de reserva de Airbnb) queda como detalle
  secundario.

## [1.5.56] - 2026-10-03

### Added

- **Bandera y código ISO del país del huésped (#269).** En Reservas y en el
  Dashboard, cada huésped muestra su ubicación con la bandera de su país,
  derivada del campo `guest_user.location` que ya devuelve la API de Airbnb
  (sin peticiones extra al scraper). Incluye utilidad determinista de
  resolución ISO 3166 alpha-2 con alias comunes (USA, UK, Holanda...) y
  tooltip con la ubicación completa.

### Changed

- **Actualización de dependencias (#271).** Revisión rutinaria del stack:
  React 19.3, Vite 8.3, eslint 10, lucide-react 1.x, framer-motion 14,
  recharts 3 (gráfico de Rentabilidad adaptado), react-day-picker 10,
  TypeScript 6 (toolchain nativo) y vitest 5. Sin cambios de funcionalidad:
  build, lint, los 109 tests del servidor y npm audit quedan en verde.

## [1.5.55] - 2026-09-19

### Fixed

- **Sesión de 30 días con caducidad deslizante (#267).** Antes la sesión caducaba
  7 días después del login, sí o sí, aunque usaras la app a diario. Ahora las
  sesiones persistentes ("Recuérdame") renuevan su expiración al usar la app y
  la cookie se re-emite: si la usas con regularidad no volverás a perder el
  login por calendario. Las sesiones sin "Recuérdame" conservan su
  comportamiento (cookie de sesión).

## [1.5.57] - 2026-10-03

### Changed

- **Diálogo de actualización más grande (#273).** El asistente de
  actualización ahora ocupa casi toda la ventana en escritorio, con las
  notas de la release en un área con scroll que crece para llenarlo,
  cabeceras de secciones en negrita y las acciones ancladas abajo. En
  móvil se mantiene el formato compacto.

## [1.5.58] - 2026-10-03

### Fixed

- **Diálogo de actualización ajustado (#275).** El diálogo ya no ocupa casi
  toda la pantalla: unos 800x600 en escritorio con las notas haciendo scroll
  dentro, y la página de fondo ahora se ve claramente difuminada, no solo
  oscurecida.

## [1.5.54] - 2026-09-12

### Added

- El check de actualizaciones se endurece contra el rate-limit de GitHub:
  si la API falla (cuota agotada o red caída) se sirve la última release
  conocida (hasta 24 h, marcada como stale) en vez de fingir "sin
  novedades"; los refrescos usan peticiones condicionales con ETag (las
  respuestas 304 no consumen cuota) y se puede configurar un
  `GITHUB_TOKEN` opcional para servidores tras una NAT compartida. (#265)

## [1.5.53] - 2026-09-12

### Security

- Actualización de dependencias por advisories de seguridad (Dependabot,
  6 alertas cerradas): Hono 4.13.0 → 4.13.7 (anidamiento sin límite en
  `parseBody()` con agotamiento de memoria, diferencial de caché del
  parser de query y fix incompleto de `toSSG()`), vitest → 4.1.11
  (path traversal en el mocker, solo entornos de test) y js-yaml → 4.3.2
  (uso de CPU con merges vacíos; dependencia transitiva del tooling de
  lint, nunca llega al bundle). (#263)

## [1.5.52] - 2026-09-12

### Fixed

- Al hacer clic en la alerta de una reserva nueva (campana o push) la vista
  aterriza en ESA reserva: salta a la pestaña donde vive (Próximas, Activas
  o Completadas), la abre expandida y hace scroll hasta ella. El cambio de
  pestaña ocurre una sola vez por enlace y no pisa los cambios manuales. (#259)
- Hacer clic en una alerta de la campana la descarta (en el dispositivo y
  sincronizado con el servidor) y cierra el popover al navegar. (#259)
- La campana ya no marca como "nueva" la reserva con el check-in más lejano
  con un "hace 2 días" inventado: solo se marcan las reservas reservadas de
  verdad en los últimos 7 días, con su fecha real, y las que no tienen fecha
  de reserva nunca se marcan. (#261)
- El selector de inmueble es compacto (130-210 px, nombres largos con puntos
  suspensivos) y la fila de filtros encoge en vez de desplazar los chips de
  estado fuera de línea en pantallas de móvil plegable desplegado (~756 px). (#260)

## [1.5.51] - 2026-09-10

### Fixed

- El cruce horario de Airbnb rellena ahora el nombre del inquilino
  (`guest_name`) y la fecha de reserva (`booked_date`) cuando están vacíos,
  así las reservas creadas por el sync iCal muestran el nombre real en vez
  de "Airbnb · <código>". Nunca pisa un nombre existente (edición manual o
  importación CSV). (#256)

## [1.5.50] - 2026-09-06

### Fixed

- El aviso de sesión de Airbnb caducada se oculta solo al recuperarse la
  sesión, sin recargar la página ni descartarlo a mano: el ribbon re-chequea
  el estado cada 15 s mientras está visible. (#248, #249)
- Al renovar la sesión de Airbnb por código de emparejamiento, el estado
  guardado pasa a `viva:true` al momento y llega el aviso de recuperación sin
  esperar al job horario del scraper. (#250, #251)

## [0.2.0] - 2026-09-02

### Changed

- En /limpieza el aviso de limpiezas sin asignar solo salta cuando la fecha
  de la limpieza está a 3 días o menos (hoy incluido). Fuera de esa ventana
  la tarjeta "Sin asignar" se muestra en tono neutro sin pulso, evitando
  la falsa urgencia de una limpieza recién creada. (#245)

## [1.5.49] - 2026-08-30

### Security

- **Login timing-safe**: bcrypt contra hash dummy para usuarios inexistentes (anti-enumeracion, #241)
- **Deteccion de placeholders**: rechazo de valores del .env.example en AUTH_PASS, SESSION_SECRET, ENC_KEY al arrancar (#241)

## [1.5.39] - 2026-08-29

### Fixed

- Adds Umami analytics tracker to the landing page (#239).

## [0.1.8] - 2026-08-28

### Changed

- Un check de actualizaciones fallido deja de ser invisible (#231): si el
  server no puede consultar GitHub (p. ej. el límite de peticiones por IP),
  el ribbon muestra un aviso discreto con botón de reintentar, en vez de
  degradar en silencio a "sin novedades". El estado del server distingue
  "al día" de "no se pudo comprobar".

## [0.1.6] - 2026-08-28

### Added

- Asistente de actualización con changelog y progreso paso a paso (#232):
  al pulsar "Actualizar ahora" se abre un diálogo con el par de versiones,
  las novedades de la release, los pasos en curso (comprobando, descargando,
  verificando, instalando, reiniciando) con barra de porcentaje y recarga
  automática al volver. Una sesión caducada se explica en el diálogo en vez
  de redirigir en silencio al login.
- Código de emparejamiento de un solo uso para renovar la sesión de AirBnB
  del scraper desde la propia web (#227): sin tocar el servidor, con
  caducidad y uso único reforzados en el server.

### Fixed

- Fuentes self-hosted (#230): Inter y Space Grotesk se sirven desde la propia
  instalación (woff2 local); la CSP deja de bloquearlas y no hay peticiones
  a fonts.googleapis.com.

## [0.1.4] - 2026-08-24

### Added

- Tracker GoatCounter opcional en la demo pública: el build con `VITE_GC_COUNT`
  inyecta el snippet con prefijo `/demo` y el CSP acepta el origen del tracker
  solo cuando se define `GC_ORIGIN`. Los builds normales no llevan tracker:
  una instalación self-hosted nunca llama a casa. (#224)

## [0.1.2] - 2026-08-23

### Changed

- El tag HOY/MAÑANA del resumen pasa a una ranura fija a la izquierda de la
  chapa de fecha (y del chip Entrada/Salida): todas las filas de entradas,
  salidas y mismo día quedan con las columnas alineadas. (#225)
- El aviso "Aviso de pago (mis inmuebles)" tras un check-in llega solo a los
  dueños del inmueble, no a todos los usuarios. (#223)

## [1.5.47] - 2026-08-16

### Fixed

- El diálogo de edición de limpieza ya no parpadea (desaparece y reaparece) al
  interactuar con las horas, la asignación o las fotos: los diálogos ahora se
  montan fuera del árbol animado de la tarjeta. (#211)

## [1.5.46] - 2026-08-16

### Changed

- El checklist del diálogo de edición de limpieza fluye en columnas según el
  ancho: hasta 3 columnas en el diálogo ancho (≥260px por columna) y una sola
  en móvil. (#211)

## [1.5.45] - 2026-08-16

### Changed

- El diálogo de edición de limpieza apila sus tarjetas internas (checklist,
  instrucciones, asignación, fotos) a **ancho completo** en vez de dos
  columnas, aprovechando el nuevo ancho del diálogo. (#211)

## [1.5.44] - 2026-08-16

### Fixed

- El diálogo de edición de limpieza ahora **sí** crece en escritorio: la clase
  base del componente (sm:max-w-lg) ganaba al ancho anterior, dejándolo sin
  cambio. Ahora se fuerza `max-w-[min(1024px,94vw)]` (≈1024px, antes 672px) con
  el reflow a dos columnas; el diálogo de confirmación pasa a ≈768px (antes
  448px). El móvil mantiene el ancho casi completo. (#211)

## [1.5.43] - 2026-08-16

### Added

- Ajustes: la zona de administración es colapsable (botón chevron en su cabecera,
  se recuerda la preferencia), de modo que la página llega a todas las secciones
  sin largos desplazamientos en escritorio. (#44)
- Navegación móvil por gesto: deslizar horizontalmente sobre el contenido cambia
  de menú (izquierda = siguiente, derecha = anterior) reutilizando la transición
  de vista existente. Los gestos verticales se ignoran para convivir con el
  pull-to-refresh. (#173)

## [1.5.42] - 2026-08-16

### Changed

- Las limpiezas pueden eliminarse en **cualquier estado** (en curso, archivadas
  o con horas/productos/fotos registrados), con un diálogo de confirmación que
  avisa de que se descartan esos datos y el gasto de limpieza vinculado. La
  reserva de origen no se toca. (#210)

## [1.5.41] - 2026-08-16

### Added

- El diálogo de edición y confirmación de limpieza es más ancho en escritorio y
  tableta, con dos columnas en pantallas grandes (checklist+instrucciones a la
  izquierda, asignación+fotos a la derecha; horas | productos en la
  confirmación). El móvil mantiene la pila vertical. (#211)
- Las reservas creadas a mano pueden editarse y eliminarse desde su fila
  expandida, con confirmación de borrado. Las del iCal/CSV siguen siendo solo
  lectura (su fuente es Airbnb). (#165)
- La tarjeta de previsión del mes del resumen ahora se titula "Mis inmuebles ·
  Previsión mes". (#159)
- El filtro de categoría de Mantenimiento pasa de chips con iconos a un
  desplegable con etiquetas (icono + texto). (#110)
- Al arrastrar una tarjeta en el Kanban de Mantenimiento, la copia que se mueve
  es más grande y con sombra (se lee como "la que se mueve"). (#109)
- Comprobaciones previas a la actualización (`readiness`): espacio en disco,
  permisos de escritura, sin actualización en curso y que el asset de la
  release sea alcanzable. El botón "Actualizar" se deshabilita si algo falla. (#155)
- Botón "Revertir a la anterior" para deshacer una actualización restaurando el
  backup previo (layout plano o Capistrano). (#154)

## [1.5.40] - 2026-08-15

### Added

- Nuevo tipo de gasto `limpieza` (label "Limpieza") en el desplegable de gastos,
  disponible también para alta manual sin limpieza asociada. (#209)
- Al confirmar una limpieza (admin o personal con token) se crea automáticamente
  un gasto "Limpieza" vinculado a ella con su coste real (horas × €/h de cada
  persona + productos). Editar la limpieza archivada recalcula el gasto;
  eliminarla elimina el gasto. La migración 22 añade la columna
  `source_cleaning_id` a `expenses`. (#209)
- Se retira el gasto "Extras" de productos que se creaba manualmente al
  confirmar: los materiales ya quedan incluidos en el gasto de limpieza. (#209)

## [1.5.39] - 2026-08-15

### Added

- Gastos persistentes: nueva tabla `expenses` en el servidor con CRUD completo
  (crear, editar, eliminar). Antes vivían solo en memoria del navegador y se
  perdían al recargar. La migración usa el número 21 porque el 20 ya estaba
  ocupado en el servidor de producción por un cambio de otra sesión. (#207)
- Rentabilidad gana la sección "Todos los gastos": filtros por tipo, inmueble,
  mes y año, búsqueda por texto y paginación de 20 por página. Los filtros de
  mes/año abren por defecto en el mes y año actuales. El desglose por tipo
  (quesito) se mantiene como resumen. (#207)
- El botón "Eliminar gasto" vive dentro del diálogo de edición, en acento
  rojo, para evitar borrados accidentales desde las filas. (#207)
- La demo online incluye gastos de ejemplo. (#207)

### Fixed

- El botón "Editar" de una limpieza archivada no abría ningún diálogo (estaba
  conectado a un diálogo que solo se renderiza para limpiezas activas). Ahora
  abre el editor de horas y productos de esa limpieza. (#206)

## [1.5.38] - 2026-08-15

### Added

- Navegación móvil con deslizamiento: al cambiar de vista desde la bottom-nav
  el contenido se desliza direccionalmente (adelante/atrás según el orden del
  menú) con la View Transitions API; header y barra inferior permanecen
  estáticos y se respeta `prefers-reduced-motion`. El re-tap del tab activo
  conserva el scroll suave arriba sin animación. (#198)

### Changed

- En las tarjetas de movimientos del resumen, cuando un inmueble tiene
  rotación HOY (salida + entrada el mismo día) el badge HOY pasa a la
  izquierda, delante del aviso de rotación y de la fecha. (#199)
- Ajustes más compactos en móvil: se ocultan nombre/email en "Mi perfil" y
  nombre/rol en el panel de Usuarios (no cabían en la fila). (#200)
- La tarjeta de Tedee se titula solo "Tedee" y el chip de conexión muestra
  únicamente el punto de estado. (#201)
- La tarjeta de importación se titula "Airbnb" y su botón es solo icono. (#202)

### Fixed

- La tarjeta "Instalar aplicación" ya no aparece cuando la PWA ya está
  instalada. (#203)
- La PWA no giraba en tablets: el manifest forzaba orientación vertical
  (`portrait-primary`). Ahora usa `any` para rotar con el dispositivo. (#194)
- El path del marcador de versión instalada (`release-id`) estaba hardcodeado
  a `/opt/keynest`; ahora es configurable vía `RELEASE_MARKER` (importante en
  despliegues flat/demo donde la ruta no existe y el `build` caía al fallback
  del package.json). (#196)

## [1.5.33] - 2026-08-11

### Added

- Resumen con dos tarjetas KPI consolidadas: movimientos (entradas, salidas,
  limpiezas) y visión del mes (ocupación con sparkline, ingresos previstos,
  reservas). Lado a lado desde el breakpoint `sm` para que quepan en plegables
  desplegados tipo OnePlus Open. (#167, #174, #175, #182)
- Topbar con el usuario a la derecha (avatar + nombre → Ajustes), orden
  tema / campana / usuario; en móvil solo el icono y sin punto de conexión.
  (#181)
- Al navegar, la vista nueva arranca arriba (scroll reset); re-tocar el tab
  activo de la barra inferior o el logo hace scroll suave al principio. (#184)

### Fixed

- Filtros de Reservas y Limpieza en una sola fila en desktop y en dos filas en
  móvil; el estado activo queda en una segunda línea. (#176)
- Rentabilidad: elegir "Todos los inmuebles" en el desplegable desactiva el
  filtro "Mis inmuebles". (#178)
- Limpieza: la vista archivada ya no se desborda horizontalmente en móvil y el
  filtro de estado por defecto es "Pendientes". (#169, #170)
- Hoja de estadísticas del inmueble responsive en todas las pantallas. (#172)
- El botón de crear inmueble pasa al final de la página. (#171)
- "Acerca de" con enlaces a Ko-fi, la web propia y el club. (#179, #180)

## [1.5.5] - 2026-08-10

### Added

- Las tareas de mantenimiento pueden asignarse a usuarios de la app, no solo a
  proveedores externos. La asignación es mutuamente excluyente: al asignar un
  usuario se limpia el proveedor y viceversa. (#161)
- Recordatorios push de mantenimiento: el día antes y el mismo día de la fecha
  prevista, se envía una notificación al usuario asignado. Nuevo toggle en las
  preferencias de notificación. (#161)

- **Auditoría de seguridad y robustez** (release bug-hunting): revisar auth y
  sesiones, CSRF/Origin check, cabeceras de seguridad HTTP, path traversal,
  secretos cifrados (ENC_KEY/SESSION_SECRET), rate-limit y body caps, y bugs
  latentes. Cada hallazgo se materializa en su propio issue/PR.

### Fixed

- **Sync iCal: un UID compartido entre dos inmuebles ya no migra la reserva**
  a la otra propiedad (el `ON CONFLICT(uid)` sobreescribía `property_id`).

## [1.5.2] - 2026-08-10

### Changed

- Botón de tema movido del footer del sidebar a la topbar, con selector
  segmentado de tres modos (Automático / Claro / Oscuro) como en Helios.
  Los textos se ocultan en pantallas pequeñas.

## [1.5.0] - 2026-08-06

### Added

- Ajustes y menú al canon de webapp-shell con sincronización en tiempo real (SSE).
- AdminBar canónica: Actualizaciones → Respaldos → Usuarios → Modo demo, con auditoría.
- Landing pública y seed de demo enriquecido.
- Recuperar y copiar el enlace de acceso por token del personal de limpieza.
- Anti pantalla-negra tras despliegue (webapp-shell, decisión 12).
- Sincronización iCal: conservar reservas finalizadas y empty state según lookahead.

### Fixed

- **Body cap global de 11 MB** en todas las rutas (los endpoints JSON se
  parseaban sin límite; los uploads de fotos ≤10 MB siguen permitidos).
- **Cambio de contraseña invalida las demás sesiones** del usuario (la
  actual sobrevive): un dispositivo con la contraseña vieja se desconecta.

### Changed

- **Migración del toolchain de build**: Vite 7 → 8 (Rolldown), @vitejs/plugin-react 5 → 6, Tailwind CSS 3 → 4 (config en CSS vía `@theme`, plugin Vite `@tailwindcss/vite`).
- **React Router 7 → 8.3.0**: imports migrados de `react-router-dom` a `react-router`.
- **Backend**: @hono/node-server 1.x → 2.1.0, mejoras de seguridad en auth y validación de fotos.

### Fixed

- **Vulnerabilidad HIGH (CSRF en modo RSC)**: GHSA-qwww-vcr4-c8h2, afectaba a react-router 7.12.0-8.2.0; cerrada con react-router 8.3.0.
- Subir foto de inmueble devolvía 500 (d.name indefinido).

## [1.4.0] - 2026-08-01

### Added

- Tarjeta "Mi perfil" horizontal con avatar, nombre visible y email en el backend.

## [1.3.2] - 2026-07-31

### Added

- Auto-purga de fotos de limpieza expiradas y mejoras de UI.

## [1.3.1] - 2026-07-30

### Changed

- PhotoCropDialog v2 con 8 mejoras de recorte y compresión.

## [1.3.0] - 2026-07-29

### Added

- Tarjeta de configuración de respaldos en Ajustes de admin.
- Refuerzo de seguridad: auth endurecida, sistema de respaldos, rate limits y validación de fotos.

## [1.2.1] - 2026-07-28

### Fixed

- Clave de cifrado endurecida, rate-limit por IP y raíz de estáticos segura.

## [1.2.0] - 2026-07-27

### Added

- Recorte 4:3 → WebP para fotos de inmuebles y zona de admin separada en Ajustes.

### Fixed

- Subir foto de inmueble devolvía 500.

## [1.1.1] - 2026-07-26

### Fixed

- Sección `time.*` de i18n que faltaba: claves crudas visibles en la sincronización iCal.

## [1.1.0] - 2026-07-25

### Added

- `properties.tedee_lock_id` para mapear cerradura ↔ inmueble.
- Tarjeta Tedee como estado de salud.
- Colores de estado de reserva: activa verde, completada gris.
- Estado "activa" en reservas en curso y fecha real de reserva.
- Diálogo de mantenimiento más ancho y sin scroll.

## [1.0.0] - 2026-07-22

### Added

- Instalador one-liner y releases estables por arquitectura.
- Shell webapp-shell (raíl md, Ajustes al pie, DemoBanner) y tokens canónicos con tema tri-estado y densidad.
- Gestión completa de usuarios admin (rol, password, idioma, borrado).
- Login con guardado de credenciales del navegador.
- Visor de fotos con swipe/teclado; limpiezas archivadas ocultas por defecto.
- Token Tedee cifrado (AES-256-GCM), audit log, preferencias en BD y cliente HTTP consolidado.
- Actualización desde la app solo para admin (estado + auto-restart).
- Importadores CSV de Airbnb (huésped + importe + histórico).
- API pública de Tedee (modo dual bridge/cloud).
- Rentabilidad con filtros de periodo, proveedores con token por orden de trabajo, limpiezas sin límite de antelación.
- README EN/ES, CI de build + release y workflow gitleaks.
- App completa: backend Hono+SQLite, i18n ES/EN, modo demo, iCal Airbnb, limpiezas y mantenimiento.
