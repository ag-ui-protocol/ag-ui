package com.agui.client.agent

import io.ktor.client.*

/**
 * Platform-specific HttpClient factory. The client follows no redirect.
 */
internal expect fun createPlatformHttpClient(
    requestTimeout: Long,
    connectTimeout: Long
): HttpClient