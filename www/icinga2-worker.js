// SPDX-License-Identifier: AGPL-3.0-or-later

// Runs the `icinga2 console` WASM module. This deliberately lives in a worker
// rather than on the page: the console is an ordinary blocking POSIX program, so
// its read(2) on stdin has to block until another keystroke arrives. Doing that
// on the UI thread would freeze the page, xterm.js included.
//
// Emscripten's read(2) is *not* proxied to the main thread (only poll/epoll are),
// so the block happens right here on this worker, where Atomics.wait() is
// allowed. The page hands us a SharedArrayBuffer and fills it with raw
// keystrokes as the user types them.
//
// Protocol on the shared buffer:
//   ctrl[0]  0 = empty / consumed, 1 = the page has written a chunk
//   ctrl[1]  number of bytes in `data`, or -1 for EOF (Ctrl-D)
//   data     the bytes themselves

var ctrl = null;
var data = null;
var pending = [];
var sawEof = false;
var delivered = false;
var outBuf = [];
var decoder = new TextDecoder();

function flushOut() {
    if (!outBuf.length) {
        return;
    }

    self.postMessage({ type: "out", text: decoder.decode(new Uint8Array(outBuf)) });
    outBuf = [];
}

function onChar(c) {
    if (c === null) {
        flushOut();
        return;
    }

    outBuf.push(c);

    // Flush eagerly enough that long output doesn't arrive in one lump, but
    // leave partial lines alone -- readStdin() flushes those just before it
    // blocks, which is what gets a trailing prompt like "<1> => " on screen.
    if (c === 10 || outBuf.length >= 1024) {
        flushOut();
    }
}

function readStdin() {
    if (pending.length) {
        delivered = true;
        return pending.shift();
    }

    if (sawEof) {
        return null;
    }

    // Setting Module.stdin makes Emscripten give us a character *device* rather
    // than a TTY, and a device's read(2) doesn't stop at a newline -- it keeps
    // asking until the caller's buffer is full. Returning undefined is how a
    // device says "nothing more right now", ending the read with what it already
    // has. Without this, blocking here to wait for the *next* line would swallow
    // the line just typed, because read(2) would never return.
    if (delivered) {
        delivered = false;
        return undefined;
    }

    flushOut();

    while (Atomics.load(ctrl, 0) === 0) {
        Atomics.wait(ctrl, 0, 0);
    }

    var n = Atomics.load(ctrl, 1);

    if (n < 0) {
        sawEof = true;
    } else {
        for (var i = 0; i < n; i++) {
            pending.push(data[i]);
        }
    }

    Atomics.store(ctrl, 0, 0);
    Atomics.notify(ctrl, 0);

    if (!pending.length) {
        return null;
    }

    delivered = true;
    return pending.shift();
}

function boot(sab, history) {
    ctrl = new Int32Array(sab, 0, 2);
    data = new Uint8Array(sab, 8);

    self.Module = {
        arguments: ["console"],
        stdin: readStdin,
        stdout: onChar,
        stderr: onChar,
        // Read back by ConsoleCommand::LoadInitialHistory() via getenv(). This is
        // one-shot (main() hasn't run yet, so there's no live JS call to make
        // instead); new entries typed during the session go out the other way,
        // as "history" messages posted from inside the module itself.
        //
        // Module.ENV *replaces* Emscripten's own default environment (HOME, PATH,
        // USER, PWD) rather than adding to it, and lib/base/application.cpp reads
        // PATH during Application::InitializeBase(), which runs before every
        // subcommand including this one -- so the defaults are spelled out here
        // rather than just setting ICINGA2_HISTORY on their own.
        ENV: {
            HOME: "/home/web_user",
            PATH: "/usr/local/bin:/usr/bin:/bin",
            USER: "web_user",
            PWD: "/",
            ICINGA2_HISTORY: history || ""
        },
        onExit: function (code) {
            flushOut();
            self.postMessage({ type: "exit", code: code });
        },
        onAbort: function (what) {
            flushOut();
            self.postMessage({ type: "abort", text: String(what) });
        }
    };

    importScripts("icinga2.js");
}

// Emscripten spawns its pthread workers from whatever script URL the module was
// loaded from -- which here is *this* file, not icinga2.js. So when we're started
// as one of those, just load the module and get out of the way: it installs its
// own message handler and expects to own the worker. Without this the thread pool
// never finishes coming up and the module hangs before main() on an outstanding
// run dependency.
if (self.name === "em-pthread") {
    importScripts("icinga2.js");
} else {
    self.onmessage = function (ev) {
        if (ev.data && ev.data.type === "init") {
            boot(ev.data.sab, ev.data.history);
        }
    };
}
