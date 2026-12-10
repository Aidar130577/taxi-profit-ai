import { dispatch } from "./dispatcher.ts";
import { isProbeModel, probeGemini } from "./gemini.ts";
import {
  almatyPoint,
  tomTomProvider,
  tomTomRoute,
  validMetrics,
} from "./route.ts";

const routeProvider = "tomtom-orbis-routing";
const json = (status: number, payload: unknown) =>
  Response.json(payload, { status, headers: { "Cache-Control": "no-store" } });

async function smallJson(
  request: Pick<Request, "body">,
  signal: AbortSignal,
  maxBytes = 1024,
): Promise<Record<string, unknown>> {
  const reader = request.body?.getReader();
  if (!reader) throw new Error("EMPTY_BODY");
  const abort = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    let length = 0;
    let text = "";
    const decoder = new TextDecoder("utf-8", { fatal: true });
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      length += value.length;
      if (length > maxBytes) throw new Error("BODY_TOO_LARGE");
      text += decoder.decode(value, { stream: true });
    }
    const body: unknown = JSON.parse(text + decoder.decode());
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new Error("INVALID_BODY");
    }
    return body as Record<string, unknown>;
  } finally {
    signal.removeEventListener("abort", abort);
    void reader.cancel().catch(() => {});
  }
}

const url = Deno.env.get("SUPABASE_URL");
const publishableKey = Deno.env.get("SUPABASE_ANON_KEY");
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

