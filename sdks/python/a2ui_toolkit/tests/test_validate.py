"""Unit tests for ag_ui_a2ui_toolkit.validate.

Mirrors the TypeScript ``a2ui-toolkit/src/__tests__/validate.test.ts`` so both
languages stay aligned on what counts as a valid A2UI surface (OSS-162).
"""

from __future__ import annotations

import gc
import unittest
import warnings

from ag_ui_a2ui_toolkit import validate_a2ui_components

CATALOG = {
    "components": {
        "Row": {"type": "object", "required": ["children"]},
        "HotelCard": {
            "type": "object",
            "required": ["name", "location", "rating", "pricePerNight"],
        },
    }
}


def valid_components():
    return [
        {"id": "root", "component": "Row", "children": {"componentId": "card", "path": "/items"}},
        {
            "id": "card",
            "component": "HotelCard",
            "name": {"path": "name"},
            "location": {"path": "location"},
            "rating": {"path": "rating"},
            "pricePerNight": {"path": "pricePerNight"},
        },
    ]


VALID_DATA = {"items": [{"name": "Ritz", "location": "NYC", "rating": 4.8, "pricePerNight": "$450"}]}


def codes(result):
    return {e["code"] for e in result["errors"]}


class TestHappyPath(unittest.TestCase):
    def test_accepts_well_formed_surface(self):
        r = validate_a2ui_components(components=valid_components(), data=VALID_DATA, catalog=CATALOG)
        self.assertTrue(r["valid"])
        self.assertEqual(r["errors"], [])


class TestStructural(unittest.TestCase):
    def test_missing_root(self):
        comps = [{**c, "id": "container"} if c["id"] == "root" else c for c in valid_components()]
        r = validate_a2ui_components(components=comps, data=VALID_DATA, catalog=CATALOG)
        self.assertFalse(r["valid"])
        self.assertIn("no_root", codes(r))

    def test_missing_id(self):
        r = validate_a2ui_components(components=[{"component": "Row", "children": []}])
        self.assertIn("missing_id", codes(r))

    def test_missing_component_type(self):
        r = validate_a2ui_components(components=[{"id": "root"}])
        self.assertIn("missing_component_type", codes(r))

    def test_duplicate_id(self):
        comps = [
            {"id": "root", "component": "Row", "children": ["x"]},
            {"id": "x", "component": "Row", "children": []},
            {"id": "x", "component": "Row", "children": []},
        ]
        self.assertIn("duplicate_id", codes(validate_a2ui_components(components=comps)))

    def test_empty_or_non_list_fails_loud(self):
        self.assertFalse(validate_a2ui_components(components=[])["valid"])
        self.assertFalse(validate_a2ui_components(components=None)["valid"])


class TestCatalogSemantics(unittest.TestCase):
    def test_unknown_component(self):
        comps = [{**c, "component": "MysteryCard"} if c["id"] == "card" else c for c in valid_components()]
        r = validate_a2ui_components(components=comps, data=VALID_DATA, catalog=CATALOG)
        self.assertIn("unknown_component", codes(r))

    def test_missing_required_prop(self):
        comps = []
        for c in valid_components():
            if c["id"] == "card":
                c = {k: v for k, v in c.items() if k != "pricePerNight"}
            comps.append(c)
        r = validate_a2ui_components(components=comps, data=VALID_DATA, catalog=CATALOG)
        self.assertTrue(any(e["code"] == "missing_required_prop" and "pricePerNight" in e["message"] for e in r["errors"]))

    def test_structural_only_without_catalog(self):
        comps = [{**c, "component": "MysteryCard"} if c["id"] == "card" else c for c in valid_components()]
        r = validate_a2ui_components(components=comps, data=VALID_DATA)
        self.assertNotIn("unknown_component", codes(r))
        self.assertTrue(r["valid"])


class TestChildRefs(unittest.TestCase):
    def test_structural_child_unresolved(self):
        comps = [{"id": "root", "component": "Row", "children": {"componentId": "ghost", "path": "/items"}}]
        r = validate_a2ui_components(components=comps, data=VALID_DATA, catalog=CATALOG)
        self.assertTrue(any(e["code"] == "unresolved_child" and "ghost" in e["message"] for e in r["errors"]))

    def test_array_child_unresolved(self):
        comps = [{"id": "root", "component": "Row", "children": ["missing-1"]}]
        r = validate_a2ui_components(components=comps)
        self.assertTrue(any(e["code"] == "unresolved_child" and "missing-1" in e["message"] for e in r["errors"]))

    def test_singular_child_unresolved(self):
        # One-child containers (Card/Button) use the singular `child`, which the
        # default generation prompt emits — a dangling ref there must be caught too.
        comps = [{"id": "root", "component": "Card", "child": "ghost"}]
        r = validate_a2ui_components(components=comps)
        self.assertTrue(
            any(e["code"] == "unresolved_child" and e["path"] == "components[0].child" and "ghost" in e["message"] for e in r["errors"])
        )

    def test_singular_child_resolved(self):
        comps = [
            {"id": "root", "component": "Card", "child": "label"},
            {"id": "label", "component": "Text"},
        ]
        r = validate_a2ui_components(components=comps)
        self.assertNotIn("unresolved_child", codes(r))


