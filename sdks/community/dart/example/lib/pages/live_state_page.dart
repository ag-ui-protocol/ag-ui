import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import 'package:ag_ui/ag_ui.dart';
import '../models/endpoint_config.dart';
import '../models/seed_state.dart';
import '../services/ag_ui_service.dart';
import '../services/ids.dart';
import '../services/json_patch.dart';
import '../widgets/chat_input_widget.dart';
import '../widgets/checklist_widget.dart';
import '../widgets/recipe_card_widget.dart';
import '../widgets/predictive_steps_widget.dart';

/// Page for the live-state-projection features (`agentic_generative_ui`,
/// `shared_state`, `predictive_state_updates`): STATE_SNAPSHOT + RFC-6902 STATE_DELTA
/// stream applied to a local document that renders reactively.
class LiveStatePage extends StatelessWidget {
  final EndpointConfig endpoint;

  const LiveStatePage({super.key, required this.endpoint});

  @override
  Widget build(BuildContext context) {
    return ChangeNotifierProvider<LiveStatePageState>(
      create: (_) => LiveStatePageState(endpoint: endpoint),
      child: const LiveStatePageView(),
    );
  }
}

class LiveStatePageView extends StatelessWidget {
  const LiveStatePageView({super.key});

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final state = context.watch<LiveStatePageState>();

    return Scaffold(
      backgroundColor: theme.colorScheme.surface,
      appBar: AppBar(
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(state.endpoint.name, style: theme.textTheme.titleMedium),
            Text(
              state.endpoint.description,
              style: theme.textTheme.bodySmall?.copyWith(
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
          ],
        ),
        bottom: state.busy
            ? const PreferredSize(
                preferredSize: Size.fromHeight(2),
                child: LinearProgressIndicator(),
              )
            : null,
      ),
      body: Column(
        children: [
          Expanded(child: _DocBody(state: state)),
          if (state.lastSummary != null)
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
              child: Row(
                children: [
                  Icon(
                    Icons.smart_toy,
                    size: 16,
                    color: theme.colorScheme.primary,
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      state.lastSummary!,
                      style: theme.textTheme.bodySmall,
                    ),
                  ),
                ],
              ),
            ),
          ChatInputWidget(
            onSendMessage: state.sendMessage,
            isEnabled: !state.busy,
          ),
        ],
      ),
    );
  }
}

class _DocBody extends StatelessWidget {
  final LiveStatePageState state;
  const _DocBody({required this.state});

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final doc = state.doc;

    if (doc == null) {
      return Center(
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            Icon(
              state.endpoint.icon,
              size: 64,
              color: theme.colorScheme.outline,
            ),
            const SizedBox(height: 16),
            Text(
              'Send a message to generate a plan…',
              style: theme.textTheme.titleMedium?.copyWith(
                color: theme.colorScheme.outline,
              ),
            ),
          ],
        ),
      );
    }

    switch (state.endpoint.path) {
      case 'agentic_generative_ui':
        return ChecklistWidget(steps: (doc['steps'] as List?) ?? const []);
      case 'shared_state':
        return RecipeCardWidget(
          recipe: (doc['recipe'] as Map?)?.cast<String, dynamic>() ?? const {},
          enabled: !state.busy,
          onEditTitle: state.editTitle,
          onChangeServings: state.changeServings,
          onAddIngredient: state.addIngredient,
          onRemoveIngredient: state.removeIngredient,
        );
      case 'predictive_state_updates':
        final recipe =
            (doc['recipe'] as Map?)?.cast<String, dynamic>() ?? const {};
        final draft = (doc['_predictive'] as Map?)?['draft'] as String?;
        return PredictiveStepsWidget(
          steps: (recipe['steps'] as List?) ?? const [],
          draft: draft,
        );
      default:
        return const SizedBox.shrink();
    }
  }
}

class LiveStatePageState extends ChangeNotifier {
  final EndpointConfig endpoint;
  final AgUiService _service;
  final String _threadId = uid('thread');
  final List<Message> _history = [];

  /// The live document (deep-mutable); null until the first STATE_SNAPSHOT, except
  /// the recipe routes which paint their seed immediately.
  dynamic doc;
  bool _busy = false;
  bool disposed = false;
  String? lastSummary;

  LiveStatePageState({required this.endpoint, AgUiService? service})
    : _service = service ?? AgUiService() {
    final seed = seedStateFns[endpoint.path];
    if (seed != null) doc = seed();
  }

  bool get busy => _busy;

  void _notify() {
    if (!disposed) notifyListeners();
  }

  Future<void> sendMessage(String text) async {
    if (disposed || text.trim().isEmpty || _busy) return;
    _clearPrediction();

    _history.add(UserMessage(id: uid('user'), content: text.trim()));
    _busy = true;
    lastSummary = null;
    notifyListeners();

    var finished = false;
    try {
      await for (final event in _service.run(
        endpoint.path,
        threadId: _threadId,
        messages: _history,
        state: _stateForRequest(),
      )) {
        if (disposed) return;
        _handleEvent(event);
        if (event is RunErrorEvent) {
          finished = true;
          break;
        }
        if (event is RunFinishedEvent) {
          finished = true;
          break;
        }
      }
      if (!disposed && !finished) {
        throw StateError('The run was interrupted before it completed.');
      }
    } catch (e) {
      if (!disposed) lastSummary = 'Error: $e';
    } finally {
      if (!disposed) {
        _clearPrediction();
        _busy = false;
        notifyListeners();
      }
    }
  }

