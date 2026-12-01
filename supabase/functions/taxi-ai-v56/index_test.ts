Deno.test("route and model probe enforce authorization, independent quota and response validation", async (t) => {
  const testEnv = {
    SUPABASE_URL: "https://supabase.invalid",
    SUPABASE_ANON_KEY: "test-publishable",
    SUPABASE_SERVICE_ROLE_KEY: "test-service",
    TOMTOM_API_KEY: "test-map",
    TOMTOM_FREEMIUM_VERIFIED: "true",
    TOMTOM_BILLING_DISABLED_VERIFIED: "true",
    TOMTOM_PRIVACY_VERIFIED: "true",
    GEMINI_API_KEY: "test-ai",
    GEMINI_FREE_ONLY_VERIFIED: "true",
    GEMINI_BILLING_DISABLED_VERIFIED: "true",
  };
  const savedEnv = Object.keys(testEnv).map((key) =>
    [key, Deno.env.get(key)] as const
  );
  const previousFetch = globalThis.fetch;
  try {
    for (const [key, value] of Object.entries(testEnv)) {
      Deno.env.set(key, value);
    }
    const { handle } = await import("./index.ts");
    const from = { lat: 43.25, lon: 76.9 };
    const to = { lat: 43.35, lon: 77.0 };
    const calls: string[] = [];
    let user: unknown = {
      id: "test-user",
      is_anonymous: false,
      app_metadata: { taxi_v56: true },
    };
    let permit = true;
    let geometryAvailable = true;
    let summary: Record<string, number> = {
      lengthInMeters: 17_000,
      travelDurationInSeconds: 1500,
      trafficDelayDurationInSeconds: 0,
    };
    const equal = (actual: unknown, expected: unknown) => {
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(
          `Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
        );
      }
    };
    globalThis.fetch = (input, init) => {
      const url = String(input);
      if (url.endsWith("/auth/v1/user")) {
        calls.push("auth");
        return Promise.resolve(Response.json(user));
      }
      const body = JSON.parse(String(init?.body));
      if (url.endsWith("/rpc/taxi_v56_reserve")) {
        calls.push(body.p_provider);
        return Promise.resolve(Response.json(permit));
      }
      if (url.startsWith("https://api.tomtom.com/")) {
        calls.push("tomtom");
        equal(body.routePlanningLocations, {
          origin: { type: "Point", coordinates: [from.lon, from.lat] },
          destination: { type: "Point", coordinates: [to.lon, to.lat] },
        });
        equal([body.traffic, body.travelMode], ["live", "car"]);
        const attributes = new Headers(init?.headers).get("Attributes");
        const legs =
          attributes?.includes("routes.legs.path") && geometryAvailable
            ? [{
              path: {
                type: "LineString",
                coordinates: [[from.lon, from.lat], [to.lon, to.lat]],
              },
            }]
            : undefined;
        return Promise.resolve(Response.json({ routes: [{ summary, legs }] }));
      }
      if (url.startsWith("https://generativelanguage.googleapis.com/")) {
        calls.push("gemini");
        equal(body.contents, [{ parts: [{ text: "Return exactly OK" }] }]);
        return Promise.resolve(Response.json({
          candidates: [{ content: { parts: [{ text: "OK" }] } }],
        }));
      }
      throw new Error("Unexpected network call");
    };
    const post = (body: unknown, token = true) =>
      handle(
        new Request("https://test.invalid", {
          method: "POST",
          headers: token ? { Authorization: "Bearer test.test.test" } : {},
          body: JSON.stringify(body),
        }),
      );
    await t.step(
      "unauthenticated and non-allowlisted calls spend no quota",
      async () => {
        equal((await post({ from, to }, false)).status, 401);
        equal(calls.splice(0), []);
        user = {
          id: "test-user",
          is_anonymous: false,
          user_metadata: { taxi_v56: true },
        };
        equal((await post({ from, to })).status, 403);
        equal(calls.splice(0), ["auth"]);
        user = {
          id: "test-user",
          is_anonymous: false,
          app_metadata: { taxi_v56: true, taxi_v56_operator: true },
        };
      },
    );
    await t.step(
      "invalid endpoints and unverified billing spend no quota",
      async () => {
        equal((await post({ from, to: { lat: 0, lon: 0 } })).status, 400);
        Deno.env.delete("TOMTOM_BILLING_DISABLED_VERIFIED");
        equal((await post({ from, to })).status, 503);
        Deno.env.set("TOMTOM_BILLING_DISABLED_VERIFIED", "true");
        equal(calls.splice(0), ["auth", "auth"]);
      },
    );
    await t.step("quota denial skips the provider", async () => {
      permit = false;
      equal((await post({ from, to })).status, 503);
      equal(calls.splice(0), ["auth", "tomtom-orbis-routing"]);
      permit = true;
    });
    await t.step(
      "the route returns only verified-shape metrics from the requested traffic mode",
      async () => {
        const response = await post({ from, to });
        equal(response.status, 200);
        const {
          distanceMeters,
          durationSeconds,
          trafficDelaySeconds,
          trafficMode,
        } = await response.json();
        equal([
          distanceMeters,
          durationSeconds,
          trafficDelaySeconds,
          trafficMode,
        ], [17_000, 1500, 0, "live_requested"]);
        equal(calls.splice(0), ["auth", "tomtom-orbis-routing", "tomtom"]);
        summary = { ...summary, travelDurationInSeconds: 0 };
        equal((await post({ from, to })).status, 503);
        equal(calls.splice(0), ["auth", "tomtom-orbis-routing", "tomtom"]);
      },
    );
    await t.step(
      "detailed route binds the order ID and rejects missing geometry",
      async () => {
        summary = { ...summary, travelDurationInSeconds: 1500 };
        const orderId = "6e10cb92-0537-40c7-a24f-c72649752c28";
        const response = await post({ from, to, orderId });
        equal(response.status, 200);
        const route = await response.json();
        equal([
          route.orderId,
          route.source,
          route.roadData,
          route.confidence,
          route.geometry,
        ], [
          orderId,
          "tomtom-orbis-routing",
          "live_requested",
          "provider_validated",
          [from, to],
        ]);
        equal(Number.isFinite(Date.parse(route.receivedAt)), true);
        equal(calls.splice(0), ["auth", "tomtom-orbis-routing", "tomtom"]);
        geometryAvailable = false;
        equal((await post({ from, to, orderId })).status, 503);
        equal(calls.splice(0), ["auth", "tomtom-orbis-routing", "tomtom"]);
        equal(
          (await post({ from, to, orderId: "driver/order/abc" })).status,
          400,
        );
        equal(calls.splice(0), ["auth"]);
      },
    );
    await t.step(
      "the model probe uses its own quota and a fixed synthetic prompt",
      async () => {
        const model = "gemini-flash-latest";
        equal((await post({ operation: "probe", model })).status, 200);
        equal(calls.splice(0), ["auth", model, "gemini"]);
      },
    );
  } finally {
    globalThis.fetch = previousFetch;
    for (const [key, value] of savedEnv) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  }
});
