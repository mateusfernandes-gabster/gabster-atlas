// ============================================================
// GABSTER ATLAS — Drizzle ORM Schema
// ============================================================
import {
  pgTable, uuid, text, timestamp, boolean, smallint,
  decimal, integer, date, jsonb, bigserial, inet, char, unique
} from 'drizzle-orm/pg-core';

// ── EMPRESAS ─────────────────────────────────────────────────
export const empresas = pgTable('empresas', {
  id:                    uuid('id').primaryKey().defaultRandom(),
  criado_em:             timestamp('criado_em', { withTimezone: true }).defaultNow().notNull(),
  atualizado_em:         timestamp('atualizado_em', { withTimezone: true }).defaultNow().notNull(),
  cnpj:                  text('cnpj').unique(),
  razao_social:          text('razao_social'),
  nome_fantasia:         text('nome_fantasia'),
  situacao_cadastral:    text('situacao_cadastral').default('ATIVA'),
  data_abertura:         date('data_abertura'),
  porte:                 text('porte'),
  capital_social:        decimal('capital_social', { precision: 15, scale: 2 }),
  natureza_juridica:     text('natureza_juridica'),
  opcao_mei:             boolean('opcao_mei').default(false),  // S/N do arquivo Simples RF
  segmento:              text('segmento').notNull(),
  cnae_principal_codigo: text('cnae_principal_codigo'),
  cnae_principal_desc:   text('cnae_principal_desc'),
  cnaes_secundarios:     jsonb('cnaes_secundarios').default([]),
  telefone:              text('telefone'),
  email:                 text('email'),
  site_url:              text('site_url'),
  cep:                   text('cep'),
  logradouro:            text('logradouro'),
  numero:                text('numero'),
  complemento:           text('complemento'),
  bairro:                text('bairro'),
  municipio:             text('municipio'),
  uf:                    char('uf', { length: 2 }),
  latitude:              decimal('latitude', { precision: 9, scale: 6 }),
  longitude:             decimal('longitude', { precision: 9, scale: 6 }),
  faturamento_estimado:  decimal('faturamento_estimado', { precision: 15, scale: 2 }),
  funcionarios_estimado: integer('funcionarios_estimado'),
  status_enriquecimento: text('status_enriquecimento').default('pendente').notNull(),
  fonte_origem:          text('fonte_origem'),
  prioridade:            smallint('prioridade').default(0),
  confianca_dados:       smallint('confianca_dados').default(0),
  ultima_verificacao:    timestamp('ultima_verificacao', { withTimezone: true }),
  deletado_em:           timestamp('deletado_em', { withTimezone: true }),
});

// ── PESSOAS ──────────────────────────────────────────────────
export const pessoas = pgTable('pessoas', {
  id:               uuid('id').primaryKey().defaultRandom(),
  criado_em:        timestamp('criado_em', { withTimezone: true }).defaultNow().notNull(),
  atualizado_em:    timestamp('atualizado_em', { withTimezone: true }).defaultNow().notNull(),
  tipo:             text('tipo').notNull(),
  nome:             text('nome').notNull(),
  cpf:              text('cpf'),
  email:            text('email'),
  telefone:         text('telefone'),
  linkedin_url:     text('linkedin_url'),
  instagram_url:    text('instagram_url'),
  cau_numero:       text('cau_numero').unique(),
  cau_situacao:     text('cau_situacao'),
  cau_uf:           char('cau_uf', { length: 2 }),
  cau_especialidade: text('cau_especialidade'),
  cau_verificado_em: timestamp('cau_verificado_em', { withTimezone: true }),
  fonte:            text('fonte'),
  confianca:        smallint('confianca').default(0),
  deletado_em:      timestamp('deletado_em', { withTimezone: true }),
});

