# pi-one-hubd: hubd (the hub's local server, which runs the hub as `pi --mode rpc`) plus the web
# GUI it serves, and pi-one-admin, built hermetically from the flake source. The VS Code extension
# starts pi-one-hubd; Emacs (M-m J) runs `pi-one-admin sessions`.
#
#   web     the React/Vite GUI (gui/ -> dist), served by hubd
#   hub     pi-one's TypeScript sources (hubd, core, extension, kinds …) with their node_modules
#
# Hashes: after changing gui/package-lock.json or package-lock.json, set the matching hash to
# lib.fakeHash, run `nix build .#pi-one-hubd` and copy the hash nix prints.
{
  lib,
  buildNpmPackage,
  nodejs_24,
  writeShellApplication,
  symlinkJoin,
}:

let
  version = "0.2.0";

  # Never copy build output or installed modules of a checkout (path: flake refs would include them).
  clean =
    root:
    lib.cleanSourceWith {
      src = lib.cleanSource root;
      filter =
        path: _type:
        !(builtins.elem (baseNameOf path) [
          "node_modules"
          "target"
          "dist"
          "result"
          ".direnv"
          ".agent-shell"
        ]);
    };

  web = buildNpmPackage {
    pname = "pi-one-gui-web";
    inherit version;
    src = clean ../gui;
    nodejs = nodejs_24;
    npmDepsHash = "sha256-oXETmRGzn9tjfxHdbBLwa+CxXKkIF6x2Mdyxk8m8T/g=";
    # Only `vite build`: `npm run build` also type-checks, and gui/'s tsc finds @types/node in the
    # checkout's top-level node_modules, which this build does not have. `npm run check` type-checks.
    buildPhase = ''
      runHook preBuild
      npx vite build
      runHook postBuild
    '';
    installPhase = ''
      runHook preInstall
      cp -r dist $out
      runHook postInstall
    '';
  };

  hub = buildNpmPackage {
    pname = "pi-one-hub";
    inherit version;
    src = lib.cleanSourceWith {
      src = clean ../.;
      # The GUI is built separately (web, above).
      filter = path: _type: !(lib.hasPrefix (toString ../gui) path) && !(lib.hasPrefix (toString ../test) path);
    };
    nodejs = nodejs_24;
    npmDepsHash = "sha256-0pO5KLX5XuC6r74HUmf9ndMfUETF/QsUXt5X+2w4yN8=";
    dontNpmBuild = true;
    # hubd imports the pi SDK, which is a dev/peer dependency of the extension package.
    dontNpmPrune = true;
    installPhase = ''
      runHook preInstall
      mkdir -p $out/share/pi-one
      cp -r . $out/share/pi-one/
      runHook postInstall
    '';
  };
  hubd = writeShellApplication {
    name = "pi-one-hubd";
    text = ''
      export PI_ONE_GUI_DIST="''${PI_ONE_GUI_DIST:-${web}}"
      exec ${nodejs_24}/bin/node --experimental-transform-types --no-warnings ${hub}/share/pi-one/hubd/main.ts "$@"
    '';
  };
  # Graph repairs and `pi-one-admin sessions` (the list Emacs's M-m J jumps from).
  admin = writeShellApplication {
    name = "pi-one-admin";
    text = ''
      exec ${nodejs_24}/bin/node --experimental-transform-types --no-warnings ${hub}/share/pi-one/bin/pi-one-admin.ts "$@"
    '';
  };
in
symlinkJoin {
  name = "pi-one-hubd-${version}";
  paths = [
    hubd
    admin
  ];
  passthru = { inherit web hub; };
  meta = {
    description = "pi-one hubd (the hub's local server and web GUI) and pi-one-admin";
    license = lib.licenses.mit;
    platforms = lib.platforms.linux;
    mainProgram = "pi-one-hubd";
  };
}
