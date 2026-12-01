# cli-memoria: el servidor de la memoria (MCP) y su escucha de Atenea, en una imagen.
#
# El repo de notas y el índice viven en /var/lib/cli-memoria (un volumen), como en el módulo de NixOS. La escucha
# de Atenea está apagada por defecto: se enciende con la tabla [atenea] del config.toml y su clave en un archivo.

FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
RUN npm ci --no-audit --no-fund
COPY src ./src
COPY bin ./bin
COPY docs/agent-setup.md ./docs/agent-setup.md
RUN npm run build && npm prune --omit=dev

FROM node:24-slim
# git es lo único que hace falta fuera de Node: la memoria son notas y su historial.
RUN apt-get update \
	&& apt-get install -y --no-install-recommends git ca-certificates \
	&& rm -rf /var/lib/apt/lists/* \
	&& useradd --system --uid 10001 --home-dir /var/lib/cli-memoria --shell /usr/sbin/nologin memoria

WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/bin ./bin
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/docs/agent-setup.md ./docs/agent-setup.md
COPY LICENSE README.es.md ./

RUN mkdir -p /var/lib/cli-memoria && chown memoria:memoria /var/lib/cli-memoria
USER memoria
ENV HOME=/var/lib/cli-memoria NODE_ENV=production
VOLUME ["/var/lib/cli-memoria"]
EXPOSE 8782
# El .mjs no está en git con permiso de ejecución (100644): se llama con node, que sí está en la imagen.
ENTRYPOINT ["node", "/app/bin/cli-memoria.mjs"]
CMD ["serve", "--config", "/etc/cli-memoria/config.toml"]
