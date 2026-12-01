export type Point = { lat: number; lon: number };

export type RouteMetrics = {
  distanceMeters: number;
  durationSeconds: number;
  trafficDelaySeconds: number;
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
  if (!almatyPoint(from) || !almatyPoint(to) ||
    (from.lat === to.lat && from.lon === to.lon)) {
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
        "Attributes": "routes.summary",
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
    await response.body?.cancel();
    throw new Error("ROUTE_PROVIDER_UNAVAILABLE");
  }
  const data = await response.json();
  signal.throwIfAborted();
  const routes = data?.routes;
  if (!Array.isArray(routes) || routes.length !== 1) {
    throw new Error("INVALID_ROUTE");
  }
  const summary = routes[0]?.summary;
  const result: RouteMetrics = {
    distanceMeters: summary?.lengthInMeters,
    durationSeconds: summary?.travelDurationInSeconds,
    trafficDelaySeconds: summary?.trafficDelayDurationInSeconds,
  };
  if (!validMetrics(result)) throw new Error("INVALID_ROUTE");
  return result;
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
