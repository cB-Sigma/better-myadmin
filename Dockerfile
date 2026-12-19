# syntax=docker/dockerfile:1
# BetterMyAdmin: one Node process serving the API and the built web app.
#
#   docker build -t bettermyadmin .
#   docker run -p 8080:80 -e BMA_HOST=mysql bettermyadmin
#
# BMA_HOST, BMA_PORT, BMA_USER / BMA_PASSWORD, BMA_STORAGE_DB, BMA_UPLOAD_LIMIT, BMA_LISTEN_PORT, …
# (their *_FILE secrets too) configure the image, and the official phpMyAdmin image's names work
# unchanged (PMA_HOST, PMA_PORT, UPLOAD_LIMIT, APACHE_PORT, …): the table of both is
# DOCKER_ENV_NAMES in packages/config/src/docker-env.ts. BMA__<Directive> variables and a mounted
# /etc/bettermyadmin/bettermyadmin.config.{ts,js,mjs,json,yaml,yml} take precedence over them.
#
# Behind a TLS-intercepting proxy, pass its CA for the package downloads (optional):
#   docker build --secret id=ca,src=/path/to/ca.pem -t bettermyadmin .
# Node 26 LTS on Debian 13 (trixie), the current Debian stable release
ARG NODE_IMAGE=node:26.15.1-trixie-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY . .
# Node 25 and later ship without corepack: npm installs the pnpm that package.json's packageManager names
RUN --mount=type=secret,id=ca,required=false export NODE_EXTRA_CA_CERTS=/run/secrets/ca \
 && npm install --global --no-audit --no-fund "$(node -p "require('./package.json').packageManager")" \
 && pnpm install --frozen-lockfile
RUN pnpm --filter @bettermyadmin/web build

FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
# manifests first: the production dependencies of the server and the workspace packages it uses
COPY --from=build /app/package.json /app/pnpm-lock.yaml /app/pnpm-workspace.yaml ./
# the patches pnpm applies to dependencies (tedious): the install fails without them
COPY --from=build /app/patches ./patches
COPY --from=build /app/apps/server ./apps/server
COPY --from=build /app/apps/web/package.json ./apps/web/package.json
COPY --from=build /app/apps/web/dist ./apps/web/dist
COPY --from=build /app/packages ./packages
COPY --from=build /app/tools ./tools
COPY --from=build /app/LICENSE /app/NOTICE ./
# pnpm is installed for this step and removed after it, and so is npm: the image runs node alone,
# and npm's own dependencies were most of the image's known vulnerabilities in npm packages
RUN --mount=type=secret,id=ca,required=false export NODE_EXTRA_CA_CERTS=/run/secrets/ca \
 && npm install --global --no-audit --no-fund "$(node -p "require('./package.json').packageManager")" \
 && pnpm install --frozen-lockfile --prod --filter "@bettermyadmin/server..." \
 && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/pnpm \
    /usr/local/bin/pnpx /root/.cache /root/.local/share/pnpm /root/.npm \
 # the image's configuration directory: an empty config file closes /setup like the
 # phpMyAdmin image's config.inc.php; mount your own over it (or next to it, .ts/.js/.mjs win)
 && mkdir -p /etc/bettermyadmin /var/lib/bettermyadmin /etc/phpmyadmin/ssl \
 && echo '{}' > /etc/bettermyadmin/bettermyadmin.config.json \
 # PMA_SSL_*_BASE64 are decoded into PMA_SSL_DIR (default /etc/phpmyadmin/ssl) by the server's user
 && chown node:node /var/lib/bettermyadmin /etc/phpmyadmin/ssl \
 && chmod 700 /etc/phpmyadmin/ssl
ENV NODE_ENV=production \
    BMA_DOCKER=1
WORKDIR /etc/bettermyadmin
USER node
# sessions, the generated blowfish_secret and the local metadata store
VOLUME /var/lib/bettermyadmin
EXPOSE 80
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.APACHE_PORT||80)+'/api/meta/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "/app/apps/server/bin/bettermyadmin.mjs"]