// ── EMPRESA_PESSOA ────────────────────────────────────────────
export const empresa_pessoa = pgTable('empresa_pessoa', {
  id:           uuid('id').primaryKey().defaultRandom(),
  empresa_id:   uuid('empresa_id').notNull().references(() => empresas.id, { onDelete: 'cascade' }),
  pessoa_id:    uuid('pessoa_id').notNull().references(() => pessoas.id, { onDelete: 'cascade' }),
  tipo_relacao: text('tipo_relacao').notNull(),
  participacao: decimal('participacao', { precision: 5, scale: 2 }),
  cargo:        text('cargo'),
  ativo:        boolean('ativo').default(true),
  desde:        date('desde'),
  criado_em:    timestamp('criado_em', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  uniq: unique().on(t.empresa_id, t.pessoa_id, t.tipo_relacao),
}));

// ── PRESENÇA DIGITAL ──────────────────────────────────────────
export const presenca_digital = pgTable('presenca_digital', {
  id:                    uuid('id').primaryKey().defaultRandom(),
  empresa_id:            uuid('empresa_id').unique().notNull().references(() => empresas.id, { onDelete: 'cascade' }),
  coletado_em:           timestamp('coletado_em', { withTimezone: true }).defaultNow(),
  agente_versao:         text('agente_versao'),
  instagram_handle:      text('instagram_handle'),
  ig_seguidores:         integer('ig_seguidores'),
  ig_seguindo:           integer('ig_seguindo'),
  ig_posts_total:        integer('ig_posts_total'),
  ig_bio:                text('ig_bio'),
  ig_nome_exibido:       text('ig_nome_exibido'),
  ig_verificado:         boolean('ig_verificado').default(false),
  ig_ultima_postagem:    date('ig_ultima_postagem'),
  ig_freq_posts:         text('ig_freq_posts'),
  ig_engajamento_medio:  decimal('ig_engajamento_medio', { precision: 5, scale: 2 }),
  ig_tipo_conteudo:      text('ig_tipo_conteudo').array(),
  arq_evidencia:         boolean('arq_evidencia').default(false),
  arq_score:             smallint('arq_score').default(0),
  arq_tipos:             text('arq_tipos').array(),
  arq_handles:           text('arq_handles').array(),
  arq_snippet:           text('arq_snippet'),
  arq_analisado:         boolean('arq_analisado').default(false),
  site_possui:           boolean('site_possui').default(false),
  site_url:              text('site_url'),
  site_nivel:            text('site_nivel'),
  site_tem_ecommerce:    boolean('site_tem_ecommerce').default(false),
  site_tem_portfolio:    boolean('site_tem_portfolio').default(false),
  site_tecnologias:      text('site_tecnologias').array(),
  score_instagram:       smallint('score_instagram'),
  score_site:            smallint('score_site'),
});

// ── GOOGLE DATA ───────────────────────────────────────────────
export const google_data = pgTable('google_data', {
  id:               uuid('id').primaryKey().defaultRandom(),
  empresa_id:       uuid('empresa_id').unique().notNull().references(() => empresas.id, { onDelete: 'cascade' }),
  coletado_em:      timestamp('coletado_em', { withTimezone: true }).defaultNow(),
  agente_versao:    text('agente_versao'),
  place_id:         text('place_id'),
  nome_mapa:        text('nome_mapa'),
  nota:             decimal('nota', { precision: 2, scale: 1 }),
  total_avaliacoes: integer('total_avaliacoes').default(0),
  status_operacao:  text('status_operacao'),
  endereco_mapa:    text('endereco_mapa'),
  telefone_mapa:    text('telefone_mapa'),
  site_mapa:        text('site_mapa'),
  fotos_total:      integer('fotos_total').default(0),
  palavras_chave:   text('palavras_chave').array(),
  categorias:       text('categorias').array(),
});

// ── RELACIONAMENTOS ───────────────────────────────────────────
export const relacionamentos = pgTable('relacionamentos', {
  id:                uuid('id').primaryKey().defaultRandom(),
  empresa_id:        uuid('empresa_id').notNull().references(() => empresas.id, { onDelete: 'cascade' }),
  arquiteto_id:      uuid('arquiteto_id').notNull().references(() => pessoas.id, { onDelete: 'cascade' }),
  tipo:              text('tipo').notNull(),
  intensidade:       smallint('intensidade').default(0),
  evidencias:        text('evidencias').array(),
  fonte:             text('fonte'),
  primeira_evidencia: date('primeira_evidencia'),
  ultima_evidencia:  date('ultima_evidencia'),
  ativo:             boolean('ativo').default(true),
  criado_em:         timestamp('criado_em', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  uniq: unique().on(t.empresa_id, t.arquiteto_id),
}));