export async function handle(request: Request): Promise<Response> {
  const start = performance.now();
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(2500)]);
  if (request.method !== "POST") return json(405, { code: "POST_REQUIRED" });
  // Reject unsupported media before authentication or quota consumption.
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return json(415, { code: "JSON_REQUIRED" });
  }
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > 1024)) {
    return json(413, { code: "BODY_TOO_LARGE" });
  }
  const authorization = request.headers.get("Authorization") ?? "";
  // Bound untrusted credentials before regex and upstream authentication.
  if (authorization.length > 8192) return json(401, { code: "AUTH_REQUIRED" });
  if (
    !/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(
      authorization,
    )
  ) {
    return json(401, { code: "AUTH_REQUIRED" });
  }
  if (!url || !publishableKey || !serviceKey) {
    return json(503, { code: "SERVICE_UNAVAILABLE" });
  }

  try {
    // Parse the bounded body before upstream authentication to reject malformed requests locally.
    let body: Record<string, unknown>;
    try {
      body = await smallJson(request, signal);
    } catch {
      return signal.aborted
        ? json(504, { code: "DEADLINE" })
        : json(400, { code: "INVALID_REQUEST" });
    }
    // Reject invalid operation shapes locally, before consuming Auth capacity.
    const probeRequest = body.operation === "probe" &&
      Object.keys(body).length === 2 && isProbeModel(body.model);
    const routeOrderId = body.orderId;
    const validOrderId = typeof routeOrderId === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(routeOrderId);
    const routeFrom = body.from;
    const routeTo = body.to;
    if (!probeRequest && (
      Object.keys(body).length !== (validOrderId ? 3 : 2) ||
      ("orderId" in body && !validOrderId) ||
      !almatyPoint(routeFrom) || !almatyPoint(routeTo) ||
      (routeFrom.lat === routeTo.lat && routeFrom.lon === routeTo.lon)
    )) return json(400, { code: "INVALID_ENDPOINTS" });
    const auth = await fetch(`${url}/auth/v1/user`, {
      headers: { apikey: publishableKey, Authorization: authorization },
      redirect: "error",
      signal,
    });
    if (!auth.ok) {
      void auth.body?.cancel().catch(() => {});
      const authRejected = auth.status === 401 || auth.status === 403;
      return json(authRejected ? 401 : 503, {
        code: authRejected ? "AUTH_REQUIRED" : "SERVICE_UNAVAILABLE",
      });
    }
    const user = await smallJson(auth, signal, 65536);
    const metadata = user.app_metadata as Record<string, unknown> | undefined;
    // A successful auth response must identify a real UUID, not an arbitrary string.
    const validUserId = typeof user.id === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(user.id);
    signal.throwIfAborted();
    if (
      !validUserId || user.is_anonymous !== false ||
      metadata?.taxi_v56 !== true
    ) return json(403, { code: "ROUTE_ACCESS_DENIED" });

    const reserve = async (
      provider: string,
      quotaSignal: AbortSignal,
    ): Promise<boolean> => {
      const response = await fetch(`${url}/rest/v1/rpc/taxi_v56_reserve`, {
        method: "POST",
        signal: quotaSignal,
        redirect: "error",
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ p_provider: provider }),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return false;
      }
      // The quota RPC must return exactly a small JSON boolean; reject malformed or oversized replies.
      const reader = response.body?.getReader();
      if (!reader) return false;
      const cancel = () => void reader.cancel().catch(() => {});
      quotaSignal.addEventListener("abort", cancel, { once: true });
      let raw = "";
      let bytes = 0;
      const decoder = new TextDecoder("utf-8", { fatal: true });
      try {
        quotaSignal.throwIfAborted();
        while (true) {
          const { done, value } = await reader.read();
          quotaSignal.throwIfAborted();
          if (done) break;
          bytes += value.length;
          if (bytes > 32) return false;
          raw += decoder.decode(value, { stream: true });
        }
        raw += decoder.decode();
      } finally {
        quotaSignal.removeEventListener("abort", cancel);
        cancel();
      }
      const allowed = raw.trim() === "true";
      quotaSignal.throwIfAborted();
      signal.throwIfAborted();
      return allowed;
    };

    // Separate synthetic capability probe. Order data never goes to Gemini.
    if (
      body.operation === "probe" && Object.keys(body).length === 2 &&
      isProbeModel(body.model)
    ) {
      if (metadata?.taxi_v56_operator !== true) {
        return json(403, { code: "PROBE_ACCESS_DENIED" });
      }
      const model = body.model;
      const result = await probeGemini(
        model,
        signal,
        () => reserve(model, signal),
      );
      signal.throwIfAborted();
      if (performance.now() - start >= 2500) {
        return json(504, { code: "DEADLINE" });
      }
      return json(result.valid ? 200 : 503, result);
    }

    const { from, to, orderId } = body;
    const detailed = typeof orderId === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
        .test(orderId);
    if (
      Object.keys(body).length !== (detailed ? 3 : 2) ||
      ("orderId" in body && !detailed) || !almatyPoint(from) ||
      !almatyPoint(to) ||
      (from.lat === to.lat && from.lon === to.lon)
    ) return json(400, { code: "INVALID_ENDPOINTS" });
    // Requesting live traffic is not evidence of regional live coverage.
    // Fail closed until coverage has been verified for this deployment.
    if (Deno.env.get("TOMTOM_ALMATY_LIVE_COVERAGE_VERIFIED") !== "true") {
      return json(503, { code: "LIVE_TRAFFIC_UNVERIFIED" });
    }
    const key = Deno.env.get("TOMTOM_API_KEY");
    // A regional coverage flag is not per-route evidence. Until the provider
    // supplies verifiable live-data provenance, the Android contract must
    // explicitly reject the estimate rather than infer confirmation.
    const liveTrafficConfirmed = false; // No provider-attested live provenance yet.
    const gate = {
      freeTierVerified: Boolean(key) &&
        Deno.env.get("TOMTOM_FREEMIUM_VERIFIED") === "true",
      billingDisabled:
        Deno.env.get("TOMTOM_BILLING_DISABLED_VERIFIED") === "true",
      privacyVerified: Deno.env.get("TOMTOM_PRIVACY_VERIFIED") === "true",
      reserve: (quotaSignal: AbortSignal) =>
        reserve(routeProvider, quotaSignal),
    };
    // Reject an unavailable map before consuming any AI quota.
    if (!gate.freeTierVerified || !gate.billingDisabled || !gate.privacyVerified) {
      return json(503, { code: "MAP_PROVIDER_UNVERIFIED" });
    }
    // Until per-route provenance is implemented, avoid consuming either quota
    // for an estimate the Android client must reject. Operator probes remain available.
    if (!liveTrafficConfirmed) return json(503, { code: "LIVE_TRAFFIC_UNVERIFIED" });
    // Require a successful, privacy-preserving online AI tool call
    // before dispatching the map tool. No order coordinates go to Gemini.
    const aiModel = "gemini-2.5-flash-lite";
    const ai = await probeGemini(aiModel, signal, () => reserve(aiModel, signal), true);
    signal.throwIfAborted();
    if (performance.now() - start >= 2500) {
      return json(504, { code: "DEADLINE" });
    }
    if (!ai.valid) return json(503, { code: "ONLINE_AI_UNAVAILABLE" });
    const deadline = start + 2500;
    // Do not dispatch a map request if the AI gate exhausted the shared budget.
    if (performance.now() >= deadline) {
      return json(504, { code: "DEADLINE" });
    }
    const provider = tomTomProvider(key ?? "", gate);
    const result = detailed
      ? await dispatch(
        [{
          ...provider,
          run: (providerSignal) =>
            provider.route({ from, to, orderId }, providerSignal),
        }],
        deadline,
        signal,
      )
      : await dispatch(
        [{
          ...gate,
          id: routeProvider,
          run: (providerSignal) =>
            tomTomRoute(key ?? "", from, to, providerSignal),
          validate: validMetrics,
        }],
        deadline,
        signal,
      );
    if (!result.ok) {
      const expired = signal.aborted || performance.now() >= deadline;
      return json(expired ? 504 : 503, { code: expired ? "DEADLINE" : result.code });
    }
    // Never return a successful route after the shared deadline.
    signal.throwIfAborted();
    if (performance.now() - start >= 2500) {
      return json(504, { code: "DEADLINE" });
    }
    return json(200, {
      ...result.value,
      provider: result.provider,
      trafficMode: "live_requested",
      liveTrafficConfirmed,
      elapsedMs: Math.round(performance.now() - start),
    });
  } catch {
    return signal.aborted
      ? json(504, { code: "DEADLINE" })
      : json(503, { code: "SERVICE_UNAVAILABLE" });
  }
}

if (import.meta.main) Deno.serve(handle);
