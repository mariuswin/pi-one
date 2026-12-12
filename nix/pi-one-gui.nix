# pi-one desktop app, built hermetically from the flake source:
#
#   web     the React/Vite GUI (gui/ -> dist), served by hubd
#   hub     pi-one's TypeScript sources (hubd, core, extension, kinds …) with their node_modules;
#           the window starts `node hubd/main.ts` there
#   (this)  the Tauri 2 window (gui/src-tauri, `cargo build --release` as `npm run app:build`),
#           wrapped with the WebKitGTK environment, PI_ONE_DIR, node and the GUI dist,
#           plus a .desktop entry and hicolor icons so launchers find it,
#           and `pi-one-hubd`: hubd alone, without a window (the VS Code extension starts it).
#
# Hashes: after changing gui/package-lock.json or package-lock.json, set the matching hash to
# lib.fakeHash, run `nix build .#pi-one-gui` and copy the hash nix prints.
{
  lib,
  buildNpmPackage,
  rustPlatform,
  nodejs_24,
  pkg-config,
  wrapGAppsHook3,
  copyDesktopItems,
  makeDesktopItem,
  imagemagick,
  webkitgtk_4_1,
  gtk3,
  libsoup_3,
  openssl,
  glib,
  glib-networking,
  cairo,
  pango,
  gdk-pixbuf,
  atk,
  librsvg,
  gsettings-desktop-schemas,
  runtimeShell,
}:

let
  version = "0.1.0";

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
          "gen"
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
    npmDepsHash = "sha256-+BolnRhIPRdcWhD9q2ynKvt3eC+lU7OcMIlaV37F5yI=";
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
      # The GUI is built separately (web, above); the window does not need the rest of gui/.
      filter = path: _type: !(lib.hasPrefix (toString ../gui) path) && !(lib.hasPrefix (toString ../test) path);
    };
    nodejs = nodejs_24;
    npmDepsHash = "sha256-FUyfCmWMwkIDPf/F5ihq9NjFIHYNRw+qbRK83olZOrA=";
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
in
rustPlatform.buildRustPackage {
  pname = "pi-one-gui";
  inherit version;
  src = clean ../gui;
  cargoRoot = "src-tauri";
  buildAndTestSubdir = "src-tauri";
  cargoLock.lockFile = ../gui/src-tauri/Cargo.lock;

  nativeBuildInputs = [
    pkg-config
    wrapGAppsHook3
    copyDesktopItems
    imagemagick
  ];
  buildInputs = [
    webkitgtk_4_1
    gtk3
    libsoup_3
    openssl
    glib
    glib-networking
    cairo
    pango
    gdk-pixbuf
    atk
    librsvg
    gsettings-desktop-schemas
  ];

  # tauri.conf.json: frontendDist = ../dist (embedded at compile time; the window itself loads hubd's URL).
  preBuild = ''
    cp -r ${web} dist
    chmod -R u+w dist
  '';

  doCheck = false;

  desktopItems = [
    (makeDesktopItem {
      name = "pi-one-gui";
      desktopName = "pi-one";
      genericName = "Agent hub";
      comment = "Desktop window for the pi-one hub";
      exec = "pi-one-gui";
      icon = "pi-one-gui";
      categories = [ "Development" ];
      startupWMClass = "pi-one-gui";
      terminal = false;
    })
  ];

  postInstall = ''
    # hubd without the window, for the VS Code extension (and anyone who wants the browser GUI).
    cat > $out/bin/pi-one-hubd <<EOF
    #!${runtimeShell}
    export PI_ONE_GUI_DIST="\''${PI_ONE_GUI_DIST:-${web}}"
    exec ${nodejs_24}/bin/node --experimental-transform-types --no-warnings ${hub}/share/pi-one/hubd/main.ts "\$@"
    EOF
    chmod +x $out/bin/pi-one-hubd
    for s in 32 48 64 128 256 512; do
      d=$out/share/icons/hicolor/''${s}x''${s}/apps
      mkdir -p $d
      magick src-tauri/icons/icon.png -resize ''${s}x''${s} $d/pi-one-gui.png
    done
  '';

  # Same environment as the dev shell's shellHook (`nix develop .#gui`) and bin/pi-one-gui.
  # wrapGAppsHook3 adds the gsettings schemas to XDG_DATA_DIRS and GIO_EXTRA_MODULES.
  preFixup = ''
    gappsWrapperArgs+=(
      --prefix XDG_DATA_DIRS : "${gsettings-desktop-schemas}/share/gsettings-schemas/${gsettings-desktop-schemas.name}:${gtk3}/share/gsettings-schemas/${gtk3.name}"
      --set GIO_MODULE_DIR "${glib-networking}/lib/gio/modules"
      --set-default WEBKIT_DISABLE_DMABUF_RENDERER 1
      --set-default PI_ONE_DIR "${hub}/share/pi-one"
      --set-default PI_ONE_GUI_DIST "${web}"
      --set-default PI_ONE_NODE "${nodejs_24}/bin/node"
    )
  '';

  passthru = { inherit web hub; };

  meta = {
    description = "pi-one desktop window: starts hubd and shows the hub GUI";
    license = lib.licenses.mit;
    mainProgram = "pi-one-gui";
    platforms = lib.platforms.linux;
  };
}
