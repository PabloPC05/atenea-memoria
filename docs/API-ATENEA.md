# La memoria como pieza de Atenea

La memoria lleva las notas en Markdown con git, su CLI `memoria` y su MCP. Este documento describe **la segunda
escucha**, la que habla el contrato común de Atenea: la que está **detrás de la puerta** y solo atiende peticiones
firmadas por ella (contrato §3 y §4.4). Es opcional y **viene apagada**: si la configuración no la enciende, este
servidor es exactamente el de antes —su puerto, sus tokens, su MCP, sus rutas y su CLI— y no se abre nada nuevo.

Todo lo de aquí cuelga de `/api/v1/memoria/` en la puerta y, como la puerta quita ese prefijo, el servidor lo ve
sin él. Las dos formas valen: `/api/v1/memoria/buscar?q=tasa` y `/buscar?q=tasa` son la misma petición, y la firma
se acepta en cualquiera de las dos (la puerta firma la que ve el servidor, que es la segunda).

---

## 1. Encenderla

En el `config.toml` del servidor, una tabla nueva:

```toml
[atenea]
key_file = "/run/credenciales/atenea/memoria.clave"
```

| Clave | Por defecto | Qué es |
|---|---|---|
| `key_file` | *(obligatoria)* | El archivo con la **clave compartida con la puerta**. Es un secreto: va en un archivo, nunca en la configuración ni en una variable de entorno, y nunca sale en el registro. |
| `address` | `127.0.0.1` | Dónde escucha. No la expongas: solo la puerta tiene que llegar. |
| `port` | `8781` | El puerto (contrato §3). |
| `idempotency_hours` | `24` | Cuánto vale una `Idempotency-Key` (§5). |
| `events_days` | `30` | Cuántos días de eventos se guardan para `Last-Event-ID` (§8). |
| `enabled` | `true` | Con la tabla puesta, la escucha va; `enabled = false` la apaga sin borrar el resto. |

- Sin `[atenea]`, no hay escucha de Atenea: es lo que tiene hoy toda instalación.
- La clave se lee como la lee la puerta: sin los espacios ni los saltos de línea de los extremos, y con **16 bytes
  como mínimo**. Si el archivo no se puede leer o es más corto, el servidor no arranca y lo dice; no arranca a
  medias.
- El archivo de datos de esta escucha es `atenea.sqlite`, en el directorio de datos, al lado de `index.sqlite` y
  `activity.sqlite`. No está en el repo de notas y no toca el índice de búsqueda: se puede borrar y se rehace.

---

## 2. La puerta: firma y permisos (contrato §4.4)

Cada petición llega con cuatro cabeceras y se comprueban **antes de mirar la ruta**:

```
X-Atenea-Sujeto    sesion:<id> | dispositivo:<id> | agente:<id>
X-Atenea-Permisos  leer,enviar,gestionar
X-Atenea-Hora      epoch en milisegundos
X-Atenea-Firma     HMAC-SHA256 en hexadecimal, con la clave compartida, de:
                   <método>\n<ruta con consulta>\n<sujeto>\n<permisos>\n<hora>\n<sha256 del cuerpo>
```

- Sin firma, con una firma que no cuadra, **con más de 30 s de diferencia** con el reloj del servidor o **con una
  firma que ya se aceptó** (se recuerdan 60 s, §4.4 desde la v0.2): **401** `sin_firma`.
- Los permisos los decide la puerta y aquí solo se comprueban: `gestionar` incluye `enviar` y `leer`, `enviar`
  incluye `leer`, y un permiso que no existe no da nada. Si falta el que hace falta: **403** `sin_permiso`.
- Cada escritura se firma con la identidad de quien llama: el commit queda a nombre de `Atenea · <sujeto>` y con
  el trailer `Client: atenea:<sujeto>`, así que `history` y `clients` siguen contando la verdad.

### Qué permiso pide cada acción

| Acción | Permiso |
|---|---|
| `/salud` | ninguno: va sin firma |
| Buscar, listar, leer, resolver, usos, eventos | `leer` |
| Crear, escribir, editar, mover, borrar | `gestionar` |

