# Deployment Instructions - Symptom Checker (Google Gemini + Redis Cache)

This repo runs as a single Next.js app (frontend + backend API route). The symptom analysis endpoint is:

- `POST /api/analyze` (Next.js server runtime)

It calls the Google Generative Language API and can optionally cache results in Redis.


## Required Environment Variables (Production)

- `GOOGLE_API_KEY` (required)
- `GOOGLE_MODEL_NAME` (required) e.g. `gemini-1.5-flash`


## Optional: Redis Cache (Recommended)

Caching reduces latency and avoids repeated LLM calls for the same symptom query.

- `REDIS_URL` (enables caching when set)
  - Local docker: `redis://localhost:6379/0`
  - Production: use a managed Redis (Upstash/Redis Cloud/etc) and set its URL
- `ANALYZE_CACHE_TTL_SECONDS` (default 86400)
- `ANALYZE_CACHE_ENABLED` (default enabled when `REDIS_URL` is set)

When caching is enabled, responses include an `x-cache` header:
- `HIT` cached response
- `MISS` generated response
- `BYPASS` caching disabled


## Deploy to Vercel (Recommended)

1) Import the repo into Vercel

2) Add environment variables:
- `GOOGLE_API_KEY`
- `GOOGLE_MODEL_NAME`
- (Optional) `REDIS_URL`, `ANALYZE_CACHE_TTL_SECONDS`

3) Deploy

Notes:
- Vercel does not run docker-compose services. For Redis on Vercel, you must use a managed Redis and set `REDIS_URL`.


## AWS Lambda + API Gateway (Optional)

This repo includes a Lambda handler at `lambda/analyze.ts`. When you set `ANALYZE_API_URL` in Vercel/Next.js, the Next.js route `POST /api/analyze` will proxy requests to your API Gateway endpoint.

If you see `502` from the browser for `/api/analyze`, and you're proxying to API Gateway, the `502` is usually coming from API Gateway (not the Next.js app) due to one of:
- Lambda timed out (Google API call took too long)
- API Gateway integration timeout
- "Malformed Lambda proxy response" (wrong response shape)
- Missing Lambda invoke permissions for API Gateway

Recommended API Gateway configuration:
- Use HTTP API (v2) or REST API with *Lambda proxy integration*
- Route: `POST /analyze` -> Lambda integration
- Integration timeout: keep within 29s for HTTP API; set Lambda timeout accordingly

Recommended Lambda environment variables:
- `GOOGLE_API_KEY` (required)
- `GOOGLE_MODEL_NAME` (required)
- `ANALYZE_TIMEOUT_MS=25000` (recommended for API Gateway time budgets)
- `GOOGLE_MAX_RETRIES=1` (optional; reduce retries to avoid long tail latency)

If 502 persists, check:
- CloudWatch logs for the Lambda function (exceptions, timeouts)
- API Gateway logs for "integration error" or "malformed proxy response"


## Local “Production-like” Run (Redis + App)

Prerequisite: Docker Desktop must be running.

1) Start Redis
```
pnpm redis:up
```

2) Configure `.env.local`
```
REDIS_URL=redis://localhost:6379/0
ANALYZE_CACHE_TTL_SECONDS=86400
```

3) Start the app
```
pnpm dev
```

4) Verify caching
- First request: `x-cache: MISS`
- Second request (same symptoms/model/settings): `x-cache: HIT`


## Troubleshooting

- Docker error `open //./pipe/dockerDesktopLinuxEngine`: Docker Desktop isn’t running. Start Docker Desktop, then retry `pnpm redis:up`.
- No caching even with `REDIS_URL`: check app logs for `[redis] connect_failed ...` and confirm your Redis URL is reachable from the deployment environment.