// ── SCORES ────────────────────────────────────────────────────
export const scores = pgTable('scores', {
  id:                       uuid('id').primaryKey().defaultRandom(),
  empresa_id:               uuid('empresa_id').notNull().references(() => empresas.id, { onDelete: 'cascade' }),
  calculado_em:             timestamp('calculado_em', { withTimezone: true }).defaultNow().notNull(),
  versao_algoritmo:         text('versao_algoritmo').notNull().default('v1'),
  ativo:                    boolean('ativo').notNull().default(true),
  score_geral:              decimal('score_geral', { precision: 4, scale: 2 }),
  score_estrutura:          decimal('score_estrutura', { precision: 4, scale: 2 }),
  score_digital:            decimal('score_digital', { precision: 4, scale: 2 }),
  score_relacionamento:     decimal('score_relacionamento', { precision: 4, scale: 2 }),
  score_potencial_gabster:  decimal('score_potencial_gabster', { precision: 4, scale: 2 }),
  classificacao:            text('classificacao'),
  breakdown:                jsonb('breakdown'),
  pesos_utilizados:         jsonb('pesos_utilizados'),
  campos_ausentes:          text('campos_ausentes').array(),
});

// ── SCORE CONFIG ──────────────────────────────────────────────
export const score_config = pgTable('score_config', {
  id:         uuid('id').primaryKey().defaultRandom(),
  versao:     text('versao').unique().notNull(),
  ativo:      boolean('ativo').default(true),
  pesos:      jsonb('pesos').notNull(),
  criado_em:  timestamp('criado_em', { withTimezone: true }).defaultNow(),
  criado_por: uuid('criado_por'),
});

// ── MERCADO ÍNDICES ───────────────────────────────────────────
export const mercado_indices = pgTable('mercado_indices', {
  id:                uuid('id').primaryKey().defaultRandom(),
  calculado_em:      timestamp('calculado_em', { withTimezone: true }).defaultNow().notNull(),
  uf:                char('uf', { length: 2 }).notNull(),
  municipio:         text('municipio'),
  num_marcenarias:   integer('num_marcenarias').default(0),
  num_arquitetos:    integer('num_arquitetos').default(0),
  num_industrias:    integer('num_industrias').default(0),
  total_empresas:    integer('total_empresas').default(0),
  indice_pressao:    decimal('indice_pressao', { precision: 6, scale: 3 }),
  classificacao:     text('classificacao'),
  oportunidade_score: decimal('oportunidade_score', { precision: 4, scale: 2 }),
});

// ── TIMELINE EVENTOS ──────────────────────────────────────────
export const timeline_eventos = pgTable('timeline_eventos', {
  id:            uuid('id').primaryKey().defaultRandom(),
  criado_em:     timestamp('criado_em', { withTimezone: true }).defaultNow().notNull(),
  entidade_tipo: text('entidade_tipo').notNull(),
  entidade_id:   uuid('entidade_id').notNull(),
  tipo:          text('tipo').notNull(),
  subtipo:       text('subtipo'),
  descricao:     text('descricao'),
  data_evento:   date('data_evento'),
  origem:        text('origem'),
  usuario_id:    uuid('usuario_id'),
  metadados:     jsonb('metadados').default({}),
});

// ── TAGS ──────────────────────────────────────────────────────
export const tags = pgTable('tags', {
  id:        uuid('id').primaryKey().defaultRandom(),
  nome:      text('nome').unique().notNull(),
  cor:       text('cor').default('#6B7280'),
  sistema:   boolean('sistema').default(false),
  criado_em: timestamp('criado_em', { withTimezone: true }).defaultNow(),
});

export const empresa_tags = pgTable('empresa_tags', {
  empresa_id: uuid('empresa_id').notNull().references(() => empresas.id, { onDelete: 'cascade' }),
  tag_id:     uuid('tag_id').notNull().references(() => tags.id, { onDelete: 'cascade' }),
  criado_por: text('criado_por'),
  criado_em:  timestamp('criado_em', { withTimezone: true }).defaultNow(),
}, (t) => ({
  pk: { columns: [t.empresa_id, t.tag_id] },
}));