  /// `agentic_generative_ui` owns its document; the recipe routes echo the (possibly
  /// user-edited) local document back so the server adopts it (last-writer-wins). The
  /// echo is cloned so an in-flight request never aliases the live, mutating doc.
  dynamic _stateForRequest() {
    if (endpoint.path == 'agentic_generative_ui' || doc == null) return null;
    return jsonDecode(jsonEncode(doc));
  }

  void _handleEvent(BaseEvent event) {
    // The document is the focus of these demos. The assistant's "what I changed"
    // summary is shown in the strip below; reasoning is intentionally not separately
    // surfaced here (the live document reaction is the feedback). RUN_ERROR is surfaced
    // in the summary strip so it is never silently swallowed.
    if (event is StateSnapshotEvent) {
      // snapshot is `dynamic` and could be null; clone when present, else reset.
      doc = _documentCopy(event.snapshot);
    } else if (event is StateDeltaEvent) {
      final next = applyJsonPatch(_documentCopy(doc), event.delta);
      doc = _documentCopy(next);
    } else if (event is TextMessageStartEvent) {
      lastSummary = '';
    } else if (event is TextMessageContentEvent) {
      lastSummary = (lastSummary ?? '') + event.delta;
    } else if (event is TextMessageChunkEvent) {
      lastSummary = (lastSummary ?? '') + (event.delta ?? '');
    } else if (event is MessagesSnapshotEvent) {
      _history
        ..clear()
        ..addAll(event.messages);
    } else if (event is RunErrorEvent) {
      lastSummary = '⚠️ Run error: ${event.message}';
    }
    _notify();
  }

  void _clearPrediction() {
    if (doc is Map) doc.remove('_predictive');
  }

  Map<String, dynamic>? _documentCopy(dynamic value) {
    if (value == null) return null;
    final copy = jsonDecode(jsonEncode(value));
    if (copy is! Map<String, dynamic>) {
      throw const FormatException('State document must be an object');
    }
    _validateRecipe(copy['recipe']);
    _validateChecklist(copy['steps']);
    final prediction = copy['_predictive'];
    if (prediction != null &&
        (prediction is! Map<String, dynamic> ||
            (prediction['draft'] != null && prediction['draft'] is! String))) {
      throw const FormatException('Malformed prediction state');
    }
    return copy;
  }

  void _validateRecipe(dynamic recipe) {
    if (recipe == null) return;
    if (recipe is! Map<String, dynamic>) {
      throw const FormatException('Recipe state must be an object');
    }
    if (recipe['title'] != null && recipe['title'] is! String) {
      throw const FormatException('Recipe title must be a string');
    }
    if (recipe['servings'] != null && recipe['servings'] is! num) {
      throw const FormatException('Recipe servings must be a number');
    }
    final steps = recipe['steps'];
    if (steps != null &&
        (steps is! List || steps.any((step) => step is! String))) {
      throw const FormatException('Recipe steps must be strings');
    }
    final ingredients = recipe['ingredients'];
    if (ingredients == null) return;
    if (ingredients is! List) {
      throw const FormatException('Recipe ingredients must be an array');
    }
    for (final ingredient in ingredients) {
      if (ingredient is! Map<String, dynamic> ||
          ingredient['name'] is! String ||
          ingredient['amount'] is! String) {
        throw const FormatException(
          'Ingredient name and amount must be strings',
        );
      }
    }
  }

  void _validateChecklist(dynamic steps) {
    if (steps == null) return;
    if (steps is! List) {
      throw const FormatException('Checklist steps must be an array');
    }
    for (final step in steps) {
      if (step is! Map<String, dynamic> ||
          step['description'] is! String ||
          step['status'] is! String) {
        throw const FormatException(
          'Checklist description and status must be strings',
        );
      }
    }
  }

  // --- Recipe card edits (shared_state collaboration) ---

  Map<String, dynamic>? get _recipe =>
      (doc?['recipe'] as Map?)?.cast<String, dynamic>();

  void editTitle(String title) {
    if (disposed || _busy) return;
    final r = _recipe;
    if (r == null) return;
    r['title'] = title;
    _notify();
  }

  void changeServings(int delta) {
    if (disposed || _busy) return;
    final r = _recipe;
    if (r == null) return;
    final current = ((r['servings'] as num?) ?? 0).toInt();
    r['servings'] = (current + delta).clamp(1, 99);
    _notify();
  }

  void addIngredient(String name, String amount) {
    if (disposed || _busy) return;
    final r = _recipe;
    if (r == null || name.trim().isEmpty) return;
    final list = (r['ingredients'] as List?) ?? (r['ingredients'] = []);
    list.add({'name': name.trim(), 'amount': amount.trim()});
    _notify();
  }

  void removeIngredient(int index) {
    if (disposed || _busy) return;
    final r = _recipe;
    final list = r?['ingredients'] as List?;
    if (list == null || index < 0 || index >= list.length) return;
    list.removeAt(index);
    _notify();
  }

  @override
  void dispose() {
    if (disposed) return;
    _clearPrediction();
    disposed = true;
    _service.dispose();
    super.dispose();
  }
}
