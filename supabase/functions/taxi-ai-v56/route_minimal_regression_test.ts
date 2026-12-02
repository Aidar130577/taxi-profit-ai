import { tomTomRoute } from "./route.ts";
const from = {lat:43.24,lon:76.91};
const to = {lat:43.25,lon:76.93};
function mock(end = to, delay: unknown = 20): typeof fetch {
  return async () => new Response(JSON.stringify({routes:[{summary:{lengthInMeters:2500,travelDurationInSeconds:300,trafficDelayDurationInSeconds:delay},legs:[{path:{type:"LineString",coordinates:[[from.lon,from.lat],[end.lon,end.lat]]}}]}]}));
}
Deno.test("minimal route uses one validated route", async () => {
  const result = await tomTomRoute("synthetic",from,to,new AbortController().signal,mock());
  if(result.distanceMeters !== 2500 || result.durationSeconds !== 300 || result.trafficDelaySeconds !== 20) throw new Error("metrics mismatch");
});
Deno.test("minimal route rejects wrong destination and missing traffic metric", async () => {
  for(const fetcher of [mock({lat:43.4,lon:77.1}),mock(to,null)]) {
    let rejected = false;
    try { await tomTomRoute("synthetic",from,to,new AbortController().signal,fetcher); } catch { rejected = true; }
    if(!rejected) throw new Error("invalid route accepted");
  }
});
Deno.test("cancelled request never calls provider", async () => {
  const controller = new AbortController();
  controller.abort();
  let called = false;
  let rejected = false;
  try { await tomTomRoute("synthetic",from,to,controller.signal,async () => {called=true; return new Response();}); } catch {rejected=true;}
  if(called || !rejected) throw new Error("cancelled request escaped");
});

Deno.test("minimal route rejects impossible short distance despite matching endpoints", async () => {
  const fetcher: typeof fetch = async () => {
    const response = await mock()("https://example.invalid");
    const body = await response.json();
    body.routes[0].summary.lengthInMeters = 100;
    return new Response(JSON.stringify(body));
  };
  try {
    await tomTomRoute("synthetic", from, to, new AbortController().signal, fetcher);
  } catch (error) {
    if (error instanceof Error && error.message === "INVALID_ROUTE_DISTANCE") return;
    throw error;
  }
  throw new Error("impossible distance accepted");
});
