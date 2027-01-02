# Utility Bills Backend

Node.js/Express backend for managing utility accounts and retrieving SBPDCL electricity account data. MongoDB stores users, utility accounts, and Playwright refresh snapshots.

## Technology

- Node.js and Express
- MongoDB and Mongoose
- JWT authentication
- Zod request validation
- Playwright
- Express Rate Limit

## Project Structure

```text
utility-bills-backend/
├── app.js
├── bin/www
├── package.json
├── .env.example
├── Dockerfile
├── config/env.js
├── db/mongo.js
├── middleware/auth.middleware.js
├── models/
│   ├── User.js
│   ├── UtilityAccount.js
│   └── UtilitySnapshot.js
├── providers/
│   ├── provider.interface.js
│   ├── provider.registry.js
│   └── sbpdcl.provider.js
├── routes/
│   ├── auth.js
│   └── utilities.js
├── services/
    ├── refreshQueue.service.js
    └── utilities.service.js
└── utils/
    ├── date.js
    └── utility.js
```

## Setup

```bash
npm install
cp .env.example .env
npm run dev
```

The server listens on `http://localhost:4000` by default.
Restart the server after changing CORS or JWT environment values.

## Environment Variables

| Variable                 | Required | Default           | Description                                                                         |
| ------------------------ | -------: | ----------------- | ----------------------------------------------------------------------------------- |
| `PORT`                   |       No | `4000`            | HTTP server port                                                                    |
| `NODE_ENV`               |       No | `development`     | Runtime environment                                                                 |
| `CORS_ORIGIN`            |       No | `*`               | Comma-separated allowed origins. Supports wildcards such as `https://*.netlify.app` |
| `MONGODB_URI`            |      Yes | -                 | MongoDB connection URI                                                              |
| `JWT_SECRET`             |      Yes | -                 | Secret used to sign and verify JWTs                                                 |
| `JWT_EXPIRES_IN`         |       No | `7d`              | JWT lifetime, such as `7d` or `24h`                                                 |
| `SBPDCL_PORTAL_URL`      |       No | SBPDCL portal URL | Portal used by Playwright                                                           |
| `CACHE_TTL_HOURS`        |       No | `6`               | Utility snapshot cache lifetime                                                     |
| `PLAYWRIGHT_CONCURRENCY` |       No | `1`               | Maximum concurrent Playwright jobs                                                  |
| `PLAYWRIGHT_DELAY_MS`    |       No | `2500`            | Delay after a successful refresh                                                    |
| `PLAYWRIGHT_TIMEOUT_MS`  |       No | `35000`           | Browser operation and refresh timeout                                               |
| `REFRESH_LOCK_SECONDS`   |       No | `300`             | Duration of the Playwright refresh lock                                             |

## Refresh Locks and Date Safety

Utility snapshot refreshes use `REFRESH_LOCK_SECONDS` to set `lockExpiresAt` and prevent concurrent refreshes for the same cache key.

The backend validates Date values before cache, lock, and snapshot writes. Invalid values such as `""`, `Invalid Date`, and non-finite numbers are stored as `null` instead. On startup, existing string-valued `lockExpiresAt`, `fetchedAt`, and `expiresAt` fields are cleaned up so old database documents cannot break account or refresh queries.

Refresh jobs support `wait: true` for callers that should await completion and `wait: false` or `async=true` for queue-only responses. A `finally` cleanup always attempts to set `lockExpiresAt` to `null`, including after successful scrapes and failed retries.

Utility account responses include both ISO timestamps and India-readable timestamps:

- `fetchedAt` / `cacheExpiresAt`: ISO 8601 values
- `fetchedAtReadable` / `cacheExpiresAtReadable`: human-readable `Asia/Kolkata` values
- `dataStatus`: `fresh`, `cached`, or `pending`
- `source`: `sbpdcl_portal`, `db_cache`, `db_stale_cache`, or `pending`
- `sourceLabel`: Human-readable description of where the returned data came from

`GET /api/utilities/accounts` normally reads account and snapshot data from MongoDB. If any account in the requested result has no sync timestamp or was last synced more than 8 hours ago, it refreshes all of the user's active accounts through Playwright, saves the snapshots to MongoDB, and returns the same response shape.

