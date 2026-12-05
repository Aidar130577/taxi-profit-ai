import { tomTomRoute } from "./route.ts";

const from = { lat: 43.25, lon: 76.90 };
const to = { lat: 43.26, lon: 76.91 };
function mockRoute(end = to): typeof fetch {
  return async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.traffic !== "live") throw new Error("LIVE_REQUIRED");
    return Response.json({ routes: [{ summary: {
      lengthInMeters: 2000, travelDurationInSeconds: 300,
      trafficDelayDurationInSeconds: 60,
    }, legs: [{ path: { type: "LineString", coordinates: [
      [from.lon, from.lat], [end.lon, end.lat],
    ] } }] }] });
  };
}
Deno.test("minimal Android route uses one validated live-requested route", async () => {
  const result = await tomTomRoute("synthetic", from, to, new AbortController().signal, mockRoute());
  if (result.distanceMeters !== 2000 || result.durationSeconds !== 300 ||
      result.trafficDelaySeconds !== 60) throw new Error("METRICS_MISMATCH");
});
Deno.test("minimal Android route rejects mismatched destination", async () => {
  try {
    await tomTomRoute("synthetic", from, to, new AbortController().signal, mockRoute({lat:43.30,lon:76.95}));
  } catch (error) {
    if (error instanceof Error && error.message === "ROUTE_ENDPOINT_MISMATCH") return;
    throw error;
  }
  throw new Error("UNVALIDATED_ROUTE_ACCEPTED");
});