### Lo que no lleva firma

- `GET /salud`: para el sistema que vigila el servicio. No dice nada de nadie (ni una nota, ni una ruta, ni un
  nombre): `{ "estado": "bien", "app": "memoria", "version": "0.1.0" }`.

La memoria **no tiene rutas públicas**: una nota se lee con permiso `leer` y nada más.

---

## 3. Convenciones (contrato §5)

- JSON en UTF-8, rutas en español y en minúsculas.
- **Errores**:
  ```json
  { "error": { "codigo": "no_encontrado", "mensaje": "No existe esa nota.", "detalle": "No note at «personas/nadie.md»." } }
  ```
  El `codigo` es corto y estable y el `mensaje` es la frase que se enseña; `detalle` es lo que dice la memoria por
  dentro (en inglés, como el resto de sus mensajes) y va solo para quien tenga que arreglarlo. Los códigos:
  `sin_firma` (401), `sin_permiso` (403), `peticion_invalida` (400), `no_encontrado` (404), `conflicto` (409),
  `demasiado_grande` (413), `reglas` (422), `error_interno` (500) y `demasiadas_conexiones` (503, solo en `/eventos`).
- **Paginación**: `?limite=` (por defecto 50, máximo 200; fuera de ahí, 400) y `?despues=<cursor opaco>`. La
  respuesta lleva `siguiente` cuando hay más, y eso es lo que se pasa en `despues`. Un cursor que no decodifica a un
  número es **400**, nunca «desde el principio».
- **Fechas**: ISO 8601 en UTC, `2026-12-01T14:05:00Z`.
- **Idempotencia**: toda escritura acepta `Idempotency-Key`. Repetirla en 24 h devuelve la misma respuesta (con
  `Idempotent-Replayed: true`) sin repetir el efecto; la misma clave con **otra** petición es un **409**.
- **Tamaño**: el cuerpo de una escritura no pasa de 4 MB (**413** si se pasa). Una nota es texto.
- **Sin web**: la memoria no tiene web, así que `ruta_web` va siempre a `null` (§7) y no hay nada que servir en
  `/memoria/`.

---

## 4. Las rutas

Todas cuelgan de este servidor sin el prefijo de la puerta (§3).

### 4.1 Leer (permiso `leer`)

| Método | Ruta | Qué hace |
|---|---|---|
| `GET` | `/buscar?q=&limite=&carpeta=&archivo=` | Búsqueda de texto completo (§7). |
| `GET` | `/notas?carpeta=&limite=&despues=&archivo=` | Las notas de una carpeta, o todas. |
| `GET` | `/notas/<ruta>` | Una nota entera, con su `hash` y sus secciones. |
| `GET` | `/resolver/<nota>` | Qué es una `[[nota]]` (§6). |
| `GET` | `/usos/<id>` | Qué notas citan un `f_…` o un `c_…` (§6). |
| `GET` | `/eventos` | Los eventos en flujo (SSE, §8). |
| `GET` | `/salud` | Si está vivo. Sin firma. |

**`/buscar`** devuelve la forma del contrato: `{ total, resultados: [ { id, tipo, titulo, resumen, fecha, ruta_web } ] }`.

```json
{
  "total": 3,
  "resultados": [
    {
      "id": "temas/universidad.md",
      "tipo": "nota",
      "titulo": "Universidad",
      "resumen": "…la tasa de matrícula del curso…",
      "fecha": "2026-11-19T18:00:00Z",
      "ruta_web": null
    }
  ]
}
```

- El `id` de una nota es **su ruta en la memoria**, que es lo que da el contrato (§6: la nota no tiene otro ID) y
  lo que se escribe en una cita `[[nombre]]`. Con el contrato **v0.5** esto y `ruta_web: null` son lo que la
  batería de conformidad espera: la memoria no tiene web, así que no hay otra ruta que dar.
