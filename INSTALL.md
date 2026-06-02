# Gabster Atlas — Instalação do Backend

## Pré-requisitos

| Software | Versão mínima | Download |
|----------|---------------|---------|
| Node.js | 22 LTS | [nodejs.org](https://nodejs.org/dist/v22.14.0/node-v22.14.0-x64.msi) |
| PostgreSQL | 15 ou 16 | [postgresql.org](https://www.postgresql.org/download/windows/) |

> **Redis é opcional para o MVP.** O cache e as filas funcionam sem Redis — ele só é necessário para melhor performance em produção.

---

## Instalação rápida (recomendado)

1. Abra o terminal na pasta `backend/`
2. Execute:
```
setup.bat
```

O script vai:
- Detectar Node.js e PostgreSQL
- Criar o banco `gabster_atlas`
- Aplicar todas as tabelas, índices e seeds
- Gerar o `.env` com chaves aleatórias
- Rodar `npm install`
- Criar o primeiro usuário administrador

---

## Instalação manual (passo a passo)

### 1. Instalar PostgreSQL

Baixe e instale o PostgreSQL 16: https://www.postgresql.org/download/windows/

Durante a instalação:
- Anote a senha do usuário `postgres`
- Porta padrão: 5432

### 2. Criar o banco de dados

Abra o **pgAdmin** ou o terminal e execute:
```sql
CREATE DATABASE gabster_atlas;
```

Ou via terminal:
```
psql -U postgres -c "CREATE DATABASE gabster_atlas;"
```

### 3. Aplicar o schema

```
psql -U postgres -d gabster_atlas -f schema.sql
```

Isso cria todas as 15 tabelas, índices, views e insere os dados iniciais (roles, permissões, tags, pesos de score).

### 4. Configurar o .env

Copie o arquivo de exemplo:
```
copy .env.example .env
```

Edite o `.env` e preencha:
```
DATABASE_URL=postgresql://postgres:SUA_SENHA@localhost:5432/gabster_atlas
JWT_SECRET=gere-uma-chave-aleatoria-longa
COOKIE_SECRET=outra-chave-aleatoria
```

Para gerar chaves aleatórias seguras, abra o PowerShell:
```powershell
[Convert]::ToBase64String([System.Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
```

### 5. Instalar dependências

```
npm install
```

### 6. Criar usuário administrador

```
node scripts/create-admin.js
```

Ou diretamente via SQL (com senha hasheada):
```sql
-- Gere o hash em: https://bcrypt-generator.com (12 rounds)
INSERT INTO usuarios (email, nome, senha_hash) VALUES
  ('seu@email.com', 'Seu Nome', '$2b$12$HASH_AQUI');

INSERT INTO usuario_roles (usuario_id, role_id)
SELECT u.id, r.id FROM usuarios u, roles r
WHERE u.email = 'seu@email.com' AND r.nome = 'admin';
```

---

## Iniciar o servidor

```
start.bat
```

Ou diretamente:
```
npm run dev
```

O servidor inicia na porta **4000**.

Verifique: http://localhost:4000/health

---

## Testar a API

```
# Login
curl -X POST http://localhost:4000/api/v1/auth/login \
  -H "Content-Type: application/json" \
  -d "{\"email\":\"seu@email.com\",\"senha\":\"suasenha\"}"

# KPIs do Dashboard (com token)
curl http://localhost:4000/api/v1/dashboard/kpis \
  -H "Authorization: Bearer SEU_TOKEN"
```

---

## Conectar o front-end

No front-end (pasta `Gabster Atlas/`), crie um arquivo `.env.local`:
```
VITE_API_URL=http://localhost:4000/api/v1
```

Substitua os componentes que usam `import { companies } from '@/data/companies'` pelos hooks do arquivo `src/hooks/useAtlas.ts`.

---

## Stack completa (backend + frontend + enricher)

Para iniciar tudo de uma vez:
```
backend\start-full.bat
```

Abre 3 terminais:
- Backend API → `localhost:4000`
- Front-end Vite → `localhost:5173`
- Enricher-v1 → `localhost:3099`

---

## Estrutura de pastas

```
backend/
├── setup.bat              ← Setup inicial (rode primeiro)
├── start.bat              ← Inicia o servidor
├── start-full.bat         ← Inicia toda a stack
├── schema.sql             ← Schema PostgreSQL completo
├── .env.example           ← Template do .env
├── package.json
└── src/
    ├── server.ts          ← Entrada do servidor Fastify
    ├── db/
    │   ├── index.ts       ← Pool de conexão
    │   └── schema.ts      ← Drizzle ORM schema
    ├── routes/
    │   ├── auth.ts        ← POST /auth/login, GET /auth/me
    │   ├── empresas.ts    ← CRUD + filtros avançados
    │   ├── scores.ts      ← Score atual + recálculo
    │   ├── dashboard.ts   ← KPIs, distribuição, mapa, insights
    │   ├── mercado.ts     ← Índice de pressão por região
    │   ├── pessoas.ts     ← Arquitetos e sócios
    │   ├── agentes.ts     ← Disparar agentes de enriquecimento
    │   └── exportar.ts    ← CSV/XLSX
    ├── services/
    │   └── score.service.ts ← Lógica de cálculo de score
    ├── middleware/
    │   └── auth.ts        ← JWT + RBAC
    └── types/
        └── index.ts       ← Tipos TypeScript centrais
```
