# El paquete `memoria` (que el flake expone también como `atenea`: es el mismo): las CLIs de cli-memoria, `memoria`
# (cli/memoria.mjs) y `atenea` (cli/atenea.mjs, que llama a `memoria` como su parte «notas» y a `archivos` y `correo` del
# PATH), con sus módulos de cli/lib/ y un ejecutable de cada una que las corre con Node 22. Sin dependencias de npm ni
# compilación: los .mjs se copian tal cual. Va en Linux y en macOS.
#
# Disposición del paquete:
#   $out/lib/memoria/memoria.mjs   el programa `memoria`
#   $out/lib/memoria/atenea.mjs    el programa `atenea` (lanza memoria.mjs, su vecino, como «notas»)
#   $out/lib/memoria/lib/          sus módulos (nativa.mjs, paginas.mjs, pasarela.mjs, aviso.mjs, ids.mjs, partes.mjs)
#   $out/bin/memoria, $out/bin/atenea   node + el programa; git y rg al final del PATH (los del usuario van antes)
{
  lib,
  stdenvNoCC,
  makeWrapper,
  nodejs_22,
  git,
  ripgrep,
}:

stdenvNoCC.mkDerivation {
  pname = "memoria";
  version = "2.4.0"; # la VERSION de cli/memoria.mjs

  src = lib.fileset.toSource {
    root = ../cli;
    fileset = lib.fileset.unions [
      ../cli/memoria.mjs
      ../cli/atenea.mjs
      ../cli/lib
    ];
  };

  nativeBuildInputs = [ makeWrapper ];
  dontConfigure = true;
  dontBuild = true;

  installPhase = ''
    runHook preInstall
    mkdir -p $out/lib/memoria
    cp -r memoria.mjs atenea.mjs lib $out/lib/memoria/
    for programa in memoria atenea; do
      makeWrapper ${lib.getExe nodejs_22} $out/bin/$programa \
        --add-flags $out/lib/memoria/$programa.mjs \
        --suffix PATH : ${
          lib.makeBinPath [
            git
            ripgrep
          ]
        }
    done
    runHook postInstall
  '';

  meta = {
    description = "memoria y atenea: las CLIs de cli-memoria (las notas, y las notas con los archivos y el correo)";
    license = lib.licenses.asl20;
    mainProgram = "memoria";
    platforms = lib.platforms.linux ++ lib.platforms.darwin;
  };
}
