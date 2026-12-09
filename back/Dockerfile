# Imagem do back (NestJS + SQLite). Construa a partir da RAIZ do repositório:
#   docker build -f back/Dockerfile -t testafila-back .
# Serve em qualquer host de contêiner (Render, Railway, Fly.io, VPS).

FROM node:24-bookworm-slim AS build
WORKDIR /app
# Ferramentas para compilar better-sqlite3 caso não haja binário pronto.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY back/package.json back/package.json
COPY back/core/package.json back/core/package.json
COPY front/package.json front/package.json
RUN npm ci --workspace @testafila/back --include-workspace-root=false
COPY back/tsconfig.json back/tsconfig.json
COPY back/src back/src
COPY back/core back/core
RUN npm run build --workspace @testafila/back

# Dependências de produção só do back (sem Next, Playwright etc. do front).
FROM node:24-bookworm-slim AS deps
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY back/package.json back/package.json
COPY back/core/package.json back/core/package.json
RUN node -e "const f='package.json',p=require('./'+f);p.workspaces=['back','back/core'];delete p.devDependencies;require('fs').writeFileSync(f,JSON.stringify(p,null,2))" \
  && npm install --omit=dev --no-audit --no-fund --workspace @testafila/back

FROM node:24-bookworm-slim
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3001 \
    DATABASE_PATH=/data/testafila.sqlite
WORKDIR /app
COPY --from=deps /app/node_modules node_modules
COPY --from=build /app/back/package.json back/package.json
COPY --from=build /app/back/dist back/dist
# O SQLite precisa de disco persistente: monte um volume em /data.
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]
USER node
WORKDIR /app/back
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/src/main.js"]