- `q` vacío no es un error: devuelve `{ "total": 0, "resultados": [] }`, como las demás apps.
- `limite` va de 1 a 200, como en el §5; la búsqueda de la memoria da como mucho **50 trozos por página**, y
  `total` dice cuántos hay. Si hay más, la respuesta lleva `siguiente`, que se pasa en `despues` para la página
  siguiente (también con 200: se pagina de 50 en 50). `carpeta` limita a una carpeta y `archivo=1` incluye la de
  archivo.

**`/notas`** devuelve:

```json
{
  "carpeta": "personas",
  "total": 4,
  "notas": [ { "id": "personas/sara.md", "tipo": "nota", "titulo": "Sara", "resumen": "Amiga", "fecha": "2026-11-20T09:12:00Z", "ruta_web": null } ],
  "siguiente": "Mg"
}
```

Sin `carpeta` se listan todas las notas. Las notas de `index_full` no se tratan de otra manera: esto es una lista,
no el índice corto del MCP.

**`/notas/<ruta>`** devuelve `{ id, tipo, ruta, nombre, titulo, resumen, texto, hash, fecha, secciones,
frontmatter, cita, ruta_web, problemas? }`: `texto` es la nota entera (frontmatter incluido) y `hash` es lo que hay
que devolver para escribirla.

**`/resolver/<nota>`** (la cita de §6) acepta el nombre (`sara`), la cita entera (`[[sara]]`) o la ruta
(`personas/sara.md`), y devuelve `{ id, tipo, ruta, nombre, titulo, resumen, fecha, cita: "[[sara]]", ruta_web,
en_archivo }`. Un ID de otra app (`f_…`, `c_…`) no es una nota: **404**.

**`/usos/<id>`** es lo que necesitan Archivos y Correo: **qué notas citan un `f_…` o un `c_…`**, buscando las
citas del §6 tal y como se escriben en la memoria.

```json
{
  "id": "f_7k2m9xqa",
  "total": 1,
  "usos": [
    {
      "id": "temas/universidad.md",
      "nota": "temas/universidad.md",
      "titulo": "Universidad",
      "linea": 12,
      "texto": "Fuentes: [doc: f_7k2m9xqa · Universidad/tasa.pdf]",
      "cita": "[doc: f_7k2m9xqa · Universidad/tasa.pdf]"
    }
  ]
}
```

- Una entrada **por cita**, con su nota y su línea (1-based): la misma nota puede citar el mismo ID dos veces.
- `id` es **la ruta de la nota** (§6: el `id` de una nota es su ruta, sin prefijo), como en `buscar`, `listar` y
  `resolver`. `nota` trae **lo mismo** y se conserva **solo por compatibilidad** con lo que se escribió antes de la
  v0.7 (y lo que lo lea hoy sigue funcionando): quien lo lea, que pase a `id`; `nota` se quitará en una versión
  futura que se avisará en el contrato. Quien lee las respuestas debe aceptar los dos mientras tanto.
- Vale tanto la cita `[doc: f_… · …]` como la de correo `[correo: c_… · …]` y el ID suelto en el texto, siempre
  que no vaya pegado a otras letras o números.
- `cita` es **siempre texto** y es la cita de **ese** ID: si una línea cita un documento y un correo, cada `usos`
  devuelve la suya. Si el ID va suelto, se compone `[doc: <id>]` o `[correo: <id>]` según el prefijo.
- No se leen binarios ni nada que no sea una nota del índice.
- Un ID con otra forma que `f_…`/`c_…` es **400**; uno que no cita nadie es `{ "total": 0, "usos": [] }`.

### 4.2 Escribir (permiso `gestionar`)

| Método | Ruta | Qué hace |
|---|---|---|
| `POST` | `/notas` `{ruta, contenido, motivo?, confirmar_nueva?}` | Una nota nueva (**201**). |
| `PUT` | `/notas/<ruta>` `{contenido, hash, motivo?}` | La nota entera, sobre la versión que se leyó. |
| `POST` | `/notas/<ruta>/editar` `{ediciones: [{de, a, todas?}], hash?, motivo?}` | Cambia trozos exactos. |
| `POST` | `/notas/mover` `{de, a, hash, motivo?}` | Mueve o renombra; **los enlaces se reescriben solos**. |
| `DELETE` | `/notas/<ruta>?hash=&motivo=` | La borra, si nada más enlaza a ella. |

