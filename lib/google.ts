export type GoogleGenerationConfig = {
  model?: string
  temperature?: number
  maxTokens?: number
  baseUrl?: string
  timeoutMs?: number
  maxRetries?: number
  minBackoffMs?: number
  maxBackoffMs?: number
}

export type GoogleGenerationResult = {
  text: string
  model: string
  latencyMs: number
  retries: number
}

type GoogleErrorCode =
  | "GOOGLE_AUTH_ERROR"
  | "GOOGLE_RATE_LIMIT"
  | "GOOGLE_TIMEOUT"
  | "GOOGLE_UPSTREAM_ERROR"
  | "GOOGLE_BAD_REQUEST"

export class GoogleError extends Error {
  readonly code: GoogleErrorCode
  readonly status?: number
  readonly details?: unknown

  constructor(message: string, opts: { code: GoogleErrorCode; status?: number; details?: unknown }) {
    super(message)
    this.name = "GoogleError"
    this.code = opts.code
    this.status = opts.status
    this.details = opts.details
  }
}

function clampNumber(value: number | undefined, opts: { min: number; max: number; fallback: number }): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return opts.fallback
  return Math.min(opts.max, Math.max(opts.min, value))
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function backoffDelayMs(attempt: number, minBackoffMs: number, maxBackoffMs: number): number {
  const exp = minBackoffMs * Math.pow(2, Math.max(0, attempt - 1))
  const jitter = 0.75 + Math.random() * 0.5
  return Math.min(maxBackoffMs, Math.floor(exp * jitter))
}

function requireApiKey(): string {
  const apiKey = (process.env.GOOGLE_API_KEY ?? "").trim()
  if (!apiKey) {
    throw new GoogleError("Missing Google API key. Set GOOGLE_API_KEY in your server environment.", {
      code: "GOOGLE_AUTH_ERROR",
      status: 401,
    })
  }
  return apiKey
}

function coerceModelName(model: string | undefined): string {
  const envModel = process.env.GOOGLE_MODEL_NAME
  const effective = (model ?? envModel ?? "").trim()
  if (!effective) {
    throw new GoogleError("Missing Google model name. Set GOOGLE_MODEL_NAME or pass config.model.", {
      code: "GOOGLE_BAD_REQUEST",
    })
  }
  return effective
}

function parseRetryAfterMs(response: Response): number | null {
  const header = response.headers.get("retry-after")
  if (!header) return null
  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.floor(seconds * 1000)
  return null
}

function parseGeneratedText(payload: unknown): string {
  if (!payload || typeof payload !== "object") {
    throw new GoogleError("Unexpected Google AI response format.", {
      code: "GOOGLE_UPSTREAM_ERROR",
      details: payload,
    })
  }

  const record = payload as Record<string, unknown>
  const outputs = record.outputs
  if (!Array.isArray(outputs) || outputs.length === 0) {
    throw new GoogleError("Google AI returned no outputs.", {
      code: "GOOGLE_UPSTREAM_ERROR",
      details: payload,
    })
  }

  const first = outputs[0]
  if (!first || typeof first !== "object") {
    throw new GoogleError("Google AI returned invalid output payload.", {
      code: "GOOGLE_UPSTREAM_ERROR",
      details: payload,
    })
  }

  const text = outputs
    .map((item) => {
      if (!item || typeof item !== "object") return ""
      const rec = item as Record<string, unknown>
      return typeof rec.text === "string" ? rec.text.trim() : ""
    })
    .find((value) => Boolean(value))

  if (!text) {
    throw new GoogleError("Google AI returned empty text.", {
      code: "GOOGLE_UPSTREAM_ERROR",
      details: payload,
    })
  }

  return text
}

function buildPrompt(cleanedPrompt: string): string {
  return [
    "You are a cautious health education assistant.",
    "Respond with ONLY a single valid JSON object and no extra text (no markdown, no code fences).",
    "",
    cleanedPrompt,
  ].join("\n")
}

function resolveGoogleBaseUrl(configBaseUrl?: string): string {
  const candidate = (configBaseUrl ?? process.env.GOOGLE_BASE_URL ?? "").trim()
  const baseUrl = candidate || "https://generativelanguage.googleapis.com/v1beta"
  return baseUrl.replace(/\/+$/, "")
}

