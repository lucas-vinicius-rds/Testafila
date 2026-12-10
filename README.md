# TestaFila

> Planejamento e dimensionamento de filas em 3D e em realidade aumentada, direto no navegador.

Trabalho desenvolvido para a disciplina de **Redes de Computadores** da
**Universidade do Distrito Federal (UnDF)**.

**Autores:** Ricardo Daniel, João Paulo e Lucas Vinícius

---

## Sumário

- [O que é](#o-que-é)
- [Funcionalidades](#funcionalidades)
- [Como usar](#como-usar)
- [Tecnologias](#tecnologias)
- [Arquitetura](#arquitetura)
- [Aspectos de redes](#aspectos-de-redes)
- [Executando localmente](#executando-localmente)
- [Testes](#testes)
- [Deploy](#deploy)
- [Limitações conhecidas](#limitações-conhecidas)
- [Documentação complementar](#documentação-complementar)

---

## O que é

O **TestaFila** é uma aplicação web para planejar filas em ambientes reais, como
bancos, guichês, eventos e aeroportos. Com ela é possível:

1. **Medir o ambiente**: pela câmera do celular, com realidade aumentada
   (WebXR), ou digitando as medidas;
2. **Montar a fila**: posicionar postes, fitas separadoras, áreas restritas e
   pessoas, em 3D ou diretamente sobre o ambiente real pela câmera;
3. **Simular a ocupação**: ver quantas pessoas cabem, com espaçamento de 0,5 m,
   0,8 m ou 1 m entre elas;
4. **Salvar e compartilhar**: os projetos ficam num servidor e aparecem numa
   galeria compartilhada.

Todas as medidas são métricas: **uma unidade da cena equivale a um metro**. O
mesmo documento de cena é usado no editor 3D, na API e na visualização em AR.

## Funcionalidades

- **Galeria de projetos** com miniaturas geradas a partir da cena salva.
- **Medição do ambiente pela câmera** (WebXR `immersive-ar` com `hit-test`):
  o usuário marca os cantos da sala no chão e o sistema monta a planta.
- **Medidas digitadas** para aparelhos sem suporte a AR (ex.: iPhone), gerando
  uma planta retangular com cantos ajustáveis por arraste.
- **Montagem na câmera**: marcar áreas, postes, fitas e pessoas sobre o ambiente
  real e depois levar tudo para o editor.
- **Editor 3D** com:
  - modos *Navegar* (câmera livre) e *Editar* (seleção e arraste);
  - grade métrica com *snap* de 10 cm, 25 cm, 50 cm ou 1 m;
  - arraste com mouse ou toque e atalhos de teclado;
  - desfazer/refazer (até 100 ações);
  - distâncias da área selecionada até as paredes;
  - modelos de fila: reta, em L, em U e zigue-zague.
- **Fila em cadeia**: cada pessoa nova entra atrás da última (botão **+1**).
  Mover uma pessoa reposiciona as seguintes, mantendo o espaçamento.
- **Validação geométrica** no cliente e no servidor: colisões, folgas, objetos
  fora do ambiente e fitas atravessando postes.
- **Controle de concorrência**: cada salvamento informa a revisão esperada. Se
  outra pessoa salvou antes, o servidor responde `409` e o usuário escolhe entre
  manter o rascunho ou carregar a versão do servidor.
- **Visualização em AR** de um projeto salvo, sobre o ambiente real.
- **Diagnóstico XR** (`/xr-check`) para verificar o que o aparelho suporta.

## Como usar

### 1. Acessar a galeria

Abra a aplicação no navegador. A página inicial leva à galeria (`/dashboard`),
com todos os projetos salvos. Não é preciso fazer login.

### 2. Criar uma fila

Clique em **Criar nova fila**.

- **Com suporte a AR** (ex.: Android com Chrome): toque em **Começar a medir**,
  aponte a câmera para o chão e marque os cantos do ambiente, na ordem.
- **Sem suporte a AR**: digite largura e profundidade. Os cantos podem ser
  ajustados depois, arrastando.

Confirme a planta antes de continuar.

### 3. Montar a fila

Escolha um dos caminhos:

- **Montar na câmera**: marque áreas restritas, postes, fitas e pessoas sobre o
  ambiente real. Ao tocar em **Concluir**, a cena vai para o editor.
- **Montar no 3D**: abre o editor com a planta medida.

No editor:

| Ação | Como fazer |
| --- | --- |
| Adicionar poste, fita ou área | Escolha a ferramenta e clique/toque no piso |
| Mover um item | Selecione e arraste |
| Adicionar pessoa à fila | Selecione a última pessoa e use **+1** |
| Mudar espaçamento | Escolha 0,5 m, 0,8 m ou 1 m |
| Usar um modelo pronto | Reta, em L, em U ou zigue-zague |
| Desfazer / refazer | Barra de histórico |
| Navegar pela cena | Modo **Navegar**: girar, aproximar e deslocar |

### 4. Salvar

Dê um nome ao projeto e salve. Ele aparece na galeria para todos que acessam a
instância. Em `/projects/:id` é possível revisar, editar (`/edit`) ou ver em AR
(`/ar`, quando o aparelho suporta).

## Tecnologias

| Camada | Tecnologias |
| --- | --- |
| **Frontend** | [Next.js 16](https://nextjs.org/) (App Router), [React 19](https://react.dev/), TypeScript |
| **3D** | [Three.js](https://threejs.org/), [React Three Fiber](https://r3f.docs.pmnd.rs/), [Drei](https://github.com/pmndrs/drei) |
| **Realidade aumentada** | [WebXR Device API](https://immersive-web.github.io/webxr/) (`immersive-ar`, `hit-test`, `local-floor`, DOM Overlay) |
| **Ícones** | [Phosphor Icons](https://phosphoricons.com/) |
| **Backend** | [NestJS 11](https://nestjs.com/) sobre Express, TypeScript |
| **Validação** | [Zod](https://zod.dev/) e validação geométrica própria |
| **Banco de dados** | [SQLite](https://sqlite.org/) com [better-sqlite3](https://github.com/WiseLibs/better-sqlite3) (modo WAL) |
| **Domínio compartilhado** | Pacote `@testafila/core`: TypeScript puro, sem dependências de framework |
| **Testes** | `node:test`, Supertest, [Playwright](https://playwright.dev/) |
| **Infraestrutura** | npm workspaces, Docker, Vercel (front), Render (back) |
| **Runtime** | Node.js 24+ |

## Arquitetura

O projeto é um monorepo com três *workspaces* npm:

```text
Testafila/
├── front/                 Next.js: interface, editor 3D e AR
│   ├── app/               rotas (App Router) e proxy /api
│   ├── features/          dashboard, criação, editor, AR, configurações
│   ├── shared/            HTTP, marca, navegação e preferências
│   └── tests/e2e/         testes de navegador (Playwright)
├── back/
│   ├── src/               API NestJS (projetos, health)
│   │   └── infra/database SQLite e migrações
│   ├── core/              @testafila/core: contratos e domínio puros
│   │   ├── contracts/     ProjectScene e comandos
│   │   └── domain/        geometria, fila, medições
│   └── test/              testes de integração da API
├── docs/                  documentação técnica
└── render.yaml            blueprint de deploy do back
```

**Regras de fronteira**

- `back/core` não importa React, Three, Next, Nest nem banco. É lógica pura,
  usada tanto pelo front quanto pelo back.
- O front importa apenas `@testafila/core` e nunca `back/src`.
- Toda regra geométrica validada na interface é **validada de novo no
  servidor**.

## Aspectos de redes

Por ser um trabalho de Redes de Computadores, a comunicação entre as partes foi
projetada com cuidado. O fluxo de uma requisição é:

```text
┌────────────┐  HTTPS   ┌──────────────────┐  HTTP + token  ┌───────────────┐       ┌────────┐
│ Navegador  │ ───────► │ Front (Next.js)  │ ─────────────► │ Back (NestJS) │ ────► │ SQLite │
│ (celular / │  /api/** │ porta 3000       │   /api/**      │ porta 3001    │       │ (WAL)  │
│  desktop)  │ ◄─────── │ proxy no servidor│ ◄───────────── │               │ ◄──── │        │
└────────────┘          └──────────────────┘                └───────────────┘       └────────┘
```

### Proxy reverso de mesma origem

O navegador só conversa com o front, sempre em `/api/**` na **mesma origem**. A
rota `front/app/api/[...path]` repassa a chamada ao back pelo lado do servidor,
usando `API_BASE_URL`. Com isso:

- o endereço do back nunca é exposto ao navegador;
- não é preciso liberar CORS para o navegador falar com o back;
- cabeçalhos *hop-by-hop* (de conexão e encaminhamento) são filtrados;
- o status e o corpo da resposta são preservados, sem cache;
- há **timeout de 10 s**; se o back falhar, o proxy responde `502`.

### Autenticação entre serviços

Front e back compartilham um segredo, `API_PROXY_TOKEN`. O front adiciona o
cabeçalho `x-testafila-proxy-token` em cada chamada e descarta qualquer valor
desse cabeçalho vindo do navegador. Com o token configurado, o back recusa com
`401` toda requisição sem ele, exceto `GET /api/health`.

### Controle de origem (CORS e CSRF)

`APP_ORIGIN` é uma lista de origens exatas, separadas por vírgula. A mesma lista
alimenta o CORS e a verificação do cabeçalho `Origin` em `POST`, `PATCH` e
`DELETE` (resposta `403` se não bater). Não são aceitos curingas, subdomínios
parecidos, `null` nem ausência de `Origin`.

### HTTPS e WebXR

A WebXR só funciona em **contexto seguro** (HTTPS). No celular, `localhost` é o
próprio aparelho, então os testes de AR são feitos por uma URL HTTPS: um túnel
(como o ngrok) ou o deploy na Vercel.

### API REST

| Método e rota | Resposta |
| --- | --- |
| `GET /api/health` | `200` `{"status":"ok"}` |
| `GET /api/projects` | `200` `{projects: [...]}` com resumos |
| `GET /api/projects/:id` | `200` projeto completo com a cena |
| `POST /api/projects` | `201` cria o projeto na revisão 1 |
| `PATCH /api/projects/:id` | `200` exige `expectedRevision`; `409` em conflito |
| `DELETE /api/projects/:id` | `204`; `404` se não existir |

Erros seguem o formato `{ "error": { "code", "message" } }`. Códigos usados:
`400` (cena inválida), `401` (sem token), `403` (origem inválida), `404`,
`409` (revisão divergente), `413` (JSON acima de 100 KiB), `500` e `502`.

## Executando localmente

### Pré-requisitos

- Node.js **24** ou superior
- npm

### Instalação

```bash
npm ci
```

Na primeira instalação, crie os arquivos de ambiente a partir dos exemplos:

```bash
cp back/.env.example back/.env
cp front/.env.example front/.env.local
```

| Variável | Onde | Descrição |
| --- | --- | --- |
| `APP_ORIGIN` | back | Origens permitidas, ex.: `http://localhost:3000` |
| `API_PROXY_TOKEN` | back e front | Segredo compartilhado; vazio desliga o controle (dev) |
| `DATABASE_PATH` | back | Caminho do SQLite; padrão `back/data/testafila.sqlite` |
| `HOST` / `PORT` | back | Padrão `127.0.0.1` / `3001` |
| `API_BASE_URL` | front | URL do back, sem `/api` no final; padrão `http://127.0.0.1:3001` |

Nenhuma variável usa o prefixo `NEXT_PUBLIC_`: nada de configuração vai para o
navegador.

### Rodando

Em dois terminais:

```bash
npm run dev:back    # API em http://127.0.0.1:3001
npm run dev:front   # interface em http://localhost:3000
```

As migrações do banco rodam ao iniciar o back.

### Produção local

```bash
npm run build:back && npm run build:front
npm run start:back
npm run start:front
```

## Testes

```bash
npm run test:core        # domínio: geometria, fila, medições
npm run test:xr          # lógica de AR (sessão simulada)
npm run build:back       # os testes do back usam o código compilado
npm run test:back        # integração da API com SQLite temporário
npm run typecheck:core
npm run typecheck:back
npm run typecheck:front
npm run test:e2e         # navegador (Playwright), com API e banco descartáveis
```

Os testes de integração e E2E criam bancos temporários e nunca tocam nos dados
reais. Para o E2E com o front já rodando, defina `TEST_BASE_URL`. Se o Chromium
não estiver instalado, rode `npx playwright install chromium`.

## Deploy

Front e back são publicados como serviços separados:

- **Front** na **Vercel** (Root Directory `front`), com `API_BASE_URL` e
  `API_PROXY_TOKEN`.
- **Back** em contêiner **Docker** com disco persistente para o SQLite. O
  arquivo `render.yaml` descreve o serviço no **Render** (Dockerfile, volume em
  `/data`, health check e token gerado).

```bash
docker build -f back/Dockerfile -t testafila-back .
docker run -p 3001:3001 -v testafila-data:/data \
  -e APP_ORIGIN=https://seu-front.vercel.app -e API_PROXY_TOKEN=... testafila-back
```

Faça backup dos três arquivos do SQLite (`.sqlite`, `-wal`, `-shm`) antes de
publicar. Front e back devem ser publicados juntos, pois compartilham o
contrato de cena v2. Passo a passo completo em [docs/DEPLOY.md](docs/DEPLOY.md).

## Limitações conhecidas

- **AR é experimental.** Precisão, *tracking*, gestos e desempenho dependem do
  aparelho e precisam de teste em aparelho real; testes simulados não provam o
  funcionamento da câmera.
- **iPhone não tem WebXR `immersive-ar`** no Safari. Nele o fluxo usa medidas
  digitadas e o editor 3D.
- **O alinhamento AR vale para a sessão.** Ao iniciar uma nova sessão é preciso
  realinhar; a origem do projeto é persistente, o alinhamento não.
- **Sem login.** A instância atual compartilha todos os projetos entre quem a
  acessa.
- Recarregar ou fechar a página perde o que ainda não foi salvo.

## Documentação complementar

| Documento | Assunto |
| --- | --- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Camadas e dependências |
| [docs/EXECUCAO-LOCAL.md](docs/EXECUCAO-LOCAL.md) | Instalação, execução e testes |
| [docs/DEPLOY.md](docs/DEPLOY.md) | Front na Vercel e back em contêiner |
| [docs/BACKEND.md](docs/BACKEND.md) | API, origens e persistência |
| [docs/FRONTEND.md](docs/FRONTEND.md) | Rotas, fluxo e editor |
| [docs/DOMINIO.md](docs/DOMINIO.md) | Cena v2, fila em cadeia e geometria |

---

Desenvolvido por **Ricardo Daniel**, **João Paulo** e **Lucas Vinícius** para a
disciplina de Redes de Computadores da Universidade do Distrito Federal (UnDF).
