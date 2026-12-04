{ pkgs, ... }:

let
  inherit (pkgs) lib;

  emscripten = pkgs.emscripten;

  # Flags every wasm object in the final module has to agree on.
  #
  # -pthread: not optional. Application::InitializeBase() runs for every icinga2
  #   subcommand before any of them get a say, and it calls GetTP().Start(),
  #   which constructs a boost::asio::thread_pool -- i.e. real OS threads, before
  #   the console even opens. Without -pthread a std::thread still links fine but
  #   aborts the moment one is constructed ("thread constructor failed").
  #
  # -fwasm-exceptions: also not optional, and the subtler of the two. Emscripten
  #   compiles with exception *catching* disabled by default, so every throw
  #   aborts the process instead of unwinding. Icinga 2 reports all user-facing
  #   script errors by throwing ScriptError, so without this a typo at the prompt
  #   ("1 +", or a misspelled variable) takes down the whole console rather than
  #   printing a message and carrying on.
  wasmCFlags = "-pthread -fwasm-exceptions";

  # -sERROR_ON_UNDEFINED_SYMBOLS=0 is what makes the Boost.Context and OpenSSL
  # stubbing work: a missing symbol becomes a trap if it is ever called, instead
  # of a link error. See the notes on those two derivations below.
  wasmLinkFlags = lib.concatStringsSep " " [
    wasmCFlags
    "-sERROR_ON_UNDEFINED_SYMBOLS=0"
    "-sALLOW_MEMORY_GROWTH=1"
    "-sINITIAL_MEMORY=67108864"
    "-sEXIT_RUNTIME=1"
    # icinga2 sizes its thread pool from hardware_concurrency, so pre-spawn
    # enough workers that it doesn't have to grow the pool mid-startup.
    "-sPTHREAD_POOL_SIZE=navigator.hardwareConcurrency*2+4"
  ];

  # emcc caches its sysroot (libc++ & co) on first use and wants a writable HOME.
  emSetup = ''
    export EM_CACHE="$NIX_BUILD_TOP/emcache"
    export HOME="$NIX_BUILD_TOP"
  '';

  # ---------------------------------------------------------------------------
  # Boost, cross-compiled to wasm32.
  #
  # nixpkgs' own boost can't be reused here: pkgs.emscriptenStdenv is
  # buildEmscriptenPackage, a different builder from stdenv.mkDerivation that
  # expects bespoke phases per package and doesn't compose with boost's
  # generic.nix at all. So this drives b2 directly.
  #
  # Note which libraries are *absent*: no context, and no coroutine. Boost.Context
  # switches stacks with hand-written per-architecture assembly, and there is no
  # wasm32 implementation of it -- nor a working fallback, since Boost.Context's
  # portable ucontext.h backend needs getcontext/makecontext/swapcontext, which
  # Emscripten's libc declares but never implements. icinga2 only reaches it from
  # IoEngine, which a local `console` session never touches, so it just has to be
  # absent at link time rather than present and working.
  # ---------------------------------------------------------------------------
  boostWasm = pkgs.stdenv.mkDerivation {
    pname = "boost-wasm32-emscripten";
    version = "1.91.0";

    src = pkgs.boost191.src;

    # `which` is for bootstrap.sh itself (it shells out to it to set up $ECHO);
    # the rest is what actually gets built.
    nativeBuildInputs = [ pkgs.which emscripten ];

    # stdenv's flags target the build host; em++ must not inherit them.
    env.NIX_CFLAGS_COMPILE = "";

    dontConfigure = true;
    dontInstall = true;
    dontFixup = true;

    # tools/build/src/engine/build.sh (part of bootstrapping b2 itself) has a
    # `#!/usr/bin/env sh` shebang, which doesn't resolve in Nix's build sandbox:
    # there is no /usr/bin/env in there, only whatever's in nativeBuildInputs.
    postPatch = ''
      patchShebangs .
    '';

    buildPhase = ''
      runHook preBuild
      ${emSetup}

      # b2 is a build-time tool, so it gets built with the native compiler ...
      ./bootstrap.sh

      # ... and only what it produces is cross-compiled.
      echo 'using gcc : emscripten : em++ : <archiver>emar <ranlib>emranlib ;' > user-config.jam

      ./b2 --user-config=user-config.jam toolset=gcc-emscripten \
        --with-date_time --with-filesystem --with-iostreams \
        --with-program_options --with-regex --with-thread \
        link=static threading=multi \
        cxxflags="${wasmCFlags}" linkflags="${wasmCFlags}" \
        --prefix="$out" -j"$NIX_BUILD_CORES" install

      runHook postBuild
    '';
  };

  # ---------------------------------------------------------------------------
  # OpenSSL, stubbed rather than ported.
  #
  # find_package(OpenSSL REQUIRED) is unconditional in icinga2's CMakeLists and
  # lib/base/tlsstream.cpp is in an always-built library, so the headers and the
  # library files have to exist -- but a local `console` session never calls into
  # libssl or libcrypto (InitializeOpenSSL()/MakeAsioSslContext() are reached only
  # via --connect and the `pki` commands). So: the real headers, which aren't
  # architecture-sensitive, plus near-empty archives. See openssl-stub.c for the
  # one function that does have to work.
  # ---------------------------------------------------------------------------
  opensslStub = pkgs.stdenv.mkDerivation {
    pname = "openssl-wasm32-stub";
    version = pkgs.openssl.version;

    src = ./openssl-stub.c;
    dontUnpack = true;
    dontFixup = true;

    nativeBuildInputs = [ emscripten ];
    env.NIX_CFLAGS_COMPILE = "";

    buildPhase = ''
      runHook preBuild
      ${emSetup}
      emcc ${wasmCFlags} -c "$src" -o stub.o
      emar rcs libcrypto.a stub.o
      emar rcs libssl.a
      runHook postBuild
    '';

    installPhase = ''
      runHook preInstall
      mkdir -p "$out/lib" "$out/include"
      cp libcrypto.a libssl.a "$out/lib/"
      cp -r ${lib.getDev pkgs.openssl}/include/openssl "$out/include/"
      runHook postInstall
    '';
  };

  # ---------------------------------------------------------------------------
  # icinga2 itself. The patch is small; see patches/icinga2-wasm.patch.
  #
  # The -DHAVE_*:INTERNAL= overrides below are not arbitrary. CMake decides those
  # by trying to *link* a program that calls the function, and
  # -sERROR_ON_UNDEFINED_SYMBOLS=0 makes every such link succeed -- so each check
  # comes back true whether or not the function exists. For the ones that are
  # merely missing at runtime that's fine (they'd trap if called), but for ones
  # that no header declares it's a compile error, so they're pinned off by hand.
  # ---------------------------------------------------------------------------
  icinga2Wasm = pkgs.stdenv.mkDerivation {
    pname = "icinga2-console-wasm";
    version = "2.16.0-ebbab48";

    src = pkgs.fetchFromGitHub {
      owner = "Icinga";
      repo = "icinga2";
      rev = "ebbab48edae24fb1c12846c3239af8581295f298";
      sha256 = "0acpm3h4fh5d83w1c1mv1jsmjcswkpcav927amhpv5hyjm3hjwqb";
    };

    patches = [ ./patches/icinga2-wasm.patch ];

    nativeBuildInputs = [
      emscripten
      pkgs.cmake
      pkgs.bison
      pkgs.flex
      pkgs.nodejs # runs the wasm-compiled mkclass/mkembedconfig during the build
    ];

    env.NIX_CFLAGS_COMPILE = "";

    dontUseCmakeConfigure = true;
    dontFixup = true;

    configurePhase = ''
      runHook preConfigure
      ${emSetup}

      mkdir -p build
      cd build

      emcmake cmake .. \
        -DCMAKE_BUILD_TYPE=Release \
        -DCMAKE_CXX_FLAGS="${wasmCFlags}" \
        -DCMAKE_C_FLAGS="${wasmCFlags}" \
        -DCMAKE_EXE_LINKER_FLAGS="${wasmLinkFlags}" \
        -DCMAKE_INTERPROCEDURAL_OPTIMIZATION=OFF \
        -DCMAKE_FIND_ROOT_PATH="${boostWasm};${opensslStub}" \
        -DCMAKE_FIND_ROOT_PATH_MODE_INCLUDE=BOTH \
        -DCMAKE_FIND_ROOT_PATH_MODE_LIBRARY=BOTH \
        -DCMAKE_FIND_ROOT_PATH_MODE_PACKAGE=BOTH \
        -DBoost_NO_BOOST_CMAKE=ON \
        -DBOOST_INCLUDEDIR=${boostWasm}/include \
        -DBOOST_LIBRARYDIR=${boostWasm}/lib \
        -DOPENSSL_ROOT_DIR=${opensslStub} \
        -DOPENSSL_INCLUDE_DIR=${opensslStub}/include \
        -DOPENSSL_CRYPTO_LIBRARY=${opensslStub}/lib/libcrypto.a \
        -DOPENSSL_SSL_LIBRARY=${opensslStub}/lib/libssl.a \
        -DICINGA2_UNITY_BUILD=OFF \
        -DICINGA2_WITH_CHECKER=OFF \
        -DICINGA2_WITH_COMPAT=OFF \
        -DICINGA2_WITH_ICINGADB=OFF \
        -DICINGA2_WITH_LIVESTATUS=OFF \
        -DICINGA2_WITH_MYSQL=OFF \
        -DICINGA2_WITH_NOTIFICATION=OFF \
        -DICINGA2_WITH_OPENTELEMETRY=OFF \
        -DICINGA2_WITH_PERFDATA=OFF \
        -DICINGA2_WITH_PGSQL=OFF \
        -DHAVE_BACKTRACE_SYMBOLS:INTERNAL= \
        -DHAVE_CXXABI_H:INTERNAL= \
        -DHAVE_MALLOC_INFO:INTERNAL= \
        -DHAVE_PTHREAD_SET_NAME_NP:INTERNAL=

      runHook postConfigure
    '';

    buildPhase = ''
      runHook preBuild
      ${emSetup}
      cmake --build . --target icinga-app -- -j"$NIX_BUILD_CORES"
      runHook postBuild
    '';

    installPhase = ''
      runHook preInstall
      mkdir -p "$out"
      cp Bin/Release/icinga2.js Bin/Release/icinga2.wasm "$out"/
      runHook postInstall
    '';
  };

  # ---------------------------------------------------------------------------
  # xterm.js: nixpkgs doesn't package the terminal *UI library* (pkgs.xterm is the
  # unrelated X11 terminal emulator), so its prebuilt browser bundle comes from
  # the npm registry via fetchurl -- the same two files upstream tty.pub's
  # Dockerfile copies out of `npm install xterm`, no node_modules required.
  # ---------------------------------------------------------------------------
  xtermVersion = "5.3.0";

  xtermDist = pkgs.stdenvNoCC.mkDerivation {
    pname = "xterm-js-dist";
    version = xtermVersion;

    src = pkgs.fetchurl {
      url = "https://registry.npmjs.org/xterm/-/xterm-${xtermVersion}.tgz";
      sha256 = "11db21afvny4m8ar40jpbc5wb5kgx4wqcbha0w2ixbr8p1l82lhz";
    };

    dontBuild = true;

    installPhase = ''
      runHook preInstall
      mkdir -p "$out"
      cp lib/xterm.js "$out"/xterm.js
      cp css/xterm.css "$out"/xterm.css
      runHook postInstall
    '';
  };

in
pkgs.stdenvNoCC.mkDerivation {
  pname = "icinga2-console-wasm-www";
  version = icinga2Wasm.version;

  dontUnpack = true;

  installPhase = ''
    runHook preInstall

    mkdir -p "$out"

    ln -s ${./www/index.html} "$out"/index.html
    ln -s ${./www/style.css} "$out"/style.css
    ln -s ${./www/main.js} "$out"/main.js
    ln -s ${./www/icinga2-worker.js} "$out"/icinga2-worker.js
    ln -s ${./www/coi-serviceworker.js} "$out"/coi-serviceworker.js

    ln -s ${xtermDist}/xterm.js "$out"/xterm.js
    ln -s ${xtermDist}/xterm.css "$out"/xterm.css

    ln -s ${icinga2Wasm}/icinga2.js "$out"/icinga2.js
    ln -s ${icinga2Wasm}/icinga2.wasm "$out"/icinga2.wasm

    runHook postInstall
  '';

  passthru = {
    inherit boostWasm opensslStub icinga2Wasm xtermDist;
  };

  meta = {
    description = "tty.pub-style www root serving `icinga2 console` as a WebAssembly app";
    license = lib.licenses.agpl3Plus;
    platforms = lib.platforms.linux;
  };
}