- Son **las mismas operaciones del servidor de hoy**, con sus reglas: el `hash` de la versión leída (409 si cambió
  por debajo), el `motivo` que se convierte en el mensaje del commit, las `[rules]` de `memory.toml` (422
  `reglas` con el porqué línea a línea), los nombres repetidos (409), las candidatas a duplicada (409 con
  `candidates`) y los enlaces que apuntan a una nota borrada (409 `conflicto` con `backlinks`). No hay una segunda
  puerta a las notas: no se puede escribir nada que el MCP no deje escribir.
- `motivo` es opcional aquí (por el MCP es obligatorio): si falta, el commit dice «Cambio desde Atenea».
- La respuesta de una escritura es `{ commit, ruta, hash, avisos }`: el commit que se hizo, la nota, su hash nuevo
  y los avisos de la memoria.

### 4.3 Los eventos (§8)

```http
GET /eventos
Last-Event-ID: 42
```

`text/event-stream`; cada evento es un `data:` con la forma del contrato y su `id:` para reconectar:

```
id: 43
data: {"tipo":"nota_cambiada","id":"temas/universidad.md","fecha":"2026-12-01T14:05:00Z","datos":{"nombre":"universidad","commit":"9f2c…"}}

```

| `tipo` | Cuándo |
|---|---|
| `nota_creada` | Aparece una nota (por el MCP, por aquí o a mano y con commit). |
| `nota_cambiada` | Cambia su contenido. |
| `nota_borrada` | Desaparece. |

- Los eventos salen de **los commits del repo de notas**, no de quien los pide: cualquier escritura es un commit,
  venga del MCP, de esta escucha o de un `git commit` a mano. Un movimiento se ve como un borrado y una creación
  (el mismo criterio que usa el resto del servidor, que no sigue renombres).
- Con `Last-Event-ID` se recibe **todo** lo que pasó mientras no estabas, no solo las primeras 500: el reenvío
  sigue hasta el último evento guardado. Sin `Last-Event-ID`, solo lo que pase desde ese momento.
- Si lo que pide el cliente ya no se guarda (se purgaron los eventos viejos, o la base se rehízo y el `id` que
  manda va por delante), la escucha manda un evento explícito
  `{"tipo":"recarga","id":null,"datos":{"motivo":"eventos_perdidos","desde":…,"disponible_desde":…}}` y sigue con
  lo que conserva: el cliente recarga el estado en vez de creerse al día. Nunca se calla una pérdida.
- Hay un tope de **100 flujos abiertos a la vez**; al que llega de más se le contesta **503**
  `demasiadas_conexiones`. Con `leer` basta para abrir un flujo, así que el tope es la defensa para no agotar los
  descriptores del proceso (y con ellos las dos escuchas).
- Una escritura por aquí o por el MCP llega al flujo en cuanto se hace el commit; lo que se commitea por fuera
  (un `publish`, un `revert`, un commit a mano) se ve en cuanto el servidor mira el repo, que es al conectarse y
  cada 15 s mientras alguien escucha. Ese repaso es **uno solo para todo el proceso**, no uno por conexión.
- Cada 25 s se manda un latido (`: latido`) para que no se caiga la conexión. El plazo de petición del servidor se
  deja como está y solo el flujo de eventos apaga el suyo: una escritura con el cuerpo a cuentagotas no se queda
  colgada para siempre.

---

## 5. Lo que la memoria no hace (y por qué)

- **No tiene web**: `ruta_web` va a `null` y no hay `/memoria/` que servir.
- **No genera IDs `f_`/`c_`**: los pone Archivos y Correo; la memoria solo los cita (§6).
- **No avisa al iPhone**: los avisos son de la puerta (§8) y ninguna app habla con Apple.
- **No acepta rutas públicas**: no hay enlaces compartidos de notas.
