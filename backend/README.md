# DBMS Gateway

Centralized Node.js gateway for managing reusable MySQL connection pools across multiple apps.

## Setup

```bash
cp .env.example .env
npm install
npm run dev
```

Backend API: `http://localhost:4000`

If `PORT` is set in your `.env`, use that port instead. The frontend dashboard lives in `../frontend`.

Default development login:

- Email: `admin@example.com`
- Password: `change-me-now`

Change `JWT_SECRET`, `ENCRYPTION_KEY`, and admin credentials before real use.

## Backend Metadata Database

The backend now has its own DB connection file:

```bash
src/config/db.js
```

Configure it with:

```bash
DBMS_DB_HOST=localhost
DBMS_DB_PORT=3306
DBMS_DB_NAME=dbms_gateway
DBMS_DB_USER=root
DBMS_DB_PASSWORD=
DBMS_DB_CONNECTION_LIMIT=10
```

Run `migrations/001_create_dbms_gateway.sql` against `DBMS_DB_NAME`.

You can test that connection with:

```bash
GET /health/db
```

The backend initializes this schema at startup and stores projects, encrypted credentials, API key hashes, admins, logs, connection events, and query activity in MySQL.

## Project image uploads

The gateway accepts project-key-authenticated image uploads and stores files in
`backend/uploads/<site-id>-<project-id>/` by default. Change `UPLOADS_DIR` to
choose another local directory. That directory must be on persistent storage;
ephemeral serverless filesystems will lose images after a restart or deploy.

Set `DBMS_PUBLIC_URL` to the public origin of the gateway (for example
`https://api.example.com`) so returned image URLs are absolute. If it is unset,
the gateway returns a URL path that consuming apps can resolve against
`DBMS_URL`.

The API accepts JPEG, PNG, WebP, or GIF files up to 5 MiB by default. The
`MAX_IMAGE_UPLOAD_BYTES` setting changes the limit.

- `POST /gateway/files` — multipart field `image`; requires `x-site-id` and
  `x-api-key`.
- `GET /gateway/files?limit=100` — list the authenticated project's images.
- `DELETE /gateway/files/:fileId` — delete an image belonging to that project.
- `GET /gateway/files/:fileId` — public image delivery URL. The random file ID
  acts as a read capability; keep it private if the image should not be public.

The shop example shows the consuming-backend flow. In a Node.js server:

```js
const fs = require("node:fs/promises");

const image = await db.uploadImage(await fs.readFile(filePath), {
  filename: "product.png",
  contentType: "image/png"
});

await db.query("UPDATE products SET image_file_id = ?, image_url = ? WHERE id = ?", [
  image.id,
  new URL(image.url, process.env.DBMS_URL).toString(),
  productId
]);

await db.deleteImage(image.id);
```

The shop's database stores the returned ID/URL on its product record; image
bytes stay in gateway storage. Do not expose the project's API key to browser
code.

## Project Connector

Each consuming app only needs `SITE_ID`, `API_KEY`, and `DBMS_URL`.

Use the installable `diamond-sql` client; do not import files from the backend app.

```js
const { connectProject } = require("diamond-sql");

const db = connectProject(process.env.SITE_ID, {
  apiKey: process.env.API_KEY,
  dbmsUrl: process.env.DBMS_URL
});

const rows = await db.query("SELECT * FROM users WHERE id = ?", [userId]);
```

## API Overview

- `POST /api/auth/login`
- `GET /api/projects`
- `POST /api/projects`
- `PUT /api/projects/:siteId`
- `DELETE /api/projects/:siteId`
- `POST /api/projects/:siteId/keys`
- `DELETE /api/projects/:siteId/keys/:keyId`
- `GET /api/monitor/status`
- `GET /api/monitor/logs`
- `POST /gateway/query`
- `POST /gateway/transactions`
- `POST /gateway/transactions/:id/query`
- `POST /gateway/transactions/:id/commit`
- `POST /gateway/transactions/:id/rollback`
- `GET /gateway/status`
- `POST /gateway/files`
- `GET /gateway/files`
- `GET /gateway/files/:fileId`
- `DELETE /gateway/files/:fileId`

Gateway requests require:

- `x-site-id`
- `x-api-key`

Transactions hold one database connection on the Gateway for the entire
transaction. The Gateway automatically rolls them back after five minutes of
inactivity, when the requesting client disconnects during an operation, or
when a transaction query fails. Use `db.beginTransaction()` from the Node
client for the corresponding `query()`, `commit()`, and `rollback()` methods.
Transaction sessions are process-local, so all requests in a transaction must
reach the same Gateway instance; configure session affinity when running
multiple Gateway instances.

## Migrations

The DBMS metadata schema is in:

```bash
migrations/001_create_dbms_gateway.sql
```

The image metadata table is added by
`migrations/002_create_project_files.sql`. To apply it to a live metadata
database, select the database configured by `DBMS_DB_NAME` in your SQL client
and execute that file. Alternatively, run `npm run migrate` from `backend/`.
The migration does not copy image files; deploy the backend with persistent
storage mounted at `UPLOADS_DIR` before accepting uploads.

## Notes

Credentials are encrypted at rest in the `projects.encrypted_credentials` column using AES-256-GCM. API keys are shown once when generated and stored only as SHA-256 hashes.

## Test Project

A simple consuming app is available in:

```bash
../test/shop-backend
```
