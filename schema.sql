-- ============================================================
-- GABSTER ATLAS — Schema PostgreSQL v1.0
-- Execução: psql -U postgres -d gabster_atlas -f schema.sql
-- ============================================================

-- Extensões necessárias
CREATE EXTENSION IF NOT EXISTS "pgcrypto";   -- gen_random_uuid()
CREATE EXTENSION IF NOT EXISTS "unaccent";   -- busca sem acento
CREATE EXTENSION IF NOT EXISTS "pg_trgm";    -- busca por similaridade (ILIKE rápido)

-- ============================================================
-- 1. EMPRESAS
-- ============================================================

CREATE TABLE IF NOT EXISTS empresas (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  criado_em             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  atualizado_em         TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- Identificação
  cnpj                  VARCHAR(18) UNIQUE,
  razao_social          TEXT,
  nome_fantasia         TEXT,
  situacao_cadastral    TEXT DEFAULT 'ATIVA',
  data_abertura         DATE,
  porte                 TEXT CHECK (porte IN ('MEI','ME','EPP','MEDIO','GRANDE')),
  capital_social        NUMERIC(15,2),
  natureza_juridica     TEXT,
  opcao_mei             BOOLEAN DEFAULT FALSE,   -- "Opção pelo MEI: S" do arquivo Simples RF
  segmento              TEXT NOT NULL CHECK (segmento IN ('marcenaria','arquiteto','industria','outro')),

  -- CNAEs
  cnae_principal_codigo TEXT,
  cnae_principal_desc   TEXT,
  cnaes_secundarios     JSONB DEFAULT '[]'::jsonb,

  -- Contato
  telefone              TEXT,
  email                 TEXT,
  site_url              TEXT,

  -- Endereço
  cep                   TEXT,
  logradouro            TEXT,
  numero                TEXT,
  complemento           TEXT,
  bairro                TEXT,
  municipio             TEXT,
  uf                    CHAR(2),
  latitude              DECIMAL(9,6),
  longitude             DECIMAL(9,6),

  -- Dados estimados (preenchidos por agentes)
  faturamento_estimado  NUMERIC(15,2),
  funcionarios_estimado INTEGER,

  -- Controle de enriquecimento
  status_enriquecimento TEXT NOT NULL DEFAULT 'pendente'
                        CHECK (status_enriquecimento IN ('pendente','parcial','completo','erro')),
  fonte_origem          TEXT,
  prioridade            SMALLINT DEFAULT 0,
  confianca_dados       SMALLINT DEFAULT 0 CHECK (confianca_dados BETWEEN 0 AND 100),
  ultima_verificacao    TIMESTAMPTZ,

  -- Soft delete
  deletado_em           TIMESTAMPTZ
);

-- Trigger para atualizar atualizado_em automaticamente
CREATE OR REPLACE FUNCTION trigger_set_atualizado_em()
RETURNS TRIGGER AS $$
BEGIN
  NEW.atualizado_em = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER set_atualizado_em_empresas
  BEFORE UPDATE ON empresas
  FOR EACH ROW EXECUTE FUNCTION trigger_set_atualizado_em();

-- Índices para empresas
CREATE INDEX IF NOT EXISTS idx_emp_cnpj         ON empresas(cnpj);
CREATE INDEX IF NOT EXISTS idx_emp_segmento     ON empresas(segmento) WHERE deletado_em IS NULL;
CREATE INDEX IF NOT EXISTS idx_emp_uf           ON empresas(uf) WHERE deletado_em IS NULL;
CREATE INDEX IF NOT EXISTS idx_emp_municipio    ON empresas(municipio) WHERE deletado_em IS NULL;
CREATE INDEX IF NOT EXISTS idx_emp_status       ON empresas(status_enriquecimento);
CREATE INDEX IF NOT EXISTS idx_emp_prioridade   ON empresas(prioridade DESC);

-- Índice de busca textual full-text
CREATE INDEX IF NOT EXISTS idx_emp_busca ON empresas
  USING GIN (to_tsvector('portuguese', coalesce(nome_fantasia,'') || ' ' || coalesce(razao_social,'')));

-- Índice trigram para ILIKE rápido
CREATE INDEX IF NOT EXISTS idx_emp_nome_trgm ON empresas
  USING GIN (nome_fantasia gin_trgm_ops);


-- ============================================================
-- 2. PESSOAS (Arquitetos, Sócios, Contatos)
-- ============================================================

