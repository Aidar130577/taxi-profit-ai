"""Attach the TomTom-only order calculator after the existing Android patches."""
from pathlib import Path
from shutil import copyfile

root = Path("app/src/main/java/kz/taxiprofitai")
copyfile(Path(__file__).with_name("android-v56") / "OnlineTripRouter.kt", root / "OnlineTripRouter.kt")


def edit(file, old, new):
    path = root / file
    source = path.read_text()
    assert source.count(old) == 1, (file, old, source.count(old))
    path.write_text(source.replace(old, new, 1))


edit("MainActivity.kt", '        root.addView(action("TomTom · тест пробок") { TomTomPilot.show(this) })',
     '        root.addView(action("Онлайн-маршруты") { OnlineTripRouter.show(this) })')
edit("OfflineRoutePipeline.kt", "    fun prepare() {", "    fun prepare(prepareRoads: Boolean = true) {")
edit("OfflineRoutePipeline.kt", "        brouter.prepare()", "        if (prepareRoads) brouter.prepare()")
edit("RadarAccessibilityService.kt", "routePipeline = it }.prepare()", "routePipeline = it }.prepare(prepareRoads = false)")
# Keep displayed fares and the accepted-order path. Incoming forecasts require TomTom.
edit("RadarAccessibilityService.kt",
     "(!rememberIncoming || newer.hiddenStops || newer.pickup.isNullOrBlank() || newer.destination.isNullOrBlank())",
     "!rememberIncoming")

edit("OfflineRoutePipeline.kt", "    private fun codeOf(e: Throwable?)", """    fun calculateOnline(a: String, b: String, pickupKm: Double?, deadline: Long,
                        callback: (Result<OfflineRoute>) -> Unit): () -> Unit {
        var delivered = false
        var call: okhttp3.Call? = null
        var cancelGeocoding: () -> Unit = {}
        val timeout = Runnable {
            if (!delivered && !closed) {
                delivered = true
                call?.cancel()
                cancelGeocoding()
                callback(Result.failure(java.io.IOException("Онлайн-маршрут не успел")))
            }
        }
        fun complete(result: Result<OfflineRoute>) {
            if (delivered || closed) return
            delivered = true
            ui.removeCallbacks(timeout)
            cancelGeocoding()
            if (android.os.SystemClock.elapsedRealtime() >= deadline) {
                call?.cancel()
                callback(Result.failure(java.io.IOException("Онлайн-маршрут не успел")))
            } else callback(result)
        }
        if (closed || deadline <= android.os.SystemClock.elapsedRealtime()) {
            complete(Result.failure(java.io.IOException("Онлайн-маршрут не успел")))
            return {}
        }
        val hint = pickupHint(pickupKm)
        if (deadline <= android.os.SystemClock.elapsedRealtime()) {
            complete(Result.failure(java.io.IOException("Онлайн-маршрут не успел")))
            return {}
        }
        val from = CompletableFuture.supplyAsync({ resolve(a, hint) }, geocodeWorker)
        val to = CompletableFuture.supplyAsync({ resolve(b) }, geocodeWorker)
        cancelGeocoding = { from.cancel(false); to.cancel(false) }
        ui.postDelayed(timeout, (deadline - android.os.SystemClock.elapsedRealtime()).coerceAtLeast(0))
        from.thenCombine(to) { start, end -> start to end }.whenComplete { points, error ->
            ui.post {
                if (delivered || closed) return@post
                val remaining = deadline - android.os.SystemClock.elapsedRealtime()
                when {
                    remaining <= 0 -> complete(Result.failure(java.io.IOException("Онлайн-маршрут не успел")))
                    error != null -> complete(Result.failure(error.cause ?: error))
                    points == null || !points.first.exact || !points.second.exact ->
                        complete(Result.failure(UncertainAddressException()))
                    else -> call = OnlineTripRouter.route(points.first.point, points.second.point, remaining, ::complete)
                }
            }
        }
        return {
            delivered = true
            ui.removeCallbacks(timeout)
            call?.cancel()
            from.cancel(false)
            to.cancel(false)
        }
    }

    private fun codeOf(e: Throwable?)""")

