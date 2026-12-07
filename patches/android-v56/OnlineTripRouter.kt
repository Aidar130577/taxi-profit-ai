package kz.taxiprofitai

import android.app.AlertDialog
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.Toast
import java.io.IOException
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONObject

internal object OnlineTripRouter {
    const val SOURCE = "TomTom"
    private const val PROJECT = "https://vlwixqrjgzbxhyhpbdfo.supabase.co"
    private const val PUBLISHABLE_KEY = "sb_publishable_qKWpwN29OE8yDqdQifO20g_SAZqBy4x"
    private val jsonType = "application/json".toMediaType()
    private val http by lazy {
        OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
            .retryOnConnectionFailure(false).build()
    }
    private val ui = Handler(Looper.getMainLooper())
    private data class Session(val token: String, val expiresAt: Long)
    @Volatile private var session: Session? = null
    private var loginGeneration = 0
    val authorized: Boolean get() = session?.let { SystemClock.elapsedRealtime() < it.expiresAt } == true

    fun show(context: Context) {
        if (session != null) {
            AlertDialog.Builder(context).setTitle("Онлайн-маршруты")
                .setMessage("Выйти из учётной записи маршрутизации?")
                .setPositiveButton("Выйти") { _, _ ->
                    loginGeneration++
                    session = null
                }
                .setNegativeButton("Оставить", null)
                .setNeutralButton("Войти заново") { _, _ -> showLogin(context) }
                .show()
        } else showLogin(context)
    }

    private fun showLogin(context: Context) {
        val email = EditText(context).apply {
            hint = "Email"
            inputType = 0x21
            setSingleLine()
        }
        val password = EditText(context).apply {
            hint = "Пароль"
            inputType = 0x81
            setSingleLine()
        }
        val fields = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            addView(email)
            addView(password)
        }
        AlertDialog.Builder(context).setTitle("Онлайн-пилот 0.56")
            .setMessage("Используйте тестовую учётную запись. После входа координаты точек А и Б будут передаваться в Supabase и TomTom для построения маршрута. Используйте только заказы с разрешением на передачу координат.")
            .setView(fields)
            .setPositiveButton("Войти и включить") { _, _ ->
                val login = email.text.toString().trim()
                val secret = password.text.toString()
                password.text.clear()
                if (login.isNotEmpty() && secret.isNotEmpty()) {
                    session = null
                    signIn(context, login, secret)
                }
            }
            .setNegativeButton("Отмена", null)
            .show()
    }

    private fun signIn(context: Context, email: String, password: String) {
        val generation = ++loginGeneration
        val data = JSONObject().put("email", email).put("password", password)
        val request = baseRequest("/auth/v1/token?grant_type=password", data).build()
        execute(request, 8_000, { body ->
            val user = body.getJSONObject("user")
            require(!user.optBoolean("is_anonymous", true) && user.getJSONObject("app_metadata").optBoolean("taxi_v56"))
            val token = body.getString("access_token")
            val seconds = body.getLong("expires_in")
            require(token.isNotBlank() && seconds in 1L..86_400L)
            Session(token, SystemClock.elapsedRealtime() + seconds * 1_000)
        }) { result ->
            if (loginGeneration == generation) {
                result.onSuccess { session = it }
                Toast.makeText(context, if (result.isSuccess) "Онлайн-пилот включён"
                    else "Вход недоступен. Проверьте учётную запись пилота.", Toast.LENGTH_LONG).show()
            }
        }
    }

    fun route(from: BRouterConnector.Point, to: BRouterConnector.Point, timeoutMs: Long,
              done: (Result<OfflineRoute>) -> Unit): Call? {
        val token = session?.takeIf { SystemClock.elapsedRealtime() < it.expiresAt }?.token
        if (token == null || timeoutMs <= 0) {
            done(Result.failure(IOException("Нет активной сессии или времени на маршрут")))
            return null
        }
        fun point(value: BRouterConnector.Point) = JSONObject().put("lat", value.lat).put("lon", value.lon)
        if (!from.lat.isFinite() || !from.lon.isFinite() || !to.lat.isFinite() || !to.lon.isFinite() ||
            from.lat !in -90.0..90.0 || to.lat !in -90.0..90.0 ||
            from.lon !in -180.0..180.0 || to.lon !in -180.0..180.0) {
            done(Result.failure(IOException("Некорректные координаты маршрута")))
            return null
        }
        val data = JSONObject().put("from", point(from)).put("to", point(to))
        val request = baseRequest("/functions/v1/taxi-ai-v56", data).header("Authorization", "Bearer $token").build()
        val routeTimeoutMs = timeoutMs.coerceAtMost(3_000L)
        return execute(request, routeTimeoutMs, { body ->
            require(body.getString("provider") == "tomtom-orbis-routing" && body.getString("trafficMode") == "live_requested")
            // A request for live traffic is not evidence that live traffic was available.
            require(body.optBoolean("liveTrafficConfirmed", false))
            val elapsed = body.getLong("elapsedMs")
            require(elapsed in 0L..2499L && elapsed < routeTimeoutMs)
            val meters = body.getDouble("distanceMeters")
            val seconds = body.getDouble("durationSeconds")
            val delay = body.getDouble("trafficDelaySeconds")
            require(meters in 1.0..200_000.0 && seconds in 1.0..28_800.0 && meters / seconds <= 55)
            require(delay in 0.0..seconds)
            OfflineRoute(meters / 1000, seconds / 60, source = SOURCE)
        }) { result ->
            if (session?.token == token && authorized) done(result)
            else done(Result.failure(IOException("Сессия маршрутизации завершена")))
        }
    }

    private fun baseRequest(path: String, body: JSONObject) = Request.Builder()
        .url(PROJECT + path).header("apikey", PUBLISHABLE_KEY).header("Cache-Control", "no-store")
        .post(body.toString().toRequestBody(jsonType))

    private fun <T> execute(request: Request, timeoutMs: Long, parse: (JSONObject) -> T,
                            done: (Result<T>) -> Unit): Call {
        val startedAt = SystemClock.elapsedRealtime()
        val call = http.newCall(request)
        call.timeout().timeout(timeoutMs, TimeUnit.MILLISECONDS)
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                ui.post {
                    if (SystemClock.elapsedRealtime() - startedAt >= timeoutMs) done(Result.failure(IOException("Истёк срок запроса")))
                    else if (call.isCanceled()) done(Result.failure(IOException("Запрос отменён")))
                    else done(Result.failure(e))
                }
            }
            override fun onResponse(call: Call, response: Response) {
                val result = runCatching {
                    response.use {
                        if (!it.isSuccessful) throw IOException("HTTP ${it.code}")
                        parse(JSONObject(requireNotNull(it.body).string()))
                    }
                }
                ui.post {
                    if (SystemClock.elapsedRealtime() - startedAt >= timeoutMs) done(Result.failure(IOException("Истёк срок запроса")))
                    else if (call.isCanceled()) done(Result.failure(IOException("Запрос отменён")))
                    else done(result)
                }
            }
        })
        return call
    }
}
