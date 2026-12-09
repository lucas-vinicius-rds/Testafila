# Deploy: front e back em serviços separados

O navegador só fala com o front. A rota `front/app/api/[...path]` (servidor Next)
repassa `/api/*` ao back usando `API_BASE_URL`. Por isso o back não precisa de
CORS para o navegador e pode ficar em qualquer host.

```
navegador ──► front (Vercel) ──/api/* + token──► back (contêiner + volume SQLite)
```

Antes de publicar, faça backup dos arquivos SQLite (`.sqlite`, `-wal`, `-shm`).
Valores reais de variáveis ficam só nos painéis dos serviços, nunca no Git.

## 1. Segredo compartilhado

Gere um valor e cadastre o mesmo em `API_PROXY_TOKEN` nos dois serviços:

```bash
openssl rand -hex 32
```

Com ele definido, o back recusa (401) qualquer chamada sem o cabeçalho
`x-testafila-proxy-token`, exceto `GET /api/health`. O front adiciona o
cabeçalho no servidor e descarta um valor que venha do navegador. Vazio, o
controle fica desligado (desenvolvimento local).

## 2. Back (host de contêiner com disco persistente)

O SQLite exige disco persistente, então funções serverless não servem. Use
Render, Railway, Fly.io ou uma VPS com volume. A imagem é construída a partir
da raiz do repositório:

```bash
docker build -f back/Dockerfile -t testafila-back .
docker run -p 3001:3001 -v testafila-data:/data \
  -e APP_ORIGIN=https://seu-front.vercel.app -e API_PROXY_TOKEN=... testafila-back
```

Configuração do serviço:

| Item | Valor |
| --- | --- |
| Dockerfile | `back/Dockerfile` (contexto: raiz do repositório) |
| Volume | montado em `/data` |
| Health check | `GET /api/health` |
| `APP_ORIGIN` | domínio exato do front, ex. `https://seu-front.vercel.app` |
| `API_PROXY_TOKEN` | segredo do passo 1 |
| `DATABASE_PATH` | já é `/data/testafila.sqlite` na imagem |
| `HOST` / `PORT` | já são `0.0.0.0` / `3001`; o host pode sobrescrever `PORT` |

`APP_ORIGIN` precisa listar cada domínio do front que grava projetos
(produção e, se quiser, domínio próprio), separados por vírgula. Domínios de
preview da Vercel não entram automaticamente.

No Render, `render.yaml` na raiz já descreve o serviço (Dockerfile, disco em
`/data`, health check e token gerado): use New > Blueprint e preencha
`APP_ORIGIN`.

As migrações rodam ao iniciar. Para levar os dados atuais, copie o SQLite
(com o serviço parado) para o volume como `/data/testafila.sqlite`.

## 3. Front (Vercel)

| Configuração | Valor |
| --- | --- |
| Root Directory | `front` |
| Framework | Next.js (detectado) |
| Install / Build | padrão (a Vercel instala os workspaces npm pela raiz) |
| Node | 24 (definido em `front/package.json`) |
| `API_BASE_URL` | URL pública do back, sem `/api` no final |
| `API_PROXY_TOKEN` | segredo do passo 1 |

Mantenha "Include files outside the root directory" ativado: o front importa
`@testafila/core` de `back/core`. Nenhuma variável usa prefixo `NEXT_PUBLIC_`:
nada de configuração vai para o navegador.

WebXR exige HTTPS, que a Vercel já fornece.

## 4. Conferir

```bash
curl https://<back>/api/health                 # {"status":"ok"}
curl -o /dev/null -w '%{http_code}' https://<back>/api/projects   # 401
curl https://<front>/api/projects              # lista via proxy
```

Depois crie e apague um projeto pelo front para conferir `APP_ORIGIN`.

## O que não vai para os deploys

`.vercelignore` e `.dockerignore` excluem `docs/`, arquivos `.md`, PDFs,
`.env*` (menos os exemplos), SQLite e `back/data`. O front não tem pasta
`public` com documentos, e a imagem do back só contém `back/dist` e as
dependências de produção.
