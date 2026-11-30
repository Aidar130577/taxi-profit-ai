"""Attach the opt-in online pilot after the existing Android patches."""
from pathlib import Path
from shutil import copyfile

root = Path("app/src/main/java/kz/taxiprofitai")
copyfile(Path(__file__).with_name("android-v56") / "OnlineTripRouter.kt", root / "OnlineTripRouter.kt")


def edit(file, old, new):
    path = root / file
    source = path.read_text()
    assert source.count(old) == 1, (file, old, source.count(old))
    path.write_text(source.replace(old, new, 1))


edit("MainActivity.kt", '        root.addView(action("TomTom · тест пробок")',
     '        root.addView(action("Онлайн-маршруты · пилот 0.56") { OnlineTripRouter.show(this) })\n'
     '        root.addView(action("TomTom · тест пробок")')

edit("OfflineRoutePipeline.kt", "    private fun codeOf(e: Throwable?)", """    fun calculateOnline(a: String, b: String, pickupKm: Double?, deadline: Long,
                        callback: (Result<OfflineRoute>) -> Unit): () -> Unit {
        var delivered = false
        var call: okhttp3.Call? = null
        val timeout = Runnable {
            delivered = true
            call?.cancel()
            callback(Result.failure(java.io.IOException("Онлайн-маршрут не успел")))
        }
        fun complete(result: Result<OfflineRoute>) {
            if (delivered || closed) return
            delivered = true
            ui.removeCallbacks(timeout)
            callback(result)
        }
        val hint = pickupHint(pickupKm)
        val from = CompletableFuture.supplyAsync({ resolve(a, hint) }, geocodeWorker)
        val to = CompletableFuture.supplyAsync({ resolve(b) }, geocodeWorker)
        ui.postDelayed(timeout, (deadline - android.os.SystemClock.elapsedRealtime()).coerceAtLeast(0))
        from.thenCombine(to) { start, end -> start to end }.whenComplete { points, error ->
            ui.post {
                if (delivered || closed) return@post
                val remaining = deadline - android.os.SystemClock.elapsedRealtime()
                when {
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
     """            val online = rememberIncoming && OnlineTripRouter.enabled
            val calculationKey = "$online|$key"
            if(calculationKey!=routeKey){
                cancelOnline?.invoke()
                cancelOnline = null
                onlineQuotePendingDraw = false
                routeKey=calculationKey;estimate=null""")
edit("RadarAccessibilityService.kt",
     '                } else {\n                    routeStatus = "Маршрут рассчитывается..."',
     '''                } else if (online) {
                    routeStatus = "Маршрут TomTom рассчитывается..."
                    val started = offerStartedAt ?: android.os.SystemClock.elapsedRealtime()
                    val deadline = started + 2_800L
                    val pipeline = routePipeline ?: OfflineRoutePipeline(this).also { routePipeline = it }
                    cancelOnline = pipeline.calculateOnline(newer.pickup, newer.destination, newer.pickupKm, deadline) { result ->
                        if (!running || routeGeneration != generation) return@calculateOnline
                        cancelOnline = null
                        val now = android.os.SystemClock.elapsedRealtime()
                        val route = result.getOrNull()?.takeIf { now < deadline && RouteQuality.valid(it) }
                        val quote = route?.let {
                            runCatching { quoteFor(rate, it, newer.demand ?: Demand(DemandType.NONE)) }.getOrNull()
                        }
                        if (quote == null) {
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
