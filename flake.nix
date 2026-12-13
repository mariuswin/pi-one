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
        # hubd, the web GUI (the VS Code extension starts it) and pi-one-admin.
        pi-one-hubd = pkgs.callPackage ./nix/pi-one-hubd.nix { };
        default = bd;
      });

      devShells = forAll (pkgs: {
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
      });
    };
}
