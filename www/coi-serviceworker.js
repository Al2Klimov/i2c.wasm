// SPDX-License-Identifier: AGPL-3.0-or-later

// SharedArrayBuffer -- which the WASM console needs, because icinga2 starts real
// threads before the console even opens -- is only handed out to cross-origin
// isolated pages, and that requires two response headers a static www root can't
// set by itself:
//
//     Cross-Origin-Opener-Policy: same-origin
//     Cross-Origin-Embedder-Policy: require-corp
//
// This file is both the page-side registrar and the service worker that adds
// those headers to every response, so the www root works on a plain static host.
// If the server already sends them, this does nothing.

if (typeof window === "undefined") {
    self.addEventListener("install", function () {
        self.skipWaiting();
    });

    self.addEventListener("activate", function (event) {
        event.waitUntil(self.clients.claim());
    });

    self.addEventListener("fetch", function (event) {
        var request = event.request;

        if (request.cache === "only-if-cached" && request.mode !== "same-origin") {
            return;
        }

        event.respondWith(
            fetch(request)
                .then(function (response) {
                    if (response.status === 0) {
                        return response; // opaque, can't rewrite headers
                    }

                    var headers = new Headers(response.headers);

                    headers.set("Cross-Origin-Embedder-Policy", "require-corp");
                    headers.set("Cross-Origin-Opener-Policy", "same-origin");
                    headers.set("Cross-Origin-Resource-Policy", "cross-origin");

                    return new Response(response.body, {
                        status: response.status,
                        statusText: response.statusText,
                        headers: headers
                    });
                })
                .catch(function (err) {
                    return new Response(String(err), { status: 500 });
                })
        );
    });
} else {
    (function () {
        if (window.crossOriginIsolated) {
            return;
        }

        if (!window.isSecureContext || !navigator.serviceWorker) {
            return; // nothing we can do; main.js explains the consequences
        }

        // The worker only takes effect on a reload. Guard it so a host that
        // strips the headers anyway can't put us in a reload loop.
        var RELOADED = "coi-serviceworker-reloaded";

        navigator.serviceWorker.register(document.currentScript.src).then(
            function (registration) {
                if (registration.active && !navigator.serviceWorker.controller) {
                    if (!sessionStorage.getItem(RELOADED)) {
                        sessionStorage.setItem(RELOADED, "1");
                        window.location.reload();
                    }
                }
            },
            function (err) {
                console.error("coi-serviceworker registration failed:", err);
            }
        );

        navigator.serviceWorker.addEventListener("controllerchange", function () {
            if (!sessionStorage.getItem(RELOADED)) {
                sessionStorage.setItem(RELOADED, "1");
                window.location.reload();
            }
        });
    })();
}
