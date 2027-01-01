rootProject.name = "ag-ui-kotlin-sdk"

pluginManagement {
    repositories {
        google()
        gradlePluginPortal()
        mavenCentral()
    }
}

dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
    }
}

// Enable version catalog
enableFeaturePreview("TYPESAFE_PROJECT_ACCESSORS")

// Include all modules
include(":kotlin-core")
include(":kotlin-client")
include(":kotlin-tools")
include(":kotlin-encoder")

// Map module directories to artifact names
project(":kotlin-core").projectDir = file("core")
project(":kotlin-client").projectDir = file("client")
project(":kotlin-tools").projectDir = file("tools")
project(":kotlin-encoder").projectDir = file("encoder")


// Guard browser task selectors before project configuration, including dry runs.
if (System.getProperty("os.name").startsWith("Mac", ignoreCase = true)) {
    val unsupported = "Kotlin Wasm browser tests are unsupported on Mac. Use jvmTest locally."
    val requested = gradle.startParameter.taskNames.map { it.substringAfterLast(':') }
    if (requested.any { name ->
            name.startsWith("wasmJsBrowser", ignoreCase = true) ||
                name in setOf("allTests", "check", "build")
        }) {
        error(unsupported)
    }
    // Resolved task names also cover aliases, abbreviated selectors and dependencies.
    gradle.taskGraph.whenReady {
        if (allTasks.any { it.name.startsWith("wasmJsBrowser", ignoreCase = true) }) {
            error(unsupported)
        }
    }
}
