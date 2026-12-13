import 'dart:convert';

import 'package:ag_ui/ag_ui.dart';
import 'package:test/test.dart';

const _rejectedMarker = 'CAPABILITY_REJECTED_SECRET_MARKER';

final class _RejectedValue {
  @override
  String toString() => _rejectedMarker;
}

Matcher _fieldError(String field) => isA<AGUIValidationError>()
    .having((error) => error.field, 'field', field)
    .having((error) => error.json, 'json', isNull)
    .having((error) => error.cause, 'cause', isNull)
    .having(
      (error) => error.value.toString(),
      'value',
      isNot(contains(_rejectedMarker)),
    )
    .having(
      (error) => error.toString(),
      'rendered error',
      isNot(contains(_rejectedMarker)),
    );

Map<String, dynamic> _completeCapabilities() => {
      'identity': {
        'name': 'Fixture Agent',
        'type': 'test',
        'description': 'synthetic',
        'version': '1.0.0',
        'provider': 'example',
        'documentationUrl': 'https://example.invalid/docs',
        'metadata': {
          'nested': {'nullable': null},
          'enabled': false,
        },
      },
      'transport': {
        'streaming': true,
        'websocket': false,
        'httpBinary': true,
        'pushNotifications': false,
        'resumable': true,
      },
      'tools': {
        'supported': true,
        'items': [
          {
            'name': 'lookup',
            'description': 'synthetic',
            'parameters': {'type': 'object', 'required': <dynamic>[]},
            'metadata': {'nested': null},
          },
        ],
        'parallelCalls': false,
        'clientProvided': true,
      },
      'output': {
        'structuredOutput': false,
        'supportedMimeTypes': ['text/plain', 'application/json'],
      },
      'state': {
        'snapshots': true,
        'deltas': true,
        'memory': false,
        'persistentState': false,
      },
      'multiAgent': {
        'supported': true,
        'delegation': true,
        'handoffs': false,
        'subagents': [
          {'name': 'researcher', 'description': 'synthetic'},
        ],
      },
      'reasoning': {'supported': true, 'streaming': false, 'encrypted': true},
      'multimodal': {
        'input': {
          'image': true,
          'audio': false,
          'video': true,
          'pdf': false,
          'file': true,
        },
        'output': {'image': false, 'audio': true},
      },
      'execution': {
        'codeExecution': false,
        'sandboxed': true,
        'maxIterations': 1.0,
        'maxExecutionTime': 1000.0,
      },
      'humanInTheLoop': {
        'supported': true,
        'approvals': false,
        'interventions': true,
        'feedback': false,
        'interrupts': true,
        'approveWithEdits': false,
      },
      'custom': {
        'flag': false,
        'limit': 0,
        'empty': <dynamic>[],
        'nested': {'nullable': null},
      },
    };

