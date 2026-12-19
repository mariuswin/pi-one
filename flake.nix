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
        # pi-one-admin: graph repairs, `sessions` and `open` for Emacs's M-m J, `note`.
        pi-one-admin = pkgs.callPackage ./nix/pi-one-admin.nix { };
        default = pi-one-admin;
      });

      devShells = forAll (pkgs: {
        default = pkgs.mkShell {
          packages = [
            pkgs.nodejs_24
            pkgs.ripgrep
            pkgs.git
            pkgs.tmux
          ];
        };
      });
    };
}
