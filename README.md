# PixelMart server

PixelMart is a marketplace for digital products from independent creators. This repository hosts its Express API and MongoDB integration.

## Run locally

Use Node.js 24 and pnpm. From the server directory, run the following in PowerShell.

```powershell
pnpm install --frozen-lockfile
Copy-Item .env.example .env
pnpm dev
```

The API listens on `http://127.0.0.1:5000` by default. Use `pnpm build` to compile the TypeScript server and `pnpm start` to run the compiled server.

| Variable | Purpose | Default |
| --- | --- | --- |
| `HOST` | Bind address. Set it to `0.0.0.0` when required by the hosting platform. | `127.0.0.1` |
| `PORT` | HTTP port | `5000` |
| `CLIENT_ORIGIN` | Exact origin of the client allowed by browser CORS | `http://localhost:3000` |
| `MONGODB_URI` | MongoDB connection string. Add credentials in `.env` or the hosting platform’s environment. | Unset |
| `MONGODB_DB` | Application database name | `pixelmart` |

You can use a local MongoDB instance with the example connection string or put your MongoDB Atlas connection string in `.env`. Git ignores `.env`.

## Health endpoints

| Endpoint | Response |
| --- | --- |
| `GET /health` | `200` while the HTTP server is running |
| `GET /ready` | `200` when MongoDB answers a ping, or `503` when the connection is unavailable or unconfigured |

## Packages

The server uses Express, the MongoDB Node.js driver, and `cors`. TypeScript and type definitions are development dependencies.