void main() {
  group('AgentCapabilities', () {
    test('public model round-trips every shared field', () {
      final input = _completeCapabilities();
      final encoded = AgentCapabilities.fromJson(input).toJson();

      expect(encoded, input);
      expect((encoded['execution'] as Map)['maxIterations'], 1);
      expect((encoded['identity'] as Map)['metadata'], {
        'nested': {'nullable': null},
        'enabled': false,
      });
      expect(
        ((encoded['tools'] as Map)['items'] as List).single,
        containsPair('metadata', {'nested': null}),
      );
    });

    test(
      'empty and explicit false, zero, lists, maps, and objects survive',
      () {
        expect(const AgentCapabilities().toJson(), isEmpty);
        final value = AgentCapabilities.fromJson({
          'identity': <String, dynamic>{},
          'transport': {'streaming': false},
          'tools': {'supported': false, 'items': <dynamic>[]},
          'output': {'supportedMimeTypes': <dynamic>[]},
          'multiAgent': {'subagents': <dynamic>[]},
          'execution': {'maxIterations': 0, 'maxExecutionTime': 0},
          'custom': <String, dynamic>{},
        });
        expect(value.toJson(), {
          'identity': <String, dynamic>{},
          'transport': {'streaming': false},
          'tools': {'supported': false, 'items': <dynamic>[]},
          'output': {'supportedMimeTypes': <dynamic>[]},
          'multiAgent': {'subagents': <dynamic>[]},
          'execution': {'maxIterations': 0, 'maxExecutionTime': 0},
          'custom': <String, dynamic>{},
        });
      },
    );

    test('reads every snake_case alias and emits camelCase', () {
      final value = AgentCapabilities.fromJson({
        'identity': {'documentation_url': 'docs'},
        'transport': {'http_binary': false, 'push_notifications': true},
        'tools': {'parallel_calls': false, 'client_provided': true},
        'output': {
          'structured_output': true,
          'supported_mime_types': ['text/plain'],
        },
        'state': {'persistent_state': false},
        'multi_agent': {
          'subagents': [
            {'name': 'worker'},
          ],
        },
        'execution': {
          'code_execution': true,
          'max_iterations': 2.0,
          'max_execution_time': 3,
        },
        'human_in_the_loop': {'approve_with_edits': false},
      });

      expect(value.toJson(), {
        'identity': {'documentationUrl': 'docs'},
        'transport': {'httpBinary': false, 'pushNotifications': true},
        'tools': {'parallelCalls': false, 'clientProvided': true},
        'output': {
          'structuredOutput': true,
          'supportedMimeTypes': ['text/plain'],
        },
        'state': {'persistentState': false},
        'multiAgent': {
          'subagents': [
            {'name': 'worker'},
          ],
        },
        'execution': {
          'codeExecution': true,
          'maxIterations': 2,
          'maxExecutionTime': 3,
        },
        'humanInTheLoop': {'approveWithEdits': false},
      });
    });

    test('camelCase presence wins over snake_case, including null', () {
      final value = AgentCapabilities.fromJson({
        'multiAgent': null,
        'multi_agent': {'supported': true},
        'transport': {'httpBinary': null, 'http_binary': true},
      });
      expect(value.multiAgent, isNull);
      expect(value.transport?.httpBinary, isNull);
    });

    test('nested wrong types identify complete canonical paths', () {
      final invalid = <Map<String, dynamic>, String>{
        {
          'transport': {'httpBinary': 'yes'},
        }: 'transport.httpBinary',
        {
          'multimodal': {
            'input': {'video': 1},
          },
        }: 'multimodal.input.video',
        {
          'multiAgent': {
            'subagents': [
              {'name': false},
            ],
          },
        }: 'multiAgent.subagents[0].name',
        {
          'tools': {
            'items': [
              {'name': 'x', 'description': false},
            ],
          },
        }: 'tools.items[0].description',
        {
          'output': {
            'supportedMimeTypes': ['text/plain', false],
          },
        }: 'output.supportedMimeTypes[1]',
        {'custom': <dynamic>[]}: 'custom',
      };
      for (final entry in invalid.entries) {
        expect(
          () => AgentCapabilities.fromJson(entry.key),
          throwsA(_fieldError(entry.value)),
          reason: entry.key.toString(),
        );
      }
    });

    test('required sub-agent name is enforced', () {
      expect(
        () => AgentCapabilities.fromJson({
          'multiAgent': {
            'subagents': [<String, dynamic>{}],
          },
        }),
        throwsA(_fieldError('multiAgent.subagents[0].name')),
      );
    });

    test('copy keeps omitted values and clears nullable fields', () {
      final value = AgentCapabilities.fromJson(_completeCapabilities());
      expect(value.copyWith().toJson(), value.toJson());
      expect(value.copyWith(identity: null).identity, isNull);
      expect(value.identity!.copyWith(metadata: null).metadata, isNull);
      expect(value.transport!.copyWith(httpBinary: null).httpBinary, isNull);
      expect(value.tools!.copyWith(items: null).items, isNull);
      expect(
        value.output!.copyWith(supportedMimeTypes: null).supportedMimeTypes,
        isNull,
      );
      expect(
        value.state!.copyWith(persistentState: null).persistentState,
        isNull,
      );
      expect(value.multiAgent!.copyWith(subagents: null).subagents, isNull);
      expect(value.reasoning!.copyWith(encrypted: null).encrypted, isNull);
      expect(value.multimodal!.copyWith(input: null).input, isNull);
      expect(
        value.execution!.copyWith(maxIterations: null).maxIterations,
        isNull,
      );
      expect(
        value.humanInTheLoop!.copyWith(approveWithEdits: null).approveWithEdits,
        isNull,
      );
      expect(value.copyWith(custom: null).custom, isNull);
    });

    test('execution limits use the canonical non-negative safe integer domain',
        () {
      for (final value in <num>[0, 1.0, 9007199254740991]) {
        expect(
          ExecutionCapabilities.fromJson({
            'maxIterations': value,
          }).maxIterations,
          value.toInt(),
        );
      }

      for (final value in <Object?>[
        -1,
        9007199254740992,
        1.5,
        double.nan,
        double.infinity,
        '1',
        true,
        9.223372036854776e18,
        -9.223372036854778e18,
      ]) {
        expect(
          () => ExecutionCapabilities.fromJson({'maxExecutionTime': value}),
          throwsA(_fieldError('maxExecutionTime')),
          reason: value.toString(),
        );
      }
      expect(
        () => ExecutionCapabilities(maxIterations: 1.5),
        throwsA(_fieldError('maxIterations')),
      );
      expect(
        () => ExecutionCapabilities(maxIterations: 1)
            .copyWith(maxIterations: '1'),
        throwsA(_fieldError('maxIterations')),
      );
    });

    test('both execution limits validate decode, construction, and copy', () {
      for (final value in <num>[0, 1.0, 9007199254740991]) {
        final decoded = ExecutionCapabilities.fromJson({
          'maxIterations': value,
          'maxExecutionTime': value,
        });
        expect(jsonDecode(jsonEncode(decoded.toJson())), {
          'maxIterations': value,
          'maxExecutionTime': value,
        });
        expect(
          ExecutionCapabilities(maxIterations: value, maxExecutionTime: value)
              .toJson(),
          decoded.toJson(),
        );
        expect(
          ExecutionCapabilities()
              .copyWith(maxIterations: value, maxExecutionTime: value)
              .toJson(),
          decoded.toJson(),
        );
      }
      for (final value in <num>[
        -1,
        0.5,
        9007199254740992,
        double.infinity,
        double.negativeInfinity,
        double.nan,
      ]) {
        for (final field in ['maxIterations', 'maxExecutionTime']) {
          expect(
            () => ExecutionCapabilities.fromJson({field: value}),
            throwsA(_fieldError(field)),
          );
          expect(
            () => field == 'maxIterations'
                ? ExecutionCapabilities(maxIterations: value)
                : ExecutionCapabilities(maxExecutionTime: value),
            throwsA(_fieldError(field)),
          );
          expect(
            () => field == 'maxIterations'
                ? ExecutionCapabilities().copyWith(maxIterations: value)
                : ExecutionCapabilities().copyWith(maxExecutionTime: value),
            throwsA(_fieldError(field)),
          );
        }
      }
    });

    test(
        'open JSON keeps ordinary encryptedValue keys and unrestricted numbers',
        () {
      final arbitrary = <String, dynamic>{
        'encryptedValue': {'ordinary': true},
        'wide': 9007199254740992,
        'negative': -9007199254740992,
        'fraction': 0.125,
        'nested': [null, false, <String, dynamic>{}],
      };
      final input = <String, dynamic>{
        'identity': {'metadata': arbitrary},
        'custom': arbitrary,
        'tools': {
          'items': [
            {
              'name': 'open',
              'description': 'Open values',
              'metadata': arbitrary,
              'parameters': arbitrary,
            }
          ],
        },
      };
      expect(AgentCapabilities.fromJson(input).toJson(), input);
      expect(
        jsonDecode(AgentCapabilities.fromJson(input).toJsonString()),
        input,
      );
      expect(
        AgentCapabilities(
          identity: IdentityCapabilities(metadata: arbitrary),
          custom: arbitrary,
          tools: ToolsCapabilities(
            items: [
              Tool(
                name: 'open',
                description: 'Open values',
                parameters: arbitrary,
                metadata: arbitrary,
              ),
            ],
          ),
        ).toJson(),
        input,
      );
    });

    test('raw open JSON preserves the runtime-decoded adjacent odd integer',
        () {
      const raw = '{"custom":{"value":9007199254740993}}';
      final decoded = jsonDecode(raw) as Map<String, dynamic>;
      final capabilities = AgentCapabilities.fromJson(decoded);
      expect(capabilities.toJson(), decoded);
      expect(capabilities.toJsonString(), jsonEncode(decoded));
    });

    test(
      'VM decoding retains the adjacent odd integer before model input',
      () {
        final decoded = jsonDecode('{"custom":{"value":9007199254740993}}')
            as Map<String, dynamic>;
        expect(
          (decoded['custom'] as Map)['value'].toString(),
          '9007199254740993',
        );
        expect(
          AgentCapabilities.fromJson(decoded).toJsonString(),
          jsonEncode(decoded),
        );
      },
      testOn: 'vm',
    );

    test(
      'JavaScript decoding rounds the adjacent odd integer before model input',
      () {
        final decoded = jsonDecode('{"custom":{"value":9007199254740993}}')
            as Map<String, dynamic>;
        expect(
          (decoded['custom'] as Map)['value'].toString(),
          '9007199254740992',
        );
        expect(
          AgentCapabilities.fromJson(decoded).toJsonString(),
          jsonEncode(decoded),
        );
      },
      testOn: 'js',
    );

    test('copyWith accepts empty literals for each collection field', () {
      final value = AgentCapabilities.fromJson(_completeCapabilities());
      expect(
        value.identity!.copyWith(metadata: {}).toJson()['metadata'],
        isEmpty,
      );
      expect(value.copyWith(custom: {}).toJson()['custom'], isEmpty);
      expect(value.tools!.copyWith(items: []).toJson()['items'], isEmpty);
      expect(
        value.output!
            .copyWith(supportedMimeTypes: []).toJson()['supportedMimeTypes'],
        isEmpty,
      );
      expect(
        value.multiAgent!.copyWith(subagents: []).toJson()['subagents'],
        isEmpty,
      );
    });

    test('copyWith rejects incorrect collection elements at their field paths',
        () {
      expect(
        () => const OutputCapabilities().copyWith(supportedMimeTypes: [1]),
        throwsA(_fieldError('supportedMimeTypes[0]')),
      );
      expect(
        () => const ToolsCapabilities().copyWith(items: ['wrong']),
        throwsA(_fieldError('items[0]')),
      );
      expect(
        () => const MultiAgentCapabilities().copyWith(subagents: [false]),
        throwsA(_fieldError('subagents[0]')),
      );
      expect(
        () => const AgentCapabilities()
            .copyWith(custom: <Object?, Object?>{1: 'wrong'}),
        throwsA(_fieldError('custom')),
      );
    });

    test('cyclic open JSON is rejected in decoding and encoding', () {
      final map = <String, dynamic>{};
      map['self'] = map;
      final list = <dynamic>[];
      list.add(list);
      for (final entry in <String, Object>{'map': map, 'list': list}.entries) {
        final expectedPath =
            entry.key == 'map' ? 'custom.value.self' : 'custom.value[0]';
        expect(
          () => AgentCapabilities.fromJson({
            'custom': {'value': entry.value},
          }),
          throwsA(_fieldError(expectedPath)),
        );
        expect(
          () => AgentCapabilities(custom: {'value': entry.value}).toJson(),
          throwsA(_fieldError(expectedPath)),
        );
      }
    });

    test('shared acyclic open JSON children remain valid', () {
      final child = {
        'nested': [null, false, 9007199254740992],
      };
      final input = {
        'custom': {'left': child, 'right': child},
      };
      expect(AgentCapabilities.fromJson(input).toJson(), input);
      expect(AgentCapabilities(custom: input['custom']).toJson(), input);
    });

    test('tool metadata accepts string keys regardless of Dart map parameters',
        () {
      final value = ToolsCapabilities.fromJson({
        'items': [
          {
            'name': 'x',
            'description': 'x',
            'metadata': <Object?, Object?>{'visible': false},
          }
        ],
      });
      expect(value.items!.single.metadata, {'visible': false});
    });

    test('decoded tools retain normalized copies of nested open JSON', () {
      final parameters = {
        'nested': {'mode': 'read'},
      };
      final metadata = {
        'nested': [false],
      };
      final value = ToolsCapabilities.fromJson({
        'items': [
          {
            'name': 'x',
            'description': 'x',
            'parameters': parameters,
            'metadata': metadata,
          }
        ],
      });
      parameters['nested']!['mode'] = 'write';
      metadata['nested']![0] = true;
      expect(value.toJson(), {
        'items': [
          {
            'name': 'x',
            'description': 'x',
            'parameters': {
              'nested': {'mode': 'read'},
            },
            'metadata': {
              'nested': [false],
            },
          }
        ],
      });
    });

    test('standalone subagent name errors do not retain rejected input', () {
      expect(
        () => SubagentInfo.fromJson({'description': _rejectedMarker}),
        throwsA(_fieldError('name')),
      );
      expect(
        () => SubagentInfo.fromJson(
          {'name': _RejectedValue(), 'description': _rejectedMarker},
        ),
        throwsA(_fieldError('name')),
      );
    });

    test('optional null containers normalize to absent, nested null survives',
        () {
      final decoded = AgentCapabilities.fromJson({
        'identity': {'metadata': null},
        'tools': {
          'items': [
            {
              'name': 'x',
              'description': 'x',
              'parameters': null,
              'metadata': null,
            }
          ],
        },
        'multiAgent': {'subagents': null},
        'custom': null,
        'execution': {'maxIterations': null},
      });
      expect(decoded.toJson(), {
        'identity': <String, dynamic>{},
        'tools': {
          'items': [
            {'name': 'x', 'description': 'x'},
          ],
        },
        'multiAgent': <String, dynamic>{},
        'execution': <String, dynamic>{},
      });
    });

    test('non-JSON values are rejected without including their contents', () {
      for (final value in <Object>[
        double.nan,
        double.infinity,
        _RejectedValue(),
      ]) {
        expect(
          () => AgentCapabilities.fromJson({
            'custom': {'secret': value},
          }),
          throwsA(_fieldError('custom.secret')),
        );
        expect(
          () => AgentCapabilities(custom: {'secret': value}).toJson(),
          throwsA(_fieldError('custom.secret')),
        );
      }
    });

    test(
      'unknown fields are dropped without changing arbitrary JSON values',
      () {
        final custom = {
          'nullable': null,
          'nested': [false, 0, <String, dynamic>{}],
        };
        final value = AgentCapabilities.fromJson({
          'custom': custom,
          'unknown': {'drop': true},
        });
        expect(value.toJson(), {'custom': custom});
      },
    );

    test('maps reject non-string keys with structured field paths', () {
      final invalid = <Map<String, dynamic>, String>{
        {
          'identity': {
            'metadata': <Object?, Object?>{1: 'value'},
          },
        }: 'identity.metadata',
        {
          'custom': <Object?, Object?>{1: 'value'},
        }: 'custom',
        {
          'custom': {
            'nested': <Object?, Object?>{1: 'value'},
          },
        }: 'custom.nested',
        {
          'identity': {
            'metadata': {
              'items': [
                <Object?, Object?>{1: 'value'},
              ],
            },
          },
        }: 'identity.metadata.items[0]',
        {
          'tools': {
            'items': [
              <Object?, Object?>{1: 'value'},
            ],
          },
        }: 'tools.items[0]',
        {
          'tools': {
            'items': [
              {
                'name': 'tool',
                'description': 'tool',
                'parameters': <String, dynamic>{},
                'metadata': {
                  'nested': <Object?, Object?>{1: 'value'},
                },
              },
            ],
          },
        }: 'tools.items[0].metadata.nested',
      };
      for (final entry in invalid.entries) {
        expect(
          () => AgentCapabilities.fromJson(entry.key),
          throwsA(_fieldError(entry.value)),
        );
      }
    });

    test('direct arbitrary maps are revalidated during encoding', () {
      const capabilities = AgentCapabilities(
        custom: {
          'nested': <Object?, Object?>{1: 'value'},
        },
      );
      expect(
        capabilities.toJson,
        throwsA(_fieldError('custom.nested')),
      );
    });
  });
}
