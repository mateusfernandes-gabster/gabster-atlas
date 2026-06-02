// ============================================================
// GABSTER ATLAS — Rota /api/v1/importar
//
// Importação de planilhas com matching inteligente:
//   1. CNPJ exato
//   2. Nome (similaridade > 0.50 via pg_trgm)
//   3. Nome + Cidade (similaridade > 0.35)
//   4. Novo registro
// ============================================================
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import pg from 'pg';

// ── Schema de entrada ──────────────────────────────────────────
const linhaSchema = z.object({
  cnpj:         z.string().optional(),
  nome:         z.string().optional(),
  razao_social: z.string().optional(),
  cidade:       z.string().optional(),
  uf:           z.string().optional(),
  telefone:     z.string().optional(),
  email:        z.string().optional(),
  instagram:    z.string().optional(),
  site:         z.string().optional(),
  segmento:     z.string().optional(),
}).passthrough();

const previewBodySchema = z.object({
  linhas:       z.array(linhaSchema).max(100_000),
  fonte_origem: z.string().default('planilha_importada'),
});

// Definição de campo extra criado pelo usuário durante a importação
const campoExtraSchema = z.object({
  coluna_original: z.string(),          // nome da coluna na planilha
  nome:   z.string().regex(/^[a-z0-9_]+$/),  // slug para o campo
  label:  z.string(),                   // nome de exibição
  tipo:   z.enum(['texto','numero','data','booleano','url']).default('texto'),
});

const confirmarBodySchema = z.object({
  resultados: z.array(z.object({
    empresa_id:  z.string().uuid().nullable(),
    acao:        z.enum(['atualizar', 'criar', 'ignorar']),
    dados: z.record(z.unknown()),
  })),
  campos_extras: z.array(campoExtraSchema).default([]),  // campos personalizados a criar
  fonte_origem:  z.string().default('planilha_importada'),
});

// ── Helpers ────────────────────────────────────────────────────
function normalizarCnpj(cnpj: string): string {
  return cnpj.replace(/[^0-9]/g, '');
}

function normalizarInstagram(handle: string): string {
  return handle
    .replace(/^@/, '')
    .replace(/https?:\/\/(www\.)?instagram\.com\//i, '')
    .replace(/\/$/, '')
    .trim();
}

/** Mapa nome completo → sigla para os 26 estados + DF */
const NOME_UF: Record<string, string> = {
  'acre': 'AC', 'alagoas': 'AL', 'amapa': 'AP', 'amazonas': 'AM',
  'bahia': 'BA', 'ceara': 'CE', 'distrito federal': 'DF',
  'espirito santo': 'ES', 'goias': 'GO', 'maranhao': 'MA',
  'mato grosso do sul': 'MS', 'mato grosso': 'MT', 'minas gerais': 'MG',
  'para': 'PA', 'paraiba': 'PB', 'parana': 'PR', 'pernambuco': 'PE',
  'piaui': 'PI', 'rio de janeiro': 'RJ', 'rio grande do norte': 'RN',
  'rio grande do sul': 'RS', 'rondonia': 'RO', 'roraima': 'RR',
  'santa catarina': 'SC', 'sao paulo': 'SP', 'sergipe': 'SE',
  'tocantins': 'TO',
};

const UFS_VALIDAS = new Set(Object.values(NOME_UF));

/**
 * Normaliza qualquer representação de UF para a sigla 2-char.
 * - "SP" → "SP"
 * - "São Paulo" → "SP"
 * - "são paulo" → "SP"
 * - "SP " → "SP"
 * - Valores inválidos → null
 */
function normalizarUF(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const s = String(raw)
    .trim()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '') // remove acentos
    .toLowerCase();
  if (!s) return null;

  // Já é sigla válida?
  const upper = s.toUpperCase();
  if (UFS_VALIDAS.has(upper)) return upper;

  // Nome completo → sigla
  if (NOME_UF[s]) return NOME_UF[s];

  // Contém "/" ou "-": pode ser "SP/São Paulo" ou "São Paulo/SP" ou "SP - São Paulo"
  const partes = s.split(/[/\-,|]/).map(p => p.trim());
  for (const p of partes) {
    if (UFS_VALIDAS.has(p.toUpperCase())) return p.toUpperCase();
    if (NOME_UF[p]) return NOME_UF[p];
  }

  // Último recurso: pega as 2 primeiras letras (caso seja sigla com espaço ou ponto)
  const soLetras = s.replace(/[^a-z]/g, '');
  if (soLetras.length >= 2) {
    const candidato = soLetras.slice(0, 2).toUpperCase();
    if (UFS_VALIDAS.has(candidato)) return candidato;
  }

  return null; // não reconhecido — não insere dado inválido
}

