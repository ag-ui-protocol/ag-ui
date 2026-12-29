/// Following a redirect re-sends a request, with its custom credential
/// headers such as X-API-Key, to whatever host the Location header names.
/// These tests send real dart:io requests to an origin on 127.0.0.1 that
/// redirects to a target on another port, and check that nothing reaches the
/// target and that every 3xx fails.
@TestOn('vm')
library;

import 'dart:async';
import 'dart:io';

import 'package:ag_ui/ag_ui.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:test/test.dart';

/// Every 3xx the origin answers with. dart:io follows 301, 302, 303, 307 and
/// 308 for a GET, and turns a 303 on a POST into a GET; 300 is not a redirect
/// it follows. The SDK follows none of them and fails on each.
const _statuses = [300, 301, 302, 303, 307, 308];

const _credentials = {'X-API-Key': 'example-key'};

const _input = SimpleRunAgentInput(threadId: 'thread', messages: []);

/// An origin that answers each request with the 3xx status its path ends with
/// and a Location at the target. The target answers with a complete run and
/// records every request that reaches it.
class _RedirectServers {
  _RedirectServers._(this._origin, this._target) {
    _origin.listen(_redirect);
    _target.listen(_record);
  }

  static Future<_RedirectServers> start() async => _RedirectServers._(
        await HttpServer.bind(InternetAddress.loopbackIPv4, 0),
        await HttpServer.bind(InternetAddress.loopbackIPv4, 0),
      );

  final HttpServer _origin;
  final HttpServer _target;

  /// The request lines the origin received.
  final originRequests = <String>[];

  /// What reached the target: request line, credential header, body size.
  final targetRequests = <String>[];

  /// The origin as a refused-redirect error names it.
  String get origin => 'http://${_origin.address.address}:${_origin.port}';

  Future<void> _redirect(HttpRequest request) async {
    originRequests.add('${request.method} ${request.uri.path}');
    await request.drain<void>();
    request.response
      ..statusCode = int.parse(request.uri.pathSegments.last)
      ..headers.set(
        HttpHeaders.locationHeader,
        'http://${_target.address.address}:${_target.port}/collect',
      );
    await request.response.close();
  }

  Future<void> _record(HttpRequest request) async {
    final size = await request.fold<int>(0, (sum, chunk) => sum + chunk.length);
    targetRequests.add(
      '${request.method} ${request.uri.path} '
      'x-api-key=${request.headers.value('x-api-key')} body=$size bytes',
    );
    request.response
      ..headers.contentType = ContentType('text', 'event-stream')
      ..write(
        'data: {"type":"RUN_STARTED","threadId":"thread","runId":"run"}\n\n'
        'data: {"type":"RUN_FINISHED","threadId":"thread","runId":"run"}\n\n',
      );
    await request.response.close();
  }

  Future<void> close() async {
    await _origin.close(force: true);
    await _target.close(force: true);
  }
}

/// The error [future] completes with, or null when it completes with a value.
Future<Object?> _errorOf(Future<Object?> future) =>
    future.then<Object?>((_) => null, onError: (Object error) => error);

/// A refused redirect: a [TransportError] that names the status and the
/// origin of the request, never its path or query.
Matcher _refused(int status, String origin) => isA<TransportError>()
    .having(
      (error) => error.message,
      'message',
      'Refused a $status redirect from $origin: '
          'redirects are not followed; configure the final URL instead',
    )
    .having((error) => error.statusCode, 'statusCode', status);

void main() {
  late _RedirectServers servers;

  setUp(() async {
    servers = await _RedirectServers.start();
  });

  tearDown(() async {
    await servers.close();
  });

  /// Checks that no request reached the target, then that each status failed
  /// as a refused redirect.
  void expectRefused(Map<int, Object?> errors) {
    expect(servers.targetRequests, isEmpty);
    for (final status in _statuses) {
      expect(
        errors[status],
        _refused(status, servers.origin),
        reason: 'HTTP $status',
      );
    }
  }

  test('a run refuses every redirect', () async {
    final client = AgUiClient(
      config: AgUiClientConfig(
        baseUrl: '${servers.origin}/agent',
        defaultHeaders: _credentials,
      ),
    );
    addTearDown(client.close);

    final errors = {
      for (final status in _statuses)
        status: await _errorOf(client.runAgent('$status', _input).first),
    };

    expectRefused(errors);
    expect(servers.originRequests, [
      for (final status in _statuses) 'POST /agent/$status',
    ]);
  });

  test('sendRequest refuses every redirect and does not retry it', () async {
    final client = AgUiClient(
      config: AgUiClientConfig(
        baseUrl: servers.origin,
        defaultHeaders: _credentials,
        maxRetries: 2,
        backoffStrategy: const ConstantBackoff(Duration.zero),
      ),
    );
    addTearDown(client.close);

    final errors = {
      for (final status in _statuses)
        status: await _errorOf(
          client.sendRequest('GET', '${servers.origin}/api/$status'),
        ),
    };

    expectRefused(errors);
    expect(servers.originRequests, [
      for (final status in _statuses) 'GET /api/$status',
    ]);
  });

  test('SseClient.connect refuses every redirect', () async {
    final transport = http.Client();
    addTearDown(transport.close);

    final errors = <int, Object?>{};
    for (final status in _statuses) {
      final client = SseClient(httpClient: transport);
      final url = Uri.parse('${servers.origin}/events/$status');
      errors[status] =
          await _errorOf(client.connect(url, headers: _credentials).first);
      await client.close();
    }

    expectRefused(errors);
    expect(servers.originRequests, [
      for (final status in _statuses) 'GET /events/$status',
    ]);
  });

  test('a refused redirect never names the path or query of the request',
      () async {
    final client = AgUiClient(
      config: AgUiClientConfig(baseUrl: 'https://agent.example.com'),
      httpClient: MockClient(
        (request) async => http.Response(
          '',
          307,
          headers: {'location': 'https://elsewhere.example/collect'},
        ),
      ),
    );
    addTearDown(client.close);

    final error = await _errorOf(
      client
          .runAgent('https://agent.example.com:443/v1/run?token=secret', _input)
          .first,
    );

    expect(error, _refused(307, 'https://agent.example.com'));
    expect(error.toString(), isNot(contains('/v1')));
    expect(error.toString(), isNot(contains('secret')));
  });
}