// ── DATA SOURCES LOG ─────────────────────────────────────────
export const data_sources_log = pgTable('data_sources_log', {
  id:            bigserial('id', { mode: 'bigint' }).primaryKey(),
  registrado_em: timestamp('registrado_em', { withTimezone: true }).defaultNow().notNull(),
  entidade:      text('entidade').notNull(),
  entidade_id:   uuid('entidade_id').notNull(),
  campo:         text('campo').notNull(),
  valor:         text('valor'),
  valor_anterior: text('valor_anterior'),
  fonte:         text('fonte').notNull(),
  confianca:     smallint('confianca').notNull().default(0),
  agente:        text('agente'),
});

// ── USUÁRIOS / RBAC ──────────────────────────────────────────
export const usuarios = pgTable('usuarios', {
  id:           uuid('id').primaryKey().defaultRandom(),
  email:        text('email').unique().notNull(),
  nome:         text('nome').notNull(),
  senha_hash:   text('senha_hash').notNull(),
  ativo:        boolean('ativo').default(true),
  criado_em:    timestamp('criado_em', { withTimezone: true }).defaultNow(),
  atualizado_em: timestamp('atualizado_em', { withTimezone: true }).defaultNow(),
  ultimo_login: timestamp('ultimo_login', { withTimezone: true }),
  avatar_url:   text('avatar_url'),
});

export const roles = pgTable('roles', {
  id:        uuid('id').primaryKey().defaultRandom(),
  nome:      text('nome').unique().notNull(),
  descricao: text('descricao'),
  criado_em: timestamp('criado_em', { withTimezone: true }).defaultNow(),
});

export const usuario_roles = pgTable('usuario_roles', {
  usuario_id:    uuid('usuario_id').notNull().references(() => usuarios.id, { onDelete: 'cascade' }),
  role_id:       uuid('role_id').notNull().references(() => roles.id, { onDelete: 'cascade' }),
  atribuido_em:  timestamp('atribuido_em', { withTimezone: true }).defaultNow(),
  atribuido_por: uuid('atribuido_por'),
}, (t) => ({
  pk: { columns: [t.usuario_id, t.role_id] },
}));

export const permissions = pgTable('permissions', {
  id:        uuid('id').primaryKey().defaultRandom(),
  recurso:   text('recurso').notNull(),
  acao:      text('acao').notNull(),
  descricao: text('descricao'),
}, (t) => ({
  uniq: unique().on(t.recurso, t.acao),
}));

export const role_permissions = pgTable('role_permissions', {
  role_id:       uuid('role_id').notNull().references(() => roles.id, { onDelete: 'cascade' }),
  permission_id: uuid('permission_id').notNull().references(() => permissions.id, { onDelete: 'cascade' }),
}, (t) => ({
  pk: { columns: [t.role_id, t.permission_id] },
}));

export const refresh_tokens = pgTable('refresh_tokens', {
  id:         uuid('id').primaryKey().defaultRandom(),
  usuario_id: uuid('usuario_id').notNull().references(() => usuarios.id, { onDelete: 'cascade' }),
  token_hash: text('token_hash').notNull(),
  expira_em:  timestamp('expira_em', { withTimezone: true }).notNull(),
  criado_em:  timestamp('criado_em', { withTimezone: true }).defaultNow(),
  revogado:   boolean('revogado').default(false),
});

// ── AUDIT LOG ─────────────────────────────────────────────────
export const audit_log = pgTable('audit_log', {
  id:         bigserial('id', { mode: 'bigint' }).primaryKey(),
  criado_em:  timestamp('criado_em', { withTimezone: true }).defaultNow().notNull(),
  usuario_id: uuid('usuario_id'),
  acao:       text('acao').notNull(),
  recurso:    text('recurso').notNull(),
  recurso_id: uuid('recurso_id'),
  ip:         inet('ip'),
  user_agent: text('user_agent'),
  antes:      jsonb('antes'),
  depois:     jsonb('depois'),
});
