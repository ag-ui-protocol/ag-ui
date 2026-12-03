import 'package:flutter/material.dart';
import 'package:provider/provider.dart';

import 'models/endpoint_config.dart';
import 'pages/chat_page.dart';
import 'pages/multimodal_chat_page.dart';
import 'pages/client_tools_page.dart';
import 'pages/live_state_page.dart';

void main() {
  runApp(const MyApp());
}

class MyApp extends StatelessWidget {
  const MyApp({super.key});

  @override
  Widget build(BuildContext context) {
    return ChangeNotifierProvider(
      create: (context) => ChatAppState(),
      child: MaterialApp(
        title: 'AG-UI Flutter Dojo',
        theme: ThemeData(
          colorScheme: ColorScheme.fromSeed(seedColor: Colors.blue),
          useMaterial3: true,
        ),
        home: MyHomePage(),
      ),
    );
  }
}

class ChatAppState extends ChangeNotifier {
  int _selectedEndpointIndex = 0;
  final List<EndpointConfig> endpoints = EndpointConfig.availableEndpoints;

  int get selectedEndpointIndex => _selectedEndpointIndex;
  EndpointConfig get selectedEndpoint => endpoints[_selectedEndpointIndex];

  void selectEndpoint(int index) {
    if (index >= 0 && index < endpoints.length) {
      _selectedEndpointIndex = index;
      notifyListeners();
    }
  }
}

class MyHomePage extends StatefulWidget {
  @override
  State<MyHomePage> createState() => _MyHomePageState();
}

class _MyHomePageState extends State<MyHomePage> {
  final _scaffoldKey = GlobalKey<ScaffoldState>();

  @override
  Widget build(BuildContext context) {
    final appState = context.watch<ChatAppState>();
    final selectedIndex = appState.selectedEndpointIndex;
    final endpoint = appState.selectedEndpoint;

    final pageKey = ValueKey(endpoint.path);
    Widget page;
    switch (endpoint.featureKind) {
      case FeatureKind.multimodal:
        page = MultimodalChatPage(key: pageKey, endpoint: endpoint);
      case FeatureKind.clientTools:
      case FeatureKind.approval:
        page = ClientToolsPage(key: pageKey, endpoint: endpoint);
      case FeatureKind.liveState:
        page = LiveStatePage(key: pageKey, endpoint: endpoint);
      case FeatureKind.chat:
        page = ChatPage(key: pageKey, endpoint: endpoint);
    }

    return LayoutBuilder(
      builder: (context, constraints) {
        final narrow = constraints.maxWidth < 600;
        final drawer = _NavigationDrawer(
          endpoints: appState.endpoints,
          selectedIndex: selectedIndex,
          onDestinationSelected: appState.selectEndpoint,
          onClose: () => _scaffoldKey.currentState?.closeEndDrawer(),
        );

        if (!narrow && (_scaffoldKey.currentState?.isEndDrawerOpen ?? false)) {
          WidgetsBinding.instance.addPostFrameCallback((_) {
            if (mounted) _scaffoldKey.currentState?.closeEndDrawer();
          });
        }

        return Scaffold(
          key: _scaffoldKey,
          appBar: narrow
              ? AppBar(
                  title: const Text('AG-UI Flutter Dojo'),
                  actions: [
                    IconButton(
                      key: const Key('open-navigation-menu'),
                      tooltip: 'Open navigation menu',
                      icon: const Icon(Icons.menu),
                      onPressed: () =>
                          _scaffoldKey.currentState?.openEndDrawer(),
                    ),
                  ],
                )
              : null,
          endDrawer: Drawer(width: 320, child: drawer),
          endDrawerEnableOpenDragGesture: narrow,
          body: Row(
            children: [
              if (!narrow)
                SafeArea(
                  child: _DesktopNavigation(
                    endpoints: appState.endpoints,
                    selectedIndex: selectedIndex,
                    onDestinationSelected: appState.selectEndpoint,
                  ),
                ),
              Expanded(key: const ValueKey('active-destination'), child: page),
            ],
          ),
        );
      },
    );
  }
}

class _DesktopNavigation extends StatelessWidget {
  final List<EndpointConfig> endpoints;
  final int selectedIndex;
  final ValueChanged<int> onDestinationSelected;

  const _DesktopNavigation({
    required this.endpoints,
    required this.selectedIndex,
    required this.onDestinationSelected,
  });

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      key: const Key('desktop-navigation'),
      width: 256,
      child: ListView.builder(
        padding: const EdgeInsets.symmetric(vertical: 12),
        itemCount: endpoints.length,
        itemBuilder: (context, index) {
          final endpoint = endpoints[index];
          return ListTile(
            key: ValueKey('nav-${endpoint.path}'),
            leading: Icon(endpoint.icon),
            title: Text(endpoint.name),
            selected: index == selectedIndex,
            onTap: () => onDestinationSelected(index),
          );
        },
      ),
    );
  }
}

class _NavigationDrawer extends StatelessWidget {
  final List<EndpointConfig> endpoints;
  final int selectedIndex;
  final ValueChanged<int> onDestinationSelected;
  final VoidCallback onClose;

  const _NavigationDrawer({
    required this.endpoints,
    required this.selectedIndex,
    required this.onDestinationSelected,
    required this.onClose,
  });

  @override
  Widget build(BuildContext context) {
    return SafeArea(
      child: SingleChildScrollView(
        padding: const EdgeInsets.symmetric(vertical: 12),
        child: Column(
          children: [
            const Padding(
              padding: EdgeInsets.fromLTRB(28, 8, 20, 16),
              child: Text(
                'AG-UI Flutter Dojo',
                style: TextStyle(fontSize: 20, fontWeight: FontWeight.bold),
              ),
            ),
            for (var index = 0; index < endpoints.length; index++)
              ListTile(
                key: ValueKey('drawer-nav-${endpoints[index].path}'),
                leading: Icon(endpoints[index].icon),
                title: Text(endpoints[index].name),
                selected: index == selectedIndex,
                onTap: () {
                  onDestinationSelected(index);
                  onClose();
                },
              ),
          ],
        ),
      ),
    );
  }
}
