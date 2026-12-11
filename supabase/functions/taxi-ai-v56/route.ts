import type { Provider } from "./dispatcher.ts";

export type Point = { lat: number; lon: number };

export type RouteMetrics = {
  distanceMeters: number;
  durationSeconds: number;
  trafficDelaySeconds: number;
};

export type RouteProviderId =
  | "tomtom-orbis-routing"
  | "graphhopper"
  | "valhalla"
  | "osrm";

export type RoadData = "live_requested" | "historical" | "static";

export type RouteRequest = { orderId: string; from: Point; to: Point };

export type RouteResult = RouteMetrics & {
  orderId: string;
  source: RouteProviderId;
  geometry: Point[];
  roadData: RoadData;
  receivedAt: string;
  confidence: "provider_validated";
};

export type RouteProvider = Omit<Provider<RouteResult>, "run" | "id"> & {
  id: RouteProviderId;
  route: (request: RouteRequest, signal: AbortSignal) => Promise<RouteResult>;
};

export function almatyPoint(value: unknown): value is Point {
  if (typeof value !== "object" || value === null) return false;
  const point = value as Partial<Point>;
  return Object.keys(point).length === 2 &&
    typeof point.lat === "number" && point.lat >= 42.9 && point.lat <= 43.6 &&
    typeof point.lon === "number" && point.lon >= 76.45 && point.lon <= 77.5;
}

export async function tomTomRoute(
  key: string,
  from: Point,
  to: Point,
  signal: AbortSignal,
  request = fetch,
): Promise<RouteMetrics> {
  // Validate endpoint geometry on the minimal Android metrics path as well.
  const route = await fetchTomTom(key, from, to, signal, true, request);
  return route.metrics;
}

async function fetchTomTom(
  key: string,
  from: Point,
  to: Point,
  signal: AbortSignal,
  includeGeometry: boolean,
  request = fetch,
): Promise<{ metrics: RouteMetrics; geometry: Point[] }> {
  if (
    !almatyPoint(from) || !almatyPoint(to) ||
    (from.lat === to.lat && from.lon === to.lon)
  ) {
    throw new Error("INVALID_ROUTE_POINTS");
  }
  signal.throwIfAborted();
  const response = await request(
    "https://api.tomtom.com/maps/orbis/routing/routes/calculate",
    {
      method: "POST",
      signal,
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        "TomTom-Api-Version": "3",
        "TomTom-Api-Key": key,
        "Attributes": includeGeometry
          ? "routes.summary,routes.legs.path"
          : "routes.summary",
      },
      body: JSON.stringify({
        routePlanningLocations: {
          origin: { type: "Point", coordinates: [from.lon, from.lat] },
          destination: { type: "Point", coordinates: [to.lon, to.lat] },
        },
        travelMode: "car",
        traffic: "live",
      }),
    },
  );
  if (!response.ok) {
    // Do not let upstream error-body cancellation consume the route deadline.
    void response.body?.cancel().catch(() => {});
    throw new Error("ROUTE_PROVIDER_UNAVAILABLE");
  }
  // Bound untrusted upstream payloads before JSON parsing.
  const reader = response.body?.getReader();
  if (!reader) throw new Error("EMPTY_ROUTE_RESPONSE");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let raw = "";
  let bytes = 0;
  const abort = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 2_000_000) throw new Error("ROUTE_RESPONSE_TOO_LARGE");
      raw += decoder.decode(value, { stream: true });
    }
    raw += decoder.decode();
  } finally {
    signal.removeEventListener("abort", abort);
    void reader.cancel().catch(() => {});
  }
  signal.throwIfAborted();
  const data = JSON.parse(raw);
  signal.throwIfAborted();
  const routes = data?.routes;
  if (!Array.isArray(routes) || routes.length !== 1) {
    throw new Error("INVALID_ROUTE");
  }
  // Reject malformed route objects before extracting provider metrics.
  if (typeof routes[0] !== "object" || routes[0] === null || Array.isArray(routes[0])) {
    throw new Error("INVALID_ROUTE");
  }
  const summary = routes[0]?.summary;
  if (typeof summary !== "object" || summary === null || Array.isArray(summary)) {
    throw new Error("INVALID_ROUTE");
  }
  const result: RouteMetrics = {
    distanceMeters: summary?.lengthInMeters,
    durationSeconds: summary?.travelDurationInSeconds,
    trafficDelaySeconds: summary?.trafficDelayDurationInSeconds,
  };
  if (!validMetrics(result)) throw new Error("INVALID_ROUTE");
  const geometry = includeGeometry ? tomTomGeometry(routes[0]?.legs) : [];
  if (includeGeometry) {
    // Reject a route whose geometry does not connect the requested endpoints.
    const distance = (a: Point, b: Point) => {
      const rad = Math.PI / 180;
      const h = Math.sin((a.lat - b.lat) * rad / 2) ** 2 +
        Math.cos(a.lat * rad) * Math.cos(b.lat * rad) *
        Math.sin((a.lon - b.lon) * rad / 2) ** 2;
      return 6371000 * 2 * Math.asin(Math.sqrt(Math.min(1, h)));
    };
    // Reject mismatched endpoints before checking distance, so the failure is
    // classified consistently even when the wrong endpoint is far away.
    if (distance(from, geometry[0]) > 500 ||
        distance(to, geometry[geometry.length - 1]) > 500) {
      throw new Error("ROUTE_ENDPOINT_MISMATCH");
    }
    // Validate the entire returned path, not just its endpoints.
    let pathMeters = 0;
    for (let i = 1; i < geometry.length; i++) {
      signal.throwIfAborted();
      pathMeters += distance(geometry[i - 1], geometry[i]);
    }
    // Allow rounding and provider geometry simplification, but reject a
    // summary materially shorter than the path it claims to describe.
    if (pathMeters > result.distanceMeters * 1.10 + 1000) {
      throw new Error("INVALID_ROUTE_DISTANCE");
    }
    // A road route cannot be materially shorter than the straight-line distance.
    // Allow endpoint snapping tolerance (500 m at each end).
    if (result.distanceMeters + 1000 < distance(from, to) ||
        result.distanceMeters + 1000 < distance(geometry[0], geometry[geometry.length - 1])) {
      throw new Error("INVALID_ROUTE_DISTANCE");
    }

  }
  signal.throwIfAborted();
  return { metrics: result, geometry };
}

