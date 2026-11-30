"""Project incomplete Express surfaces into rooted AG-UI wire snapshots."""

from __future__ import annotations

from copy import deepcopy
from typing import Any, Callable

from a2ui.core import A2uiError, PayloadValidator, SurfaceModel
from a2ui.core.catalog import extract_child_refs_from_val


def prune_partial_components(
    surface: SurfaceModel, *, bindings_ready: Callable[[dict[str, Any]], bool]
) -> list[dict[str, Any]]:
    """Prune pending references without modifying the SDK's accumulated state.

    Missing single references and list rows can be removed if the component
    schema still accepts the result. Defer repeating templates until final
    output, when the full template and its data will be available.
    """
    models = surface.components_model
    candidates: dict[str, dict[str, Any] | None] = {}
    edges: dict[str, list[str]] = {}

    def is_template(value: Any) -> bool:
        return isinstance(value, dict) and "componentId" in value

    def reference_ready(value: Any) -> bool:
        if isinstance(value, list):
            return all(reference_ready(item) for item in value)
        return not is_template(value) and all(
            visit(child) for child, _ in extract_child_refs_from_val(value)
        )

    def row_ready(row: Any, nested_slots: set[str]) -> bool:
        if nested_slots and isinstance(row, dict) and not is_template(row):
            return all(
                reference_ready(row[slot]) for slot in nested_slots if slot in row
            )
        return reference_ready(row)

    def visit(component_id: str) -> bool:
        if component_id in candidates:
            return candidates[component_id] is not None
        # A reference back to an ancestor is unavailable during this walk.
        candidates[component_id] = None
        component = models.get(component_id)
        if component is None:
            return False
        original = component.component_tree
        candidate = original.copy()
        spec = component.catalog.get_component_ref_spec(component.type)
        if spec is not None:
            for slot in spec.single_refs | spec.list_refs:
                if slot not in original:
                    continue
                value = original[slot]
                if is_template(value):
                    return False
                if slot in spec.list_refs and isinstance(value, list):
                    nested_slots = spec.nested_refs.get(slot, set())
                    candidate[slot] = [
                        row for row in value if row_ready(row, nested_slots)
                    ]
                elif not reference_ready(value):
                    del candidate[slot]

        if not bindings_ready(candidate):
            return False
        if candidate != original:
            try:
                PayloadValidator(component.catalog).validate_component(candidate)
            except A2uiError:
                # The schema may require the missing prop or a minimum list size.
                return False

        children = (
            [child for child, _ in spec.extract_child_references(candidate)]
            if spec is not None
            else []
        )
        candidates[component_id] = candidate
        edges[component_id] = children
        return True

    if not visit(surface.root_id):
        return []

    # A rejected parent or list row may have visited children that are no longer
    # reachable. Collect only the retained graph, preserving the SDK's wire order.
    reachable: set[str] = set()
    pending = [surface.root_id]
    while pending:
        component_id = pending.pop()
        if component_id in reachable:
            continue
        if component_id not in edges:
            return []
        reachable.add(component_id)
        pending.extend(edges[component_id])
    return [
        deepcopy(candidate)
        for component_id in models.keys
        if component_id in reachable
        and (candidate := candidates[component_id]) is not None
    ]
