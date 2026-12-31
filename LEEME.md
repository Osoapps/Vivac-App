# Vivac Alpes

App web instalable para Android que muestra dónde se puede hacer vivac en los Alpes bávaros y Tirol. Cruza OpenStreetMap (espacios protegidos, bosque, glaciares, refugios), el relieve y las normas de `rules.json`, y funciona sin cobertura una vez preparada la zona.

## Publicarla (una vez, gratis, unos 10 minutos)

Hace falta alojarla en una web con HTTPS para que funcionen el GPS y el modo sin conexión. Con GitHub Pages, incluso desde el móvil:

1. Crea una cuenta en github.com y un repositorio nuevo, por ejemplo `vivac-alpes` (público).
2. En el repositorio: **Add file → Upload files** y sube todos los archivos de esta carpeta (no la carpeta, su contenido).
3. **Settings → Pages → Build and deployment → Source: Deploy from a branch**, rama `main`, carpeta `/ (root)`, **Save**.
4. En uno o dos minutos estará en `https://TU-USUARIO.github.io/vivac-alpes/`.
5. Abre ese enlace en Chrome para Android → menú ⋮ → **Instalar app** (o *Añadir a pantalla de inicio*). Pasa el enlace a tus amigos y que hagan lo mismo.

## Uso

1. **Con conexión**, acerca el mapa a la zona donde quieres dormir (máximo 600 km², por ejemplo 25 × 25 km) y pulsa **Preparar zona**. Descarga los datos de OpenStreetMap, el relieve y el mapa base de esa zona.
2. La app marca con números los **sitios de vivac**: lugares llanos junto a un sendero donde la norma lo permite (verde), lo permite con condiciones (ámbar) o pide permiso del propietario (naranja). El número es la **nota del sitio**, de 0 a 10, igual en todas las búsquedas: un sitio válido según la norma parte de un 5 (aprobado) y sube hasta 10 por lo llano que es (hasta 2), la superficie llana alrededor (1) y el agua cerca (hasta 2). Con «solo con permiso del propietario» la nota es solo la del terreno, como mucho un 4.
3. Arriba, **Buscar hasta**: elige a qué distancia del sendero buscar (de 50 a 300 m) y filtra por *Junto a agua*, *Muy llano* o *Cerca de refugio*. La sombra a lo largo de los senderos es la zona de búsqueda.
4. Toca un sitio para ver altitud, pendiente, distancia al sendero y al agua o refugio. **Ruta hasta aquí** calcula la ruta por senderos desde tu posición GPS (o desde el punto que toques en el mapa), con perfil de altitud, tiempo de marcha, hora del ocaso y los demás sitios por el camino.
5. Funciona **sin conexión** una vez preparada la zona. Cambia entre **Vivac** y **Tienda** arriba. En la leyenda puedes activar **Normativa por celdas** para ver la norma de cualquier punto.

## Cómo se eligen los sitios

- Se generan puntos cada 50 m a ambos lados de cada sendero (de 15 a 300 m) y se descartan los que tienen más de 15° de pendiente, están en bosque, glaciar o agua, o donde la norma no lo permite.
- Cada punto recibe su nota (norma, llano, superficie, agua). Se elige el de mejor nota (en empate, menos pendiente y más cerca del sendero), se descartan los que quedan a menos de 250 m y se repite.
- Las vías ferratas no cuentan como sendero para buscar sitios. La ruta evita T5, T6 y vías ferratas si hay alternativa. El tiempo de marcha sigue la norma DIN 33466 (4 km/h en llano, 300 m/h de subida, 500 m/h de bajada).
- Las zonas preparadas con versiones anteriores a la v5 no tienen todos los datos: bórralas y vuelve a prepararlas.

## Cómo decide

- La zona se divide en celdas de 250 m. Para cada una se calcula la región (Tirol, Baviera u otra), si está en bosque, glaciar o agua, qué espacios protegidos la cubren, la altitud y la pendiente.
- **Por encima del límite del bosque** = fuera de bosque en OSM **y** por encima de la cota de `rules.json` (1.800 m en Tirol, 1.700 m en Baviera; es una aproximación, ajústala si hace falta).
- Las reglas de `rules.json` se recorren en orden; gana la primera que encaja. Si ninguna encaja, sale **Sin datos**, nunca *Permitido*.
- Cerca de la frontera, cuando las muestras de región no coinciden, la celda queda como **Zona fronteriza** (gris).

## Cambiar o añadir normas

Edita `rules.json` en GitHub (icono del lápiz) y guarda. La app recoge el cambio la próxima vez que se abra con conexión, sin volver a preparar las zonas. Para otra región (Salzburgo, Vorarlberg…), añádela en `regiones` con su nombre en OSM (`osm_nombres`) y escribe sus reglas.

## Limitaciones conocidas

- La calidad depende de OpenStreetMap: un espacio protegido mal etiquetado o ausente no aparecerá. Las zonas de tranquilidad (Ruhegebiete) de Tirol están bastante completas en OSM, pero conviene comprobarlo.
- El límite del bosque es una estimación (bosque de OSM + cota).
- Las normas son orientativas y están revisadas a 19/12/2026. El vivac de emergencia siempre está permitido.
- Overpass, el servicio que sirve los datos de OSM, a veces está saturado: si falla, espera un minuto y repite.
- El mapa base sin conexión se guarda hasta el zoom 14. Si acercas más sin cobertura, verás el último nivel guardado.
- Fase 2 (rutas sugeridas hasta el punto de vivac) todavía no está incluida.

## Datos y créditos

Mapa base © colaboradores de OpenStreetMap (ODbL), servido por OpenFreeMap. Relieve: AWS Terrain Tiles (Mapzen). Datos de zona: API Overpass sobre OpenStreetMap. Librería de mapa: MapLibre GL JS.
