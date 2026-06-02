// ============================================================
// GABSTER ATLAS — Tipos TypeScript centrais
// ============================================================

export type Segmento = 'marcenaria' | 'arquiteto' | 'industria' | 'outro';
export type Porte = 'MEI' | 'ME' | 'EPP' | 'MEDIO' | 'GRANDE';
export type StatusEnriquecimento = 'pendente' | 'parcial' | 'completo' | 'erro';
export type Classificacao = 'Referencia' | 'Evoluido' | 'Estruturado' | 'Operacional' | 'Pre-historico';
export type TipoPessoa = 'arquiteto' | 'socio' | 'contato' | 'outro';
export type TipoRelacao = 'parceria_confirmada' | 'indicio' | 'recorrente' | 'ocasional' | 'ex_parceiro';
export type Role = 'admin' | 'analista_dados' | 'marketing' | 'vendas' | 'parceiro';

export interface EmpresaBase {
  id: string;
  cnpj?: string;
  razao_social?: string;
  nome_fantasia?: string;
  situacao_cadastral: string;
  data_abertura?: string;
  porte?: Porte;
  segmento: Segmento;
  cnae_principal_codigo?: string;
  cnae_principal_desc?: string;
  telefone?: string;
  email?: string;
  site_url?: string;
  municipio?: string;
  uf?: string;
  latitude?: number;
  longitude?: number;
  faturamento_estimado?: number;
  funcionarios_estimado?: number;
  status_enriquecimento: StatusEnriquecimento;
  criado_em: string;
  atualizado_em: string;
}

export interface EmpresaCompleta extends EmpresaBase {
  // Score
  score_geral?: number;
  score_estrutura?: number;
  score_digital?: number;
  score_relacionamento?: number;
  score_potencial_gabster?: number;
  classificacao?: Classificacao;
  score_breakdown?: Record<string, unknown>;
  // Presença digital
  instagram_handle?: string;
  ig_seguidores?: number;
  ig_freq_posts?: string;
  ig_tipo_conteudo?: string[];
  site_possui?: boolean;
  site_nivel?: 'Amador' | 'Profissional' | 'Premium';
  arq_evidencia?: boolean;
  arq_score?: number;
  // Google
  google_nota?: number;
  google_avaliacoes?: number;
  google_palavras?: string[];
  // Relações
  total_arquitetos_relacionados?: number;
  // Tags
  tags?: string[];
}

export interface ScoreConfig {
  estrutura: number;
  digital: number;
  relacionamento: number;
  potencial_gabster: number;
}

export interface JWTPayload {
  sub: string;       // usuario_id
  email: string;
  nome: string;
  roles: Role[];
  permissions: string[]; // ex: ["empresas:ler", "scores:reprocessar"]
  iat: number;
  exp: number;
}

// Filtros para GET /empresas
export interface EmpresaFiltros {
  q?: string;
  segmento?: Segmento;
  uf?: string | string[];
  municipio?: string;
  score_min?: number;
  score_max?: number;
  classificacao?: Classificacao;
  porte?: Porte;
  arq_indicio?: boolean;
  ig_min?: number;
  tag?: string;
  status?: StatusEnriquecimento;
  sort?: 'score_geral' | 'atualizado_em' | 'ig_seguidores';
  page?: number;
  limit?: number;
}

// Resposta padrão da API
export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  meta?: {
    total: number;
    page: number;
    limit: number;
    pages: number;
  };
  error?: {
    code: string;
    message: string;
  };
}
