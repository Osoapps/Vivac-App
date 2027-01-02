# Vivac Alpps

App web instalable (pensada para Android) que muestra dónde hacer vivac junto a los senderos de los **Alpes bávaros, Tirol, Salzburgo y la parte alpina de Alta Austria**. Todos los sitios están calculados de antemano, así que elegir zona es instantáneo y funciona sin conexión.

Dirección: https://osoapps.github.io/Vivac-App/ → en Chrome para Android, menú ⋮ → **Instalar app**.

## Uso

1. **Elegir zona** abre la lista de zonas de montaña (o alrededores de un pueblo) con el recuento de sitios que cumplen tus filtros: verde (nota 8–10), amarillo (5–7) y rojo (menos de 5). Se puede ordenar por mejores, cercanía, nombre o solo descargadas.
2. El buscador de arriba encuentra zonas, refugios, picos y pueblos.
3. El botón de filtros fija la **nota mínima**, la **distancia al sendero** (50–300 m), el **agua cerca**, el **refugio cerca** y la **altitud mínima**. Se aplican al mapa y a la lista de zonas, y se recuerdan.
4. Toca un sitio para ver su nota y datos. Desde ahí: **Ruta hasta aquí** (por senderos, con perfil y hora del ocaso), **Abrir en Maps.me**, **Otra app** de mapas o **Copiar** las coordenadas.
5. **Sin conexión**: los sitios y los filtros funcionan siempre. Para tener también el mapa detallado, los senderos con su dificultad, la normativa por celdas y las rutas, abre la zona y pulsa **Descargar** antes de salir.

## La nota del sitio (0–10)

Igual en todas las búsquedas. Si la norma lo permite (permitido o con condiciones) parte de un **5**. Suma hasta 5 más: llano (hasta 2), superficie llana alrededor (1) y agua cerca (hasta 2). Si solo se puede con permiso del propietario, la nota es la del terreno, como mucho un 4.

## Cómo se calculan los datos

- `tools/precalcular.mjs` recorre la región en teselas de 0,25° (unas 100). Para cada una descarga de OpenStreetMap los espacios protegidos, bosques, glaciares, agua, refugios y senderos, y el relieve de AWS Terrain Tiles.
- Genera puntos cada 50 m a ambos lados de cada sendero (15–300 m), descarta los de más de 15° de pendiente, los que están en bosque, glaciar o agua, y los que la norma prohíbe. Elige los mejores con 250 m de separación, para cada distancia al sendero y para vivac y tienda.
- Guarda también una rejilla legal de 250 m por tesela (para el aviso de «aquí no se puede dormir» y la normativa por celdas) y los senderos simplificados (para las rutas).
- Las zonas salen de las sierras de OSM (`natural=mountain_range`); donde no hay ninguna, se usan los alrededores del pueblo más cercano.

## Actualizar los datos

El proceso **Datos de vivac** de GitHub Actions se ejecuta solo el día 3 de cada mes (o a mano desde la pestaña *Actions → Datos de vivac → Run workflow*). Reparte las teselas en 4 máquinas, guarda el resultado en la release `datos` y vuelve a publicar la web con el proceso **Publicar app**. Tarda menos de una hora.

## Cambiar o añadir normas

Edita `rules.json`. Las normas se aplican en el móvil a los datos ya calculados, así que un cambio en una norma se ve al volver a abrir la app, sin recalcular nada. Para otra región hay que añadirla en `regiones` (con su nombre en OSM), escribir sus reglas, ampliar `AREA` y `TOPE_NORTE` en `tools/precalcular.mjs` y volver a ejecutar **Datos de vivac**.

## Limitaciones conocidas

- La calidad depende de OpenStreetMap: un espacio protegido ausente o mal etiquetado no aparecerá.
- El límite del bosque es una estimación (bosque de OSM + cota de `rules.json`).
- Las normas son orientativas (revisadas a 02/01/2027). El vivac de emergencia siempre está permitido. En Salzburgo y Alta Austria los municipios pueden prohibir lo que la ley del Land permite.
- Maps.me debe estar instalado; si no, el botón abre su página en Google Play.

## Datos y créditos

Mapa base © colaboradores de OpenStreetMap (ODbL), servido por OpenFreeMap. Relieve: AWS Terrain Tiles (Mapzen). Datos: API Overpass sobre OpenStreetMap. Librería de mapa: MapLibre GL JS.