CREATE TABLE IF NOT EXISTS pessoas (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  criado_em       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  atualizado_em   TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  tipo            TEXT NOT NULL CHECK (tipo IN ('arquiteto','socio','contato','outro')),
  nome            TEXT NOT NULL,
  cpf             VARCHAR(14),
  email           TEXT,
  telefone        TEXT,
  linkedin_url    TEXT,
  instagram_url   TEXT,

  -- Específico arquitetos
  cau_numero      TEXT UNIQUE,
  cau_situacao    TEXT CHECK (cau_situacao IN ('ativo','inativo','suspenso','cancelado')),
  cau_uf          CHAR(2),
  cau_especialidade TEXT,
  cau_verificado_em TIMESTAMPTZ,

  -- Metadados
  fonte           TEXT,
  confianca       SMALLINT DEFAULT 0 CHECK (confianca BETWEEN 0 AND 100),
  deletado_em     TIMESTAMPTZ
);

CREATE TRIGGER set_atualizado_em_pessoas
  BEFORE UPDATE ON pessoas
  FOR EACH ROW EXECUTE FUNCTION trigger_set_atualizado_em();

CREATE INDEX IF NOT EXISTS idx_pess_tipo    ON pessoas(tipo) WHERE deletado_em IS NULL;
CREATE INDEX IF NOT EXISTS idx_pess_cau     ON pessoas(cau_numero) WHERE cau_numero IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pess_busca   ON pessoas USING GIN (to_tsvector('portuguese', nome));


-- ============================================================
-- 3. EMPRESA_PESSOA (M:N com metadados)
-- ============================================================

CREATE TABLE IF NOT EXISTS empresa_pessoa (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  empresa_id      UUID NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  pessoa_id       UUID NOT NULL REFERENCES pessoas(id) ON DELETE CASCADE,
  tipo_relacao    TEXT NOT NULL CHECK (tipo_relacao IN ('socio','funcionario','contato','parceiro_arq')),
  participacao    DECIMAL(5,2),
  cargo           TEXT,
  ativo           BOOLEAN DEFAULT TRUE,
  desde           DATE,
  criado_em       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(empresa_id, pessoa_id, tipo_relacao)
);

CREATE INDEX IF NOT EXISTS idx_ep_empresa ON empresa_pessoa(empresa_id);
CREATE INDEX IF NOT EXISTS idx_ep_pessoa  ON empresa_pessoa(pessoa_id);


-- ============================================================
-- 4. PRESENÇA DIGITAL
-- ============================================================

CREATE TABLE IF NOT EXISTS presenca_digital (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  empresa_id            UUID UNIQUE NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  coletado_em           TIMESTAMPTZ DEFAULT NOW(),
  agente_versao         TEXT,

  -- Instagram
  instagram_handle      TEXT,
  ig_seguidores         INTEGER,
  ig_seguindo           INTEGER,
  ig_posts_total        INTEGER,
  ig_bio                TEXT,
  ig_nome_exibido       TEXT,
  ig_verificado         BOOLEAN DEFAULT FALSE,
  ig_ultima_postagem    DATE,
  ig_freq_posts         TEXT,
  ig_engajamento_medio  DECIMAL(5,2),
  ig_tipo_conteudo      TEXT[],

  -- Instagram: análise de arquitetos
  arq_evidencia         BOOLEAN DEFAULT FALSE,
  arq_score             SMALLINT DEFAULT 0,
  arq_tipos             TEXT[],
  arq_handles           TEXT[],
  arq_snippet           TEXT,
  arq_analisado         BOOLEAN DEFAULT FALSE,

  -- Site
  site_possui           BOOLEAN DEFAULT FALSE,
  site_url              TEXT,
  site_nivel            TEXT CHECK (site_nivel IN ('Amador','Profissional','Premium')),
  site_tem_ecommerce    BOOLEAN DEFAULT FALSE,
  site_tem_portfolio    BOOLEAN DEFAULT FALSE,
  site_tecnologias      TEXT[],

  -- Scores parciais calculados
  score_instagram       SMALLINT,
  score_site            SMALLINT
);

CREATE INDEX IF NOT EXISTS idx_pd_ig_handle ON presenca_digital(instagram_handle);
CREATE INDEX IF NOT EXISTS idx_pd_arq ON presenca_digital(arq_evidencia) WHERE arq_evidencia = TRUE;
CREATE INDEX IF NOT EXISTS idx_pd_seguidores ON presenca_digital(ig_seguidores DESC NULLS LAST);