`POST /api/utilities/accounts` validates a new account through Playwright before creating it in MongoDB. If scraping fails or no account data is returned, the API responds with `400 Account number is invalid or could not be validated` and does not store the account or snapshot.

In normal account reads, `status` is `cached` for valid database cache data. It becomes `fresh` only when the response comes directly from a successful Playwright/SBPDCL portal refresh.

`POST /api/utilities/accounts/:accountId/refresh`, `POST /api/utilities/refresh-all`, and `GET /api/utilities/account/refreshData` trigger portal scrapes and update the MongoDB snapshot's `fetchedAt` and `expiresAt` values.

Each successful Playwright scrape also records the account's `availableBalance` in that account's `history`. History is grouped by India-local date (`DD/MM/YYYY`) and stores only the latest amount and timestamp for each date. Readings older than 30 days are pruned on the next successful scrape. Scheduled refreshes can call `GET /api/utilities/account/refreshData` to scrape every active account regardless of cache expiry.

Example account history:

```json
[
  {
    "date": "31/12/2026",
    "readings": [
      {
        "amount": 531.25,
        "time": "2026-12-31T09:30:00.000Z"
      }
    ]
  }
]
```

## CORS

Configure allowed browser origins with `CORS_ORIGIN`. Separate multiple origins with commas:

```env
CORS_ORIGIN=http://localhost:3000,https://*.netlify.app
```

Supported values:

- `*` allows all browser origins
- An exact origin such as `https://utility-bills.netlify.app`
- A wildcard origin such as `https://*.netlify.app`
- Multiple origins separated by commas

Examples:

```env
# Local development and Netlify
CORS_ORIGIN=http://localhost:3000,https://*.netlify.app

# A single deployed frontend
CORS_ORIGIN=https://utility-bills.netlify.app
```

Requests without an `Origin` header, such as server-to-server and Postman requests, are allowed. Requests from an origin outside `CORS_ORIGIN` receive a CORS rejection.

When deploying, set `CORS_ORIGIN` to the exact production frontend origin or restrict it with the Netlify wildcard. Avoid `*` in production if credentials or sensitive user data are used.

## Authentication

Protected endpoints require:

```http
Authorization: Bearer <jwt>
```

JWTs are returned by signup and login. The middleware sets `req.userId` and `req.user` from the token.

## API Routes

### Health

#### `GET /health`

Returns API, MongoDB, and refresh queue health.

Response `200`:

```json
{
  "status": "ok",
  "mongo": "UP",
  "queue": {
    "pending": 0,
    "size": 0,
    "inflightCount": 0
  }
}
```

`mongo` is `UP` when the Mongoose connection is ready and `DOWN` otherwise.

---

### Authentication

#### `POST /api/auth/signup`

Creates a user and returns a JWT.

Request:

```json
{
  "name": "Abhi Sonal",
  "email": "abhi@example.com",
  "password": "StrongPassword123"
}
```

Validation:

- `name`: 2–100 characters
- `email`: valid email, maximum 160 characters
- `password`: 8–128 characters

Responses:

- `201`: User created
- `400`: Validation failed
- `409`: Email already exists

Response `201`:

```json
{
  "token": "<jwt>",
  "user": {
    "id": "<userId>",
    "name": "Abhi Sonal",
    "email": "abhi@example.com"
  }
}
```

#### `POST /api/auth/login`

Authenticates a user and returns a JWT.

Request:

```json
{
  "email": "abhi@example.com",
  "password": "StrongPassword123"
}
```

Responses:

- `200`: Login successful
- `400`: Validation failed
- `401`: Invalid email or password

#### `GET /api/auth/me`

Protected. Returns the authenticated user.

```http
Authorization: Bearer <jwt>
```

Responses:

- `200`: User found
- `401`: Missing, expired, or invalid token
- `404`: User not found

#### `GET /api/profile`

Protected. Returns the profile, active utility accounts, and current/previous electricity recharge totals.

Electricity accounts include the account number, label, latest recharge amount, and latest recharge date. The `monthlyBill` array contains the latest six calendar months; entries older than six months are removed from stored monthly spending data.