function tomTomGeometry(legs: unknown): Point[] {
  // Exactly two endpoints and no waypoints produce one leg.
  if (!Array.isArray(legs) || legs.length !== 1) {
    throw new Error("INVALID_GEOMETRY");
  }
  const path = legs[0]?.path;
  const coordinates: unknown = path?.coordinates;
  if (
    path?.type !== "LineString" || !Array.isArray(coordinates) ||
    coordinates.length < 2 || coordinates.length > 20_000
  ) throw new Error("INVALID_GEOMETRY");
  return coordinates.map((pair: unknown): Point => {
    if (!Array.isArray(pair) || pair.length !== 2) {
      throw new Error("INVALID_GEOMETRY");
    }
    const [lon, lat] = pair;
    if (
      typeof lat !== "number" || typeof lon !== "number" ||
      !(lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180)
    ) throw new Error("INVALID_GEOMETRY");
    const point = { lat, lon };
    if (!almatyPoint(point)) throw new Error("ROUTE_OUTSIDE_SERVICE_AREA");
    return point;
  });
}

export function tomTomProvider(
  key: string,
  gate: Pick<
    RouteProvider,
    "freeTierVerified" | "billingDisabled" | "privacyVerified" | "reserve"
  >,
): RouteProvider {
  return {
    ...gate,
    id: "tomtom-orbis-routing",
    validate: (value) => validMetrics(value) && value.geometry.length >= 2,
    route: async (request, signal) => {
      const result = await fetchTomTom(
        key,
        request.from,
        request.to,
        signal,
        true,
      );
      return {
        ...result.metrics,
        orderId: request.orderId,
        source: "tomtom-orbis-routing",
        geometry: result.geometry,
        roadData: "live_requested",
        receivedAt: new Date().toISOString(),
        confidence: "provider_validated",
      };
    },
  };
}

export function validMetrics(route: RouteMetrics): boolean {
  const { distanceMeters, durationSeconds, trafficDelaySeconds } = route;
  return Number.isSafeInteger(distanceMeters) && distanceMeters > 0 &&
    distanceMeters <= 200_000 &&
    Number.isSafeInteger(durationSeconds) && durationSeconds > 0 &&
    durationSeconds <= 28_800 &&
    distanceMeters / durationSeconds <= 55 &&
    Number.isSafeInteger(trafficDelaySeconds) && trafficDelaySeconds >= 0 &&
    trafficDelaySeconds <= durationSeconds;
}