-- ============================================================
-- 5. GOOGLE DATA
-- ============================================================

CREATE TABLE IF NOT EXISTS google_data (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  empresa_id          UUID UNIQUE NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  coletado_em         TIMESTAMPTZ DEFAULT NOW(),
  agente_versao       TEXT,

  place_id            TEXT,
  nome_mapa           TEXT,
  nota                DECIMAL(2,1) CHECK (nota BETWEEN 0 AND 5),
  total_avaliacoes    INTEGER DEFAULT 0,
  status_operacao     TEXT,
  endereco_mapa       TEXT,
  telefone_mapa       TEXT,
  site_mapa           TEXT,
  fotos_total         INTEGER DEFAULT 0,
  palavras_chave      TEXT[],
  categorias          TEXT[]
);

CREATE INDEX IF NOT EXISTS idx_gd_nota ON google_data(nota DESC NULLS LAST);


-- ============================================================
-- 6. RELACIONAMENTOS (Empresa ↔ Arquiteto)
-- ============================================================

CREATE TABLE IF NOT EXISTS relacionamentos (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  empresa_id        UUID NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  arquiteto_id      UUID NOT NULL REFERENCES pessoas(id) ON DELETE CASCADE,
  tipo              TEXT NOT NULL
                    CHECK (tipo IN ('parceria_confirmada','indicio','recorrente','ocasional','ex_parceiro')),
  intensidade       SMALLINT DEFAULT 0 CHECK (intensidade BETWEEN 0 AND 10),
  evidencias        TEXT[],
  fonte             TEXT,
  primeira_evidencia DATE,
  ultima_evidencia  DATE,
  ativo             BOOLEAN DEFAULT TRUE,
  criado_em         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(empresa_id, arquiteto_id)
);

CREATE INDEX IF NOT EXISTS idx_rel_empresa    ON relacionamentos(empresa_id);
CREATE INDEX IF NOT EXISTS idx_rel_arquiteto  ON relacionamentos(arquiteto_id);
CREATE INDEX IF NOT EXISTS idx_rel_tipo       ON relacionamentos(tipo);
CREATE INDEX IF NOT EXISTS idx_rel_intensidade ON relacionamentos(intensidade DESC) WHERE ativo = TRUE;


-- ============================================================
-- 7. SCORES (versionado)
-- ============================================================

CREATE TABLE IF NOT EXISTS scores (
  id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  empresa_id                UUID NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  calculado_em              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  versao_algoritmo          TEXT NOT NULL DEFAULT 'v1',
  ativo                     BOOLEAN NOT NULL DEFAULT TRUE,

  score_geral               DECIMAL(4,2) CHECK (score_geral BETWEEN 0 AND 10),
  score_estrutura           DECIMAL(4,2) CHECK (score_estrutura BETWEEN 0 AND 10),
  score_digital             DECIMAL(4,2) CHECK (score_digital BETWEEN 0 AND 10),
  score_relacionamento      DECIMAL(4,2) CHECK (score_relacionamento BETWEEN 0 AND 10),
  score_potencial_gabster   DECIMAL(4,2) CHECK (score_potencial_gabster BETWEEN 0 AND 10),

  classificacao             TEXT
                            CHECK (classificacao IN ('Referencia','Evoluido','Estruturado','Operacional','Pre-historico')),
  breakdown                 JSONB,
  pesos_utilizados          JSONB,
  campos_ausentes           TEXT[]
);

-- Garantir que apenas 1 score fique ativo por empresa
CREATE UNIQUE INDEX IF NOT EXISTS idx_scores_empresa_ativo
  ON scores(empresa_id) WHERE ativo = TRUE;

CREATE INDEX IF NOT EXISTS idx_scores_geral       ON scores(score_geral DESC) WHERE ativo = TRUE;
CREATE INDEX IF NOT EXISTS idx_scores_class       ON scores(classificacao) WHERE ativo = TRUE;
CREATE INDEX IF NOT EXISTS idx_scores_empresa_all ON scores(empresa_id, calculado_em DESC);

-- Configuração de pesos do score (editável sem redeployar)
CREATE TABLE IF NOT EXISTS score_config (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  versao      TEXT UNIQUE NOT NULL,
  ativo       BOOLEAN DEFAULT TRUE,
  pesos       JSONB NOT NULL,
  criado_em   TIMESTAMPTZ DEFAULT NOW(),
  criado_por  UUID
);

