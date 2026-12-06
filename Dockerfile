# This image exists for MCP directory build sandboxes (Glama and friends), which
# need to boot the server and run the introspection exchange to verify it works.
#
# It is NOT a supported way to run coldstart day to day. coldstart is a repo-local
# tool: it indexes the repository you point it at, wires hooks into that repo, and
# writes its notebook there. A container has no repository, so this image starts a
# server that indexes its own source and little else. To actually use coldstart:
#
#     npm install -g @cstart/coldstart && cd your-project && coldstart init
#
# See README.md.

FROM node:20-slim

WORKDIR /app

# Dependencies first so the layer caches independently of source edits.
#
# --ignore-scripts: build sandboxes are frequently network-restricted, and no
# runtime dependency needs an install script. `find` ranks in a prebuilt native
# module (native/*.node, shipped inside the npm package, not built here), so in
# this image `find` reports the missing binary; the server still builds, starts,
# and answers introspection, which is all this image is for.
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund

# vendor/wasm/*.wasm (the 15 Tree-sitter grammars) is committed, so the parse
# engine needs no native toolchain and no node-gyp — plain files copied in.
COPY . .

RUN npm run build && npm prune --omit=dev --ignore-scripts

# Drop root for the security scan. /app is copied in as root, and the keeper
# writes its lockfile and logs under $HOME, so both need to belong to `node`.
RUN chown -R node:node /app
USER node
ENV HOME=/home/node

# stdio transport: the client speaks JSON-RPC over stdin/stdout. No port, no
# network listener. Invoked with no arguments, dist/index.js starts the MCP
# reader rooted at the working directory.
CMD ["node", "dist/index.js"]
