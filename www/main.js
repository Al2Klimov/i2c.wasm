// SPDX-License-Identifier: AGPL-3.0-or-later

// Unlike tty.pub proper there's no play button and no server: opening the page
// starts `icinga2 console` compiled to WebAssembly, right here in the browser.
//
// The module itself runs in icinga2-worker.js (it blocks on stdin, so it can't
// run on the UI thread). This file owns the terminal and ships raw keystrokes
// over to the worker through a SharedArrayBuffer; the console does its own line
// editing and echo on the other end.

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

    // Line editing (echo, backspace, Ctrl-C, Tab completion) now happens on the
    // C++ side, inside the console's own read loop -- see the __EMSCRIPTEN__
    // branch of ConsoleCommand::RunScriptConsole. This is a dumb pty: every
    // keystroke goes to the module as-is, and whatever it echoes back comes in
    // through the "out" messages below.
    //
    // Ctrl-D is one exception. There's no byte for "end of stream"; a real
    // terminal's line discipline turns it into read(2) returning 0 instead of
    // delivering it, which is what the SharedArrayBuffer's EOF slot is for.
    //
    // The arrow keys are the other. xterm sends Up/Down as the 3-byte escape
    // sequences "\x1b[A"/"\x1b[B"; the read loop reads one byte at a time with
    // no lookahead, so teaching it to parse multi-byte sequences would mean
    // blocking for two more bytes that never arrive if Escape is ever pressed
    // on its own. Remapped here to single bytes instead -- Ctrl-P/Ctrl-N,
    // which also happen to be readline's own bindings for history recall, so
    // that's what they do in consolecommand.cpp's NavigateHistory(). Any
    // *other* escape sequence (Left/Right/Home/End/...) is just dropped: there's
    // no cursor model on the C++ side for them to move.
    term.onData(function (s) {
        if (s === "\x1b[A") {
            send("\x10");
            return;
        }

        if (s === "\x1b[B") {
            send("\x0e");
            return;
        }

        if (s.length > 1 && s.charCodeAt(0) === 0x1b) {
            return;
        }

        for (var i = 0; i < s.length; i++) {
            if (s[i] === "\x04") {
                term.write("^D\r\n");
                eofQueued = true;
                pump();
            } else {
                send(s[i]);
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
