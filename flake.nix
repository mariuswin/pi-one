{
  description = "pi-one: one-session hub agent for pi";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      forAll = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAll (pkgs: rec {
        bd = pkgs.callPackage ./nix/bd.nix { };
        # Desktop window (Tauri 2) with hubd, the web GUI, a .desktop entry and icons.
        pi-one-gui = pkgs.callPackage ./nix/pi-one-gui.nix { };
        default = bd;
      });

      devShells = forAll (pkgs: rec {
        default = pkgs.mkShell {
          packages = [
            pkgs.nodejs_24
            pkgs.ripgrep
            pkgs.git
            pkgs.tmux
            # bundle and package the VS Code extension (npm run vscode:package)
            pkgs.esbuild
            pkgs.vsce
            self.packages.${pkgs.stdenv.hostPlatform.system}.bd
          ];
        };
        # Desktop window (Tauri 2 on webkitgtk): `nix develop .#gui -c npm run app`.
        gui = pkgs.mkShell {
          inputsFrom = [ default ];
          packages = with pkgs; [
            rustc
            cargo
            pkg-config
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
          shellHook = ''
            export XDG_DATA_DIRS="${pkgs.gsettings-desktop-schemas}/share/gsettings-schemas/${pkgs.gsettings-desktop-schemas.name}:${pkgs.gtk3}/share/gsettings-schemas/${pkgs.gtk3.name}:$XDG_DATA_DIRS"
            export GIO_MODULE_DIR="${pkgs.glib-networking}/lib/gio/modules"
          '';
        };
      });
    };
}
