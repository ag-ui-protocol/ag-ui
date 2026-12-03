import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:provider/provider.dart';

import 'package:ag_ui_example/main.dart';
import 'package:ag_ui_example/models/endpoint_config.dart';
import 'package:ag_ui_example/models/chat_message.dart';
import 'package:ag_ui_example/pages/client_tools_page.dart';

void main() {
  setUp(() => WidgetController.hitTestWarningShouldBeFatal = true);
  tearDown(() => WidgetController.hitTestWarningShouldBeFatal = false);

  for (final size in const [Size(1400, 1000), Size(1400, 600)]) {
    testWidgets('desktop navigation reaches every destination at $size', (
      WidgetTester tester,
    ) async {
      _setSurface(tester, size);
      await tester.pumpWidget(const MyApp());
      await tester.pump();

      expect(find.byKey(const Key('desktop-navigation')), findsOneWidget);
      for (final endpoint in EndpointConfig.availableEndpoints) {
        final destination = find.byKey(ValueKey('nav-${endpoint.path}'));
        await tester.ensureVisible(destination);
        await tester.tap(destination);
        await tester.pump();
        expect(
          tester.takeException(),
          isNull,
          reason: 'building ${endpoint.name} at $size',
        );
        expect(
          find.byKey(ValueKey(endpoint.path)),
          findsOneWidget,
          reason: '${endpoint.name} should be reachable at $size',
        );
      }
    });
  }

  testWidgets('narrow navigation drawer reaches every destination', (
    WidgetTester tester,
  ) async {
    const size = Size(390, 600);
    _setSurface(tester, size);
    await tester.pumpWidget(const MyApp());
    await tester.pump();

    expect(find.byKey(const Key('open-navigation-menu')), findsOneWidget);
    for (final endpoint in EndpointConfig.availableEndpoints) {
      await tester.tap(find.byKey(const Key('open-navigation-menu')));
      await tester.pumpAndSettle();
      final destination = find.byKey(ValueKey('drawer-nav-${endpoint.path}'));
      expect(destination, findsOneWidget);
      await tester.ensureVisible(destination);
      await tester.tap(destination);
      await tester.pumpAndSettle();
      expect(
        tester.takeException(),
        isNull,
        reason: 'building ${endpoint.name} at $size',
      );
      expect(
        find.byKey(ValueKey(endpoint.path)),
        findsOneWidget,
        reason: '${endpoint.name} should be reachable at $size',
      );
    }
  });

  testWidgets('narrow drawer dismisses with Escape', (tester) async {
    _setSurface(tester, const Size(390, 600));
    await tester.pumpWidget(const MyApp());

    await tester.tap(find.byKey(const Key('open-navigation-menu')));
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey('drawer-nav-agentic_chat')),
      findsOneWidget,
    );

    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('drawer-nav-agentic_chat')), findsNothing);
  });

  testWidgets('drawer does not reopen after narrow-wide-narrow resize', (
    tester,
  ) async {
    _setSurface(tester, const Size(390, 600));
    await tester.pumpWidget(const MyApp());
    await tester.tap(find.byKey(const Key('open-navigation-menu')));
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey('drawer-nav-agentic_chat')),
      findsOneWidget,
    );

    tester.view.physicalSize = const Size(1400, 600);
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('desktop-navigation')), findsOneWidget);

    tester.view.physicalSize = const Size(390, 600);
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('open-navigation-menu')), findsOneWidget);
    expect(find.byKey(const ValueKey('drawer-nav-agentic_chat')), findsNothing);
  });

  testWidgets('resizing preserves populated page state', (tester) async {
    _setSurface(tester, const Size(1400, 600));
    await tester.pumpWidget(const MyApp());
    final endpoint = EndpointConfig.availableEndpoints.firstWhere(
      (endpoint) => endpoint.featureKind == FeatureKind.approval,
    );
    final destination = find.byKey(ValueKey('nav-${endpoint.path}'));
    await tester.ensureVisible(destination);
    await tester.tap(destination);
    await tester.pump();
    final state = tester
        .element(find.byType(Switch))
        .read<ClientToolsPageState>();
    state.messages.add(
      ChatMessage(
        id: 'saved',
        type: ChatMessageType.user,
        content: 'Saved conversation',
        timestamp: DateTime.utc(2026),
      ),
    );
    state.setApprovalGate(false);
    await tester.pump();

    for (final size in const [Size(390, 600), Size(1400, 600)]) {
      tester.view.physicalSize = size;
      await tester.pumpAndSettle();
      expect(
        tester.element(find.byType(Switch)).read<ClientToolsPageState>(),
        same(state),
      );
      expect(find.text('Saved conversation'), findsOneWidget);
      expect(tester.widget<Switch>(find.byType(Switch)).value, isFalse);
    }
  });

  testWidgets('narrow menu and approval gate can be tapped independently', (
    tester,
  ) async {
    _setSurface(tester, const Size(390, 600));
    await tester.pumpWidget(const MyApp());
    final menu = find.byKey(const Key('open-navigation-menu'));
    await tester.tap(menu);
    await tester.pumpAndSettle();
    final endpoint = EndpointConfig.availableEndpoints.firstWhere(
      (endpoint) => endpoint.featureKind == FeatureKind.approval,
    );
    final destination = find.byKey(ValueKey('drawer-nav-${endpoint.path}'));
    await tester.ensureVisible(destination);
    await tester.tap(destination);
    await tester.pumpAndSettle();
    final gate = find.byType(Switch);
    expect(tester.getRect(menu).overlaps(tester.getRect(gate)), isFalse);
    await tester.tap(gate);
    await tester.pumpAndSettle();
    expect(tester.widget<Switch>(gate).value, isFalse);
    expect(find.byKey(ValueKey('drawer-nav-${endpoint.path}')), findsNothing);
    await tester.tap(menu);
    await tester.pumpAndSettle();
    expect(find.byKey(ValueKey('drawer-nav-${endpoint.path}')), findsOneWidget);
  });
}

void _setSurface(WidgetTester tester, Size size) {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
}