class TestChildCycles(unittest.TestCase):
    def test_self_referential_child(self):
        comps = [{"id": "avatar", "component": "Card", "child": "avatar"}]
        r = validate_a2ui_components(components=comps)
        self.assertFalse(r["valid"])
        self.assertTrue(any(e["code"] == "child_cycle" and "avatar -> avatar" in e["message"] for e in r["errors"]))

    def test_multi_component_cycle_reported_once(self):
        comps = [
            {"id": "root", "component": "Row", "children": ["a"]},
            {"id": "a", "component": "Row", "children": ["b"]},
            {"id": "b", "component": "Row", "children": ["a"]},
        ]
        r = validate_a2ui_components(components=comps)
        self.assertEqual(len([e for e in r["errors"] if e["code"] == "child_cycle"]), 1)
        self.assertTrue(any(e["code"] == "child_cycle" and "a -> b -> a" in e["message"] for e in r["errors"]))

    def test_acyclic_graph_not_flagged(self):
        comps = [
            {"id": "root", "component": "Row", "children": ["a", "b"]},
            {"id": "a", "component": "Text"},
            {"id": "b", "component": "Text"},
        ]
        r = validate_a2ui_components(components=comps)
        self.assertNotIn("child_cycle", codes(r))

    def test_deep_chain_no_recursion_error(self):
        # The cycle check runs on untrusted model output; a deep linear chain that
        # would exceed CPython's recursion limit (~1000) must validate iteratively.
        n = 5000
        comps = [{"id": "root", "component": "Row", "children": ["n0"]}]
        comps += [
            {"id": f"n{i}", "component": "Row", "children": ([f"n{i + 1}"] if i + 1 < n else [])}
            for i in range(n)
        ]
        r = validate_a2ui_components(components=comps)
        self.assertNotIn("child_cycle", codes(r))

    def test_deep_chain_closing_cycle_reported_once(self):
        # Same deep chain, but the tail points back at root — one cycle, no overflow.
        n = 5000
        comps = [{"id": "root", "component": "Row", "children": ["n0"]}]
        comps += [
            {"id": f"n{i}", "component": "Row", "children": [f"n{i + 1}" if i + 1 < n else "root"]}
            for i in range(n)
        ]
        r = validate_a2ui_components(components=comps)
        self.assertEqual(len([e for e in r["errors"] if e["code"] == "child_cycle"]), 1)


# #1948 — ref-fields beyond child/children, derived from catalog `format` markers.
# A property is a child reference only when marked `componentRef` (single) or
# `componentRefList` (list); unmarked props stay data, so a data string is never
# mistaken for a dangling id. `tabItems[].child` is found via the array item schema.
REF_CATALOG = {
    "components": {
        "Modal": {
            "type": "object",
            "properties": {
                "trigger": {"type": "string", "format": "componentRef"},
                "content": {"type": "string", "format": "componentRef"},
                "title": {"type": "string"},  # unmarked data prop
            },
        },
        "Tabs": {
            "type": "object",
            "properties": {
                "tabItems": {
                    "type": "array",
                    "items": {"type": "object", "properties": {"label": {"type": "string"}, "child": {"type": "string", "format": "componentRef"}}},
                },
            },
        },
        "Stack": {"type": "object", "properties": {"items": {"type": "array", "format": "componentRefList"}}},
        "Text": {"type": "object"},
    }
}


