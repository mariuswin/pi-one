# pi-one-admin: graph repairs, `sessions` (the list Emacs's M-m J jumps from) and `task-add`,
# built hermetically from the flake source (pi-one's TypeScript sources with their node_modules).
#
# Hash: after changing package-lock.json, set npmDepsHash to lib.fakeHash, run
# `nix build .#pi-one-admin` and copy the hash nix prints.
{
  lib,
  buildNpmPackage,
  nodejs_24,
  writeShellApplication,
}:

let
  version = "0.2.0";

  src = lib.cleanSourceWith {
    src = lib.cleanSource ../.;
    # Never copy build output or installed modules of a checkout (path: flake refs would include them).
    filter =
      path: _type:
      !(builtins.elem (baseNameOf path) [
        "node_modules"
        "result"
        ".direnv"
        ".agent-shell"
        "test"
        "spikes"
      ]);
  };

  hub = buildNpmPackage {
    pname = "pi-one";
    inherit version src;
    nodejs = nodejs_24;
    npmDepsHash = "sha256-b834NSbygAuffKCv9eonG5mSkpxw9Thz1Sl29rBhClo=";
    dontNpmBuild = true;
    # core imports the pi SDK, which is a dev/peer dependency of the extension package.
    dontNpmPrune = true;
    installPhase = ''
      runHook preInstall
      mkdir -p $out/share/pi-one
      cp -r . $out/share/pi-one/
      runHook postInstall
    '';
  };
in
(writeShellApplication {
  name = "pi-one-admin";
  text = ''
    exec ${nodejs_24}/bin/node --experimental-transform-types --no-warnings ${hub}/share/pi-one/bin/pi-one-admin.ts "$@"
  '';
}).overrideAttrs
  (old: {
    passthru = (old.passthru or { }) // {
      inherit hub;
    };
    meta = (old.meta or { }) // {
      description = "pi-one-admin: graph repairs, jumpable sessions and tasks of the pi-one hub";
      license = lib.licenses.mit;
      platforms = lib.platforms.linux;
      mainProgram = "pi-one-admin";
    };
  })