edit("RadarAccessibilityService.kt", "    private var routePipeline: OfflineRoutePipeline? = null",
     """    private var routePipeline: OfflineRoutePipeline? = null
    private var cancelOnline: (() -> Unit)? = null
    private var onlineQuotePendingDraw = false""")
edit("RadarAccessibilityService.kt", '                    Log.i("ZnayTsenuService", "First offer quote drawn in ${latency}ms")',
     '''                    Log.i("ZnayTsenuService", "First offer quote drawn in ${latency}ms")
                    if (onlineQuotePendingDraw) {
                        onlineQuotePendingDraw = false
                        Log.i("ZnayTsenuRoute", "Online offer drawn in ${latency}ms")
                    }''')
edit("RadarAccessibilityService.kt", "    private fun closeOffer() {", """    private fun closeOffer() {
        cancelOnline?.invoke()
        cancelOnline = null
        onlineQuotePendingDraw = false""")
edit("RadarAccessibilityService.kt", "            if(key!=routeKey){\n                routeKey=key;estimate=null",
     """            val online = OnlineTripRouter.authorized
            val calculationKey = "$online|$key"
            if(calculationKey!=routeKey){
                cancelOnline?.invoke()
                cancelOnline = null
                onlineQuotePendingDraw = false
                routeKey=calculationKey;estimate=null""")
edit("RadarAccessibilityService.kt",
     '                } else {\n                    routeStatus = "Маршрут рассчитывается..."',
     '''                } else if (!online) {
                    routeStatus = "Войдите для расчёта TomTom"
                    Log.i("ZnayTsenuService", "Online route requires sign-in")
                } else {
                    routeStatus = "Маршрут TomTom рассчитывается..."
                    val started = offerStartedAt ?: android.os.SystemClock.elapsedRealtime()
                    val deadline = started + 2_800L
                    val pipeline = routePipeline ?: OfflineRoutePipeline(this).also { routePipeline = it }
                    cancelOnline = pipeline.calculateOnline(newer.pickup, newer.destination, newer.pickupKm, deadline) { result ->
                        if (!running || routeGeneration != generation || routeKey != calculationKey) return@calculateOnline
                        cancelOnline = null
                        val now = android.os.SystemClock.elapsedRealtime()
                        val route = result.getOrNull()?.takeIf { now < deadline && RouteQuality.valid(it) }
                        val quote = route?.let {
                            runCatching { quoteFor(rate, it, newer.demand ?: Demand(DemandType.NONE)) }.getOrNull()
                        }
                        if (quote == null) {
                            estimate = null
                            onlineQuotePendingDraw = false
                            routeStatus = if (result.exceptionOrNull() is UncertainAddressException) "Уточните адрес"
                                else "Нет маршрута TomTom"
                            Log.i("ZnayTsenuRoute", "Online offer unavailable in ${now - started}ms")
                        } else {
                            estimate = quote
                            onlineQuotePendingDraw = true
                            routeStatus = if (newer.demand == null) "TomTom · надбавка неизвестна" else OnlineTripRouter.SOURCE
                            if (!loggedOffer) logForecast(newer, rate, quote, 0.0,
                                CityWeather.condition(this, System.currentTimeMillis()), OnlineTripRouter.SOURCE,
                                now - started, null, true)
                        }
                        render()
                    }
                } else {
                    routeStatus = "Маршрут рассчитывается..."''')

# Omit the legacy order-service call path from the generated online build.
service = root / "RadarAccessibilityService.kt"
source = service.read_text()
offline = '                } else {\n                    routeStatus = "Маршрут рассчитывается..."'
end = '                }\n            }\n        } else if (windowChanged)'
assert source.count(offline) == source.count(end) == 1
start = source.index(offline)
finish = source.index(end, start)
assert "pipeline.calculate(" in source[start:finish]
service.write_text(source[:start] + "\n" + source[finish:])