Example response:

```json
{
  "profile": {
    "id": "<userId>",
    "name": "Abhi Sonal",
    "email": "abhi@example.com",
    "avatarUrl": "",
    "authProvider": "local",
    "role": "user"
  },
  "accountCount": 4,
  "accounts": [
    {
      "accountId": "<accountId>",
      "utilityType": "electricity",
      "provider": "sbpdcl",
      "accountNumber": "",
      "label": "Home main",
      "lastRecharge": 1000,
      "lastRechargeDate": "2026-12-17 12:38:23.0"
    }
  ],
  "monthlyBill": [
    {
      "month": "2026-11",
      "electricity": 1000,
      "total": 1000
    },
    {
      "month": "2026-12",
      "electricity": 1250,
      "total": 1250
    }
  ]
}
```

---

### Utilities

All utility routes require JWT authentication.

Supported providers:

| Utility type  | Provider |
| ------------- | -------- |
| `electricity` | `sbpdcl` |

Account number validation requires 6–20 digits.

#### `POST /api/utilities/accounts`

Creates or activates a utility account and queues an initial snapshot if needed.

Request:

```json
{
  "utilityType": "electricity",
  "provider": "sbpdcl",
  "accountNumber": "123456789",
  "label": "Home",
  "wait": false
}
```

Fields:

- `utilityType`: optional; defaults to `electricity`
- `provider`: optional; defaults to `sbpdcl`
- `accountNumber`: required; 6–20 digits
- `label`: optional; maximum 50 characters
- `wait`: optional; waits up to 40 seconds for the initial snapshot; defaults to `true`

Invalid account response `400`:

```json
{
  "error": "Account number is invalid or could not be validated"
}
```

The account is not created or reactivated in MongoDB when first-time Playwright validation fails or returns no account data.

Response `201`:

```json
{
  "account": {
    "_id": "<accountId>",
    "userId": "<userId>",
    "utilityType": "electricity",
    "provider": "sbpdcl",
    "accountNumber": "123456789",
    "label": "Home",
    "isActive": true
  },
  "snapshot": {
    "accountId": "<accountId>",
    "utilityType": "electricity",
    "provider": "sbpdcl",
    "accountNumber": "123456789",
    "label": "Home",
    "data": null,
    "fetchedAt": null,
    "cacheExpiresAt": null,
    "isStale": true,
    "source": "pending",
    "status": "queued",
    "lastError": null
  },
  "queued": true
}
```

#### `GET /api/utilities/accounts`

Lists active utility accounts and MongoDB snapshot data.
If any account in the result has not been synced for more than 8 hours (or has no sync timestamp), this endpoint waits for a Playwright refresh of all active accounts before returning.

Query parameters:

| Parameter    | Type    | Description                                       |
| ------------ | ------- | ------------------------------------------------- |
| `type`       | string  | Filter by utility type                            |
| `accountIds` | string  | Comma-separated account IDs                       |

Example:

```http
GET /api/utilities/accounts?type=electricity
Authorization: Bearer <jwt>
```

Response `200`:

```json
{
  "supportedTypes": ["electricity"],
  "ttlHours": 6,
  "accounts": [
    {
      "accountId": "<accountId>",
      "utilityType": "electricity",
      "provider": "sbpdcl",
      "accountNumber": "123456789",
      "label": "Home",
      "data": {
        "utilityType": "electricity",
        "provider": "sbpdcl",
        "accountNumber": "123456789",
        "consumerName": "Customer Name",
        "discomName": "SBPDCL",
        "divisionName": "Division",
        "subDivisionName": "Sub-Division",
        "consumerType": "Domestic",
        "connectionStatus": "Active",
        "availableBalance": 500,
        "outstandingAmount": 0,
        "payableAmount": 0,
        "billMonth": "December",
        "billIssueDate": "2026-12-01",
        "billDueDate": "2026-12-15",
        "lastRecharge": {
          "amount": 500,
          "collectionDate": "2026-12-01",
          "paymentMode": "UPI",
          "transactionId": "<transactionId>",
          "receiptNo": "<receiptNo>"
        }
      },
      "fetchedAt": "2026-12-26T12:00:00.000Z",
      "cacheExpiresAt": "2026-12-26T18:00:00.000Z",
      "isStale": false,
      "source": "db_cache",
      "status": "fresh",
      "lastError": null
    }
  ],
  "queue": {
    "pending": 0,
    "size": 0,
    "inflightCount": 0
  }
}
```

