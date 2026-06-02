-- Atualiza a view empresa_completa para incluir campos de arquitetos
DROP VIEW IF EXISTS empresa_completa;
CREATE VIEW empresa_completa AS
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
  pd.ig_bio,
  pd.ig_nome_exibido,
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
      'handle',          p.instagram_url,
      'nome',            p.nome,
      'tipo',            r.tipo,
      'cau_numero',      p.cau_numero,
      'cau_situacao',    p.cau_situacao,
      'cau_especialidade', p.cau_especialidade,
      'cau_verificado',  p.cau_verificado_em IS NOT NULL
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
