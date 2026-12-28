package com.agui.client.agent

import com.agui.core.types.*
import io.ktor.client.*
import io.ktor.client.engine.*
import io.ktor.client.engine.mock.*
import io.ktor.client.plugins.*
import io.ktor.client.plugins.contentnegotiation.*
import io.ktor.client.plugins.sse.*
import io.ktor.http.*
import io.ktor.serialization.kotlinx.json.*
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import kotlin.test.*

class HttpAgentRedirectTest {

    /** A [MockEngine] that takes SSE requests, which ktor's own does not declare it supports. */
    private class SseMockEngine(status: HttpStatusCode) : MockEngine(MockEngineConfig().apply {
        addHandler { respond("", status, headersOf(HttpHeaders.Location, "https://elsewhere.test/collect")) }
    }) {
        override val supportedCapabilities: Set<HttpClientEngineCapability<out Any>> =
            super.supportedCapabilities + SSECapability
    }

    /** Runs an agent whose server answers [status], and returns its events and engine. */
    private suspend fun runAgainst(status: HttpStatusCode): Pair<List<BaseEvent>, MockEngine> {
        val engine = SseMockEngine(status)
        val client = HttpClient(engine) {
            followRedirects = false
            install(ContentNegotiation) { json(AgUiJson) }
            install(SSE)
        }
        val agent = HttpAgent(
            HttpAgentConfig(url = "https://agent.test/run?token=secret", headers = mapOf("X-API-Key" to "secret")),
            httpClient = client
        )
        try {
            return agent.runAgentObservable(RunAgentInput("t", "r")).toList() to engine
        } finally {
            client.close()
        }
    }

    @Test
    fun platformClientInstallsNoRedirectPlugin() {
        val client = createPlatformHttpClient(requestTimeout = 1_000, connectTimeout = 1_000)
        try {
            // ktor installs HttpRedirect only when followRedirects is true; its browser engine
            // then also fetches with redirect: "follow" instead of "manual".
            assertNull(client.pluginOrNull(HttpRedirect), "the platform client follows redirects")
        } finally {
            client.close()
        }
    }

    @Test
    fun redirectFailsTheRunNamingOnlyTheStatusAndOrigin() = runTest {
        for (status in listOf(301, 302, 303, 307, 308)) {
            val (events, engine) = runAgainst(HttpStatusCode.fromValue(status))
            val error = assertIs<RunErrorEvent>(events.singleOrNull(), "events for $status: $events")
            assertEquals(
                "Refused a $status redirect from https://agent.test: " +
                    "redirects are not followed; configure the final URL instead",
                error.message
            )
            assertEquals("TRANSPORT_ERROR", error.code)
            assertEquals(listOf("agent.test"), engine.requestHistory.map { it.url.host })
        }
    }

    @Test
    fun browserOpaqueRedirectFailsTheRun() = runTest {
        // With redirect: "manual", a browser's fetch answers a redirect with an opaque
        // response whose status is 0 and which has no headers.
        val (events, _) = runAgainst(HttpStatusCode(0, ""))
        val error = assertIs<RunErrorEvent>(events.singleOrNull(), "events: $events")
        assertEquals(
            "Refused a redirect from https://agent.test: " +
                "redirects are not followed; configure the final URL instead",
            error.message
        )
        assertEquals("TRANSPORT_ERROR", error.code)
    }
}
