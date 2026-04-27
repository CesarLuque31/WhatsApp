# Workspace

Workspace es una aplicacion web ligera desarrollada en Node.js que actua como un panel de control para la gestion de WhatsApp utilizando la libreria `@whiskeysockets/baileys`.

El sistema provee una interfaz web para enviar mensajes masivos y extraer el historial de chats de forma automatizada.

## Caracteristicas Principales

- Autenticacion mediante codigo QR soportando la funcion multidispositivo de WhatsApp.
- Panel web local para gestionar envios y visualizar historiales.
- Modulo de difusion masiva: Envio de mensajes de texto e imagenes a multiples contactos simultaneamente.
- Soporte para plantillas de texto dinamicas (uso de la variable `{{nombre}}`).
- Modulo de extraccion: Permite listar los chats activos, filtrar por fechas y exportar historiales de conversacion completos en formato `.txt`.
- Simulacion de presencia humana (estados de escribiendo, pausas) para reducir riesgos de restricciones por parte de Meta.
- Segregacion de sesiones y cache aislada: Los mensajes cacheados se separan por numero de telefono para evitar la mezcla de datos al rotar cuentas.

## Requisitos

- Node.js (se recomienda la version 18 o superior)
- npm (gestor de paquetes de Node)

## Instalacion

1. Abre una terminal y posicionate dentro de la carpeta `Alejo`.
2. Instala las dependencias del proyecto ejecutando:

```bash
npm install
```

## Uso

1. Inicia el servidor ejecutando:

```bash
npm start
```

(o en su defecto, ejecuta `node index.js`).

2. En tu navegador web, ingresa a la siguiente ruta:

```text
http://localhost:3008
```

3. Escanea el codigo QR que aparecera en pantalla utilizando la opcion de "Dispositivos Vinculados" en tu aplicacion movil de WhatsApp.
4. Cuando el estado cambie a "Conectado", podras empezar a utilizar las funciones del panel.

## Estructura de Datos Locales

- `.baileys_auth_alejo/`: Directorio donde se almacenan las llaves de sesion y el estado de la autenticacion actual.
- `.baileys_messages_[NUMERO].json`: Archivo de cache temporal generado por el sistema que guarda el arbol de mensajes del numero autenticado para agilizar las descargas de historial.
- Al cerrar sesion desde el panel, el sistema elimina de forma automatica ambos elementos para garantizar privacidad entre sesiones.
