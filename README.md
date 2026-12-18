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

## Public product catalog

`GET /api/products` returns approved products from MongoDB along with `pagination.page`, `pagination.pageSize`, `pagination.total`, and `pagination.totalPages`. An empty match returns `products: []` and a total of zero.

| Query parameter | Behavior |
| --- | --- |
| `q` | Case-insensitive text search across names, descriptions, tags, creator names, software, categories, and file types |
| `category`, `fileType` | Exact category slug and file extension, such as `ui-kits` and `fig` |
| `minPrice`, `maxPrice` | Inclusive range on the current sale price. Use decimal amounts such as `19.99`. |
| `minRating` | Inclusive minimum average rating from `0` to `5` |
| `sort` | `newest` (default), `price-asc`, `price-desc`, or `best-selling` |
| `page`, `pageSize` | Defaults to page `1` and `12` items. Maximum page size is `50`. |

Example request

```text
GET /api/products?q=dashboard&category=ui-kits&maxPrice=25&sort=price-asc&page=1
```

`GET /api/products/:id` returns `{ product }` with the full description, preview images, tags, software, and file size. A valid ID for an absent or nonpublic product returns `404`. Invalid parameters return `400`, and a catalog with no database connection returns `503`.

The API reads the `products` collection. Product records use MongoDB ObjectIds, a lowercase `status` (`pending`, `approved`, `rejected`, or `archived`), and BSON dates for `createdAt` and `updatedAt`. Price fields returned by the API use integer minor units, so `19.99` is `1999`. A discount of `0` represents a free promotion. Unrated products use an average rating of `0`. Public responses include the creator’s ID and display name and exclude private product files and storage information.

## Packages

The server uses Express, the MongoDB Node.js driver, and `cors`. TypeScript and type definitions are development dependencies.
