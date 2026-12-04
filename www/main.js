// SPDX-License-Identifier: AGPL-3.0-or-later

// Unlike tty.pub proper there's no play button and no server: opening the page
// starts `icinga2 console` compiled to WebAssembly, right here in the browser.
//
// The module itself runs in icinga2-worker.js (it blocks on stdin, so it can't
// run on the UI thread). This file owns the terminal, does local line editing,
// and ships finished lines over to the worker through a SharedArrayBuffer.

(function () {
    var CTRL_BYTES = 8;
    var DATA_BYTES = 8192;

    // convertEol: the console writes bare \n, which a terminal renders as a
    // line feed without a carriage return (output walking off to the right).
    var term = new Terminal({ cursorBlink: true, convertEol: true });

    term.open(document.getElementById("terminal"));
    term.focus();

    // Handle for poking at the console from devtools, and for driving it from a
    // headless browser.
    window.icingaTerm = term;

    function fail(msg) {
        term.writeln("\x1b[31m\x1b[1m" + msg + "\x1b[0m");
    }

    if (typeof SharedArrayBuffer === "undefined" || !self.crossOriginIsolated) {
        fail("This page isn't cross-origin isolated, so SharedArrayBuffer is unavailable.");
        fail("icinga2 needs real threads (it starts a thread pool before the console");
        fail("even opens), which in a browser means SharedArrayBuffer, which means the");
        fail("page must be served with:");
        fail("    Cross-Origin-Opener-Policy: same-origin");
        fail("    Cross-Origin-Embedder-Policy: require-corp");
        fail("coi-serviceworker.js normally arranges this; it may have failed to register.");
        return;
    }

    var sab = new SharedArrayBuffer(CTRL_BYTES + DATA_BYTES);
    var ctrl = new Int32Array(sab, 0, 2);
    var data = new Uint8Array(sab, CTRL_BYTES);
    var encoder = new TextEncoder();

    var outbox = [];
    var eofQueued = false;

    function pump() {
        if (Atomics.load(ctrl, 0) !== 0) {
            return; // worker hasn't taken the previous chunk yet
        }

        if (outbox.length) {
            var n = Math.min(outbox.length, DATA_BYTES);

            for (var i = 0; i < n; i++) {
                data[i] = outbox[i];
            }

            outbox = outbox.slice(n);
            Atomics.store(ctrl, 1, n);
        } else if (eofQueued) {
            eofQueued = false;
            Atomics.store(ctrl, 1, -1);
        } else {
            return;
        }

        Atomics.store(ctrl, 0, 1);
        Atomics.notify(ctrl, 0);
    }

    // The worker consumes asynchronously, so a chunk that didn't fit now gets
    // picked up here.
    setInterval(pump, 10);

    function send(str) {
        var bytes = encoder.encode(str);

        for (var i = 0; i < bytes.length; i++) {
            outbox.push(bytes[i]);
        }

        pump();
    }

    // Local line editing. The module reads a character device rather than a real
    // TTY, so nothing echoes on its own and there's no kernel line discipline.
    var line = "";

    term.onData(function (s) {
        for (var i = 0; i < s.length; i++) {
            var ch = s[i];

            if (ch === "\r" || ch === "\n") {
                term.write("\r\n");
                send(line + "\n");
                line = "";
            } else if (ch === "\x7f" || ch === "\b") {
                if (line.length) {
                    line = line.slice(0, -1);
                    term.write("\b \b");
                }
            } else if (ch === "\x03") {
                term.write("^C\r\n");
                line = "";
            } else if (ch === "\x04") {
                term.write("^D\r\n");

                if (line.length) {
                    send(line);
                    line = "";
                }

                eofQueued = true;
                pump();
            } else if (ch >= " ") {
                line += ch;
                term.write(ch);
            }
        }
    });

    var worker = new Worker("icinga2-worker.js");

    worker.onmessage = function (ev) {
        var msg = ev.data;

        if (msg.type === "out") {
            term.write(msg.text);
        } else if (msg.type === "exit") {
            term.write("\r\n\x1b[31m[icinga2 console exited with status " + msg.code + "]\x1b[0m\r\n");
        } else if (msg.type === "abort") {
            term.write("\r\n\x1b[31m\x1b[1m[icinga2 console aborted: " + msg.text + "]\x1b[0m\r\n");
        }
    };

    worker.onerror = function (ev) {
        fail("Couldn't start icinga2-worker.js: " + (ev.message || "unknown error"));
    };

    worker.postMessage({ type: "init", sab: sab });
})();