export async function generateGoogleResponse(
  prompt: string,
  config: GoogleGenerationConfig = {},
): Promise<GoogleGenerationResult> {
  const cleanedPrompt = typeof prompt === "string" ? prompt.trim() : ""
  if (!cleanedPrompt) {
    throw new GoogleError("Prompt must be a non-empty string.", { code: "GOOGLE_BAD_REQUEST" })
  }

  const apiKey = requireApiKey()
  const model = coerceModelName(config.model)

  const baseUrl = resolveGoogleBaseUrl(config.baseUrl)

  const timeoutMs = clampNumber(config.timeoutMs, { min: 3000, max: 60000, fallback: 30000 })
  const maxRetries = clampNumber(config.maxRetries, { min: 0, max: 6, fallback: 3 })
  const minBackoffMs = clampNumber(config.minBackoffMs, { min: 100, max: 10_000, fallback: 400 })
  const maxBackoffMs = clampNumber(config.maxBackoffMs, { min: 500, max: 60_000, fallback: 8_000 })

  const url = `${baseUrl}/interactions`

  let retries = 0

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const attemptStart = Date.now()
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs)

    try {
      if (attempt > 0) retries = attempt

      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({
          model,
          input: buildPrompt(cleanedPrompt),
        }),
        signal: controller.signal,
        cache: "no-store",
      })

      const latencyMs = Date.now() - attemptStart
      const payload = await response.json().catch(() => null)

      if (response.status === 401 || response.status === 403) {
        throw new GoogleError("Unauthorized: invalid GOOGLE_API_KEY or model access denied.", {
          code: "GOOGLE_AUTH_ERROR",
          status: response.status,
          details: payload,
        })
      }

      if (response.status === 400 || response.status === 404 || response.status === 422) {
        throw new GoogleError("Google AI rejected the request parameters.", {
          code: "GOOGLE_BAD_REQUEST",
          status: response.status,
          details: payload,
        })
      }

      if (response.status === 429) {
        if (attempt >= maxRetries) {
          throw new GoogleError("Rate limited by Google AI. Please retry later.", {
            code: "GOOGLE_RATE_LIMIT",
            status: 429,
            details: payload,
          })
        }
        const retryAfter = parseRetryAfterMs(response)
        const delay = retryAfter ?? backoffDelayMs(attempt + 1, minBackoffMs, maxBackoffMs)
        await sleep(delay)
        continue
      }

      if (!response.ok) {
        if ([500, 502, 503, 504].includes(response.status) && attempt < maxRetries) {
          const delay = backoffDelayMs(attempt + 1, minBackoffMs, maxBackoffMs)
          await sleep(delay)
          continue
        }

        throw new GoogleError("Google AI returned an upstream error.", {
          code: "GOOGLE_UPSTREAM_ERROR",
          status: response.status,
          details: payload,
        })
      }

      const text = parseGeneratedText(payload)
      console.info(`[google] success model=${model} latency=${latencyMs}ms retries=${retries}`)

      return {
        text,
        model,
        latencyMs,
        retries,
      }
    } catch (err: unknown) {
      clearTimeout(timeoutId)

      if (err instanceof GoogleError) {
        if (err.code === "GOOGLE_AUTH_ERROR" || err.code === "GOOGLE_BAD_REQUEST") {
          throw err
        }

        if (attempt >= maxRetries) {
          throw err
        }

        const delay = backoffDelayMs(attempt + 1, minBackoffMs, maxBackoffMs)
        await sleep(delay)
        continue
      }

      const isAbort = err instanceof Error && err.name === "AbortError"
      if (isAbort) {
        if (attempt >= maxRetries) {
          throw new GoogleError("Request to Google AI timed out.", { code: "GOOGLE_TIMEOUT", status: 504 })
        }
        const delay = backoffDelayMs(attempt + 1, minBackoffMs, maxBackoffMs)
        await sleep(delay)
        continue
      }

      if (attempt >= maxRetries) {
        const message = err instanceof Error ? err.message : String(err)
        throw new GoogleError("Unexpected error calling Google AI.", {
          code: "GOOGLE_UPSTREAM_ERROR",
          details: message,
        })
      }

      const delay = backoffDelayMs(attempt + 1, minBackoffMs, maxBackoffMs)
      await sleep(delay)
    } finally {
      clearTimeout(timeoutId)
    }
  }

  throw new GoogleError("Exhausted retries calling Google AI.", { code: "GOOGLE_UPSTREAM_ERROR" })
}