-- Seed: pesos padrão v1
INSERT INTO score_config (versao, ativo, pesos) VALUES (
  'v1', TRUE,
  '{
    "estrutura": 0.20,
    "digital": 0.25,
    "relacionamento": 0.30,
    "potencial_gabster": 0.25
  }'::jsonb
) ON CONFLICT (versao) DO NOTHING;


-- ============================================================
-- 8. MERCADO — ÍNDICE DE PRESSÃO POR REGIÃO
-- ============================================================

CREATE TABLE IF NOT EXISTS mercado_indices (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  calculado_em        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  uf                  CHAR(2) NOT NULL,
  municipio           TEXT,

  num_marcenarias     INTEGER DEFAULT 0,
  num_arquitetos      INTEGER DEFAULT 0,
  num_industrias      INTEGER DEFAULT 0,
  total_empresas      INTEGER DEFAULT 0,

  indice_pressao      DECIMAL(6,3),
  classificacao       TEXT CHECK (classificacao IN ('Alta_Demanda','Equilibrado','Alta_Oferta')),
  oportunidade_score  DECIMAL(4,2)
);

-- Índice único separado (COALESCE não é permitido em UNIQUE inline)
CREATE UNIQUE INDEX IF NOT EXISTS idx_mi_unique
  ON mercado_indices(uf, COALESCE(municipio, ''));

CREATE INDEX IF NOT EXISTS idx_mi_uf ON mercado_indices(uf);


-- ============================================================
-- 9. TIMELINE DE EVENTOS
-- ============================================================

