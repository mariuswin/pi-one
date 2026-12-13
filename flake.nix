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
        # pi-one-admin: graph repairs, `sessions` for Emacs's M-m J, `task-add`.
        pi-one-admin = pkgs.callPackage ./nix/pi-one-admin.nix { };
        default = bd;
      });

      devShells = forAll (pkgs: {
        default = pkgs.mkShell {
          packages = [
            pkgs.nodejs_24
            pkgs.ripgrep
            pkgs.git
            pkgs.tmux
            self.packages.${pkgs.stdenv.hostPlatform.system}.bd
          ];
        };
      });
    };
}