class TestCatalogDerivedRefFields(unittest.TestCase):
    def test_modal_trigger_content_dangling(self):
        comps = [{"id": "root", "component": "Modal", "trigger": "ghost-btn", "content": "ghost-body", "title": "Hi"}]
        r = validate_a2ui_components(components=comps, catalog=REF_CATALOG)
        self.assertTrue(any(e["code"] == "unresolved_child" and e["path"] == "components[0].trigger" and "ghost-btn" in e["message"] for e in r["errors"]))
        self.assertTrue(any(e["code"] == "unresolved_child" and e["path"] == "components[0].content" and "ghost-body" in e["message"] for e in r["errors"]))

    def test_unmarked_data_string_not_a_ref(self):
        comps = [
            {"id": "root", "component": "Modal", "trigger": "btn", "content": "body", "title": "not-an-id"},
            {"id": "btn", "component": "Text"},
            {"id": "body", "component": "Text"},
        ]
        r = validate_a2ui_components(components=comps, catalog=REF_CATALOG)
        self.assertNotIn("unresolved_child", codes(r))

    def test_nested_tabitems_child_dangling_per_index_path(self):
        comps = [
            {"id": "root", "component": "Tabs", "tabItems": [{"label": "A", "child": "panel-a"}, {"label": "B", "child": "ghost-panel"}]},
            {"id": "panel-a", "component": "Text"},
        ]
        r = validate_a2ui_components(components=comps, catalog=REF_CATALOG)
        self.assertTrue(any(e["code"] == "unresolved_child" and e["path"] == "components[0].tabItems[1].child" and "ghost-panel" in e["message"] for e in r["errors"]))
        self.assertFalse(any(e["path"] == "components[0].tabItems[0].child" for e in r["errors"]))

    def test_cycle_through_marked_field(self):
        comps = [
            {"id": "root", "component": "Modal", "content": "b"},
            {"id": "b", "component": "Card", "child": "root"},
        ]
        r = validate_a2ui_components(components=comps, catalog=REF_CATALOG)
        self.assertEqual(len([e for e in r["errors"] if e["code"] == "child_cycle"]), 1)
        self.assertTrue(any(e["code"] == "child_cycle" and ("b -> root -> b" in e["message"] or "root -> b -> root" in e["message"]) for e in r["errors"]))

    def test_list_ref_array_per_index_path(self):
        comps = [{"id": "root", "component": "Stack", "items": ["x", "ghost-1"]}, {"id": "x", "component": "Text"}]
        r = validate_a2ui_components(components=comps, catalog=REF_CATALOG)
        self.assertTrue(any(e["code"] == "unresolved_child" and e["path"] == "components[0].items[1]" and "ghost-1" in e["message"] for e in r["errors"]))

    def test_marked_fields_ignored_without_catalog(self):
        comps = [{"id": "root", "component": "Modal", "trigger": "ghost-btn", "content": "ghost-body"}]
        r = validate_a2ui_components(components=comps)
        self.assertNotIn("unresolved_child", codes(r))


class TestBindings(unittest.TestCase):
    def test_absolute_binding_unresolved(self):
        r = validate_a2ui_components(components=valid_components(), data={}, catalog=CATALOG)
        self.assertTrue(any(e["code"] == "unresolved_binding" and "/items" in e["message"] for e in r["errors"]))

    def test_relative_bindings_lenient(self):
        r = validate_a2ui_components(components=valid_components(), data=VALID_DATA, catalog=CATALOG)
        self.assertNotIn("unresolved_binding", codes(r))

    def test_defers_bindings_when_validate_bindings_false(self):
        r = validate_a2ui_components(components=valid_components(), data={}, catalog=CATALOG, validate_bindings=False)
        self.assertNotIn("unresolved_binding", codes(r))
        self.assertTrue(r["valid"])


def _text(variant):
    return [{"id": "root", "component": "Text", "text": "Hi", "variant": variant}]