CREATE TABLE IF NOT EXISTS timeline_eventos (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  criado_em       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  entidade_tipo   TEXT NOT NULL CHECK (entidade_tipo IN ('empresa','pessoa')),
  entidade_id     UUID NOT NULL,
  tipo            TEXT NOT NULL
                  CHECK (tipo IN ('evento','download','contato','interacao','enriquecimento','score_update','insight','erro')),
  subtipo         TEXT,
  descricao       TEXT,
  data_evento     DATE,
  origem          TEXT,
  usuario_id      UUID,
  metadados       JSONB DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_te_entidade ON timeline_eventos(entidade_id, criado_em DESC);
CREATE INDEX IF NOT EXISTS idx_te_tipo     ON timeline_eventos(tipo, criado_em DESC);


-- ============================================================
-- 10. TAGS
-- ============================================================

CREATE TABLE IF NOT EXISTS tags (
  id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  nome      TEXT UNIQUE NOT NULL,
  cor       TEXT DEFAULT '#6B7280',
  sistema   BOOLEAN DEFAULT FALSE,
  criado_em TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS empresa_tags (
  empresa_id UUID NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  tag_id     UUID NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  criado_por TEXT,
  criado_em  TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (empresa_id, tag_id)
);

CREATE INDEX IF NOT EXISTS idx_et_empresa ON empresa_tags(empresa_id);
CREATE INDEX IF NOT EXISTS idx_et_tag     ON empresa_tags(tag_id);

-- Tags iniciais
INSERT INTO tags (nome, cor, sistema) VALUES
  ('Trabalha com arquitetos', '#10B981', TRUE),
  ('Alta presença digital',   '#3B82F6', TRUE),
  ('Alto potencial',          '#F59E0B', TRUE),
  ('Referência regional',     '#8B5CF6', TRUE),
  ('Sem Instagram',           '#EF4444', TRUE),
  ('Gargalo operacional',     '#F97316', TRUE),
  ('Usa software concorrente','#6B7280', TRUE)
ON CONFLICT (nome) DO NOTHING;


-- ============================================================
-- 11. DATA SOURCES LOG (rastreabilidade)
-- ============================================================

CREATE TABLE IF NOT EXISTS data_sources_log (
  id            BIGSERIAL PRIMARY KEY,
  registrado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  entidade      TEXT NOT NULL,
  entidade_id   UUID NOT NULL,
  campo         TEXT NOT NULL,
  valor         TEXT,
  valor_anterior TEXT,
  fonte         TEXT NOT NULL
                CHECK (fonte IN ('receita_federal','instagram','google','linkedin','cau','manual','hubspot','csv','agente_relacional')),
  confianca     SMALLINT NOT NULL DEFAULT 0 CHECK (confianca BETWEEN 0 AND 100),
  agente        TEXT
);

CREATE INDEX IF NOT EXISTS idx_dsl_entidade_id ON data_sources_log(entidade_id);
CREATE INDEX IF NOT EXISTS idx_dsl_entidade_campo ON data_sources_log(entidade, campo);
CREATE INDEX IF NOT EXISTS idx_dsl_fonte ON data_sources_log(fonte);
CREATE INDEX IF NOT EXISTS idx_dsl_ts ON data_sources_log(registrado_em DESC);


-- ============================================================
-- 12. USUÁRIOS E RBAC
-- ============================================================

CREATE TABLE IF NOT EXISTS usuarios (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT UNIQUE NOT NULL,
  nome          TEXT NOT NULL,
  senha_hash    TEXT NOT NULL,
  ativo         BOOLEAN DEFAULT TRUE,
  criado_em     TIMESTAMPTZ DEFAULT NOW(),
  atualizado_em TIMESTAMPTZ DEFAULT NOW(),
  ultimo_login  TIMESTAMPTZ,
  avatar_url    TEXT
);

CREATE TABLE IF NOT EXISTS roles (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  nome        TEXT UNIQUE NOT NULL,
  descricao   TEXT,
  criado_em   TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS usuario_roles (
  usuario_id    UUID NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  role_id       UUID NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  atribuido_em  TIMESTAMPTZ DEFAULT NOW(),
  atribuido_por UUID,
  PRIMARY KEY (usuario_id, role_id)
);

CREATE TABLE IF NOT EXISTS permissions (
  id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  recurso   TEXT NOT NULL,
  acao      TEXT NOT NULL,
  descricao TEXT,
  UNIQUE(recurso, acao)
);

CREATE TABLE IF NOT EXISTS role_permissions (
  role_id       UUID NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_id UUID NOT NULL REFERENCES permissions(id) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_id)
);

-- Refresh tokens
CREATE TABLE IF NOT EXISTS refresh_tokens (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  usuario_id  UUID NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  token_hash  TEXT NOT NULL,
  expira_em   TIMESTAMPTZ NOT NULL,
  criado_em   TIMESTAMPTZ DEFAULT NOW(),
  revogado    BOOLEAN DEFAULT FALSE
);

CREATE INDEX IF NOT EXISTS idx_rt_usuario ON refresh_tokens(usuario_id) WHERE revogado = FALSE;


-- ============================================================
-- 13. AUDIT LOG
-- ============================================================

CREATE TABLE IF NOT EXISTS audit_log (
  id          BIGSERIAL PRIMARY KEY,
  criado_em   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  usuario_id  UUID,
  acao        TEXT NOT NULL CHECK (acao IN ('CREATE','UPDATE','DELETE','EXPORT','LOGIN','LOGOUT','SCORE_RECALC')),
  recurso     TEXT NOT NULL,
  recurso_id  UUID,
  ip          INET,
  user_agent  TEXT,
  antes       JSONB,
  depois      JSONB
);

CREATE INDEX IF NOT EXISTS idx_al_usuario ON audit_log(usuario_id, criado_em DESC);
CREATE INDEX IF NOT EXISTS idx_al_recurso ON audit_log(recurso, recurso_id);
CREATE INDEX IF NOT EXISTS idx_al_ts      ON audit_log(criado_em DESC);


-- ============================================================
-- 14. SEEDS INICIAIS — ROLES E PERMISSÕES
-- ============================================================

INSERT INTO roles (nome, descricao) VALUES
  ('admin',          'Acesso total ao sistema'),
  ('analista_dados', 'Gerencia enriquecimento e agentes'),
  ('marketing',      'Visualiza dados e exporta limitado'),
  ('vendas',         'Visualiza empresas e scores para prospecção'),
  ('parceiro',       'Acesso limitado a dados públicos')
ON CONFLICT (nome) DO NOTHING;

INSERT INTO permissions (recurso, acao, descricao) VALUES
  ('dashboard',   'ler',          'Ver dashboard e KPIs'),
  ('dashboard',   'editar',       'Editar configurações do dashboard'),
  ('empresas',    'ler',          'Listar e visualizar empresas'),
  ('empresas',    'criar',        'Adicionar novas empresas'),
  ('empresas',    'editar',       'Editar dados de empresas'),
  ('empresas',    'deletar',      'Remover empresas'),
  ('pessoas',     'ler',          'Listar e visualizar pessoas'),
  ('pessoas',     'editar',       'Editar dados de pessoas'),
  ('scores',      'ler',          'Ver scores e histórico'),
  ('scores',      'reprocessar',  'Disparar recálculo de scores'),
  ('agentes',     'disparar',     'Iniciar agentes de enriquecimento'),
  ('agentes',     'monitorar',    'Ver status das filas e logs'),
  ('exportacao',  'limitada',     'Exportar até 100 registros com campos básicos'),
  ('exportacao',  'total',        'Exportar sem limite com todos os campos'),
  ('usuarios',    'gerenciar',    'Criar, editar e desativar usuários')
ON CONFLICT (recurso, acao) DO NOTHING;

-- Atribuir todas as permissões ao admin
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r, permissions p
WHERE r.nome = 'admin'
ON CONFLICT DO NOTHING;

-- analista_dados
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r, permissions p
WHERE r.nome = 'analista_dados'
  AND (p.recurso, p.acao) IN (
    ('dashboard','ler'), ('empresas','ler'), ('empresas','criar'), ('empresas','editar'),
    ('pessoas','ler'), ('pessoas','editar'), ('scores','ler'), ('scores','reprocessar'),
    ('agentes','disparar'), ('agentes','monitorar'), ('exportacao','limitada'), ('exportacao','total')
  )
ON CONFLICT DO NOTHING;

-- marketing
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r, permissions p
WHERE r.nome = 'marketing'
  AND (p.recurso, p.acao) IN (
    ('dashboard','ler'), ('empresas','ler'), ('pessoas','ler'),
    ('scores','ler'), ('exportacao','limitada')
  )
ON CONFLICT DO NOTHING;

-- vendas
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r, permissions p
WHERE r.nome = 'vendas'
  AND (p.recurso, p.acao) IN (
    ('dashboard','ler'), ('empresas','ler'), ('pessoas','ler'),
    ('scores','ler'), ('exportacao','limitada')
  )
ON CONFLICT DO NOTHING;

-- parceiro: somente leitura básica
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r, permissions p
WHERE r.nome = 'parceiro'
  AND (p.recurso, p.acao) IN (
    ('dashboard','ler'), ('empresas','ler')
  )
ON CONFLICT DO NOTHING;


-- ============================================================
-- 15. VIEW ÚTIL: empresa_completa (join principal do front-end)
-- ============================================================

-- Nota: e.* inclui icp_score e icp_label (adicionados via calcular-icp.js).
-- Se recriar do zero, execute calcular-icp.js após importar empresas.
CREATE OR REPLACE VIEW empresa_completa AS
SELECT
  e.*,
  s.score_geral,
  s.score_estrutura,
  s.score_digital,
  s.score_relacionamento,
  s.score_potencial_gabster,
  s.classificacao,
  s.breakdown AS score_breakdown,
  pd.instagram_handle,
  pd.ig_seguidores,
  pd.ig_freq_posts,
  pd.ig_tipo_conteudo,
  pd.site_possui,
  pd.site_nivel,
  pd.arq_evidencia,
  pd.arq_score,
  pd.arq_handles,
  pd.arq_snippet,
  pd.arq_analisado,
  gd.nota        AS google_nota,
  gd.total_avaliacoes AS google_avaliacoes,
  gd.palavras_chave AS google_palavras,
  (
    SELECT COUNT(*) FROM relacionamentos r
    WHERE r.empresa_id = e.id AND r.ativo = TRUE
  ) AS total_arquitetos_relacionados,
  (
    SELECT json_agg(json_build_object(
      'handle', p.instagram_url,
      'nome',   p.nome,
      'tipo',   r.tipo
    ) ORDER BY r.intensidade DESC NULLS LAST)
    FROM relacionamentos r
    JOIN pessoas p ON p.id = r.arquiteto_id
    WHERE r.empresa_id = e.id AND r.ativo = TRUE
  ) AS arquitetos_relacionados,
  (
    SELECT array_agg(t.nome) FROM empresa_tags et
    JOIN tags t ON t.id = et.tag_id
    WHERE et.empresa_id = e.id
  ) AS tags
FROM empresas e
LEFT JOIN scores s ON s.empresa_id = e.id AND s.ativo = TRUE
LEFT JOIN presenca_digital pd ON pd.empresa_id = e.id
LEFT JOIN google_data gd ON gd.empresa_id = e.id
WHERE e.deletado_em IS NULL;

-- ============================================================
-- FIM DO SCHEMA
-- ============================================================
