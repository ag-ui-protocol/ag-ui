package com.agui.client.agent

import io.ktor.client.*
import io.ktor.client.engine.darwin.*
import io.ktor.client.plugins.*
import io.ktor.client.plugins.contentnegotiation.*
import io.ktor.client.plugins.sse.*
import io.ktor.serialization.kotlinx.json.*
import io.ktor.http.*
import com.agui.core.types.AgUiJson

/**
 * Apple (iOS and macOS) HttpClient factory
 */
internal actual fun createPlatformHttpClient(
    requestTimeout: Long,
    connectTimeout: Long
): HttpClient = HttpClient(Darwin) {
    // Following a redirect re-sends the run request (its headers, and on 307/308 its body)
    // to the Location host, so none is followed: HttpAgent fails the run instead.
    followRedirects = false

    install(ContentNegotiation) {
        json(AgUiJson)
    }
    
    install(SSE)
    
    install(HttpTimeout) {
        requestTimeoutMillis = requestTimeout
        connectTimeoutMillis = connectTimeout
    }
}