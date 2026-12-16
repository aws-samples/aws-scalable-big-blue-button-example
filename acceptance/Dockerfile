# The load generator task (cdk/lib/loadtest-stack.ts). Playwright's own image (Apache-2.0) at the version of
# package.json, pinned by the digest of its multi-platform index; it brings Chromium 159 and Node.js 26, which runs the
# TypeScript sources directly. Nothing of BigBlueButton, Greenlight or Scalelite is in it.
FROM mcr.microsoft.com/playwright:v1.65.1-noble@sha256:1507cbfc550a63a6b7396791ca4f00df17beb56342d2447b3f106c306f525579
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
# /tmp is the task's own storage (a volume of the task definition, the root file system is read-only). Declared
# here so that ECS copies the image's /tmp, mode 1777, into it: the volume alone is root's and pwuser cannot write it.
VOLUME ["/tmp"]
USER pwuser
ENV HOME=/tmp
ENTRYPOINT ["node", "src/load/task.ts"]
