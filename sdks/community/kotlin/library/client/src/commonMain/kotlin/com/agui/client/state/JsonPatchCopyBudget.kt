package com.agui.client.state

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull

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
 * The most bytes that the copy operations of the server's patches may write in one client run, all
 * of its deltas together: 16 MiB, measured as the estimated serialized size of each copied value
 * (see [estimatedCopyBytes]). [MAX_COPIED_JSON_VALUES_PER_RUN] alone does not bound size, since one
 * copied string is one value however long it is: copies of a long string fill the next run's input,
 * and every walk of the state, with as many bytes as the server likes. The budget resets exactly
 * when the value budget does.
 */
internal const val MAX_COPY_BYTES: Long = 16_777_216L

/**
 * What one run may still copy, out of [MAX_COPIED_JSON_VALUES_PER_RUN] values and [MAX_COPY_BYTES]
 * bytes. A new budget starts only when the client starts a run, never on an event: RUN_STARTED comes
 * from the server, which can send it at will.
 */
internal class JsonPatchCopyBudget {
    private var remaining = MAX_COPIED_JSON_VALUES_PER_RUN
    private var remainingBytes = MAX_COPY_BYTES

    /** Why the budget refused a copy, once it has: every later copy is refused for the same reason. */
    private var refusal: String? = null

    /**
     * Charges a copy of [source] before it is made, counting its values and estimated bytes as the
     * document holds them: a shared subtree counts each time it appears. Throws
     * [JsonPatchApplicationException] if the copy does not fit in either. A refused copy spends the
     * rest of both budgets, so a run cannot make the client walk up to either budget more than once,
     * and every later copy is refused without a walk of its source.
     */
    fun charge(source: JsonElement) {
        refusal?.let { throw JsonPatchApplicationException(it) }
        val values = countJsonValues(source, upTo = remaining + 1)
        if (values > remaining) {
            refuse("Copy operations in this run exceed the budget of $MAX_COPIED_JSON_VALUES_PER_RUN copied JSON values")
        }
        val bytes = estimatedCopyBytes(source, limit = remainingBytes)
        if (bytes > remainingBytes) refuse("JSON Patch copy size budget exceeded")
        remaining -= values
        remainingBytes -= bytes
    }

    private fun refuse(message: String): Nothing {
        remaining = 0
        remainingBytes = 0
        refusal = message
        throw JsonPatchApplicationException(message)
    }
}

/**
 * The estimated serialized size of [root], or some number above [limit] once the estimate passes it:
 * the walk stops there, so it never walks the rest of a value that copies made huge.
 *
 * - A string costs its UTF-8 byte length + 2; `true`, `false` and `null` 4 each.
 * - A number costs the UTF-8 length of its literal, and at least 8. kotlinx.serialization keeps a
 *   number's literal text and writes it out unchanged, so a long literal is long in every copy.
 * - An array costs 2 + the cost of each element + 1 per element.
 * - An object costs 2 + for each member, the UTF-8 length of its key + 3 + the cost of its value.
 *
 * Walks with a stack of iterators, not recursion, since state can nest deeper than the call stack.
 */
internal fun estimatedCopyBytes(root: JsonElement, limit: Long): Long {
    var cost = scalarOrOpeningCost(root, limit)
    val pending = ArrayDeque<Iterator<Any>>()
    root.members()?.let(pending::addLast)
    while (cost <= limit && pending.isNotEmpty()) {
        val siblings = pending.last()
        if (!siblings.hasNext()) {
            pending.removeLast()
            continue
        }
        val value = when (val member = siblings.next()) {
            is Map.Entry<*, *> -> {
                cost += utf8Length(member.key as String, limit - cost) + 3
                member.value as JsonElement
            }
            else -> {
                cost += 1
                member as JsonElement
            }
        }
        if (cost > limit) break
        cost += scalarOrOpeningCost(value, limit - cost)
        value.members()?.let(pending::addLast)
    }
    return cost
}

/** The whole cost of a scalar, or the 2 bytes of a container's brackets. */
private fun scalarOrOpeningCost(value: JsonElement, limit: Long): Long = when (value) {
    is JsonObject, is JsonArray -> 2
    JsonNull -> 4
    is JsonPrimitive -> when {
        value.isString -> utf8Length(value.content, limit) + 2
        value.booleanOrNull != null -> 4
        else -> maxOf(8L, utf8Length(value.content, limit))
    }
}

/** The members of an object (as entries) or the elements of an array, or null for a scalar. */
private fun JsonElement.members(): Iterator<Any>? = when (this) {
    is JsonObject -> entries.iterator()
    is JsonArray -> iterator()
    else -> null
}

/** The UTF-8 length of [text], or some number above [limit] once the count passes it. */
private fun utf8Length(text: String, limit: Long): Long {
    var length = 0L
    var i = 0
    while (i < text.length && length <= limit) {
        val c = text[i]
        length += when {
            c.code < 0x80 -> 1
            c.code < 0x800 -> 2
            c.isHighSurrogate() && i + 1 < text.length && text[i + 1].isLowSurrogate() -> {
                i++
                4
            }
            else -> 3
        }
        i++
    }
    return length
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
