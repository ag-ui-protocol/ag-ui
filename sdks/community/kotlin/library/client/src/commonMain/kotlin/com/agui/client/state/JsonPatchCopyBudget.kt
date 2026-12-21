package com.agui.client.state

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * The most JSON values (objects, arrays and primitives alike) that the copy operations of the
 * server's patches may write in one client run, all of its deltas together.
 *
 * A copy writes as many values as its source holds, so a copy of the root (`"from": ""`) into a new
 * member doubles the document: 30 of them, about 1.2 KB of STATE_DELTA, describe over a billion
 * values. JsonElement trees share the copied subtrees, so applying the copies is cheap, but every
 * walk of the result (encoding it into the next run's input, comparing, hashing or printing it)
 * takes time and memory exponential in the number of copies. An add or a replace writes a value
 * that the patch carries, and a move writes none that the state did not hold, so only copies count.
 */
internal const val MAX_COPIED_JSON_VALUES_PER_RUN: Int = 1_000_000

/**
 * What one run may still copy, out of [MAX_COPIED_JSON_VALUES_PER_RUN]. A new budget starts only
 * when the client starts a run, never on an event: RUN_STARTED comes from the server, which can send
 * it at will.
 */
internal class JsonPatchCopyBudget {
    private var remaining = MAX_COPIED_JSON_VALUES_PER_RUN

    /**
     * Charges a copy of [source] before it is made, counting its values as the document holds them:
     * a shared subtree counts each time it appears. Throws [JsonPatchApplicationException] if the
     * copy does not fit. A refused copy spends the rest of the budget, so a run cannot make the
     * client count up to the budget more than once.
     */
    fun charge(source: JsonElement) {
        val values = countJsonValues(source, upTo = remaining + 1)
        if (values > remaining) {
            remaining = 0
            throw JsonPatchApplicationException(
                "Copy operations in this run exceed the budget of $MAX_COPIED_JSON_VALUES_PER_RUN copied JSON values"
            )
        }
        remaining -= values
    }
}

/**
 * The number of values in [root], itself included, or [upTo] if it holds at least that many. Walks
 * with a stack of iterators, not recursion, since state can nest deeper than the call stack, and
 * stops at [upTo], so it never walks the rest of a document that copies made huge.
 */
private fun countJsonValues(root: JsonElement, upTo: Int): Int {
    var count = 1
    val pending = ArrayDeque<Iterator<JsonElement>>()
    root.children()?.let(pending::addLast)
    while (count < upTo && pending.isNotEmpty()) {
        val siblings = pending.last()
        if (!siblings.hasNext()) {
            pending.removeLast()
            continue
        }
        count++
        siblings.next().children()?.let(pending::addLast)
    }
    return count
}

private fun JsonElement.children(): Iterator<JsonElement>? = when (this) {
    is JsonObject -> values.iterator()
    is JsonArray -> iterator()
    else -> null
}
