/**
 * Migração: Cria tabelas para campos personalizados
 *
 * Execute: node scripts/migrar-campos-customizados.js
 *
 * campos_customizados  — define o campo (nome, label, tipo)
 * empresa_campo_valor  — armazena o valor por empresa
 */
import 'dotenv/config';
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

console.log('🔧  Criando tabelas de campos personalizados...\n');

await pool.query(`
  -- Definição dos campos personalizados
  CREATE TABLE IF NOT EXISTS campos_customizados (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    nome        VARCHAR(100) NOT NULL UNIQUE,   -- slug snake_case, ex: responsavel_tecnico
    label       VARCHAR(200) NOT NULL,           -- exibição, ex: "Responsável Técnico"
    tipo        VARCHAR(50)  NOT NULL DEFAULT 'texto',  -- texto | numero | data | booleano | url
    descricao   TEXT,
    criado_em   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  -- Valores por empresa
  CREATE TABLE IF NOT EXISTS empresa_campo_valor (
    empresa_id    UUID NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
    campo_id      UUID NOT NULL REFERENCES campos_customizados(id) ON DELETE CASCADE,
    valor         TEXT,
    atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (empresa_id, campo_id)
  );

  -- Índices
  CREATE INDEX IF NOT EXISTS idx_ecv_empresa ON empresa_campo_valor(empresa_id);
  CREATE INDEX IF NOT EXISTS idx_ecv_campo   ON empresa_campo_valor(campo_id);
`);

console.log('✅  Tabelas criadas:');
console.log('   campos_customizados  — definições de campos extras');
console.log('   empresa_campo_valor  — valores por empresa\n');

await pool.end();
