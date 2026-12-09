# TestaFila

Aplicação de planejamento de filas: Next.js em `front/`, NestJS em `back/` e
contratos/geometria em `back/core/`. SQLite mantém os projetos. Login está
inativo e a galeria é compartilhada por quem acessa a instância.

Cena v2 com pessoas interligadas, editor 3D e montagem pela câmera em aparelhos
com `immersive-ar`. Em aparelhos sem WebXR (ex.: iPhone), o fluxo é web com
medidas digitadas e editor 3D.

Consulte a [documentação](docs/README.md), a [execução local](docs/EXECUCAO-LOCAL.md)
e o [deploy em serviços separados](docs/DEPLOY.md).

```bash
npm ci
npm run dev:back
npm run dev:front
```

Uma unidade equivale a um metro. Câmera/AR são experimentais: precisão, tracking,
gestos e desempenho precisam de teste em aparelho real.
