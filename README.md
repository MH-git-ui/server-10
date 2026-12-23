# PixelMart — Digital Product Marketplace API

PixelMart is a marketplace for digital products from independent creators. This repository hosts its Express API and MongoDB integration.

The client and Express API are deployed on Render. [Live PixelMart](https://pixelmart-a10-mh.onrender.com/) · [API health](https://pixelmart-a10-mh-api.onrender.com/health) · [Client repository](https://github.com/MH-git-ui/Assignment-10)

## Features

- Public catalog search, active category options, product details, storefronts, and Gemini recommendations.
- Better Auth sessions with Buyer, Seller, and Admin permissions and account blocking.
- Seller applications, product moderation, managed categories, private uploads, and sales reports.
- Stripe Checkout verification, paid-order downloads, verified reviews, and admin order and payment audits.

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
| `PRIVATE_PRODUCT_DIR` | Private digital product file storage directory | `private-products` |
| `PRIVATE_PRODUCT_STORAGE` | Set to `mongodb` on a host with an ephemeral filesystem | `disk` |
| `BETTER_AUTH_SECRET` | Random persistent signing secret for Better Auth | Unset |
| `MONGODB_AUTH_TRANSACTIONS` | Set to `true` for a replica set or sharded deployment | `false` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Optional Google OAuth credentials. Set both to enable Google sign-in. | Unset |
| `GEMINI_API_KEY` | Server-side Google AI Studio API key for product recommendations | Unset |
| `GEMINI_MODEL` | Gemini model used for recommendations | `gemini-3.5-flash-lite` |

You can use a local MongoDB instance with the example connection string or put your MongoDB Atlas connection string in `.env`. Git ignores `.env`.

## Authentication

Generate `BETTER_AUTH_SECRET` once per environment and set it in the server environment.

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

Better Auth runs on `/api/auth` and uses its MongoDB adapter for users, linked credentials, and sessions. Set `CLIENT_ORIGIN` to the actual browser-facing client origin. The Next.js client forwards its same-origin auth requests to Express, which handles password hashing and session cookies. Every public registration starts with the `buyer` role. Use the original sign-in method for an existing email.

### Protected dashboard API

| Endpoint | Required role |
| --- | --- |
| `GET /api/dashboard/session` | Any active authenticated user |
| `GET /api/dashboard/buyer` | Buyer |
| `GET /api/dashboard/seller` | Seller |
| `GET /api/dashboard/admin` | Admin |

These endpoints use Better Auth to verify the session against MongoDB on each request. The reusable `verifyToken` middleware sets `response.locals.user` from the verified session, and `verifyBuyer`, `verifySeller`, and `verifyAdmin` enforce the specific role. Missing, invalid, or expired sessions return `401`. Wrong roles or blocked accounts return `403`. Authentication outages return `503`. Session identity, role, and account status come from the server. Newly registered accounts have the `buyer` role and `active` status, including Google registrations. Existing users without an account status are considered active. Changes to account roles and status take effect on the next protected request.

New protected resource endpoints should use the verified user's ID for ownership checks and the corresponding role middleware. The current dashboard endpoints return only the verified user's profile information.

### Seller applications

| Route | Access |
| --- | --- |
| `GET /api/seller-applications/me` | Buyer or Seller, their own application |
| `POST /api/seller-applications/me` | Active Buyer; submit store name, description, and optional portfolio URL |
| `GET /api/seller-applications?status=pending&page=1` | Admin; list applications by status (`pending`, `approved`, `rejected`, or `all`) |
| `POST /api/seller-applications/:applicantId/decision` | Admin; review a specific pending application with its `applicationId`, `decision` and rejection `reason` |

Applications are embedded in the Better Auth `user` document. Approval sets the application status and changes the account role to `seller` atomically. Rejection preserves the Buyer role and stores the reason. A rejected applicant can submit a revised application with a new ID. Duplicate submissions and decisions against a stale application return `409`. New seller application data comes from validated application fields and the verified session.

### Seller product submission

`GET /api/seller/products/options` returns active MongoDB categories, permitted file extensions, and the 10 MB upload limit. `POST /api/seller/products` accepts one `productFile` multipart attachment along with store product details and a `submissionKey` UUID used for retry protection. The server derives the seller from their verified account and approved store application, validates the category, prices, URLs, tags, file extension and file signature, and creates a `pending` product. Only approved products are returned by the public catalog.

The digital file uses a random storage key, and the product record stores that key and the original file name. The public API excludes both. Local storage uses a private directory outside the client. For deployment on an ephemeral filesystem, set `PRIVATE_PRODUCT_STORAGE=mongodb` to store files in the private `private_product_files` collection. Keep the same storage backend across deployments so existing purchases can locate their files. The upload endpoint accepts ZIP, FIG, PDF, EPUB, PNG, JPEG, SVG, PSD, and PPTX files up to 10 MB. Product files are never extracted or executed by the upload handler.

### Product management and review

Admins can list and view all active management records through `GET /api/admin/products` and `GET /api/admin/products/:id`. Sellers can use `GET /api/seller/products` and `GET /api/seller/products/:id` for their own products. Both lists accept `status=all|pending|approved|rejected|archived`, `q`, and `page`. The detail response includes product metadata, rating, sales, and the current moderation reason. Private storage fields are excluded.

An Admin can send `POST /api/admin/products/:id/moderate` with `action` (`approve`, `reject`, `archive`, or `delete`), `expectedStatus`, `expectedRevision`, and a rejection `reason` when applicable. A conditional MongoDB update checks both status and revision to prevent concurrent or stale review decisions. Approval makes a product public, while rejection and archiving remove it from the public catalog. Deleting sets an archival status and `deletedAt`, removes the listing from management and the catalog, and preserves the underlying private asset and record for purchase history. Subsequent Seller edits should increment the product revision.

To provision an Admin for development or initial deployment, register an account you control and run the following command from the trusted server environment with database access. The role assignment is made directly by the server operator.

```powershell
pnpm grant-admin your-account@example.com
```

For Google sign-in, register `${CLIENT_ORIGIN}/api/auth/callback/google` as the authorized redirect URI in Google Cloud. For local development this is `http://localhost:3000/api/auth/callback/google`.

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

## Stripe Checkout

Set `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` in the server's private `.env` file. For local development, use a Stripe sandbox secret key and run the Stripe CLI to forward events to the Express server.

```powershell
stripe listen --events checkout.session.completed,checkout.session.async_payment_succeeded,checkout.session.async_payment_failed,checkout.session.expired --forward-to http://127.0.0.1:5000/api/payments/stripe/webhook
```

Copy the signing secret printed by the CLI into `STRIPE_WEBHOOK_SECRET` and restart the server. For a deployed API, register its public HTTPS `/api/payments/stripe/webhook` endpoint in Stripe and configure that endpoint's signing secret. Use the same two-decimal currency in the client and server `PIXELMART_CURRENCY` settings (USD by default). See the [Stripe Checkout fulfillment guide](https://docs.stripe.com/checkout/fulfillment) and [test payment instructions](https://docs.stripe.com/testing).

Authenticated Buyers start or resume payment using `POST /api/buyer/checkout/orders/:id/pay`. The backend creates a hosted Stripe Checkout session from the saved and revalidated order, and uses an idempotency key and a unique active-payment index to prevent repeated or overlapping checkout sessions. The owner may verify the returned session through `/verify` or cancel an open attempt through `/cancel` under the same order route. The server verifies the session association, amount, currency and status against the order. Signed webhooks also perform verification when the Buyer does not return to the site. Successful payments atomically mark the order paid, then apply sales counts and remove purchased items from the Buyer cart with retry-safe updates. Payment references and attempt histories are stored on the order.

The payment gateway is disabled until both Stripe credentials are configured.

## Packages

| Packages | Purpose |
| --- | --- |
| `express`, `cors` | HTTP API and allowed origins |
| `mongodb` | Data storage, aggregation and indexes |
| `better-auth`, `@better-auth/mongo-adapter` | Sessions and MongoDB-backed authentication |
| `multer` | Product file uploads |
| `stripe` | Checkout and webhook verification |
| `typescript`, `@types/node`, `@types/express`, `@types/cors`, `@types/multer` | Type checking and development types |
