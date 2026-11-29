# The image of the service. Bun runs the TypeScript sources as they are, so there is no build step, and the same image runs the one-shot
# migrator (`bun src/database/migrate.ts up`). The base is pinned by tag and digest: a tag alone can be moved.
FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643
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
