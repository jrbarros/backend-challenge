# The image of the service. Bun runs the TypeScript sources as they are, so there is no build step, and the same image runs the one-shot
# migrator (`bun src/database/migrate.ts up`). The base is pinned by tag and digest: a tag alone can be moved.
FROM oven/bun:1.3.5-slim@sha256:6111acec4c5a703f2069d6e681967c047920ff2883e7e5a5e64f4ac95ddeb27f
WORKDIR /app
# the dependencies in a layer of their own: a change in the sources does not install them again
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
# tsconfig.json is read at run time: the decorators of Nest are compiled by its settings
COPY tsconfig.json ./
COPY src ./src
ENV NODE_ENV=production
USER bun
EXPOSE 3000
CMD ["bun", "src/main.ts"]
