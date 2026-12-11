# Beads (bd) release binary, pinned. The upstream binary links glibc
# dynamically, so it is patched with autoPatchelfHook to run on NixOS.
{ lib, stdenv, fetchurl, autoPatchelfHook }:

let
  version = "1.4.0";
  sources = {
    x86_64-linux = {
      arch = "linux_amd64";
      sha256 = "aa15ed0645ad56ccccfb152d636c88877a3b8715c5c0c4a517da72dab0b81c5d";
    };
    aarch64-linux = {
      arch = "linux_arm64";
      sha256 = "aeeb3adf3bec5d6d85a682d6e45db42f674d0f874e4dd17b8cc75047dd233ad0";
    };
  };
  src = sources.${stdenv.hostPlatform.system}
    or (throw "bd: unsupported system ${stdenv.hostPlatform.system}");
in
stdenv.mkDerivation {
  pname = "beads";
  inherit version;
  src = fetchurl {
    url = "https://github.com/gastownhall/beads/releases/download/v${version}/beads_${version}_${src.arch}.tar.gz";
    inherit (src) sha256;
  };
  sourceRoot = ".";
  nativeBuildInputs = [ autoPatchelfHook ];
  installPhase = ''
    runHook preInstall
    install -Dm755 bd $out/bin/bd
    runHook postInstall
  '';
  meta = {
    description = "Beads issue tracker (bd), release binary";
    homepage = "https://github.com/gastownhall/beads";
    license = lib.licenses.mit;
    platforms = builtins.attrNames sources;
    mainProgram = "bd";
  };
}
