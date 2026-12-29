import 'package:http/http.dart' as http;

import '../client/errors.dart';

/// Redirect policy of every request the SDK builds: no redirect is followed.
///
/// Following a redirect re-sends the request, with its custom headers (such
/// as X-API-Key) and, for 307 and 308, its body, to whatever host the
/// `Location` header names. Each request sets `followRedirects = false`, and
/// [refuseRedirect] fails any 3xx response. Endpoints behind a redirect must
/// be configured with their final URL.
///
/// In a browser, the request is sent by the browser: package:http 1.3.0 and
/// later send it with fetch and `redirect: 'error'`, so a redirect fails as a
/// network error that does not name the status; earlier XMLHttpRequest-based
/// versions ignore `followRedirects`, and the browser follows the redirect.
///
/// Throws a [TransportError] when [response] is a redirect (any 3xx), after
/// cancelling its unread body. The error names the status and the origin of
/// [url] only, never its path or query, which can carry credentials.
Future<void> refuseRedirect(http.StreamedResponse response, Uri url) async {
  final status = response.statusCode;
  if (status < 300 || status >= 400) {
    return;
  }
  try {
    await response.stream.listen((_) {}, onError: (Object _) {}).cancel();
  } on Object {
    // The redirect is refused either way; a failed cancel only means this
    // connection may not be released.
  }
  throw TransportError(
    'Refused a $status redirect from ${_origin(url)}: '
    'redirects are not followed; configure the final URL instead',
    statusCode: status,
  );
}

/// Names [url] by its origin (scheme, host and port), leaving out a scheme's
/// default port.
String _origin(Uri url) =>
    (url.isScheme('http') || url.isScheme('https')) && url.host.isNotEmpty
        ? url.origin
        : 'the request URL';
