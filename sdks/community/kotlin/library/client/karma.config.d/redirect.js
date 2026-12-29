// Serves a redirect from the Karma server for HttpAgentBrowserRedirectTest (wasmJsTest).
// /agui-redirect/start answers 307 to /agui-redirect/target, which serves a complete AG-UI
// run and counts its requests; /agui-redirect/hits returns that count.
;(function (config) {
    let targetHits = 0;

    function aguiRedirect() {
        return function (request, response, next) {
            const path = request.url.split('?')[0];
            if (path === '/agui-redirect/start') {
                response.writeHead(307, { Location: '/agui-redirect/target' });
                response.end();
            } else if (path === '/agui-redirect/target') {
                targetHits++;
                response.writeHead(200, { 'Content-Type': 'text/event-stream' });
                response.end(
                    'data: {"type":"RUN_STARTED","threadId":"t","runId":"r"}\n\n' +
                    'data: {"type":"RUN_FINISHED","threadId":"t","runId":"r"}\n\n'
                );
            } else if (path === '/agui-redirect/hits') {
                response.writeHead(200, { 'Content-Type': 'text/plain' });
                response.end(String(targetHits));
            } else {
                next();
            }
        };
    }

    config.plugins.push({ 'middleware:agui-redirect': ['factory', aguiRedirect] });
    config.set({ beforeMiddleware: (config.beforeMiddleware || []).concat(['agui-redirect']) });
})(config);