class TestValidateHook(unittest.TestCase):
    def test_string_maps_to_custom_validation_failed(self):
        r = validate_a2ui_components(components=_text("body1"), validate=lambda _: "variant 'body1' is not allowed")
        self.assertEqual(
            r,
            {
                "valid": False,
                "errors": [
                    {"code": "custom_validation_failed", "path": "components", "message": "variant 'body1' is not allowed"}
                ],
            },
        )

    def test_issue_objects_keep_path_not_code(self):
        r = validate_a2ui_components(
            components=_text("body1"),
            validate=lambda _: [
                {"path": "/components/0/variant", "message": "Invalid enum value"},
                {"code": "missing_required_prop", "message": "needs a label"},
            ],
        )
        self.assertEqual(
            r["errors"],
            [
                {"code": "custom_validation_failed", "path": "/components/0/variant", "message": "Invalid enum value"},
                {"code": "custom_validation_failed", "path": "components", "message": "needs a label"},
            ],
        )

    def test_passes_on_none_or_empty_list(self):
        for result in (None, []):
            r = validate_a2ui_components(components=_text("body"), validate=lambda _, result=result: result)
            self.assertEqual(r, {"valid": True, "errors": []})

    def test_rejects_never_accepts_what_it_cannot_read(self):
        no_message = "A2UI validate hook reported an issue without a message"
        error_with_path = ValueError("bad")
        error_with_path.path = "/components/0/variant"

        class Awaitable:  # awaitable, but not a coroutine
            def __await__(self):
                return iter(())

            def __repr__(self):
                return "Awaitable()"

        for returned, path, message in [
            ("", "components", no_message),
            (False, "components", no_message),
            (0, "components", no_message),
            ({}, "components", no_message),
            ([{}], "components", no_message),
            ([None], "components", no_message),
            (("bad", "worse"), "components", no_message),
            ({"message": ""}, "components", no_message),
            ({"message": 0}, "components", no_message),
            ({"message": 42}, "components", no_message),
            ({"path": 42, "message": "m"}, "components", "m"),
            (Awaitable(), "components", "validate must be synchronous"),
            ({"code": "VALIDATION_FAILED", "path": "/components/0/variant"}, "/components/0/variant", no_message),
            ({"code": "no_root", "message": "m"}, "components", "m"),
            ({"path": "", "message": "m"}, "components", "m"),
            (ValueError("bad"), "components", "bad"),
            (error_with_path, "/components/0/variant", "bad"),
        ]:
            with self.subTest(returned=returned):
                r = validate_a2ui_components(components=_text("body"), validate=lambda _, v=returned: v)
                self.assertEqual(
                    r, {"valid": False, "errors": [{"code": "custom_validation_failed", "path": path, "message": message}]}
                )

    def test_receives_components_and_data(self):
        seen = []
        validate_a2ui_components(components=_text("body"), data={"a": 1}, validate=seen.append)
        self.assertEqual(seen, [{"components": _text("body"), "data": {"a": 1}}])

    def test_not_called_when_a_built_in_check_fails(self):
        seen = []
        r = validate_a2ui_components(components=[{"id": "x", "component": "Text"}], validate=seen.append)
        self.assertEqual(seen, [])
        self.assertEqual([e["code"] for e in r["errors"]], ["no_root"])

    def test_raised_exception_rejects_with_its_message(self):
        def boom(_):
            raise ValueError("Invalid enum value")

        r = validate_a2ui_components(components=_text("body"), validate=boom)
        self.assertEqual(
            r["errors"], [{"code": "custom_validation_failed", "path": "components", "message": "Invalid enum value"}]
        )

    def test_awaitable_rejects_without_never_awaited_warning(self):
        async def hook(_):
            return None

        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            r = validate_a2ui_components(components=_text("body"), validate=hook)
            gc.collect()
        self.assertEqual([str(w.message) for w in caught], [])
        self.assertEqual(
            r["errors"],
            [{"code": "custom_validation_failed", "path": "components", "message": "validate must be synchronous"}],
        )

    def test_rejects_never_raises_when_the_result_raises_while_it_is_read(self):
        class Unreadable(Exception):
            def __str__(self):
                raise RuntimeError("str")

        r = validate_a2ui_components(components=_text("body"), validate=lambda _: Unreadable())
        self.assertEqual(
            r,
            {
                "valid": False,
                "errors": [
                    {"code": "custom_validation_failed", "path": "components", "message": "A2UI validate hook threw"}
                ],
            },
        )

    def test_unreadable_item_rejects_alone_and_later_coroutines_still_close(self):
        class Unreadable(Exception):
            def __str__(self):
                raise RuntimeError("str")

        async def check():
            return None

        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            r = validate_a2ui_components(components=_text("body"), validate=lambda _: [Unreadable(), check()])
            gc.collect()
        self.assertEqual([str(w.message) for w in caught], [])
        self.assertEqual(
            r["errors"],
            [
                {"code": "custom_validation_failed", "path": "components", "message": "A2UI validate hook threw"},
                {"code": "custom_validation_failed", "path": "components", "message": "validate must be synchronous"},
            ],
        )

    def test_awaitable_in_returned_list_rejects_without_never_awaited_warning(self):
        async def check():
            return None

        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            r = validate_a2ui_components(components=_text("body"), validate=lambda _: ["bad", check()])
            gc.collect()
        self.assertEqual([str(w.message) for w in caught], [])
        self.assertEqual(
            r["errors"],
            [
                {"code": "custom_validation_failed", "path": "components", "message": "bad"},
                {"code": "custom_validation_failed", "path": "components", "message": "validate must be synchronous"},
            ],
        )


if __name__ == "__main__":
    unittest.main()