/**
 * Infere o segmento Gabster a partir do CNAE principal.
 * Retorna null se não conseguir determinar (mantém o segmento existente ou cai no default).
 *
 * Referências CNAE:
 *   Arquiteto  : 7111-1/00 - Atividades de arquitetura e urbanismo
 *                7112-0/00 - Atividades de engenharia e consultorias técnicas (pode incluir arq.)
 *   Marcenaria : 3101-2/00 - Fabricação de móveis com predominância de madeira
 *                3102-1/00 - Fabricação de móveis com predominância de metal
 *                3103-9/00 - Fabricação de móveis de outros materiais
 *                1622-6/99 - Fabricação de artefatos de madeira
 *                1629-3/01 - Fabricação de artefatos de tanoaria e de embalagens de madeira
 *   Indústria  : demais CNAEs do setor moveleiro / madeireiro
 */
const CNAE_PARA_SEGMENTO: Record<string, 'marcenaria' | 'arquiteto' | 'industria'> = {
  // Arquitetura e urbanismo
  '7111100': 'arquiteto',
  '71111': 'arquiteto',
  '7111-1/00': 'arquiteto',
  '71120': 'arquiteto',   // engenharia/consultoria — pode abranger arquitetura

  // Fabricação de móveis (marcenaria)
  '3101200': 'marcenaria',
  '31012': 'marcenaria',
  '3102100': 'marcenaria',
  '31021': 'marcenaria',
  '3103900': 'marcenaria',
  '31039': 'marcenaria',
  '1622699': 'marcenaria',
  '16226': 'marcenaria',
  '1629301': 'marcenaria',
  '16293': 'marcenaria',

  // Comércio de móveis (relacionado à marcenaria)
  '4754701': 'marcenaria',
  '47547': 'marcenaria',
  '4744002': 'marcenaria',
  '47440': 'marcenaria',

  // Indústria madeireira / painéis
  '1610203': 'industria',
  '1621800': 'industria',
  '1623400': 'industria',
  '1629302': 'industria',
  '3329501': 'industria',
};

/**
 * Dado um CNAE (pode vir como "7111100", "7111-1/00", "7111 1 00", etc.),
 * devolve o segmento correspondente ou null.
 */
function segmentoParaCnae(cnae: unknown): 'marcenaria' | 'arquiteto' | 'industria' | null {
  if (!cnae) return null;
  // Remove qualquer pontuação/espaço para normalizar
  const normalizado = String(cnae).replace(/[^0-9]/g, '');
  // Tenta match exato (7 dígitos) e prefixo de 5 dígitos
  return CNAE_PARA_SEGMENTO[normalizado]
    ?? CNAE_PARA_SEGMENTO[normalizado.slice(0, 5)]
    ?? null;
}

// Processar linhas em lotes sequenciais para não esgotar o pool
async function processarEmLotes<T>(
  items: T[],
  tamanhoLote: number,
  fn: (item: T, idx: number) => Promise<unknown>
): Promise<unknown[]> {
  const resultados: unknown[] = [];
  for (let i = 0; i < items.length; i += tamanhoLote) {
    const lote = items.slice(i, i + tamanhoLote);
    const parcial = await Promise.all(
      lote.map((item, j) => fn(item, i + j))
    );
    resultados.push(...parcial);
  }
  return resultados;
}

