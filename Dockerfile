# The image of the service and, as the target `load`, the image of its load generator. Bun runs the TypeScript sources as they are, so there is
# no build step, and the image of the service also runs the one-shot migrator (`bun src/database/migrate.ts up`). The base is pinned by tag and
# digest: a tag alone can be moved.
FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS base
WORKDIR /app
COPY package.json bun.lock ./

# The load generator: the test tools and the sources they read, with the development dependencies. It is built only when it is asked for by
# name (docker-compose.load.yml); the default target is the service, below. It runs as root because it speaks to Docker through its socket.
FROM base AS load
RUN bun install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
COPY test ./test
COPY docs/LOAD-TEST.template.md ./docs/LOAD-TEST.template.md
ENV NODE_ENV=test
ENTRYPOINT ["bun", "test/load/run-load.ts"]

FROM base AS service
# the dependencies in a layer of their own: a change in the sources does not install them again
RUN bun install --frozen-lockfile --production
# tsconfig.json is read at run time: the decorators of Nest are compiled by its settings
COPY tsconfig.json ./
COPY src ./src
ENV NODE_ENV=production
USER bun
EXPOSE 3000
CMD ["bun", "src/main.ts"]