Account status values:

- `fresh`: Snapshot exists and is within the cache TTL
- `stale_refreshing`: Snapshot is stale and refresh was requested
- `queued`: Refresh job is queued
- `refreshing`: Playwright job is currently running
- `failed`: Refresh failed

Snapshot source values:

- `db_cache`: Fresh cached snapshot
- `db_stale_cache`: Stale cached snapshot
- `pending`: No fetched snapshot is available

#### `GET /api/utilities/account/refreshData`

Refreshes every active account belonging to the authenticated user, waits for Playwright, and updates each snapshot's sync (`fetchedAt`) and expiration (`expiresAt`) timestamps in MongoDB. Returns a simple array with the account number, available/remaining balance, and India-readable sync time.

Example:

```http
GET /api/utilities/account/refreshData
Authorization: Bearer <jwt>
```

Response `200`:

```json
[
  {
    "accountNumber": "123456789",
    "remainingAmount": 500,
    "syncDateTimeReadable": "26/12/2026, 05:30:00 pm IST"
  }
]
```

An empty array is returned when the user has no active accounts. A failed refresh returns `502`.

#### `POST /api/utilities/accounts/:accountId/refresh`

Manually refreshes one account. Refresh bypasses the cache TTL and is rate-limited. By default, the endpoint waits for the Playwright scrape and returns `200` with the refreshed account.

Send `async=true` in the query or request body to queue the refresh and return `202` without waiting.

Response `202`:

```json
{
  "accountId": "<accountId>",
  "queued": true,
  "queue": {
    "pending": 0,
    "size": 1,
    "inflightCount": 1
  }
}
```

Responses:

- `200`: Refresh completed and updated account data returned
- `202`: Refresh queued asynchronously
- `404`: Account not found or inactive
- `429`: Refresh rate limit exceeded

Rate limit:

- 15 requests
- 5-minute window
- Per IP address

#### `GET /api/utilities/accounts/:accountId/details`

Returns the account number, latest cached consumer name and available balance, and the account's stored 30-day balance history. This endpoint reads from MongoDB and does not trigger a Playwright scrape.

Response `200`:

```json
{
  "accountNumber": "2161004595",
  "consumerName": "Customer Name",
  "availableBalance": 537.57,
  "history": [
    {
      "date": "31/12/2026",
      "readings": [
        {
          "amount": 537.57,
          "time": "2026-12-31T03:30:00.000Z"
        }
      ]
    }
  ]
}
```

Responses:

- `400`: Invalid account ID
- `401`: Missing or invalid JWT
- `404`: Account not found or inactive

#### `DELETE /api/utilities/accounts/:accountId`

Soft-deletes an account by setting `isActive` to `false`. It does not delete database records.

Example:

```javascript
await fetch(`/api/utilities/accounts/${accountId}`, {
  method: "DELETE",
  headers: {
    Authorization: `Bearer ${token}`,
  },
});
```

Response `200`:

```json
{
  "removed": true,
  "accountId": "<accountId>"
}
```

Responses:

- `200`: Account deactivated
- `404`: Account not found
- `401`: Missing or invalid JWT

The following alias is also available:

```http
DELETE /api/utilities/accounts/:accountId/delete
```

Both delete routes require authentication, validate the account ID, and only deactivate accounts owned by the authenticated user. They work with all utility types and providers.

## Error Responses

Validation and route errors use JSON:

```json
{
  "error": "Utility account not found"
}
```

Zod validation responses contain an Express/Zod error object:

```json
{
  "error": {
    "formErrors": [],
    "fieldErrors": {}
  }
}
```

Unknown routes return `404`:

```json
{
  "error": "Route not found"
}
```

## Docker

Build and run:

```bash
docker build -t utility-bills-backend .
docker run --env-file .env -p 4000:4000 utility-bills-backend
```
