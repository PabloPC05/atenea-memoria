{
  description = "cli-memoria: self-hosted, git-backed memory for AI agents (CLI memoria and MCP server)";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      # Las CLIs `memoria` y `atenea` (nix/memoria.nix) van también en macOS; el servidor, solo en Linux.
      systemsCli = systems ++ [
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      forAll = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
      forAllCli = f: nixpkgs.lib.genAttrs systemsCli (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = nixpkgs.lib.recursiveUpdate
        (forAll (pkgs: {
          default = pkgs.callPackage ./nix/package.nix { };
        }))
        (forAllCli (pkgs: rec {
          # Un solo paquete con bin/memoria y bin/atenea. `atenea` es el mismo derivation con otro nombre, para
          # `nix build .#atenea`; lisa sigue usando `memoria` y no hace falta que cambie nada.
          memoria = pkgs.callPackage ./nix/memoria.nix { };
          atenea = memoria;
        }));

      nixosModules.default = import ./nix/module.nix self;

      checks = forAll (pkgs: {
        module = pkgs.testers.runNixOSTest (import ./nix/test.nix self);
      });
    };
}
