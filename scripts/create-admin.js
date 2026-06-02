// Cria usuario admin no banco
// Uso: node scripts/create-admin.js "email@exemplo.com" "Nome Completo" "senha123"

import 'dotenv/config';
import pg from 'pg';
import bcrypt from 'bcryptjs';

const { Pool } = pg;

const [,, email, nome, senha] = process.argv;

if (!email || !nome || !senha) {
  console.error('[ERRO] Uso: node scripts/create-admin.js "email" "nome" "senha"');
  process.exit(1);
}

if (senha.length < 8) {
  console.error('[ERRO] A senha deve ter no minimo 8 caracteres.');
  process.exit(1);
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function main() {
  const client = await pool.connect();
  try {
    const hash = await bcrypt.hash(senha, 12);

    // Inserir (ou atualizar) o usuário
    const { rows: [user] } = await client.query(
      `INSERT INTO usuarios (email, nome, senha_hash)
       VALUES ($1, $2, $3)
       ON CONFLICT (email) DO UPDATE SET senha_hash = EXCLUDED.senha_hash, nome = EXCLUDED.nome
       RETURNING id, email, nome`,
      [email, nome, hash]
    );

    // Buscar role admin
    const { rows: [role] } = await client.query(
      `SELECT id FROM roles WHERE nome = 'admin'`
    );

    if (!role) {
      console.error('[ERRO] Role "admin" nao encontrada. Execute o schema.sql primeiro.');
      process.exit(1);
    }

    // Associar role ao usuário
    await client.query(
      `INSERT INTO usuario_roles (usuario_id, role_id)
       VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [user.id, role.id]
    );

    console.log('');
    console.log('[OK] Usuario admin criado com sucesso!');
    console.log('     Email: ' + user.email);
    console.log('     Nome:  ' + user.nome);
    console.log('     ID:    ' + user.id);
    console.log('');

  } catch (err) {
    console.error('[ERRO] Falha ao criar admin:', err.message);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

main();