// ── Plugin ─────────────────────────────────────────────────────
export const importarRoutes: FastifyPluginAsync = async (app) => {

  // ── POST /importar/preview ─────────────────────────────────
  app.post<{ Body: z.infer<typeof previewBodySchema> }>('/preview', {
    bodyLimit: 20 * 1024 * 1024,
  }, async (request, reply) => {
    const { pool } = await import('../db/index.js');

    let body: z.infer<typeof previewBodySchema>;
    try {
      body = previewBodySchema.parse(request.body);
    } catch (err) {
      return reply.code(400).send({ success: false, error: { message: String((err as Error).message) } });
    }

    const linhas = body.linhas;

    // ── Detecta nomes claramente inválidos / lixo ────────────────
    // Retorna true se o nome provavelmente é erro de digitação ou dado corrompido.
    function nomePareceLixo(nome: string): boolean {
      const n = nome.trim();
      if (!n || n.length < 2) return true;
      // Remove separadores comuns antes de analisar
      const s = n.toLowerCase().replace(/[\s\-_.,'"&\/()[\]{}!?@#$%^*+=|\\:;<>]/g, '');
      if (!s || s.length < 2) return true;
      // Só dígitos (ex: "12345", "0")
      if (/^\d+$/.test(s)) return true;
      // Sem vogais em nomes longos (siglas curtas como "MDF", "SAP" são ok)
      if (s.length > 3 && !/[aeiouáéíóúâêîôûãõ]/i.test(s)) return true;
      // 4+ consoantes seguidas — impronunciável em português
      if (/[bcdfghjklmnpqrstvwxyz]{4,}/i.test(s)) return true;
      // Clusters de consoantes inválidos em português (ex: "sj", "jd", "sf" isolados)
      if (/(?:sj|js|jd|sf|sd|sv|sz|jz|zj)/i.test(s)) return true;
      return false;
    }

    // ── Estrutura de match inicial para cada linha ────────────────
    type MatchInfo = {
      tipo: 'cnpj' | 'nome' | 'nome_cidade' | 'novo' | 'invalido';
      empresa_id: string | null;
      empresa_nome: string | null;
      empresa_cidade: string | null;
      empresa_uf: string | null;
      confianca: number;
    };
    const matches: MatchInfo[] = linhas.map(() => ({
      tipo: 'novo', empresa_id: null, empresa_nome: null,
      empresa_cidade: null, empresa_uf: null, confianca: 0,
    }));

    // ── Carrega TODAS as empresas em memória (1 query) ─────────────
    // Evita N round-trips ao DB e pg_trgm full scans sem índice GIN.
    // Para bases de até ~50k empresas isso é mais rápido que qualquer
    // abordagem com queries por linha.
    type EmpRow = {
      id: string; nome: string; nf_lower: string; rs_lower: string;
      municipio: string; mun_lower: string; uf: string; cnpj_clean: string;
    };
    const empRes = await pool.query<EmpRow>(
      `SELECT id,
              COALESCE(nome_fantasia, razao_social)        AS nome,
              LOWER(COALESCE(nome_fantasia, ''))           AS nf_lower,
              LOWER(razao_social)                          AS rs_lower,
              COALESCE(municipio, '')                      AS municipio,
              LOWER(COALESCE(municipio, ''))               AS mun_lower,
              COALESCE(uf, '')                             AS uf,
              REGEXP_REPLACE(COALESCE(cnpj,''),'[^0-9]','','g') AS cnpj_clean
       FROM empresas
       WHERE deletado_em IS NULL`
    );
    const todasEmpresas = empRes.rows;

    // ── Pré-computa trigramas das empresas UMA VEZ ────────────────
    // Sem isso, triSim() recriaria Sets em cada uma das N×M chamadas.
    function makeTrigrams(s: string): Set<string> {
      const t = new Set<string>();
      if (!s) return t;
      const p = `  ${s}  `;
      for (let i = 0; i < p.length - 2; i++) t.add(p.slice(i, i + 3));
      return t;
    }
    function simSets(a: Set<string>, b: Set<string>): number {
      if (!a.size || !b.size) return 0;
      let inter = 0;
      for (const t of a) if (b.has(t)) inter++;
      return (2 * inter) / (a.size + b.size);
    }

    type EmpIndexed = EmpRow & { nfTrigs: Set<string>; rsTrigs: Set<string> };
    const empresasIdx: EmpIndexed[] = todasEmpresas.map(e => ({
      ...e,
      nfTrigs: makeTrigrams(e.nf_lower),
      rsTrigs: makeTrigrams(e.rs_lower),
    }));

    // Índice CNPJ → empresa O(1)
    const cnpjIndex = new Map<string, EmpIndexed>();
    for (const e of empresasIdx) {
      if (e.cnpj_clean && e.cnpj_clean.length >= 14) cnpjIndex.set(e.cnpj_clean, e);
    }

    // Índice cidade → [empresas] para filtrar antes da similaridade
    const cityIndex = new Map<string, EmpIndexed[]>();
    for (const e of empresasIdx) {
      if (!e.mun_lower) continue;
      const arr = cityIndex.get(e.mun_lower);
      if (arr) arr.push(e); else cityIndex.set(e.mun_lower, [e]);
    }

    // Índice de palavras → [índices em empresasIdx]
    // Só indexa palavras ≥ 4 chars (remove artigos/preposições irrelevantes).
    // Usado como pré-filtro antes de computar trigrama, reduz O(N) → O(k) onde k << N.
    const wordIdx = new Map<string, number[]>();
    for (let j = 0; j < empresasIdx.length; j++) {
      const e = empresasIdx[j];
      const allWords = `${e.nf_lower} ${e.rs_lower}`;
      for (const w of allWords.split(/\W+/)) {
        if (w.length < 4) continue;
        const arr = wordIdx.get(w);
        if (arr) arr.push(j); else wordIdx.set(w, [j]);
      }
    }

    // ── Matching em memória — zero queries adicionais ─────────────
    for (let i = 0; i < linhas.length; i++) {
      const linha   = linhas[i];
      const cnpj    = normalizarCnpj(String(linha.cnpj || ''));
      const nomeRaw = String(linha.nome || linha.razao_social || '').trim();
      const nomeLow = nomeRaw.toLowerCase();
      const cidLow  = String(linha.cidade || '').trim().toLowerCase();

      // 0. Nome ausente ou claramente inválido — ignorar automaticamente
      if (nomePareceLixo(nomeRaw) && cnpj.length < 14) {
        matches[i] = { tipo: 'invalido', empresa_id: null, empresa_nome: null,
          empresa_cidade: null, empresa_uf: null, confianca: 0 };
        continue;
      }

      // 1. CNPJ exato — O(1)
      if (cnpj.length >= 14) {
        const e = cnpjIndex.get(cnpj);
        if (e) {
          matches[i] = { tipo: 'cnpj', empresa_id: e.id, empresa_nome: e.nome,
            empresa_cidade: e.municipio, empresa_uf: e.uf, confianca: 1.0 };
          continue;
        }
      }

      if (!nomeLow) continue;
      const inputTrigs = makeTrigrams(nomeLow); // computado 1× por linha

      // 2. Nome + Cidade: filtra por cidade (muito menor subset)
      if (cidLow) {
        const subset = cityIndex.get(cidLow) ?? [];
        let bestSim = 0, bestEmp: EmpIndexed | null = null;
        for (const e of subset) {
          const sim = Math.max(simSets(inputTrigs, e.nfTrigs), simSets(inputTrigs, e.rsTrigs));
          if (sim > 0.35 && sim > bestSim) { bestSim = sim; bestEmp = e; }
        }
        if (bestEmp) {
          matches[i] = { tipo: 'nome_cidade', empresa_id: bestEmp.id, empresa_nome: bestEmp.nome,
            empresa_cidade: bestEmp.municipio, empresa_uf: bestEmp.uf, confianca: bestSim };
          continue;
        }
      }

      // 3. Nome sem cidade: usa índice de palavras como pré-filtro
      // Encontra a palavra mais rara do input e usa seu bucket como candidatos.
      // Evita full scan de N empresas — compara apenas empresas que compartilham
      // pelo menos uma palavra significativa com o input.
      const inputWords = nomeLow.split(/\W+/).filter(w => w.length >= 4);
      let candidates: EmpIndexed[];
      if (inputWords.length > 0) {
        // Escolhe a palavra com menor bucket (mais seletiva)
        let rarestWord = inputWords[0];
        let rarestCount = wordIdx.get(rarestWord)?.length ?? Infinity;
        for (const w of inputWords) {
          const c = wordIdx.get(w)?.length ?? Infinity;
          if (c < rarestCount) { rarestCount = c; rarestWord = w; }
        }
        const idxList = wordIdx.get(rarestWord) ?? [];
        candidates = idxList.map(j => empresasIdx[j]);
      } else {
        candidates = []; // nome muito curto ou sem palavras úteis — pula
      }

      let bestSim = 0, bestEmp: EmpIndexed | null = null;
      for (const e of candidates) {
        const sim = Math.max(simSets(inputTrigs, e.nfTrigs), simSets(inputTrigs, e.rsTrigs));
        if (sim > 0.50 && sim > bestSim) { bestSim = sim; bestEmp = e; }
      }
      if (bestEmp) {
        matches[i] = { tipo: 'nome', empresa_id: bestEmp.id, empresa_nome: bestEmp.nome,
          empresa_cidade: bestEmp.municipio, empresa_uf: bestEmp.uf, confianca: bestSim };
      }
    }

    // ── Montar resultado final ─────────────────────────────────────
    const resultados = linhas.map((linha, idx) => {
      const campos_novos: Record<string, string> = {};
      if (linha.telefone)  campos_novos.telefone   = String(linha.telefone);
      if (linha.email)     campos_novos.email       = String(linha.email);
      if (linha.instagram) campos_novos.instagram   = normalizarInstagram(String(linha.instagram));
      if (linha.site)      campos_novos.site_url    = String(linha.site);

      return {
        indice: idx,
        linha_original: linha,
        match: matches[idx],
        campos_novos,
        acao_sugerida: matches[idx].tipo === 'novo'     ? 'criar'
                     : matches[idx].tipo === 'invalido' ? 'ignorar'
                     : 'atualizar',
      };
    });

    const resumo = {
      total:           resultados.length,
      por_cnpj:        resultados.filter(r => r.match.tipo === 'cnpj').length,
      por_nome:        resultados.filter(r => r.match.tipo === 'nome').length,
      por_nome_cidade: resultados.filter(r => r.match.tipo === 'nome_cidade').length,
      novos:           resultados.filter(r => r.match.tipo === 'novo').length,
      invalidos:       resultados.filter(r => r.match.tipo === 'invalido').length,
    };

    reply.send({ success: true, data: { resultados, resumo } });
  });


  // ── POST /importar/confirmar ───────────────────────────────
  app.post<{ Body: z.infer<typeof confirmarBodySchema> }>('/confirmar', {
    bodyLimit: 20 * 1024 * 1024,
  }, async (request, reply) => {
    const { pool } = await import('../db/index.js');

    let body: z.infer<typeof confirmarBodySchema>;
    try {
      body = confirmarBodySchema.parse(request.body);
    } catch (err) {
      return reply.code(400).send({ success: false, error: { message: String((err as Error).message) } });
    }

    // ── 1. Garantir que os campos extras existem no catálogo ─────
    // Faz upsert de cada campo_extra e retorna o mapa nome → id
    const campoIdMap: Record<string, string> = {};
    for (const ce of body.campos_extras) {
      const res = await pool.query<{ id: string }>(
        `INSERT INTO campos_customizados (nome, label, tipo)
         VALUES ($1, $2, $3)
         ON CONFLICT (nome) DO UPDATE
           SET label = EXCLUDED.label, tipo = EXCLUDED.tipo, atualizado_em = NOW()
         RETURNING id`,
        [ce.nome, ce.label, ce.tipo]
      );
      campoIdMap[ce.coluna_original] = res.rows[0].id;
    }

    // ── 2. Processar cada linha ───────────────────────────────────
    let atualizados = 0;
    let criados = 0;
    let ignorados = 0;
    const erros: { idx: number; erro: string }[] = [];

    for (let i = 0; i < body.resultados.length; i++) {
      const r = body.resultados[i];
      if (r.acao === 'ignorar') { ignorados++; continue; }

      try {
        const d = r.dados as Record<string, unknown>;
        const igHandle = d.instagram as string | undefined;
        const siteUrl  = d.site_url  as string | undefined;

        let empresaId = r.empresa_id;

        // Linhas além do LIMITE_PREVIEW chegam com acao='atualizar' e empresa_id=null
        // (o preview não foi feito para elas). Nesse caso tratamos como 'criar'.
        const acaoEfetiva: typeof r.acao =
          r.acao === 'atualizar' && !empresaId ? 'criar' : r.acao;

        if (acaoEfetiva === 'atualizar' && empresaId) {
          const sets: string[] = ['atualizado_em = NOW()'];
          const vals: unknown[] = [];
          let p = 1;

          const SEGMENTOS_VALIDOS = ['marcenaria', 'arquiteto', 'industria', 'outro'];
          const camposPermitidos = ['cnpj','nome_fantasia','razao_social','municipio','uf','telefone','email','segmento'];

          // Segmento: planilha explícita > CNAE inferido
          const segmentoExplicitoUp = String(d.segmento || '').toLowerCase().trim();
          const segmentoFinalUp = SEGMENTOS_VALIDOS.includes(segmentoExplicitoUp)
            ? segmentoExplicitoUp
            : (segmentoParaCnae(d.cnae_principal_codigo ?? d.cnae) ?? null);

          for (const [k, v] of Object.entries(d)) {
            if (camposPermitidos.includes(k) && v !== undefined && v !== null && String(v).trim() !== '') {
              // Normaliza campos com restrições de formato
              let valor: unknown = v;
              if (k === 'segmento') {
                // Usa o segmento resolvido (inclui inferência por CNAE)
                valor = segmentoFinalUp ?? 'outro';
              } else if (k === 'uf') {
                valor = normalizarUF(v);
                if (valor === null) continue; // pula campo se UF inválida
              }
              sets.push(`${k} = $${p++}`);
              vals.push(valor);
            }
          }

          // Se planilha não mandou segmento mas CNAE inferiu, atualiza de qualquer forma
          if (!Object.prototype.hasOwnProperty.call(d, 'segmento') && segmentoFinalUp) {
            sets.push(`segmento = $${p++}`);
            vals.push(segmentoFinalUp);
          }
          vals.push(empresaId);

          await pool.query(
            `UPDATE empresas SET ${sets.join(', ')} WHERE id = $${p}`,
            vals
          );

          // Presença digital
          if (igHandle || siteUrl) {
            const pdCols: string[] = [];
            const pdVals: unknown[] = [];
            if (igHandle) { pdCols.push('instagram_handle'); pdVals.push(igHandle); }
            if (siteUrl)  { pdCols.push('site_url'); pdVals.push(siteUrl); pdCols.push('site_possui'); pdVals.push(true); }

            await pool.query(
              `INSERT INTO presenca_digital (empresa_id, ${pdCols.join(', ')})
               VALUES ($1, ${pdCols.map((_, i) => `$${i + 2}`).join(', ')})
               ON CONFLICT (empresa_id) DO UPDATE
               SET ${pdCols.map((c, i) => `${c} = $${i + 2}`).join(', ')}`,
              [empresaId, ...pdVals]
            );
          }

          // Registra evento na timeline
          await pool.query(
            `INSERT INTO timeline_eventos (id, entidade_tipo, entidade_id, tipo, subtipo, descricao, origem, criado_em)
             VALUES (gen_random_uuid(), 'empresa', $1, 'enriquecimento', 'importacao',
                     $2, 'atlas_importacao', NOW())`,
            [empresaId, `Dados atualizados via importação de planilha (${body.fonte_origem})`]
          );

          atualizados++;

        } else if (acaoEfetiva === 'criar') {
          // Normaliza segmento para um valor aceito pelo CHECK constraint do banco.
          // Prioridade: (1) segmento explícito da planilha → (2) inferido pelo CNAE → (3) 'outro'
          const SEGMENTOS_VALIDOS = ['marcenaria', 'arquiteto', 'industria', 'outro'];
          const segmentoRaw = String(d.segmento || '').toLowerCase().trim();
          const segmentoExplicito = SEGMENTOS_VALIDOS.includes(segmentoRaw) ? segmentoRaw : null;
          const segmento = segmentoExplicito
            ?? segmentoParaCnae(d.cnae_principal_codigo ?? d.cnae)
            ?? 'outro';
          const res = await pool.query<{ id: string }>(
            `INSERT INTO empresas
               (razao_social, nome_fantasia, cnpj, municipio, uf, telefone, email,
                segmento, fonte_origem, status_enriquecimento)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pendente')
             RETURNING id`,
            [
              d.razao_social || d.nome_fantasia || 'Nome não informado',
              d.nome_fantasia || d.razao_social || null,
              d.cnpj      || null,
              d.municipio || null,
              normalizarUF(d.uf),
              d.telefone || null,
              d.email    || null,
              segmento,
              body.fonte_origem,
            ]
          );

          empresaId = res.rows[0]?.id ?? null;

          if (empresaId && (igHandle || siteUrl)) {
            await pool.query(
              `INSERT INTO presenca_digital (empresa_id, instagram_handle, site_url, site_possui)
               VALUES ($1, $2, $3, $4) ON CONFLICT (empresa_id) DO NOTHING`,
              [empresaId, igHandle || null, siteUrl || null, !!siteUrl]
            );
          }

          // Registra evento na timeline
          if (empresaId) {
            await pool.query(
              `INSERT INTO timeline_eventos (id, entidade_tipo, entidade_id, tipo, subtipo, descricao, origem, criado_em)
               VALUES (gen_random_uuid(), 'empresa', $1, 'enriquecimento', 'importacao',
                       $2, 'atlas_importacao', NOW())`,
              [empresaId, `Empresa criada via importação de planilha (${body.fonte_origem})`]
            );
          }

          criados++;
        }

        // ── 3. Salvar valores dos campos personalizados ───────────
        if (empresaId && Object.keys(campoIdMap).length > 0) {
          for (const [colunaOriginal, campoId] of Object.entries(campoIdMap)) {
            const valor = d[colunaOriginal];
            if (valor === undefined || valor === null || String(valor).trim() === '') continue;

            await pool.query(
              `INSERT INTO empresa_campo_valor (empresa_id, campo_id, valor, atualizado_em)
               VALUES ($1, $2, $3, NOW())
               ON CONFLICT (empresa_id, campo_id) DO UPDATE
                 SET valor = EXCLUDED.valor, atualizado_em = NOW()`,
              [empresaId, campoId, String(valor)]
            );
          }
        }

      } catch (err) {
        erros.push({ idx: i, erro: String((err as Error).message) });
      }
    }

    reply.send({ success: true, data: { atualizados, criados, ignorados, erros, campos_criados: Object.keys(campoIdMap).length } });
  });
};
