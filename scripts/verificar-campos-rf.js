import 'dotenv/config';
import pg from 'pg';

const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const { rows: [r] } = await pool.query(`
  SELECT
    COUNT(*)                  AS total,
    COUNT(capital_social)     AS com_capital_social,
    COUNT(data_abertura)      AS com_data_abertura,
    COUNT(natureza_juridica)  AS com_natureza_juridica,
    COUNT(porte)              AS com_porte,
    COUNT(bairro)             AS com_bairro,
    COUNT(cep)                AS com_cep,
    COUNT(situacao_cadastral) AS com_situacao_cadastral,
    COUNT(cnae_principal_codigo) AS com_cnae,
    COUNT(municipio)          AS com_municipio,
    COUNT(uf)                 AS com_uf,
    COUNT(telefone)           AS com_telefone,
    COUNT(email)              AS com_email,
    AVG(capital_social)       AS media_capital,
    MIN(capital_social)       AS min_capital,
    MAX(capital_social)       AS max_capital
  FROM empresas
  WHERE deletado_em IS NULL AND fonte_origem = 'hubspot_clientes'
`);

const t = parseInt(r.total);
const pct = n => ((parseInt(n) / t) * 100).toFixed(1).padStart(5) + '%';
const pad  = s => s.padEnd(24);

console.log(`\n📊 Cobertura de dados — ${t} clientes HubSpot\n`);
console.log(pad('Campo') + '  Preenchido   Cobertura');
console.log('─'.repeat(50));

const campos = [
  ['capital_social',      r.com_capital_social],
  ['data_abertura',       r.com_data_abertura],
  ['natureza_juridica',   r.com_natureza_juridica],
  ['porte',               r.com_porte],
  ['bairro',              r.com_bairro],
  ['cep',                 r.com_cep],
  ['situacao_cadastral',  r.com_situacao_cadastral],
  ['cnae_principal',      r.com_cnae],
  ['municipio',           r.com_municipio],
  ['uf',                  r.com_uf],
  ['telefone',            r.com_telefone],
  ['email',               r.com_email],
];

for (const [nome, n] of campos) {
  const v = parseInt(n);
  const icone = v === 0 ? '❌' : v === t ? '✅' : '🟡';
  console.log(`${icone} ${pad(nome)}  ${String(v).padStart(6)}     ${pct(n)}`);
}

console.log('─'.repeat(50));

if (parseInt(r.com_capital_social) > 0) {
  const fmt = v => `R$ ${parseFloat(v).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`;
  console.log(`\n💰 Capital social:`);
  console.log(`   Média:  ${fmt(r.media_capital)}`);
  console.log(`   Mínimo: ${fmt(r.min_capital)}`);
  console.log(`   Máximo: ${fmt(r.max_capital)}`);
} else {
  console.log(`\n❌ capital_social: coluna completamente vazia (todos NULL)`);
  console.log(`   → Esse campo está no schema mas não foi importado da RF.`);
}

await pool.end();
