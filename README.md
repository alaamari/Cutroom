# Cutroom

A local video-review workspace for sharing cuts, gathering timestamped notes, and exporting review reports.

## Run locally

Requires a recent Node.js release with `node:sqlite` (Node.js 22.13+; a current LTS is recommended).

```sh
node server.mjs
```

Open the localhost address printed in Terminal. Local storage is created when the app starts and is ignored by Git. Do not publish the data directory or use a public server for client footage without configuring access and HTTPS.

This source snapshot includes the standalone local app. It excludes the hosted production setup, review databases, uploads, and demo media.
