const express = require("express"),
  bcrypt = require("bcryptjs"),
  jwt = require("jsonwebtoken"),
  crypto = require("crypto");

const rateLimit = require("express-rate-limit"),
  multer = require("multer"),
  fs = require("fs"),
  path = require("path");
const { db, publicUser, validEmail, clean, positiveId } = require("../models");
const autenticar = require("../middlewares/auth"),
  { admin, lider } = require("../middlewares/auth");
const EMAIL_LIDER_PRINCIPAL = "admin@techcampus.com";
const ehLiderPrincipal = (usuario) => String(usuario?.email || "").toLowerCase() === EMAIL_LIDER_PRINCIPAL;
const r = express.Router(),
  wrap = (fn) => (req, res, next) =>
    Promise.resolve()
      .then(() => fn(req, res, next))
      .catch(next);
const bad = (res, msg = "Dados inválidos.") =>
  res.status(400).json({ erro: msg });
const get = (table, id) =>
  db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id);
const allowed = (value, values) => values.includes(value);

// Saldo inicial demonstrativo da DEMO_TC (lançado uma única vez por banco).
// Mantido separado de pagamentos reais para não falsificar vendas.
db.exec(`
  CREATE TABLE IF NOT EXISTS ajustes_saldo_financeiro (
    chave TEXT PRIMARY KEY,
    descricao TEXT NOT NULL,
    valor_centavos INTEGER NOT NULL,
    criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);
db.prepare(`
  INSERT INTO ajustes_saldo_financeiro(chave,descricao,valor_centavos)
  VALUES('saldo_inicial_demo','Saldo inicial demonstrativo',10000)
  ON CONFLICT(chave) DO UPDATE SET
    descricao=excluded.descricao,
    valor_centavos=excluded.valor_centavos
`).run();

// PAGAMENTOS E CONTROLE FINANCEIRO
r.use(require("./pagamentos"));

// Código de retirada separado do código PIX, persistido por pedido.
db.exec(`
  CREATE TABLE IF NOT EXISTS tokens_retirada (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pedido_id INTEGER NOT NULL UNIQUE REFERENCES pedidos(id) ON DELETE CASCADE,
    token TEXT NOT NULL UNIQUE,
    expira_em INTEGER,
    usado INTEGER NOT NULL DEFAULT 0 CHECK(usado IN (0,1)),
    usado_em TEXT,
    criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);
// Migração segura para bancos que já tinham a tabela de tokens criada.
const colunasToken = db.prepare("PRAGMA table_info(tokens_retirada)").all().map((c) => c.name);
if (!colunasToken.includes("expira_em")) db.exec("ALTER TABLE tokens_retirada ADD COLUMN expira_em INTEGER");
if (!colunasToken.includes("usado")) db.exec("ALTER TABLE tokens_retirada ADD COLUMN usado INTEGER NOT NULL DEFAULT 0");
if (!colunasToken.includes("usado_em")) db.exec("ALTER TABLE tokens_retirada ADD COLUMN usado_em TEXT");

// Campo persistente para marcar eventos como ocorridos.
const colunasAvisos = db.prepare("PRAGMA table_info(avisos)").all().map((c) => c.name);
if (!colunasAvisos.includes("ocorrido")) db.exec("ALTER TABLE avisos ADD COLUMN ocorrido INTEGER NOT NULL DEFAULT 0 CHECK(ocorrido IN (0,1))");
const colunasAgendamentos = db.prepare("PRAGMA table_info(agendamentos)").all().map((c) => c.name);
if (colunasAgendamentos.length && !colunasAgendamentos.includes("motivo_cancelamento")) db.exec("ALTER TABLE agendamentos ADD COLUMN motivo_cancelamento TEXT");
if (colunasAgendamentos.length && !colunasAgendamentos.includes("titulo")) db.exec("ALTER TABLE agendamentos ADD COLUMN titulo TEXT");
if (colunasAgendamentos.length && !colunasAgendamentos.includes("descricao")) db.exec("ALTER TABLE agendamentos ADD COLUMN descricao TEXT");

// Caixa de notificações para aluno e administrador.
db.exec(`
  CREATE TABLE IF NOT EXISTS notificacoes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
    titulo TEXT NOT NULL,
    mensagem TEXT NOT NULL,
    lida INTEGER NOT NULL DEFAULT 0 CHECK(lida IN (0,1)),
    criada_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS preferencias_privacidade (
    usuario_id INTEGER PRIMARY KEY REFERENCES usuarios(id) ON DELETE CASCADE,
    notificacoes_sistema INTEGER NOT NULL DEFAULT 1 CHECK(notificacoes_sistema IN (0,1)),
    exibir_telefone INTEGER NOT NULL DEFAULT 0 CHECK(exibir_telefone IN (0,1)),
    exibir_email INTEGER NOT NULL DEFAULT 0 CHECK(exibir_email IN (0,1)),
    atualizado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);
const colunasUsuario = db.prepare("PRAGMA table_info(usuarios)").all().map((c) => c.name);
if (!colunasUsuario.includes("ativo")) db.exec("ALTER TABLE usuarios ADD COLUMN ativo INTEGER NOT NULL DEFAULT 1");
if (!colunasUsuario.includes("foto_url")) db.exec("ALTER TABLE usuarios ADD COLUMN foto_url TEXT");
if (!colunasUsuario.includes("nome_preferencia")) db.exec("ALTER TABLE usuarios ADD COLUMN nome_preferencia TEXT");
if (!colunasUsuario.includes("matricula")) db.exec("ALTER TABLE usuarios ADD COLUMN matricula TEXT");
if (!colunasUsuario.includes("cpf")) db.exec("ALTER TABLE usuarios ADD COLUMN cpf TEXT");
if (!colunasUsuario.includes("data_nascimento")) db.exec("ALTER TABLE usuarios ADD COLUMN data_nascimento TEXT");
if (!colunasUsuario.includes("genero")) db.exec("ALTER TABLE usuarios ADD COLUMN genero TEXT");
if (!colunasUsuario.includes("observacao")) db.exec("ALTER TABLE usuarios ADD COLUMN observacao TEXT");
db.exec("CREATE TABLE IF NOT EXISTS quadra_publicacoes (id INTEGER PRIMARY KEY AUTOINCREMENT, usuario_id INTEGER NOT NULL REFERENCES usuarios(id), titulo TEXT NOT NULL, descricao TEXT NOT NULL, autor_nome TEXT NOT NULL, autorizado_divulgacao INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pendente', criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, aprovado_em TEXT)");
function notificarAdmins(titulo, mensagem) {
  const admins = db.prepare("SELECT id FROM usuarios WHERE papel='admin' AND ativo=1").all();
  const inserir = db.prepare("INSERT INTO notificacoes(usuario_id,titulo,mensagem) VALUES(?,?,?)");
  const tx = db.transaction(() => admins.forEach((u) => inserir.run(u.id, titulo, mensagem)));
  tx();
}
function notificarAlunosAtivos(titulo,mensagem) {
  const alunos=db.prepare("SELECT u.id FROM usuarios u LEFT JOIN preferencias_privacidade p ON p.usuario_id=u.id WHERE u.papel='aluno' AND u.ativo=1 AND COALESCE(p.notificacoes_sistema,1)=1").all();
  const inserir=db.prepare("INSERT INTO notificacoes(usuario_id,titulo,mensagem) VALUES(?,?,?)");
  const tx=db.transaction(()=>alunos.forEach(u=>inserir.run(u.id,titulo,mensagem)));
  tx();
}

const loginLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { erro: "Muitas tentativas. Tente novamente mais tarde." },
});
r.get("/saude", (_req, res) => res.json({ status: "online" }));
// Cadastro público somente como aluno; admin criado por processo administrativo local.
r.post(
  "/auth/cadastro",
  loginLimit,
  wrap(async (req, res) => {
    const nome = clean(req.body.nome, 100),
      email = clean(req.body.email, 254).toLowerCase(),
      senha = req.body.senha;
    if (
      nome.length < 2 ||
      !validEmail(email) ||
      typeof senha !== "string" ||
      senha.length < 5 ||
      senha.length > 128
    )
      return bad(
        res,
        "Informe nome, e-mail válido e senha de 5 a 128 caracteres.",
      );
    if (db.prepare("SELECT id FROM usuarios WHERE email=?").get(email))
      return res.status(409).json({ erro: "E-mail já cadastrado." });
    const hash = await bcrypt.hash(senha, 12);
    const info = db
      .prepare("INSERT INTO usuarios(nome,email,senha_hash) VALUES(?,?,?)")
      .run(nome, email, hash);
    res
      .status(201)
      .json({ usuario: publicUser(get("usuarios", info.lastInsertRowid)) });
  }),
);
r.post(
  "/auth/login",
  loginLimit,
  wrap(async (req, res) => {
    const email = clean(req.body.email, 254).toLowerCase(),
      senha = req.body.senha;
    if (!validEmail(email) || typeof senha !== "string") return bad(res);
    const u = db.prepare("SELECT * FROM usuarios WHERE email=?").get(email);
    if (!u || u.ativo === 0 || !(await bcrypt.compare(senha, u.senha_hash)))
      return res.status(401).json({ erro: "Credenciais inválidas." });
    const token = jwt.sign(
      { id: u.id, papel: u.papel, versao: u.token_versao || 0 },
      process.env.JWT_SECRET,
      { expiresIn: "8h", algorithm: "HS256" },
    );
    res.json({ token, usuario: publicUser(u) });
  }),
);
r.post("/auth/recuperar", loginLimit, wrap(async (req, res) => {
  const email = clean(req.body.email, 254).toLowerCase();
  if (!validEmail(email)) return bad(res, "Informe um e-mail válido.");
  const apiKey = process.env.RESEND_API_KEY;
  const remetente = process.env.EMAIL_FROM;
  const appUrl = process.env.APP_URL;
  if (!apiKey || !remetente || !appUrl) return res.status(503).json({ erro: "A recuperação por e-mail ainda não está configurada. Procure a administração da AAPM." });
  const usuario = db.prepare("SELECT id,nome,email FROM usuarios WHERE email=? AND ativo=1").get(email);
  if (usuario) {
    const token = crypto.randomBytes(32).toString("hex");
    const hash = crypto.createHash("sha256").update(token).digest("hex");
    const baseUrl = new URL(appUrl);
    if (!["http:", "https:"].includes(baseUrl.protocol)) return res.status(500).json({ erro: "Endereço do sistema inválido na configuração." });
    const link = new URL("/frontend/login.html", baseUrl);
    link.searchParams.set("token", token);
    db.prepare("UPDATE recuperacoes SET usado=1 WHERE usuario_id=? AND usado=0").run(usuario.id);
    db.prepare("INSERT INTO recuperacoes(usuario_id,token_hash,expira_em) VALUES(?,?,?)").run(usuario.id, hash, Date.now() + 15 * 60 * 1000);
    const nomeSeguro = String(usuario.nome).replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
    const envio = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: remetente, to: [usuario.email], subject: "Recuperação de senha - TechCampus",
        text: `Olá, ${usuario.nome}. Recebemos uma solicitação para redefinir sua senha do TechCampus. Acesse este link em até 15 minutos: ${link.href}. Se não foi você, ignore esta mensagem.`,
        html: `<p>Olá, ${nomeSeguro}.</p><p>Recebemos uma solicitação para redefinir sua senha do TechCampus.</p><p><a href="${link.href}">Criar uma nova senha</a></p><p>Este link expira em 15 minutos. Se não foi você, ignore esta mensagem.</p>`
      })
    });
    if (!envio.ok) {
      db.prepare("UPDATE recuperacoes SET usado=1 WHERE token_hash=?").run(hash);
      console.error("Falha ao enviar e-mail de recuperação. Verifique a configuração do provedor.");
      return res.status(502).json({ erro: "Não foi possível enviar o e-mail de recuperação. Verifique a configuração do serviço." });
    }
  }
  res.json({ mensagem: "Se o e-mail estiver cadastrado, você receberá um link de recuperação válido por 15 minutos." });
}));
r.post(
  "/auth/redefinir",
  loginLimit,
  wrap(async (req, res) => {
    const token = req.body.token,
      senha = req.body.senha;
    if (
      typeof token !== "string" ||
      !/^[a-f0-9]{64}$/.test(token) ||
      typeof senha !== "string" ||
      senha.length < 5 ||
      senha.length > 128
    )
      return bad(res);
    const hash = crypto.createHash("sha256").update(token).digest("hex");
    const rec = db
      .prepare(
        "SELECT * FROM recuperacoes WHERE token_hash=? AND usado=0 AND expira_em>?",
      )
      .get(hash, Date.now());
    if (!rec)
      return res.status(400).json({ erro: "Token inválido ou expirado." });
    const senhaHash = await bcrypt.hash(senha, 12);
    db.transaction(() => {
      db.prepare("UPDATE usuarios SET senha_hash=?, token_versao=token_versao+1 WHERE id=?").run(
        senhaHash,
        rec.usuario_id,
      );
      db.prepare("UPDATE recuperacoes SET usado=1 WHERE usuario_id=?").run(
        rec.usuario_id,
      );
    })();
    res.json({ mensagem: "Senha redefinida." });
  }),
);
r.get("/perfil", autenticar, (req, res) => {
  const u = get("usuarios", req.usuario.id);
  if (!u) return res.sendStatus(401);
  res.json(publicUser(u));
});

// Preferências privadas: cada aluno só consulta e altera as próprias opções.
r.get("/preferencias", autenticar, (req, res) => {
  db.prepare("INSERT OR IGNORE INTO preferencias_privacidade(usuario_id) VALUES(?)").run(req.usuario.id);
  const p = db.prepare("SELECT notificacoes_sistema,exibir_telefone,exibir_email FROM preferencias_privacidade WHERE usuario_id=?").get(req.usuario.id);
  res.json(p || { notificacoes_sistema: 1, exibir_telefone: 0, exibir_email: 0 });
});
r.patch("/preferencias", autenticar, (req, res) => {
  const atual = db.prepare("SELECT * FROM preferencias_privacidade WHERE usuario_id=?").get(req.usuario.id) || {};
  const valor = (chave, padrao) => req.body[chave] === undefined ? Number(atual[chave] ?? padrao) : (req.body[chave] === true || req.body[chave] === 1 ? 1 : req.body[chave] === false || req.body[chave] === 0 ? 0 : -1);
  const notificacoes = valor("notificacoes_sistema", 1);
  const telefone = valor("exibir_telefone", 0);
  const email = valor("exibir_email", 0);
  if ([notificacoes, telefone, email].some(v => v < 0)) return bad(res, "Preferências inválidas.");
  db.prepare(`INSERT INTO preferencias_privacidade(usuario_id,notificacoes_sistema,exibir_telefone,exibir_email,atualizado_em)
    VALUES(?,?,?,?,CURRENT_TIMESTAMP)
    ON CONFLICT(usuario_id) DO UPDATE SET notificacoes_sistema=excluded.notificacoes_sistema,
    exibir_telefone=excluded.exibir_telefone,exibir_email=excluded.exibir_email,atualizado_em=CURRENT_TIMESTAMP`)
    .run(req.usuario.id, notificacoes, telefone, email);
  res.json({ notificacoes_sistema: notificacoes, exibir_telefone: telefone, exibir_email: email });
});
r.patch("/perfil", autenticar, (req, res) => {
  const u = get("usuarios", req.usuario.id);
  if (!u) return res.sendStatus(401);

  // O aluno pode editar somente telefone, gênero e observação.
  // A foto é atualizada exclusivamente pela rota /perfil/foto.
  if (u.papel === "aluno") {
    const bloqueados = ["nome", "email", "turma", "matricula", "cpf", "data_nascimento", "ativo", "papel", "foto_url"];
    if (bloqueados.some((campo) => Object.prototype.hasOwnProperty.call(req.body, campo))) {
      return res.status(403).json({ erro: "Seu perfil não permite alterar esses dados cadastrais." });
    }
    const nomePreferencia = req.body.nome_preferencia === undefined ? (u.nome_preferencia || "") : clean(req.body.nome_preferencia, 40);
    const telefone = req.body.telefone === undefined ? u.telefone : clean(req.body.telefone, 25);
    const genero = req.body.genero === undefined ? (u.genero || "") : req.body.genero;
    const observacao = req.body.observacao === undefined ? (u.observacao || "") : clean(req.body.observacao, 1000);
    if (!allowed(genero, ["", "masculino", "feminino", "nao_informar", "outro"])) return bad(res, "Gênero inválido.");
    db.prepare("UPDATE usuarios SET nome_preferencia=?,telefone=?,genero=?,observacao=? WHERE id=?").run(nomePreferencia || null, telefone, genero || null, observacao || null, u.id);
    return res.json(publicUser(get("usuarios", u.id)));
  }

  const nomePreferencia = req.body.nome_preferencia === undefined ? (u.nome_preferencia || "") : clean(req.body.nome_preferencia, 40);
  const nome = req.body.nome === undefined ? u.nome : clean(req.body.nome, 100);
  const email = req.body.email === undefined ? u.email : clean(req.body.email, 254).toLowerCase();
  const turma = req.body.turma === undefined ? u.turma : clean(req.body.turma, 60);
  const telefone = req.body.telefone === undefined ? u.telefone : clean(req.body.telefone, 25);
  const cpf = req.body.cpf === undefined ? (u.cpf || "") : clean(req.body.cpf, 14);
  const dataNascimento = req.body.data_nascimento === undefined ? (u.data_nascimento || "") : clean(req.body.data_nascimento, 10);
  const genero = req.body.genero === undefined ? (u.genero || "") : req.body.genero;
  const observacao = req.body.observacao === undefined ? (u.observacao || "") : clean(req.body.observacao, 1000);
  if (nome.length < 2 || !validEmail(email)) return bad(res, "Nome ou e-mail inválido.");
  if (cpf && !/^\d{3}\.\d{3}\.\d{3}-\d{2}$/.test(cpf) && !/^\d{11}$/.test(cpf)) return bad(res, "CPF inválido.");
  if (dataNascimento && (!/^\d{4}-\d{2}-\d{2}$/.test(dataNascimento) || !Number.isFinite(Date.parse(dataNascimento + "T12:00:00")))) return bad(res, "Data de nascimento inválida.");
  if (!allowed(genero, ["", "masculino", "feminino", "nao_informar", "outro"])) return bad(res, "Gênero inválido.");
  const outro = db.prepare("SELECT id FROM usuarios WHERE email=? AND id<>?").get(email, u.id);
  if (outro) return res.status(409).json({ erro: "Este e-mail já está em uso." });
  db.prepare("UPDATE usuarios SET nome=?,nome_preferencia=?,email=?,turma=?,telefone=?,cpf=?,data_nascimento=?,genero=?,observacao=? WHERE id=?")
    .run(nome, nomePreferencia || null, email, turma, telefone, cpf || null, dataNascimento || null, genero || null, observacao || null, u.id);
  res.json(publicUser(get("usuarios", u.id)));
});
// Encerramento de conta: desativa o acesso sem apagar o histórico acadêmico/financeiro.
r.delete("/perfil", autenticar, wrap(async (req, res) => {
  const senha = req.body?.senha;
  const u = get("usuarios", req.usuario.id);
  if (!u || u.ativo === 0) return res.sendStatus(404);
  if (u.papel !== "aluno") return res.status(403).json({ erro: "Somente alunos podem encerrar a própria conta por esta opção." });
  if (u.admin_lider === 1) return res.status(403).json({ erro: "Transfira a liderança para outro administrador antes de encerrar esta conta." });
  if (typeof senha !== "string" || !(await bcrypt.compare(senha, u.senha_hash)))
    return res.status(401).json({ erro: "Confirme sua senha para encerrar a conta." });
  db.transaction(() => {
    db.prepare("UPDATE recuperacoes SET usado=1 WHERE usuario_id=?").run(u.id);
    db.prepare("UPDATE usuarios SET ativo=0,token_versao=token_versao+1,email=?,nome=?,telefone=NULL,foto_url=NULL,cpf=NULL,data_nascimento=NULL,genero=NULL,observacao=NULL,matricula=NULL,turma=NULL WHERE id=?")
      .run(`encerrada+${u.id}+${Date.now()}@conta.invalid`, `Conta encerrada #${u.id}`, u.id);
  })();
  if (u.foto_url && /^[a-f0-9-]+\.(jpg|jpeg|png)$/i.test(u.foto_url)) {
    const foto = path.join(uploadDir, u.foto_url);
    if (fs.existsSync(foto)) fs.unlinkSync(foto);
  }
  notificarAdmins("Encerramento de conta", `A conta de usuário #${u.id} solicitou encerramento. O histórico de pedidos e pagamentos foi preservado.`);
  res.json({ ok: true, mensagem: "Conta encerrada. Sua sessão será finalizada." });
}));

r.get("/usuarios", autenticar, admin, (_req, res) =>
  res.json(
    db
      .prepare(
        "SELECT id,nome,nome_preferencia,email,papel,admin_lider,turma,matricula,telefone,cpf,data_nascimento,genero,observacao,ativo,foto_url,criado_em FROM usuarios WHERE email NOT LIKE '%@conta.invalid' ORDER BY id DESC",
      )
      .all(),
  ),
);

// Fotos dos usuários: acessíveis somente por administradores autenticados.
r.get("/usuarios/:id/foto", autenticar, admin, (req, res) => {
  const usuario = get("usuarios", positiveId(req.params.id));
  if (!usuario?.foto_url || !/^[a-f0-9-]+\.(jpg|jpeg|png)$/i.test(usuario.foto_url)) return res.sendStatus(404);
  const arquivo = path.join(uploadDir, path.basename(usuario.foto_url));
  if (!fs.existsSync(arquivo)) return res.sendStatus(404);
  res.type(path.extname(arquivo).toLowerCase() === ".png" ? "image/png" : "image/jpeg");
  res.set("Cache-Control", "private, max-age=300");
  res.sendFile(arquivo);
});
r.post("/usuarios", autenticar, admin, wrap(async (req, res) => {
  const nome = clean(req.body.nome, 100), email = clean(req.body.email, 254).toLowerCase();
  const senha = req.body.senha, papel = req.body.papel || "aluno";
  if (nome.length < 2 || !validEmail(email) || typeof senha !== "string" || senha.length < 5 || senha.length > 128 || !allowed(papel, ["aluno", "admin"])) return bad(res, "Informe nome, e-mail válido, senha de 5 a 128 caracteres e perfil válido.");
  if (papel === "admin" && req.usuario.admin_lider !== true) return res.status(403).json({ erro: "Somente o Administrador Líder pode criar administradores." });
  if (db.prepare("SELECT id FROM usuarios WHERE email=?").get(email)) return res.status(409).json({ erro: "E-mail já cadastrado." });
  const hash = await bcrypt.hash(senha, 12);
  const cpf = clean(req.body.cpf, 14);
  const dataNascimento = clean(req.body.data_nascimento, 10);
  const genero = req.body.genero || "";
  const observacao = clean(req.body.observacao, 1000);
  if (cpf && !/^\d{3}\.\d{3}\.\d{3}-\d{2}$/.test(cpf) && !/^\d{11}$/.test(cpf)) return bad(res, "CPF inválido.");
  if (dataNascimento && (!/^\d{4}-\d{2}-\d{2}$/.test(dataNascimento) || !Number.isFinite(Date.parse(dataNascimento + "T12:00:00")))) return bad(res, "Data de nascimento inválida.");
  if (!allowed(genero, ["", "masculino", "feminino", "nao_informar", "outro"])) return bad(res, "Gênero inválido.");
  const matricula = clean(req.body.matricula, 60);
  const info = db.prepare("INSERT INTO usuarios(nome,email,senha_hash,papel,turma,matricula,telefone,cpf,data_nascimento,genero,observacao) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
    .run(nome,email,hash,papel,clean(req.body.turma,60),matricula,clean(req.body.telefone,25),cpf || null,dataNascimento || null,genero || null,observacao || null);
  res.status(201).json(publicUser(get("usuarios", info.lastInsertRowid)));
}));
r.patch("/usuarios/:id", autenticar, admin, wrap(async (req, res) => {
  const id = positiveId(req.params.id), u = get("usuarios", id);
  if (!u) return res.sendStatus(404);
  if (ehLiderPrincipal(u)) return res.status(403).json({ erro: "A conta do Líder Principal é protegida." });
  if (u.papel === "admin" && u.id !== req.usuario.id && req.usuario.admin_lider === true) {
    const campos = Object.keys(req.body || {});
    if (campos.length !== 1 || campos[0] !== "ativo")
      return res.status(403).json({ erro: "A liderança pode apenas ativar ou desativar outro administrador. Cada administrador edita o próprio perfil." });
  }
  if (u.papel === "admin" && req.usuario.admin_lider !== true) return res.status(403).json({ erro: "Somente o Administrador Líder pode editar outro administrador." });
  const nome = req.body.nome === undefined ? u.nome : clean(req.body.nome, 100);
  const email = req.body.email === undefined ? u.email : clean(req.body.email, 254).toLowerCase();
  const turma = req.body.turma === undefined ? u.turma : clean(req.body.turma, 60);
  const telefone = req.body.telefone === undefined ? u.telefone : clean(req.body.telefone, 25);
  const matricula = req.body.matricula === undefined ? (u.matricula || "") : clean(req.body.matricula, 60);
  const cpf = req.body.cpf === undefined ? (u.cpf || "") : clean(req.body.cpf, 14);
  const dataNascimento = req.body.data_nascimento === undefined ? (u.data_nascimento || "") : clean(req.body.data_nascimento, 10);
  const genero = req.body.genero === undefined ? (u.genero || "") : req.body.genero;
  const observacao = req.body.observacao === undefined ? (u.observacao || "") : clean(req.body.observacao, 1000);
  const papel = req.body.papel === undefined ? u.papel : req.body.papel;
  const ativo = req.body.ativo === undefined ? u.ativo : (req.body.ativo === false || req.body.ativo === 0 ? 0 : 1);
  if (nome.length < 2 || !validEmail(email) || !allowed(papel, ["aluno", "admin"])) return bad(res, "Dados de usuário inválidos.");
  if (papel === "admin" && u.papel !== "admin" && req.usuario.admin_lider !== true) return res.status(403).json({ erro: "Somente o Administrador Líder pode promover usuários a administrador." });
  if (u.papel === "admin" && papel === "aluno" && req.usuario.admin_lider !== true) return res.status(403).json({ erro: "Somente o Administrador Líder pode rebaixar administradores." });
  if (cpf && !/^\d{3}\.\d{3}\.\d{3}-\d{2}$/.test(cpf) && !/^\d{11}$/.test(cpf)) return bad(res, "CPF inválido.");
  if (dataNascimento && (!/^\d{4}-\d{2}-\d{2}$/.test(dataNascimento) || !Number.isFinite(Date.parse(dataNascimento + "T12:00:00")))) return bad(res, "Data de nascimento inválida.");
  if (!allowed(genero, ["", "masculino", "feminino", "nao_informar", "outro"])) return bad(res, "Gênero inválido.");
  if (db.prepare("SELECT id FROM usuarios WHERE email=? AND id<>?").get(email, id)) return res.status(409).json({ erro: "E-mail já cadastrado." });
  if (u.id === req.usuario.id && (papel !== "admin" || !ativo)) return bad(res, "Você não pode desativar ou rebaixar sua própria conta administrativa.");
  let sql = "UPDATE usuarios SET nome=?,email=?,turma=?,matricula=?,telefone=?,cpf=?,data_nascimento=?,genero=?,observacao=?,papel=?,ativo=? WHERE id=?";
  const args = [nome,email,turma,matricula,telefone,cpf || null,dataNascimento || null,genero || null,observacao || null,papel,ativo,id];
  if (req.body.senha) {
    if (typeof req.body.senha !== "string" || req.body.senha.length < 5 || req.body.senha.length > 128) return bad(res, "A senha deve ter de 5 a 128 caracteres.");
    const hash = await bcrypt.hash(req.body.senha, 12);
    sql = "UPDATE usuarios SET nome=?,email=?,turma=?,matricula=?,telefone=?,cpf=?,data_nascimento=?,genero=?,observacao=?,papel=?,ativo=?,senha_hash=? WHERE id=?";
    args.splice(11, 0, hash);
  }
  db.prepare(sql).run(...args);
  const atualizado = get("usuarios", id);
  res.json({ ...publicUser(atualizado), ativo: atualizado.ativo });
}));
// Gestão exclusiva da liderança administrativa.
// O primeiro administrador ativo pode assumir a liderança somente enquanto não existir líder.
r.post("/admin/assumir-lideranca", autenticar, admin, (req, res) => {
  const assumiu = db.transaction(() => {
    const existe = db.prepare("SELECT id FROM usuarios WHERE admin_lider=1 LIMIT 1").get();
    if (existe) return false;
    const resultado = db.prepare("UPDATE usuarios SET admin_lider=1 WHERE id=? AND papel='admin' AND ativo=1").run(req.usuario.id);
    return resultado.changes === 1;
  })();
  if (!assumiu) return res.status(409).json({ erro: "A liderança já foi definida ou sua conta não pode assumir esse cargo." });
  res.json(publicUser(get("usuarios", req.usuario.id)));
});

// Sub-líderes compartilham as permissões administrativas elevadas.
r.post("/admin/promover-lider", autenticar, admin, lider, (req, res) => {
  const alvo = get("usuarios", positiveId(req.body.usuario_id));
  if (!alvo || alvo.papel !== "admin" || alvo.ativo !== 1) return bad(res, "Selecione um administrador ativo.");
  if (ehLiderPrincipal(alvo)) return res.status(409).json({ erro: "Esta conta é o Líder Principal." });
  if (alvo.admin_lider === 1) return res.status(409).json({ erro: "Este administrador já é Sub-líder." });
  const atualizado = db.prepare("UPDATE usuarios SET admin_lider=1 WHERE id=? AND papel='admin' AND ativo=1 AND admin_lider=0").run(alvo.id);
  if (atualizado.changes !== 1) return res.status(409).json({ erro: "Não foi possível promover este administrador." });
  res.json({ ok: true, mensagem: "Administrador promovido a Sub-líder." });
});
r.post("/admin/remover-sublider", autenticar, admin, lider, (req, res) => {
  const alvo = get("usuarios", positiveId(req.body.usuario_id));
  if (!alvo || alvo.papel !== "admin") return res.status(404).json({ erro: "Administrador não encontrado." });
  if (ehLiderPrincipal(alvo)) return res.status(403).json({ erro: "A liderança principal não pode ser removida." });
  if (alvo.admin_lider !== 1) return res.status(409).json({ erro: "Este administrador não é Sub-líder." });
  db.prepare("UPDATE usuarios SET admin_lider=0 WHERE id=? AND papel='admin'").run(alvo.id);
  res.json({ ok: true, mensagem: "Sub-liderança removida. A conta continua como administradora." });
});

// Exclusão lógica de alunos e remoção de acesso administrativo: preserva o histórico relacionado.
r.delete("/usuarios/:id", autenticar, admin, lider, (req, res) => {
  const id = positiveId(req.params.id);
  const usuario = get("usuarios", id);
  if (!usuario || usuario.ativo === 0) return res.sendStatus(404);
  if (ehLiderPrincipal(usuario) || usuario.id === req.usuario.id)
    return res.status(403).json({ erro: "A conta do Líder Principal e a própria conta não podem ser removidas por esta ação." });

  if (usuario.papel === "aluno") {
    db.transaction(() => {
      db.prepare("UPDATE recuperacoes SET usado=1 WHERE usuario_id=?").run(id);
      db.prepare("UPDATE usuarios SET ativo=0,token_versao=token_versao+1,email=?,nome=?,telefone=NULL,foto_url=NULL,cpf=NULL,data_nascimento=NULL,genero=NULL,observacao=NULL,matricula=NULL,turma=NULL WHERE id=?")
        .run(`removida+${id}+${Date.now()}@conta.invalid`, `Conta removida #${id}`, id);
    })();
    if (usuario.foto_url && /^[a-f0-9-]+\.(jpg|jpeg|png)$/i.test(usuario.foto_url)) {
      const foto = path.join(uploadDir, usuario.foto_url);
      if (fs.existsSync(foto)) fs.unlinkSync(foto);
    }
    notificarAdmins("Aluno removido", `A conta do aluno #${id} foi desativada pela Administração Líder. Pedidos, pagamentos e registros relacionados foram preservados.`);
    return res.json({ ok: true, mensagem: "Aluno removido. O acesso foi bloqueado e o histórico foi preservado." });
  }

  if (usuario.papel !== "admin")
    return bad(res, "Tipo de usuário inválido.");
  db.prepare("UPDATE usuarios SET ativo=0,token_versao=token_versao+1 WHERE id=?").run(id);
  res.json({ ok: true, mensagem: "Acesso administrativo removido. O histórico foi preservado." });
});

// Endpoints específicos do painel de gerência (mantêm compatibilidade com a interface original).
r.get("/admin/produtos", autenticar, admin, (_req, res) => {
  res.json(db.prepare("SELECT * FROM produtos WHERE excluido=0 ORDER BY id DESC").all());
});
r.get("/admin/pedidos", autenticar, admin, (req, res) => {
  const status = clean(req.query.status, 20);
  if (status && !allowed(status, ["pendente", "aprovado", "rejeitado", "entregue", "cancelado"])) return bad(res, "Filtro de status inválido.");
  const rows = db.prepare(`
    SELECT p.id, p.usuario_id, p.status, p.observacao, p.criado_em,
      CASE WHEN u.email LIKE '%@conta.invalid' THEN 'Conta Excluída' ELSE u.nome END AS cliente,\n      CASE WHEN u.email LIKE '%@conta.invalid' THEN NULL ELSE u.email END AS cliente_email,
      COALESCE(SUM(i.quantidade * i.preco_unitario_centavos),0) AS total_centavos,
      pg.id AS pagamento_id, pg.status AS pagamento_status, pg.metodo AS pagamento_metodo,
      pg.tipo_cartao, pg.parcelas, pg.valor_entregue_centavos, pg.troco_centavos
    FROM pedidos p JOIN usuarios u ON u.id=p.usuario_id
    LEFT JOIN itens_pedido i ON i.pedido_id=p.id
    LEFT JOIN pagamentos pg ON pg.pedido_id=p.id
    ${status ? "WHERE p.status=?" : ""}
    GROUP BY p.id ORDER BY p.id DESC
  `);
  res.json(status ? rows.all(status) : rows.all());
});

// Consulta administrativa dos tokens de retirada e respectivos pedidos.
r.get("/admin/tokens", autenticar, admin, (_req, res) => {
  const rows = db.prepare(`
    SELECT t.id, t.pedido_id, t.token, t.expira_em, t.usado, t.usado_em, t.criado_em,
      p.status AS pedido_status, p.criado_em AS pedido_criado_em,
      CASE WHEN u.email LIKE '%@conta.invalid' THEN 'Conta Excluída' ELSE u.nome END AS cliente,\n      CASE WHEN u.email LIKE '%@conta.invalid' THEN NULL ELSE u.email END AS cliente_email,
      pg.status AS pagamento_status
    FROM tokens_retirada t
    JOIN pedidos p ON p.id=t.pedido_id
    JOIN usuarios u ON u.id=p.usuario_id
    LEFT JOIN pagamentos pg ON pg.pedido_id=p.id
    ORDER BY t.id DESC
  `).all();
  res.json(rows);
});

// Produtos

// Controle financeiro e estoque integrado: disponível para todos os administradores.
r.get("/admin/financeiro/resumo", autenticar, admin, (req, res) => {
  const mes = /^\d{4}-\d{2}$/.test(String(req.query.mes || "")) ? String(req.query.mes) : new Date().toISOString().slice(0,7);
  const [ano, numeroMes] = mes.split("-").map(Number);
  const base = new Date(Date.UTC(ano, numeroMes-1, 1));
  const meses = [];
  for (let i=11;i>=0;i--) meses.push(new Date(Date.UTC(base.getUTCFullYear(),base.getUTCMonth()-i,1)).toISOString().slice(0,7));
  const inicio=meses[0];
  const receitas=db.prepare("SELECT substr(criado_em,1,7) mes,SUM(valor_centavos) total FROM pagamentos WHERE status='confirmado' AND substr(criado_em,1,7)>=? AND substr(criado_em,1,7)<=? GROUP BY substr(criado_em,1,7)").all(inicio,mes);
  const despesas=db.prepare("SELECT substr(data_despesa,1,7) mes,SUM(valor_centavos) total FROM despesas_financeiras WHERE data_despesa>=? AND data_despesa<=? GROUP BY substr(data_despesa,1,7)").all(inicio+"-01",mes+"-31");
  const rmap=new Map(receitas.map(x=>[x.mes,Number(x.total||0)])), dmap=new Map(despesas.map(x=>[x.mes,Number(x.total||0)]));
  const grafico=meses.map(m=>({mes:m,receita:rmap.get(m)||0,despesas:dmap.get(m)||0,resultado:(rmap.get(m)||0)-(dmap.get(m)||0)}));
  const receitaMes=Number(db.prepare("SELECT COALESCE(SUM(valor_centavos),0) total FROM pagamentos WHERE status='confirmado' AND substr(criado_em,1,7)=?").get(mes).total);
  const despesaMes=Number(db.prepare("SELECT COALESCE(SUM(valor_centavos),0) total FROM despesas_financeiras WHERE substr(data_despesa,1,7)=?").get(mes).total);
  const maisVendidos=db.prepare(`
    SELECT pr.id,pr.nome,pr.categoria,SUM(i.quantidade) quantidade,
      SUM(i.quantidade*i.preco_unitario_centavos) faturamento_centavos
    FROM itens_pedido i JOIN pedidos p ON p.id=i.pedido_id
    JOIN pagamentos pg ON pg.pedido_id=p.id AND pg.status='confirmado'
    JOIN produtos pr ON pr.id=i.produto_id
    GROUP BY pr.id,pr.nome,pr.categoria
    ORDER BY quantidade DESC,faturamento_centavos DESC LIMIT 8
  `).all();
  const ultimasDespesas=db.prepare(`SELECT d.*,pr.nome produto_nome,u.nome responsavel
    FROM despesas_financeiras d LEFT JOIN produtos pr ON pr.id=d.produto_id
    LEFT JOIN usuarios u ON u.id=d.usuario_id ORDER BY d.data_despesa DESC,d.id DESC LIMIT 30`).all();
  const estoque=db.prepare("SELECT COUNT(*) produtos,COALESCE(SUM(estoque),0) unidades,SUM(CASE WHEN estoque<=3 THEN 1 ELSE 0 END) baixo FROM produtos WHERE ativo=1 AND excluido=0").get();
  const receitasAcumuladas=Number(db.prepare("SELECT COALESCE(SUM(valor_centavos),0) total FROM pagamentos WHERE status='confirmado'").get().total);
  const saldoInicialCentavos=Number(db.prepare("SELECT COALESCE(SUM(valor_centavos),0) total FROM ajustes_saldo_financeiro").get().total);
  const despesasAcumuladas=Number(db.prepare("SELECT COALESCE(SUM(valor_centavos),0) total FROM despesas_financeiras").get().total);
  const saldoDisponivelCentavos=saldoInicialCentavos+receitasAcumuladas-despesasAcumuladas;
  res.json({mes,receita_centavos:receitaMes,despesas_centavos:despesaMes,resultado_centavos:receitaMes-despesaMes,saldo_inicial_centavos:saldoInicialCentavos,saldo_disponivel_centavos:saldoDisponivelCentavos,grafico,mais_vendidos:maisVendidos,despesas:ultimasDespesas,estoque});
});
r.post("/admin/financeiro/despesas", autenticar, admin, (req,res)=>{
  const categoria=clean(req.body.categoria,40),descricao=clean(req.body.descricao,180),valor=Number(req.body.valor_centavos),data=clean(req.body.data_despesa,10);
  if(!categoria||!descricao||!Number.isSafeInteger(valor)||valor<=0||!/^\d{4}-\d{2}-\d{2}$/.test(data)||!Number.isFinite(Date.parse(data+"T12:00:00"))) return bad(res,"Informe categoria, descrição, valor e data válidos.");
  const info=db.prepare("INSERT INTO despesas_financeiras(categoria,descricao,valor_centavos,data_despesa,usuario_id) VALUES(?,?,?,?,?)").run(categoria,descricao,valor,data,req.usuario.id);
  res.status(201).json(db.prepare("SELECT * FROM despesas_financeiras WHERE id=?").get(info.lastInsertRowid));
});
r.post("/admin/estoque/compras-jogos", autenticar, admin, (req,res)=>{
  const nome=clean(req.body.nome,100),descricao=clean(req.body.descricao,300);
  const quantidade=Number(req.body.quantidade),custo=Number(req.body.custo_unitario_centavos);
  const data=clean(req.body.data_compra,10),observacao=clean(req.body.observacao,180);
  if(!nome||!Number.isInteger(quantidade)||quantidade<1||quantidade>500||
     !Number.isSafeInteger(custo)||custo<1||custo>100000000||
     !/^\d{4}-\d{2}-\d{2}$/.test(data)||!Number.isFinite(Date.parse(data+"T12:00:00")))
    return bad(res,"Informe jogo, quantidade, custo unitário e data válidos.");
  const total=quantidade*custo;
  if(!Number.isSafeInteger(total)||total<=0)return bad(res,"Valor total da compra inválido.");
  let jogoId;
  try{
    db.transaction(()=>{
      const receitas=Number(db.prepare("SELECT COALESCE(SUM(valor_centavos),0) total FROM pagamentos WHERE status='confirmado'").get().total);
      const saldoInicial=Number(db.prepare("SELECT COALESCE(SUM(valor_centavos),0) total FROM ajustes_saldo_financeiro").get().total);
      const despesas=Number(db.prepare("SELECT COALESCE(SUM(valor_centavos),0) total FROM despesas_financeiras").get().total);
      const saldo=saldoInicial+receitas-despesas;
      if(total>saldo)throw new Error("Saldo insuficiente. Disponível: R$ "+(Math.max(0,saldo)/100).toFixed(2).replace(".",",")+". Total da compra: R$ "+(total/100).toFixed(2).replace(".",",")+".");
      let jogo=db.prepare("SELECT * FROM estoque_jogos WHERE nome=?").get(nome);
      if(jogo){
        db.prepare("UPDATE estoque_jogos SET descricao=?,quantidade_total=quantidade_total+?,quantidade_disponivel=quantidade_disponivel+?,valor_reposicao_centavos=?,ativo=1 WHERE id=?")
          .run(descricao||jogo.descricao,quantidade,quantidade,custo,jogo.id);
        jogoId=jogo.id;
      }else{
        const info=db.prepare("INSERT INTO estoque_jogos(nome,descricao,quantidade_total,quantidade_disponivel,valor_reposicao_centavos) VALUES(?,?,?,?,?)")
          .run(nome,descricao,quantidade,quantidade,custo);
        jogoId=Number(info.lastInsertRowid);
      }
      db.prepare("INSERT INTO despesas_financeiras(categoria,descricao,valor_centavos,data_despesa,origem,quantidade,usuario_id) VALUES('Jogos',?,?,?,'compra_estoque',?,?)")
        .run("Compra de jogos: "+nome+(observacao?" · "+observacao:""),total,data,quantidade,req.usuario.id);
    })();
  }catch(e){return res.status(400).json({erro:e.message||"Não foi possível registrar a compra."});}
  res.status(201).json({ok:true,jogo:get("estoque_jogos",jogoId),quantidade,valor_total_centavos:total});
});
r.post("/admin/estoque/compras", autenticar, admin, (req,res)=>{
  const produtoId=positiveId(req.body.produto_id),quantidade=Number(req.body.quantidade),custo=Number(req.body.custo_unitario_centavos),data=clean(req.body.data_compra,10),observacao=clean(req.body.observacao,180),produto=get("produtos",produtoId);
  if(!produto||produto.excluido===1) return res.status(404).json({erro:"Produto não encontrado."});
  if(!Number.isSafeInteger(quantidade)||quantidade<1||quantidade>100000||!Number.isSafeInteger(custo)||custo<1||custo>100000000||!/^\d{4}-\d{2}-\d{2}$/.test(data)||!Number.isFinite(Date.parse(data+"T12:00:00"))) return bad(res,"Informe quantidade, custo unitário e data válidos.");
  const total=quantidade*custo;if(!Number.isSafeInteger(total)||total<=0)return bad(res,"Valor total da compra inválido.");
  db.transaction(()=>{
    db.prepare("UPDATE produtos SET estoque=estoque+? WHERE id=?").run(quantidade,produtoId);
    db.prepare("INSERT INTO movimentacoes_estoque(produto_id,tipo,quantidade,custo_unitario_centavos,total_centavos,observacao,usuario_id) VALUES(?,'entrada_compra',?,?,?,?,?)").run(produtoId,quantidade,custo,total,observacao,req.usuario.id);
    db.prepare("INSERT INTO despesas_financeiras(categoria,descricao,valor_centavos,data_despesa,origem,produto_id,quantidade,usuario_id) VALUES('Estoque',?,?,?,'compra_estoque',?,?,?)").run("Reposição: "+produto.nome,total,data,produtoId,quantidade,req.usuario.id);
  })();
  res.status(201).json({ok:true,produto:get("produtos",produtoId),quantidade,valor_total_centavos:total});
});

r.get("/produtos", (req, res) => {
  const categoria = clean(req.query.categoria, 50);
  res.json(
    categoria
      ? db
          .prepare(
            "SELECT * FROM produtos WHERE ativo=1 AND excluido=0 AND categoria=? ORDER BY id DESC",
          )
          .all(categoria)
      : db
          .prepare("SELECT * FROM produtos WHERE ativo=1 AND excluido=0 ORDER BY id DESC")
          .all(),
  );
});
r.post("/produtos", autenticar, admin, (req, res) => {
  const nome = clean(req.body.nome, 120),
    categoria = clean(req.body.categoria, 50),
    descricao = clean(req.body.descricao, 2000),
    preco = req.body.preco_centavos ?? 0,
    estoque = req.body.estoque ?? 0,
    imagem = clean(req.body.imagem, 300);
  if (
    !nome ||
    !categoria ||
    !Number.isSafeInteger(preco) ||
    preco < 0 ||
    !Number.isSafeInteger(estoque) ||
    estoque < 0
  )
    return bad(res);
  const info = db
    .prepare(
      "INSERT INTO produtos(nome,descricao,categoria,preco_centavos,estoque,imagem) VALUES(?,?,?,?,?,?)",
    )
    .run(nome, descricao, categoria, preco, estoque, imagem);
  res.status(201).json(get("produtos", info.lastInsertRowid));
});
r.patch("/produtos/:id", autenticar, admin, (req, res) => {
  const p = get("produtos", positiveId(req.params.id));
  if (!p) return res.sendStatus(404);
  const o = { ...p, ...req.body };
  o.nome = clean(o.nome, 120);
  o.categoria = clean(o.categoria, 50);
  o.descricao = clean(o.descricao, 2000);
  o.imagem = clean(o.imagem, 300);
  if (
    !o.nome ||
    !o.categoria ||
    !Number.isSafeInteger(o.preco_centavos) ||
    o.preco_centavos < 0 ||
    !Number.isSafeInteger(o.estoque) ||
    o.estoque < 0 ||
    ![0, 1].includes(o.ativo)
  )
    return bad(res);
  db.prepare(
    "UPDATE produtos SET nome=?,categoria=?,descricao=?,preco_centavos=?,estoque=?,imagem=?,ativo=? WHERE id=?",
  ).run(
    o.nome,
    o.categoria,
    o.descricao,
    o.preco_centavos,
    o.estoque,
    o.imagem,
    o.ativo,
    p.id,
  );
  res.json(get("produtos", p.id));
});
// Excluir é uma ação separada de ativar/desativar.
// Sem histórico, remove o registro; com pedidos antigos, oculta o produto sem quebrar o histórico.
r.delete("/produtos/:id", autenticar, admin, (req, res) => {
  const id = positiveId(req.params.id);
  const produto = get("produtos", id);
  if (!produto || produto.excluido === 1) {
    return res.status(404).json({ erro: "Produto não encontrado ou já excluído." });
  }

  const historico = db.prepare(
    "SELECT COUNT(*) AS total FROM itens_pedido WHERE produto_id=?"
  ).get(id);

  if (Number(historico.total) > 0) {
    db.prepare("UPDATE produtos SET excluido=1, ativo=0 WHERE id=?").run(id);
    return res.status(200).json({
      preservado: true,
      mensagem: "O produto foi removido da loja, mas seu registro foi preservado porque aparece em pedidos antigos."
    });
  }

  db.prepare("DELETE FROM produtos WHERE id=?").run(id);
  res.status(204).end();
});

// Pedidos: reserva atômica do estoque com idempotência por usuário.
r.post("/pedidos", autenticar, (req, res) => {
  if (req.usuario.papel === "admin")
    return res.status(403).json({ erro: "Contas administrativas não podem realizar compras." });
  const chave = req.get("Idempotency-Key");
  if (typeof chave !== "string" || !/^[A-Za-z0-9._:-]{16,100}$/.test(chave))
    return bad(res, "Chave de compra ausente ou inválida. Atualize a página e tente novamente.");
  const itens = req.body.itens;
  if (!Array.isArray(itens) || !itens.length || itens.length > 30)
    return bad(res, "Informe de 1 a 30 itens.");
  const ids = new Set();
  for (const item of itens) {
    if (
      !positiveId(item.produto_id) ||
      !Number.isSafeInteger(item.quantidade) ||
      item.quantidade < 1 ||
      item.quantidade > 100 ||
      ids.has(item.produto_id)
    )
      return bad(res, "Itens inválidos ou duplicados.");
    ids.add(item.produto_id);
  }
  try {
    const resultado = db.transaction(() => {
      const existente = db.prepare(
        "SELECT id FROM pedidos WHERE usuario_id=? AND chave_idempotencia=?"
      ).get(req.usuario.id, chave);
      if (existente) return { id: existente.id, repetido: true };

      const info = db
        .prepare("INSERT INTO pedidos(usuario_id,observacao,chave_idempotencia) VALUES(?,?,?)")
        .run(req.usuario.id, clean(req.body.observacao, 1000), chave);
      for (const item of itens) {
        const p = get("produtos", item.produto_id);
        if (!p || !p.ativo || p.estoque < item.quantidade)
          throw new Error(
            "Produto indisponível ou estoque insuficiente: " + item.produto_id,
          );
        db.prepare("UPDATE produtos SET estoque=estoque-? WHERE id=?").run(
          item.quantidade,
          p.id,
        );
        db.prepare(
          "INSERT INTO itens_pedido(pedido_id,produto_id,quantidade,preco_unitario_centavos) VALUES(?,?,?,?)",
        ).run(info.lastInsertRowid, p.id, item.quantidade, p.preco_centavos);
      }
      return { id: info.lastInsertRowid, repetido: false };
    })();
    if (!resultado.repetido) {
      const pedido = get("pedidos", resultado.id);
      notificarAdmins("Novo pedido recebido", `O aluno #${pedido.usuario_id} realizou o pedido #${resultado.id}. Acesse o painel para conferir os itens e o pagamento.`);
    }
    res.status(resultado.repetido ? 200 : 201).json(detalharPedido(resultado.id));
  } catch (e) {
    return bad(res, e.message);
  }
});
function detalharPedido(id) {
  const p = get("pedidos", id);
  if (!p) return null;
  return {
    ...p,
    itens: db
      .prepare(
        "SELECT i.*,p.nome FROM itens_pedido i JOIN produtos p ON p.id=i.produto_id WHERE i.pedido_id=?",
      )
      .all(id),
  };
}
r.get("/pedidos", autenticar, (req, res) => {
  const rows =
    req.usuario.papel === "admin"
      ? db.prepare("SELECT id FROM pedidos ORDER BY id DESC").all()
      : db
          .prepare("SELECT id FROM pedidos WHERE usuario_id=? ORDER BY id DESC")
          .all(req.usuario.id);
  res.json(rows.map((x) => detalharPedido(x.id)));
});
r.get("/pedidos/:id", autenticar, (req, res) => {
  const p = detalharPedido(positiveId(req.params.id));
  if (!p) return res.sendStatus(404);
  if (p.usuario_id !== req.usuario.id && req.usuario.papel !== "admin")
    return res.sendStatus(403);
  res.json(p);
});

// Código de retirada: disponível apenas após confirmação do pagamento.
r.get("/pedidos/:id/token", autenticar, (req, res) => {
  const pedido = get("pedidos", positiveId(req.params.id));
  if (!pedido) return res.status(404).json({ erro: "Pedido não encontrado." });
  if (pedido.usuario_id !== req.usuario.id && req.usuario.papel !== "admin")
    return res.sendStatus(403);

  const pagamento = db
    .prepare("SELECT status FROM pagamentos WHERE pedido_id=?")
    .get(pedido.id);
  if (!pagamento || pagamento.status !== "confirmado")
    return res.status(409).json({ erro: "O pagamento ainda não foi confirmado." });

  const registro = db
    .prepare("SELECT token, expira_em, usado FROM tokens_retirada WHERE pedido_id=?")
    .get(pedido.id);
  if (!registro)
    return res.status(404).json({ erro: "Código de retirada ainda não foi gerado." });
  if (registro.usado) return res.status(409).json({ erro: "Este código já foi utilizado." });
  if (registro.expira_em && registro.expira_em < Date.now())
    return res.status(410).json({ erro: "Código de retirada expirado." });

  res.json({ token: registro.token, expiraEm: registro.expira_em, status: "ativo" });
});
// A rota administrativa principal acima já inclui os detalhes completos do pagamento.

// Pagamentos
r.post("/pedidos/:id/pagamento", autenticar, (req, res) => {
  const pedidoId = positiveId(req.params.id);
  const metodo = req.body.metodo;

  if (!allowed(metodo, ["pix", "cartao", "dinheiro"]))
    return bad(res, "Forma de pagamento inválida.");

  const pedido = get("pedidos", pedidoId);

  if (!pedido) return res.status(404).json({ erro: "Pedido não encontrado." });

  if (pedido.usuario_id !== req.usuario.id && req.usuario.papel !== "admin")
    return res.sendStatus(403);

  if (pedido.status !== "pendente")
    return bad(res, "Este pedido não pode receber pagamento.");

  const existente = db
    .prepare("SELECT * FROM pagamentos WHERE pedido_id=?")
    .get(pedidoId);

  if (existente) return res.json(existente);

  const total = db.prepare(
    "SELECT COALESCE(SUM(quantidade * preco_unitario_centavos),0) AS total FROM itens_pedido WHERE pedido_id=?"
  ).get(pedidoId).total;

  let tipoCartao = null;
  let parcelas = 1;
  let valorEntregue = null;
  let troco = null;
  if (metodo === "dinheiro") {
    valorEntregue = Number(req.body.valor_entregue_centavos);
    if (!Number.isSafeInteger(valorEntregue) || valorEntregue < total)
      return bad(res, "Informe um valor entregue igual ou superior ao total.");
    troco = valorEntregue - total;
  }
  if (metodo === "cartao") {
    tipoCartao = req.body.tipo_cartao;
    if (!allowed(tipoCartao, ["debito", "credito"]))
      return bad(res, "Selecione débito ou crédito.");
    const maxParcelas = tipoCartao === "credito"
      ? (total > 100000 ? 8 : total > 50000 ? 5 : total > 10000 ? 4 : total > 7500 ? 3 : 1)
      : 1;
    parcelas = Number(req.body.parcelas || 1);
    if (!Number.isSafeInteger(parcelas) || parcelas < 1 || parcelas > maxParcelas)
      return bad(res, "Quantidade de parcelas inválida para o valor do pedido.");
  }

  const codigo = metodo === "pix" ? crypto.randomBytes(16).toString("hex") : null;
  const info = db.prepare(`
    INSERT INTO pagamentos(pedido_id,metodo,valor_centavos,codigo,tipo_cartao,parcelas,valor_entregue_centavos,troco_centavos)
    VALUES(?,?,?,?,?,?,?,?)
  `).run(pedidoId, metodo, total, codigo, tipoCartao, parcelas, valorEntregue, troco);

  notificarAdmins("Novo pagamento de aluno", `Foi iniciado um pagamento para o pedido #${pedido.id} (aluno #${pedido.usuario_id}).`);
  res.status(201).json(get("pagamentos", info.lastInsertRowid));
});

r.post("/pedidos/:id/cancelar", autenticar, (req, res) => {
  const pedido = get("pedidos", positiveId(req.params.id));

  if (!pedido) return res.status(404).json({ erro: "Pedido não encontrado." });

  if (pedido.usuario_id !== req.usuario.id && req.usuario.papel !== "admin")
    return res.sendStatus(403);

  if (pedido.status !== "pendente")
    return bad(res, "Este pedido não pode ser cancelado.");

  db.transaction(() => {
    for (const item of db
      .prepare("SELECT * FROM itens_pedido WHERE pedido_id=?")
      .all(pedido.id)) {
      db.prepare("UPDATE produtos SET estoque=estoque+? WHERE id=?").run(
        item.quantidade,
        item.produto_id,
      );
    }

    db.prepare("UPDATE pedidos SET status='cancelado' WHERE id=?").run(
      pedido.id,
    );

    db.prepare(
      "UPDATE pagamentos SET status='cancelado' WHERE pedido_id=?",
    ).run(pedido.id);
  })();

  res.json(detalharPedido(pedido.id));
});

r.post("/pagamentos/:id/confirmar-simulado", autenticar, (req, res) => {
  // Esta rota é apenas para testes locais; não confirma pagamentos reais.
  if (process.env.PAGAMENTO_SIMULADO !== "true") {
    return res.status(404).json({
      erro: "O pagamento simulado está desativado.",
    });
  }

  const pagamento = get("pagamentos", positiveId(req.params.id));
  if (!pagamento)
    return res.status(404).json({ erro: "Pagamento não encontrado." });

  const pedido = get("pedidos", pagamento.pedido_id);
  if (!pedido)
    return res.status(404).json({ erro: "Pedido não encontrado." });

  if (pedido.usuario_id !== req.usuario.id && req.usuario.papel !== "admin")
    return res.sendStatus(403);

  if (pagamento.metodo !== "pix")
    return bad(res, "A simulação está disponível somente para pagamentos PIX.");
  if (pagamento.status !== "pendente")
    return bad(res, "Este pagamento já foi processado.");

  // Confirma o PIX simulado e cria um único código de retirada por pedido.
  db.transaction(() => {
    db.prepare("UPDATE pagamentos SET status='confirmado' WHERE id=?").run(
      pagamento.id,
    );
    const existente = db.prepare("SELECT id FROM tokens_retirada WHERE pedido_id=?").get(pedido.id);
    if (!existente) {
      let token;
      // Token numérico de 6 dígitos, no formato do projeto Demo.
      do {
        token = String(crypto.randomInt(100000, 1000000));
      } while (db.prepare("SELECT id FROM tokens_retirada WHERE token=?").get(token));
      db.prepare(
        "INSERT INTO tokens_retirada(pedido_id, token, expira_em) VALUES(?, ?, ?)",
      ).run(pedido.id, token, Date.now() + 15 * 60 * 1000);
    }
    // PIX confirmado: aprovação automática, sem exigir ação manual no painel.
    if (pagamento.metodo === "pix") {
      db.prepare("UPDATE pedidos SET status='aprovado' WHERE id=? AND status='pendente'").run(pedido.id);
    }
  })();
  const pixAprovado = pagamento.metodo === "pix";
  db.prepare("INSERT INTO notificacoes(usuario_id,titulo,mensagem) VALUES(?,?,?)")
    .run(pedido.usuario_id, pixAprovado ? "Pagamento e pedido confirmados" : "Pagamento confirmado",
      pixAprovado
        ? `O PIX do pedido #${pedido.id} foi confirmado e o pedido foi aprovado automaticamente. Seu token de retirada está disponível por 15 minutos.`
        : `O pagamento do pedido #${pedido.id} foi confirmado. Seu token de retirada está disponível por 15 minutos.`);
  notificarAdmins(pixAprovado ? "Pedido PIX aprovado automaticamente" : "Pagamento de aluno confirmado",
    `Pagamento #${pagamento.id} do pedido #${pedido.id} (aluno #${pedido.usuario_id}) confirmado.`);

  res.json(get("pagamentos", pagamento.id));
});
// Confirmação administrativa baseada no ID do PEDIDO (não no ID do pagamento).
r.post("/admin/pedidos/:id/confirmar", autenticar, admin, (req, res) => {
  const pedidoId = positiveId(req.params.id);
  const pedido = get("pedidos", pedidoId);
  if (!pedido) return res.status(404).json({ erro: "Pedido não encontrado." });
  if (pedido.status !== "pendente") return bad(res, "Este pedido não está pendente.");

  const pagamento = db.prepare("SELECT * FROM pagamentos WHERE pedido_id=?").get(pedidoId);
  if (!pagamento) return res.status(404).json({ erro: "Este pedido ainda não possui pagamento registrado." });
  if (!["dinheiro", "cartao"].includes(pagamento.metodo))
    return bad(res, "Somente pagamentos presenciais precisam de confirmação.");
  if (pagamento.status !== "pendente") return bad(res, "Este pagamento já foi processado.");

  db.transaction(() => {
    const confirmado = db.prepare(
      "UPDATE pagamentos SET status='confirmado' WHERE pedido_id=? AND status='pendente'"
    ).run(pedidoId);
    if (confirmado.changes !== 1) throw new Error("O pagamento já foi processado ou não está mais pendente.");

    const aprovado = db.prepare(
      "UPDATE pedidos SET status='aprovado' WHERE id=? AND status='pendente'"
    ).run(pedidoId);
    if (aprovado.changes !== 1) throw new Error("O pedido já foi processado.");

    const tokenExistente = db.prepare("SELECT id FROM tokens_retirada WHERE pedido_id=?").get(pedidoId);
    if (!tokenExistente) {
      let codigo;
      do {
        codigo = String(crypto.randomInt(100000, 1000000));
      } while (db.prepare("SELECT id FROM tokens_retirada WHERE token=?").get(codigo));
      db.prepare("INSERT INTO tokens_retirada(pedido_id,token,expira_em) VALUES(?,?,?)")
        .run(pedidoId, codigo, Date.now() + 15 * 60 * 1000);
    }
  })();

  db.prepare("INSERT INTO notificacoes(usuario_id,titulo,mensagem) VALUES(?,?,?)")
    .run(pedido.usuario_id, "Pagamento confirmado", `O pagamento do pedido #${pedidoId} foi confirmado. Seu token de retirada está disponível por 15 minutos.`);
  res.json({ ok: true, pedido: get("pedidos", pedidoId), pagamento: get("pagamentos", pagamento.id) });
});


r.patch("/pedidos/:id/status", autenticar, admin, (req, res) => {
  const p = get("pedidos", positiveId(req.params.id)),
    status = req.body.status;
  if (!p) return res.sendStatus(404);
  if (!allowed(status, ["aprovado", "rejeitado", "entregue", "cancelado"]))
    return bad(res);
  if (["rejeitado", "cancelado", "entregue"].includes(p.status))
    return bad(res, "Pedido já finalizado.");
  if (status === "entregue" && p.status !== "aprovado")
    return bad(res, "Aprove o pedido antes da entrega.");
  if (status === "aprovado") {
    const pg = db
      .prepare("SELECT status FROM pagamentos WHERE pedido_id=?")
      .get(p.id);
    if (!pg || pg.status !== "confirmado")
      return bad(res, "Pagamento não confirmado.");
  }
  db.transaction(() => {
    if (["rejeitado", "cancelado"].includes(status))
      for (const i of db
        .prepare("SELECT * FROM itens_pedido WHERE pedido_id=?")
        .all(p.id))
        db.prepare("UPDATE produtos SET estoque=estoque+? WHERE id=?").run(
          i.quantidade,
          i.produto_id,
        );
    db.prepare("UPDATE pedidos SET status=? WHERE id=?").run(status, p.id);
    if (status === "rejeitado" || status === "cancelado") {
      db.prepare("UPDATE pagamentos SET status='cancelado' WHERE pedido_id=? AND status='pendente'").run(p.id);
    }
  })();
  db.prepare("INSERT INTO notificacoes(usuario_id,titulo,mensagem) VALUES(?,?,?)")
    .run(p.usuario_id, "Atualização do pedido", `Seu pedido #${p.id} foi atualizado para: ${status}.`);
  res.json(detalharPedido(p.id));
});
// Renovação manual de token expirado, mantendo a regra de um token ativo por pedido.
r.post("/pedidos/:id/token/renovar", autenticar, (req, res) => {
  const pedido = get("pedidos", positiveId(req.params.id));
  if (!pedido) return res.status(404).json({ erro: "Pedido não encontrado." });
  if (pedido.usuario_id !== req.usuario.id && req.usuario.papel !== "admin") return res.sendStatus(403);
  const pagamento = db.prepare("SELECT status FROM pagamentos WHERE pedido_id=?").get(pedido.id);
  if (!pagamento || pagamento.status !== "confirmado") return res.status(409).json({ erro: "O pagamento ainda não foi confirmado." });
  const registro = db.prepare("SELECT * FROM tokens_retirada WHERE pedido_id=?").get(pedido.id);
  if (!registro) return res.status(404).json({ erro: "Token não encontrado." });
  if (registro.usado || pedido.status === "entregue") return res.status(409).json({ erro: "Este pedido já foi retirado." });
  if (["cancelado", "rejeitado"].includes(pedido.status)) return res.status(409).json({ erro: "Pedido cancelado ou rejeitado." });
  let novoToken;
  do { novoToken = String(crypto.randomInt(100000, 1000000)); }
  while (db.prepare("SELECT id FROM tokens_retirada WHERE token=? AND id<>?").get(novoToken, registro.id));
  db.prepare("UPDATE tokens_retirada SET token=?, expira_em=?, criado_em=CURRENT_TIMESTAMP WHERE id=?")
    .run(novoToken, Date.now() + 15 * 60 * 1000, registro.id);
  db.prepare("INSERT INTO notificacoes(usuario_id,titulo,mensagem) VALUES(?,?,?)")
    .run(pedido.usuario_id, "Token IoT renovado", `Um novo token de retirada foi liberado para o pedido #${pedido.id}.`);
  res.json({ token: novoToken, expiraEm: Date.now() + 15 * 60 * 1000, status: "ativo" });
});

// IoT: validação e confirmação de retirada usando token do pedido pago.
const iotLimit = rateLimit({ windowMs: 60 * 1000, limit: 20, standardHeaders: "draft-7", legacyHeaders: false });
r.post(["/iot/validar", "/iot/validate"], iotLimit, (req, res) => {
  const token = clean(req.body.token, 20);
  if (!/^\d{6}$/.test(token)) return res.status(400).json({ valido: false, erro: "Informe um token numérico de 6 dígitos." });
  const registro = db.prepare(`
    SELECT t.*, p.id pedido_id, p.usuario_id, p.status pedido_status,
           pg.status pagamento_status, u.nome nome_aluno,
           GROUP_CONCAT(pr.nome || ' (x' || i.quantidade || ')', ', ') produtos
    FROM tokens_retirada t
    JOIN pedidos p ON p.id=t.pedido_id
    JOIN usuarios u ON u.id=p.usuario_id
    JOIN pagamentos pg ON pg.pedido_id=p.id
    JOIN itens_pedido i ON i.pedido_id=p.id
    JOIN produtos pr ON pr.id=i.produto_id
    WHERE t.token=? GROUP BY t.id
  `).get(token);
  if (!registro) return res.status(404).json({ valido: false, erro: "Token não encontrado." });
  if (registro.pagamento_status !== "confirmado") return res.status(409).json({ valido: false, erro: "Pagamento ainda não confirmado." });
  if (registro.usado || registro.pedido_status === "entregue") return res.status(409).json({ valido: false, erro: "Token já utilizado." });
  if (registro.pedido_status === "cancelado" || registro.pedido_status === "rejeitado") return res.status(409).json({ valido: false, erro: "Pedido cancelado ou rejeitado." });
  if (registro.expira_em && registro.expira_em < Date.now()) return res.status(410).json({ valido: false, erro: "Token expirado. Solicite ajuda à AAPM." });
  // Registra a validação sem concluir a retirada nem consumir o token.
  const validacaoAnterior = db.prepare("SELECT token_validado_em FROM pedidos WHERE id=?").get(registro.pedido_id);
  if (!validacaoAnterior?.token_validado_em) {
    db.prepare("UPDATE pedidos SET token_validado_em=CURRENT_TIMESTAMP WHERE id=?").run(registro.pedido_id);
    const pedido = get("pedidos", registro.pedido_id);
    db.prepare("INSERT INTO notificacoes(usuario_id,titulo,mensagem) VALUES(?,?,?)")
      .run(pedido.usuario_id, "Token validado", `O token do pedido #${pedido.id} foi validado pelo aplicativo. A retirada ainda não foi concluída.`);
    notificarAdmins("Token validado no aplicativo", `O token do pedido #${pedido.id} foi validado. A retirada ainda não foi concluída.`);
  }
  const atualizado = get("pedidos", registro.pedido_id);
  res.json({
    valido: true,
    pedidoId: registro.pedido_id,
    produtos: registro.produtos,
    nomeAluno: registro.nome_aluno,
    expiraEm: registro.expira_em,
    validadoEm: atualizado.token_validado_em
  });
});
r.post(["/iot/confirmar", "/iot/confirm"], iotLimit, (req, res) => {
  const token = clean(req.body.token, 20);
  const registro = db.prepare(`
    SELECT t.*, p.id pedido_id, p.status pedido_status, pg.status pagamento_status
    FROM tokens_retirada t JOIN pedidos p ON p.id=t.pedido_id
    JOIN pagamentos pg ON pg.pedido_id=p.id WHERE t.token=?
  `).get(token);
  if (!registro) return res.status(404).json({ erro: "Token não encontrado." });
  if (registro.pagamento_status !== "confirmado") return res.status(409).json({ erro: "Pagamento ainda não confirmado." });
  if (registro.usado || registro.pedido_status === "entregue") return res.status(409).json({ erro: "Token já utilizado." });
  if (["cancelado", "rejeitado"].includes(registro.pedido_status)) return res.status(409).json({ erro: "Pedido cancelado ou rejeitado." });
  if (registro.expira_em && registro.expira_em < Date.now()) return res.status(410).json({ erro: "Token expirado." });
  try {
    db.transaction(() => {
      const atualizado = db.prepare("UPDATE tokens_retirada SET usado=1, usado_em=CURRENT_TIMESTAMP WHERE id=? AND usado=0").run(registro.id);
      if (!atualizado.changes) throw new Error("Token já utilizado.");
      db.prepare("UPDATE pedidos SET status='entregue' WHERE id=?").run(registro.pedido_id);
      const pedido = get("pedidos", registro.pedido_id);
      db.prepare("INSERT INTO notificacoes(usuario_id,titulo,mensagem) VALUES(?,?,?)")
        .run(pedido.usuario_id, "Retirada confirmada", `O pedido #${pedido.id} foi retirado na máquina TechCampus.`);
    })();
    res.json({ ok: true, mensagem: "Retirada confirmada com sucesso." });
  } catch (e) { res.status(409).json({ erro: e.message || "Não foi possível confirmar a retirada." }); }
});

// Notificações privadas do usuário autenticado.
r.get("/notificacoes", autenticar, (req, res) => {
  const pref = db.prepare("SELECT notificacoes_sistema FROM preferencias_privacidade WHERE usuario_id=?").get(req.usuario.id);
  if (pref && Number(pref.notificacoes_sistema) === 0) return res.json([]);
  res.json(db.prepare("SELECT * FROM notificacoes WHERE usuario_id=? ORDER BY id DESC LIMIT 100").all(req.usuario.id));
});
r.patch("/notificacoes/:id/lida", autenticar, (req, res) => {
  const result = db.prepare("UPDATE notificacoes SET lida=1 WHERE id=? AND usuario_id=?").run(positiveId(req.params.id), req.usuario.id);
  if (!result.changes) return res.sendStatus(404);
  res.json({ ok: true });
});
r.delete("/notificacoes/:id", autenticar, (req, res) => {
  const result = db.prepare("DELETE FROM notificacoes WHERE id=? AND usuario_id=?")
    .run(positiveId(req.params.id), req.usuario.id);
  if (!result.changes) return res.sendStatus(404);
  res.json({ ok: true });
});

// Migração: registrar confirmação de visualização pelo administrador.
const colunasDocumentos = db.prepare("PRAGMA table_info(documentos)").all().map((c) => c.name);
if (!colunasDocumentos.includes("visualizado_em")) db.exec("ALTER TABLE documentos ADD COLUMN visualizado_em TEXT");
if (!colunasDocumentos.includes("visualizado_por")) db.exec("ALTER TABLE documentos ADD COLUMN visualizado_por INTEGER REFERENCES usuarios(id)");
// Documentos: arquivos privados, acesso autenticado, PDF/JPG/PNG até 50 MB
const uploadDir = path.resolve(__dirname, "../../uploads");
fs.mkdirSync(uploadDir, { recursive: true });
const upload = multer({
  storage: multer.diskStorage({
    destination: uploadDir,
    filename: (_req, file, cb) =>
      cb(
        null,
        crypto.randomUUID() + path.extname(file.originalname).toLowerCase(),
      ),
  }),
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (_req, file, cb) =>
    cb(
      null,
      ["application/pdf", "image/jpeg", "image/png"].includes(file.mimetype),
    ),
});
const fotoUpload = multer({
  storage: multer.diskStorage({
    destination: uploadDir,
    filename: (_req, file, cb) => cb(null, crypto.randomUUID() + path.extname(file.originalname).toLowerCase()),
  }),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(null, ["image/jpeg", "image/png"].includes(file.mimetype)),
});
// Foto de perfil privada, armazenada em uploads e acessível somente pelo próprio usuário.
r.post("/perfil/foto", autenticar, (req, res, next) => fotoUpload.single("foto")(req, res, (err) => {
  if (err) return res.status(400).json({ erro: "Envie uma imagem JPG ou PNG de até 20 MB." });
  if (!req.file) return bad(res, "Envie uma imagem JPG ou PNG de até 20 MB.");
  const header = Buffer.alloc(8), fd = fs.openSync(req.file.path, "r");
  fs.readSync(fd, header, 0, 8, 0); fs.closeSync(fd);
  const valido = req.file.mimetype === "image/png"
    ? header.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
    : header[0] === 255 && header[1] === 216 && header[2] === 255;
  if (!valido) { fs.unlinkSync(req.file.path); return bad(res, "O conteúdo não corresponde a uma imagem válida."); }
  const anterior = get("usuarios", req.usuario.id)?.foto_url;
  db.prepare("UPDATE usuarios SET foto_url=? WHERE id=?").run(req.file.filename, req.usuario.id);
  if (anterior && /^[a-f0-9-]+\.(jpg|jpeg|png)$/i.test(anterior)) {
    const antigo = path.join(uploadDir, anterior);
    if (fs.existsSync(antigo)) fs.unlinkSync(antigo);
  }
  res.status(201).json({ foto_url: req.file.filename, mensagem: "Foto atualizada." });
}));
r.get("/perfil/foto", autenticar, (req, res) => {
  const u = get("usuarios", req.usuario.id);
  if (!u?.foto_url) return res.sendStatus(404);
  const arquivo = path.join(uploadDir, path.basename(u.foto_url));
  if (!fs.existsSync(arquivo)) return res.sendStatus(404);
  res.type(path.extname(arquivo).toLowerCase() === ".png" ? "image/png" : "image/jpeg");
  // A mesma URL é usada por contas diferentes; nunca reutilizar foto em cache
  // ao trocar de usuário no mesmo navegador.
  res.set("Cache-Control", "private, no-store, no-cache, must-revalidate");
  res.set("Pragma", "no-cache");
  res.set("Vary", "Authorization, Cookie");
  res.sendFile(arquivo);
});

// Upload de imagem para produtos: apenas administradores, JPG/PNG até 20 MB.
r.post("/produtos/imagem", autenticar, admin, (req, res) => fotoUpload.single("foto")(req, res, (err) => {
  if (err) return res.status(400).json({ erro: "Envie uma imagem JPG ou PNG de até 20 MB." });
  if (!req.file) return bad(res, "Selecione uma imagem JPG ou PNG.");
  const header = Buffer.alloc(8), fd = fs.openSync(req.file.path, "r");
  fs.readSync(fd, header, 0, 8, 0); fs.closeSync(fd);
  const valido = req.file.mimetype === "image/png"
    ? header.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
    : header[0] === 255 && header[1] === 216 && header[2] === 255;
  if (!valido) { fs.unlinkSync(req.file.path); return bad(res, "O arquivo não corresponde a uma imagem válida."); }
  res.status(201).json({ imagem: "/api/produtos/imagens/" + req.file.filename });
}));

// Imagens de produtos são públicas para que a vitrine possa exibi-las.
r.get("/produtos/imagens/:arquivo", (req, res) => {
  const nome = path.basename(req.params.arquivo);
  if (!/^[a-f0-9-]+\.(jpg|jpeg|png)$/i.test(nome)) return res.sendStatus(404);
  const arquivo = path.join(uploadDir, nome);
  if (!fs.existsSync(arquivo)) return res.sendStatus(404);
  res.type(path.extname(arquivo).toLowerCase() === ".png" ? "image/png" : "image/jpeg");
  res.set("Cache-Control", "public, max-age=86400");
  res.sendFile(arquivo);
});

r.post("/documentos", autenticar, (req, res, next) =>
  upload.single("arquivo")(req, res, (err) => {
    if (err) return res.status(400).json({ erro: err.message });
    if (!req.file) return bad(res, "Envie um PDF, JPG ou PNG de até 50 MB.");
    const signatures = {
      "application/pdf": (b) => b.subarray(0, 5).toString() === "%PDF-",
      "image/png": (b) =>
        b.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")),
      "image/jpeg": (b) => b[0] === 255 && b[1] === 216 && b[2] === 255,
    };
    const header = Buffer.alloc(8),
      fd = fs.openSync(req.file.path, "r");
    fs.readSync(fd, header, 0, 8, 0);
    fs.closeSync(fd);
    if (!signatures[req.file.mimetype](header)) {
      fs.unlinkSync(req.file.path);
      return bad(res, "Conteúdo do arquivo incompatível com o formato.");
    }
    const nome = clean(req.body.nome || req.file.originalname, 150);
    const info = db
      .prepare(
        "INSERT INTO documentos(usuario_id,nome,arquivo,mime,tamanho) VALUES(?,?,?,?,?)",
      )
      .run(
        req.usuario.id,
        nome,
        req.file.filename,
        req.file.mimetype,
        req.file.size,
      );
    notificarAdmins("Novo documento recebido", `O usuário #${req.usuario.id} enviou o documento "${nome}" (#${info.lastInsertRowid}).`);
    res.status(201).json(get("documentos", info.lastInsertRowid));
  }),
);
r.get("/documentos", autenticar, (req, res) =>
  res.json(
    req.usuario.papel === "admin"
      ? db
          .prepare(
            "SELECT d.id,d.usuario_id,d.nome,d.mime,d.tamanho,d.status,d.observacao,d.criado_em,d.visualizado_em,d.visualizado_por,CASE WHEN u.email LIKE '%@conta.invalid' THEN 'Conta Excluída' ELSE u.nome END AS aluno,CASE WHEN u.email LIKE '%@conta.invalid' THEN NULL ELSE u.email END AS aluno_email FROM documentos d JOIN usuarios u ON u.id=d.usuario_id ORDER BY d.id DESC",
          )
          .all()
      : db
          .prepare(
            "SELECT id,usuario_id,nome,mime,tamanho,status,observacao,criado_em FROM documentos WHERE usuario_id=? ORDER BY id DESC",
          )
          .all(req.usuario.id),
  ),
);
r.get("/documentos/:id/arquivo", autenticar, (req, res) => {
  const d = get("documentos", positiveId(req.params.id));
  if (!d) return res.sendStatus(404);
  if (d.usuario_id !== req.usuario.id && req.usuario.papel !== "admin")
    return res.sendStatus(403);
  res.type(d.mime);
  res.set(
    "Content-Disposition",
    'inline; filename="documento-' + d.id + path.extname(d.arquivo) + '"',
  );
  res.sendFile(path.join(uploadDir, d.arquivo));
});
r.delete("/documentos/:id", autenticar, (req, res) => {
  const d = get("documentos", positiveId(req.params.id));
  if (!d) return res.sendStatus(404);

  if (d.usuario_id !== req.usuario.id && req.usuario.papel !== "admin")
    return res.sendStatus(403);

  try {
    const arquivo = path.join(uploadDir, d.arquivo);
    if (fs.existsSync(arquivo)) fs.unlinkSync(arquivo);

    db.prepare("DELETE FROM documentos WHERE id=?").run(d.id);
    res.json({ sucesso: true });
  } catch (erro) {
    console.error("Erro ao excluir documento:", erro);
    res.status(500).json({ erro: "Não foi possível excluir o documento." });
  }
});
r.patch("/documentos/:id/visualizado", autenticar, admin, (req, res) => {
 const d=get("documentos",positiveId(req.params.id)); if(!d)return res.sendStatus(404);
 db.prepare("UPDATE documentos SET visualizado_em=COALESCE(visualizado_em,CURRENT_TIMESTAMP),visualizado_por=COALESCE(visualizado_por,?) WHERE id=?").run(req.usuario.id,d.id);
 res.json({ok:true,documento:get("documentos",d.id)});
});
r.patch("/documentos/:id/status", autenticar, admin, (req, res) => {
  const d = get("documentos", positiveId(req.params.id));
  if (!d) return res.sendStatus(404);
  if (d.status !== "pendente") return res.status(409).json({ erro: "Este documento já foi analisado." });
  if (!allowed(req.body.status, ["aprovado", "rejeitado"])) return bad(res, "Decisão inválida.");
  const observacao = clean(req.body.observacao, 1000);
  if (req.body.status === "rejeitado" && !observacao) return bad(res, "Informe o motivo da rejeição.");
  db.prepare("UPDATE documentos SET status=?,observacao=? WHERE id=? AND status='pendente'").run(req.body.status, observacao, d.id);
  db.prepare("INSERT INTO notificacoes(usuario_id,titulo,mensagem) VALUES(?,?,?)")
    .run(d.usuario_id, "Atualização de documento", `O documento "${d.nome}" foi ${req.body.status}.${observacao ? " Motivo/observação: " + observacao : ""}`);
  res.json(get("documentos", d.id));
});
// Avisos: publicados são públicos; gerenciamento exige autenticação administrativa.
r.get("/avisos", (_req, res) => {
  res.json(db.prepare("SELECT * FROM avisos WHERE publicado=1 ORDER BY CASE WHEN data_evento IS NULL OR data_evento='' THEN 1 ELSE 0 END, data_evento ASC, id DESC").all());
});
r.get("/admin/avisos", autenticar, admin, (_req, res) => {
  // A lista "Avisos publicados" deve retornar somente avisos ativos.
  // Avisos despublicados pela rota DELETE ficam preservados no banco, mas não reaparecem na interface.
  res.json(db.prepare("SELECT * FROM avisos WHERE publicado=1 ORDER BY data_evento ASC, id DESC").all());
});
r.post("/avisos", autenticar, admin, (req, res) => {
  const titulo = clean(req.body.titulo, 150);
  const conteudo = clean(req.body.conteudo, 5000);
  const categoria = req.body.categoria || "importante";
  const dataEvento = clean(req.body.data_evento, 10);
  const horario = clean(req.body.horario, 5);
  const local = clean(req.body.local, 150);
  if (!titulo || !/^\d{4}-\d{2}-\d{2}$/.test(dataEvento) || !Number.isFinite(Date.parse(dataEvento + "T12:00:00")) || !allowed(categoria, ["evento", "academico", "reuniao", "importante"]) || (horario && !/^\d{2}:\d{2}$/.test(horario))) return bad(res, "Preencha título, categoria e uma data válida.");
  const info = db.prepare("INSERT INTO avisos(titulo,conteudo,categoria,data_evento,horario,local,publicado) VALUES(?,?,?,?,?,?,1)").run(titulo, conteudo, categoria, dataEvento, horario, local);
  const avisoCriado = get("avisos", info.lastInsertRowid);

  // Notifica cada aluno ativo uma única vez quando o aviso é publicado.
  // A edição do aviso não dispara novamente a notificação de criação.
  const alunos = db.prepare("SELECT id FROM usuarios WHERE papel='aluno' AND ativo=1").all();
  const inserirNotificacaoEvento = db.prepare(
    "INSERT INTO notificacoes(usuario_id,titulo,mensagem) VALUES(?,?,?)"
  );
  const dataLegivel = dataEvento.split("-").reverse().join("/");
  const detalhesEvento = [dataLegivel, horario || null, local || null].filter(Boolean).join(" • ");
  const mensagemEvento = [conteudo, detalhesEvento].filter(Boolean).join("\\n\\n");
  const notificarAlunos = db.transaction(() => {
    for (const aluno of alunos) {
      inserirNotificacaoEvento.run(
        aluno.id,
        "Novo evento: " + titulo,
        mensagemEvento
      );
    }
  });
  notificarAlunos();
  res.status(201).json(avisoCriado);
});
r.patch("/avisos/:id", autenticar, admin, (req, res) => {
  const aviso = get("avisos", positiveId(req.params.id));
  if (!aviso || Number(aviso.publicado) !== 1) return res.sendStatus(404);
  if (req.body.ocorrido !== undefined) {
    if (![0, 1, false, true].includes(req.body.ocorrido)) return bad(res, "Estado de ocorrência inválido.");
    db.prepare("UPDATE avisos SET ocorrido=? WHERE id=?").run(Number(req.body.ocorrido), aviso.id);
    return res.json(get("avisos", aviso.id));
  }
  const titulo = req.body.titulo === undefined ? aviso.titulo : clean(req.body.titulo, 150);
  const conteudo = req.body.conteudo === undefined ? aviso.conteudo : clean(req.body.conteudo, 5000);
  const categoria = req.body.categoria === undefined ? aviso.categoria : req.body.categoria;
  const dataEvento = req.body.data_evento === undefined ? aviso.data_evento : clean(req.body.data_evento, 10);
  const horario = req.body.horario === undefined ? aviso.horario : clean(req.body.horario, 5);
  const local = req.body.local === undefined ? aviso.local : clean(req.body.local, 150);
  if (!titulo || !/^\d{4}-\d{2}-\d{2}$/.test(dataEvento || "") || !Number.isFinite(Date.parse(dataEvento + "T12:00:00")) || !allowed(categoria, ["evento", "academico", "reuniao", "importante"]) || (horario && !/^\d{2}:\d{2}$/.test(horario))) return bad(res, "Dados do aviso inválidos.");
  db.prepare("UPDATE avisos SET titulo=?,conteudo=?,categoria=?,data_evento=?,horario=?,local=? WHERE id=?").run(titulo, conteudo, categoria, dataEvento, horario || null, local, aviso.id);
  res.json(get("avisos", aviso.id));
});
r.delete("/avisos/:id", autenticar, admin, (req, res) => {
  const id = positiveId(req.params.id);
  const aviso = get("avisos", id);
  if (!aviso) return res.sendStatus(404);

  // Exclusão lógica: remove do calendário público, mantendo o registro para auditoria.
  // Retorna sucesso também se o aviso já estava despublicado.
  db.prepare("UPDATE avisos SET publicado=0 WHERE id=?").run(id);
  res.status(204).end();
});

// Destinos e próximo passeio da Temporada de Formatura.
db.exec(`CREATE TABLE IF NOT EXISTS formatura_destinos (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 tipo TEXT NOT NULL DEFAULT 'destino' CHECK(tipo IN ('destino','proximo')),
 nome TEXT NOT NULL, endereco TEXT NOT NULL DEFAULT '', descricao TEXT NOT NULL DEFAULT '',
 imagem_url TEXT NOT NULL DEFAULT '', site_url TEXT NOT NULL DEFAULT '',
 data_passeio TEXT, publicado INTEGER NOT NULL DEFAULT 1,
 criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, atualizado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);`);
const destinosIniciais=[
['destino','Thermas Water Park','Rodovia SP-304, Km 189 - São Pedro - SP','Um dos principais parques aquáticos da região, com diversas atrações para aproveitar um dia completo de diversão.','../landing/images/thermasPark.jpg','https://www.thermas.com.br/'],
['destino','Sítio Paraíso Verde','Mairiporã - SP','Um espaço cercado pela natureza, ideal para momentos de lazer, descanso e integração entre os alunos.','../landing/images/sitioParaisoVerde.jpg',''],
['destino','Hopi Hari','Rodovia dos Bandeirantes, Km 72 - Vinhedo - SP','Um dos maiores parques temáticos do Brasil, com atrações, brinquedos e espaços para diversão durante todo o dia.','../landing/images/hopihari.jpg','https://www.hopihari.com.br/'],
['destino','Sítio Recanto Feliz','Atibaia - SP','Um espaço de lazer e contato com a natureza, pensado para proporcionar um dia agradável de confraternização.','../landing/images/sitioRecantoFeliz.jpg','']
];
if(!db.prepare("SELECT COUNT(*) total FROM formatura_destinos").get().total){
 const ins=db.prepare("INSERT INTO formatura_destinos(tipo,nome,endereco,descricao,imagem_url,site_url) VALUES(?,?,?,?,?,?)");
 db.transaction(()=>destinosIniciais.forEach(x=>ins.run(...x)))();
}
r.get("/formatura/destinos",(_req,res)=>res.json(db.prepare("SELECT * FROM formatura_destinos WHERE publicado=1 ORDER BY CASE tipo WHEN 'proximo' THEN 0 ELSE 1 END,id DESC").all()));
db.exec(`CREATE TABLE IF NOT EXISTS formatura_interesses (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 destino_id INTEGER NOT NULL REFERENCES formatura_destinos(id),
 usuario_id INTEGER NOT NULL REFERENCES usuarios(id),
 criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE(destino_id,usuario_id)
);`);
r.post("/formatura/destinos/:id/interesse",autenticar,(req,res)=>{
 const id=positiveId(req.params.id),destino=id&&db.prepare("SELECT * FROM formatura_destinos WHERE id=? AND publicado=1 AND tipo='proximo'").get(id);
 if(!destino)return res.status(404).json({erro:"Próximo passeio não encontrado."});
 const aluno=db.prepare("SELECT id,nome,nome_preferencia FROM usuarios WHERE id=? AND ativo=1 AND papel='aluno'").get(req.usuario.id);
 if(!aluno)return res.status(403).json({erro:"Somente alunos podem demonstrar interesse."});
 try{
  const info=db.prepare("INSERT INTO formatura_interesses(destino_id,usuario_id) VALUES(?,?)").run(id,aluno.id);
  notificarAdmins("Interesse em passeio",`${aluno.nome_preferencia||aluno.nome} demonstrou interesse em participar de "${destino.nome}". Consulte a lista de interessados na Temporada de Formatura.`);
  res.status(201).json({id:info.lastInsertRowid,mensagem:"Seu interesse foi registrado com sucesso."});
 }catch(err){if(String(err.message).includes("UNIQUE"))return res.status(409).json({erro:"Você já demonstrou interesse neste passeio."});throw err;}
});
r.get("/formatura/interesses",autenticar,admin,(req,res)=>{
 const rows=db.prepare(`SELECT i.id,i.destino_id,i.usuario_id,i.criado_em,d.nome AS passeio,CASE WHEN u.email LIKE '%@conta.invalid' THEN 'Conta Excluída' ELSE u.nome END AS nome,u.nome_preferencia,CASE WHEN u.email LIKE '%@conta.invalid' THEN NULL ELSE u.email END AS email,u.telefone,u.turma,
 COALESCE(p.exibir_email,0) AS exibir_email,COALESCE(p.exibir_telefone,0) AS exibir_telefone
 FROM formatura_interesses i JOIN formatura_destinos d ON d.id=i.destino_id JOIN usuarios u ON u.id=i.usuario_id
 LEFT JOIN preferencias_privacidade p ON p.usuario_id=u.id
 WHERE d.publicado=1 AND u.ativo=1 ORDER BY i.criado_em DESC,i.id DESC`).all();
 res.json(rows.map(x=>({...x,nome_exibicao:x.nome_preferencia||x.nome,email:x.exibir_email?x.email:null,telefone:x.exibir_telefone?x.telefone:null})));
});
r.get("/formatura/interesses/meus",autenticar,(req,res)=>{
 res.json(db.prepare("SELECT destino_id FROM formatura_interesses WHERE usuario_id=?").all(req.usuario.id).map(x=>x.destino_id));
});
r.get("/formatura/destinos/imagem/:arquivo",(req,res)=>{
 const arquivo=path.basename(req.params.arquivo);
 const existe=db.prepare("SELECT 1 FROM formatura_destinos WHERE imagem_url=? AND publicado=1").get("/api/formatura/destinos/imagem/"+arquivo);
 if(!existe)return res.status(404).end();
 res.sendFile(path.join(uploadDir,arquivo));
});
const validarDestino=body=>{
 const tipo=body.tipo==="proximo"?"proximo":"destino",nome=clean(body.nome,150),endereco=clean(body.endereco,300),descricao=clean(body.descricao,3000),site=clean(body.site_url,500),data=clean(body.data_passeio,10);
 if(!nome||!endereco||!descricao||(site&&!/^https?:\/\//i.test(site))||(tipo==="proximo"&&data&&!/^\d{4}-\d{2}-\d{2}$/.test(data)))return null;
 return {tipo,nome,endereco,descricao,site,data:tipo==="proximo"&&data?data:null};
};
r.post("/formatura/destinos",autenticar,admin,(req,res)=>fotoUpload.single("foto")(req,res,err=>{
 if(err)return bad(res,"Envie uma imagem JPG ou PNG de até 20 MB.");
 const d=validarDestino(req.body);if(!d)return bad(res,"Confira os campos obrigatórios.");
 const imagem=req.file?"/api/formatura/destinos/imagem/"+req.file.filename:clean(req.body.imagem_url,500);
 if(!imagem)return bad(res,"Envie uma foto do local.");
 const info=db.prepare("INSERT INTO formatura_destinos(tipo,nome,endereco,descricao,imagem_url,site_url,data_passeio) VALUES(?,?,?,?,?,?,?)").run(d.tipo,d.nome,d.endereco,d.descricao,imagem,d.site,d.data);
 res.status(201).json(get("formatura_destinos",info.lastInsertRowid));
}));
r.put("/formatura/destinos/:id",autenticar,admin,(req,res)=>fotoUpload.single("foto")(req,res,err=>{
 if(err)return bad(res,"Envie uma imagem JPG ou PNG de até 20 MB.");
 const id=positiveId(req.params.id),old=id&&get("formatura_destinos",id);if(!old||!old.publicado)return res.status(404).json({erro:"Destino não encontrado."});
 const d=validarDestino(req.body);if(!d)return bad(res,"Confira os campos obrigatórios.");
 const imagem=req.file?"/api/formatura/destinos/imagem/"+req.file.filename:(clean(req.body.imagem_url,500)||old.imagem_url);
 db.prepare("UPDATE formatura_destinos SET tipo=?,nome=?,endereco=?,descricao=?,imagem_url=?,site_url=?,data_passeio=?,atualizado_em=CURRENT_TIMESTAMP WHERE id=?").run(d.tipo,d.nome,d.endereco,d.descricao,imagem,d.site,d.data,id);
 if(req.file&&old.imagem_url.startsWith("/api/formatura/destinos/imagem/")){const f=path.join(uploadDir,path.basename(old.imagem_url));if(fs.existsSync(f))fs.unlinkSync(f);}
 const atualizado=get("formatura_destinos",id);
 notificarAlunosAtivos("Passeio atualizado", `O passeio "${old.nome}" foi alterado pela Administração. Confira as informações atualizadas na Temporada de Formatura: "${atualizado.nome}".`);
 res.json(atualizado);
}));
r.delete("/formatura/destinos/:id",autenticar,admin,(req,res)=>{
 const id=positiveId(req.params.id),old=id&&get("formatura_destinos",id);if(!old)return res.status(404).json({erro:"Destino não encontrado."});
 db.prepare("UPDATE formatura_destinos SET publicado=0,atualizado_em=CURRENT_TIMESTAMP WHERE id=?").run(id);
 notificarAlunosAtivos("Passeio removido", `O passeio "${old.nome}" foi excluído pela Administração e não está mais disponível na Temporada de Formatura.`);
 if(old.imagem_url.startsWith("/api/formatura/destinos/imagem/")){const f=path.join(uploadDir,path.basename(old.imagem_url));if(fs.existsSync(f))fs.unlinkSync(f);}
 res.status(204).end();
});

// Conteúdo informativo de formatura.
r.get("/formatura", (_req, res) => res.json(db.prepare("SELECT * FROM formatura WHERE publicado=1 ORDER BY id DESC").all()));
r.post("/formatura", autenticar, admin, (req, res) => {
  const titulo = clean(req.body.titulo, 150), descricao = clean(req.body.descricao, 5000), dataEvento = clean(req.body.data_evento, 40);
  if (!titulo || !descricao) return bad(res);
  const info = db.prepare("INSERT INTO formatura(titulo,descricao,data_evento) VALUES(?,?,?)").run(titulo, descricao, dataEvento);
  res.status(201).json(get("formatura", info.lastInsertRowid));
});
r.delete("/formatura/:id", autenticar, admin, (req, res) => {
  const info = db.prepare("UPDATE formatura SET publicado=0 WHERE id=?").run(positiveId(req.params.id));
  res.status(info.changes ? 204 : 404).end();
});

// Agendamentos de quadra e empréstimo de jogos.
const catalogoJogosInicial = [
  ["Xadrez","Jogo de estratégia para dois participantes."],
  ["Damas","Jogo clássico de estratégia."],
  ["Dominó","Conjunto de peças para partidas em grupo."],
  ["Cartas de UNO","Jogo de cartas de cores e números."],
  ["Baralho","Baralho tradicional para jogos diversos."],
  ["Ludo","Jogo de percurso para até quatro participantes."],
  ["Jogo Imobiliário","Jogo de estratégia, compra e negociação de propriedades."],
  ["Banco Imobiliário","Jogo de estratégia e negociação."],
  ["Jogo da Vida","Jogo de percurso e escolhas."],
  ["Twister","Jogo de equilíbrio e coordenação com tapete colorido."],
  ["Imagem & Ação","Jogo de desenho e adivinhação em equipes."],
  ["Detetive","Jogo de investigação e dedução."],
  ["Cara a Cara","Jogo de perguntas e dedução de personagens."],
  ["Pula Pirata","Jogo de suspense e coordenação."],
  ["Cai Não Cai","Jogo de habilidade e equilíbrio."]
];
const valoresIniciaisJogos={"Xadrez":[2,3500],"Damas":[2,2500],"Dominó":[3,1800],"Cartas de UNO":[3,2500],"Baralho":[4,1200],"Ludo":[2,3000],"Jogo Imobiliário":[2,4500],"Banco Imobiliário":[2,6500],"Jogo da Vida":[2,5500],"Twister":[1,7500],"Imagem & Ação":[2,5000],"Detetive":[2,4800],"Cara a Cara":[2,4200],"Pula Pirata":[2,3800],"Cai Não Cai":[2,4000]};
const inserirJogoInicial=db.prepare("INSERT OR IGNORE INTO estoque_jogos(nome,descricao,quantidade_total,quantidade_disponivel,valor_reposicao_centavos) VALUES(?,?,?,?,?)");
catalogoJogosInicial.forEach(([nome,descricao])=>{const [qtd,valor]=valoresIniciaisJogos[nome]||[1,0];inserirJogoInicial.run(nome,descricao,qtd,qtd,valor);db.prepare("UPDATE estoque_jogos SET quantidade_total=?,quantidade_disponivel=?,valor_reposicao_centavos=? WHERE nome=? AND quantidade_total=1 AND quantidade_disponivel=1 AND valor_reposicao_centavos=0").run(qtd,qtd,valor,nome);});
// Quantidades iniciais solicitadas para o catálogo demonstrativo; só ajusta itens sem empréstimos ativos.
db.prepare("UPDATE estoque_jogos SET quantidade_total=10,quantidade_disponivel=10 WHERE nome='Xadrez' AND quantidade_total=quantidade_disponivel").run();
db.prepare("UPDATE estoque_jogos SET quantidade_total=5,quantidade_disponivel=5 WHERE nome='Cartas de UNO' AND quantidade_total=quantidade_disponivel").run();
db.prepare("UPDATE estoque_jogos SET quantidade_total=3,quantidade_disponivel=3 WHERE nome='Dominó' AND quantidade_total=quantidade_disponivel").run();
db.prepare("UPDATE estoque_jogos SET quantidade_total=1,quantidade_disponivel=1 WHERE nome='Jogo da Vida' AND quantidade_total=quantidade_disponivel").run();
// Os novos itens do catálogo recebem quantidade demonstrativa inicial; o administrador deve ajustar ao inventário físico real.

 // Reforço do estoque demonstrativo: aumenta até as metas sem reduzir unidades
 // emprestadas e sem somar novamente quando o servidor reiniciar.
 const metasEstoqueJogos = [
   ["Xadrez",10],["Damas",6],["Dominó",8],["Cartas de UNO",10],["Baralho",8],
   ["Ludo",6],["Jogo Imobiliário",5],["Banco Imobiliário",5],["Jogo da Vida",5],
   ["Twister",4],["Imagem & Ação",5],["Detetive",5],["Cara a Cara",5],
   ["Pula Pirata",5],["Cai Não Cai",5]
 ];
 const completarEstoqueJogo = db.prepare(
   "UPDATE estoque_jogos SET quantidade_disponivel=quantidade_disponivel+MAX(0,?-quantidade_total), quantidade_total=MAX(quantidade_total,?) WHERE nome=? AND ativo=1"
 );
 metasEstoqueJogos.forEach(([nome,meta])=>completarEstoqueJogo.run(meta,meta,nome));


r.get("/agendamentos/estoque/relatorio/mais-emprestados", autenticar, admin, (_req,res) => {
  const rows=db.prepare(`
    SELECT e.id,e.nome,COALESCE(SUM(aj.quantidade),0) AS unidades_emprestadas,
      COUNT(DISTINCT a.id) AS vezes_emprestado
    FROM estoque_jogos e
    LEFT JOIN agendamento_jogos aj ON aj.jogo_id=e.id
    LEFT JOIN agendamentos a ON a.id=aj.agendamento_id
      AND a.recurso='Jogos de Tabuleiro'
      AND a.status IN ('aprovado','entregue')
    WHERE e.ativo=1
    GROUP BY e.id,e.nome
    ORDER BY unidades_emprestadas DESC,vezes_emprestado DESC,e.nome
    LIMIT 10
  `).all();
  res.json(rows);
});
r.get("/agendamentos/estoque", autenticar, (req,res) => {
  const adminUser=req.usuario.papel==="admin";
  const sql=adminUser
    ? "SELECT id,nome,descricao,quantidade_total,quantidade_disponivel,valor_reposicao_centavos,ativo FROM estoque_jogos WHERE ativo=1 ORDER BY nome"
    : "SELECT id,nome,descricao,quantidade_disponivel,valor_reposicao_centavos FROM estoque_jogos WHERE ativo=1 AND quantidade_disponivel>0 ORDER BY nome";
  res.json(db.prepare(sql).all());
});
r.post("/agendamentos/estoque", autenticar, admin, (req,res) => {
  const nome=clean(req.body.nome,100), descricao=clean(req.body.descricao,300);
  const quantidade=Number(req.body.quantidade), valor=Number(req.body.valor_reposicao_centavos||0);
  if(!nome || !Number.isInteger(quantidade) || quantidade<0 || quantidade>500 || !Number.isInteger(valor) || valor<0) return bad(res,"Informe nome, quantidade e valor de reposição válidos.");
  const existente=db.prepare("SELECT * FROM estoque_jogos WHERE nome=?").get(nome);
  if(existente){
    db.prepare("UPDATE estoque_jogos SET descricao=?,quantidade_total=quantidade_total+?,quantidade_disponivel=quantidade_disponivel+?,valor_reposicao_centavos=?,ativo=1 WHERE id=?")
      .run(descricao,quantidade,quantidade,valor,existente.id);
    return res.json(get("estoque_jogos",existente.id));
  }
  const info=db.prepare("INSERT INTO estoque_jogos(nome,descricao,quantidade_total,quantidade_disponivel,valor_reposicao_centavos) VALUES(?,?,?,?,?)").run(nome,descricao,quantidade,quantidade,valor);
  res.status(201).json(get("estoque_jogos",info.lastInsertRowid));
});
r.patch("/agendamentos/estoque/:id", autenticar, admin, (req,res) => {
  const id=positiveId(req.params.id), nome=clean(req.body.nome,100), descricao=clean(req.body.descricao,300), valor=Number(req.body.valor_reposicao_centavos||0);
  const jogo=db.prepare("SELECT * FROM estoque_jogos WHERE id=? AND ativo=1").get(id);
  if(!jogo)return res.status(404).json({erro:"Jogo não encontrado."});
  if(!nome||!Number.isInteger(valor)||valor<0)return bad(res,"Informe nome e valor de reposição válidos.");
  const duplicado=db.prepare("SELECT id FROM estoque_jogos WHERE nome=? AND id<>?").get(nome,id);
  if(duplicado)return bad(res,"Já existe um jogo com esse nome.");
  db.prepare("UPDATE estoque_jogos SET nome=?,descricao=?,valor_reposicao_centavos=? WHERE id=?").run(nome,descricao,valor,id);
  res.json({ok:true,jogo:get("estoque_jogos",id)});
});
r.delete("/agendamentos/estoque/:id", autenticar, admin, (req,res) => {
  const id=positiveId(req.params.id);
  const jogo=db.prepare("SELECT * FROM estoque_jogos WHERE id=? AND ativo=1").get(id);
  if(!jogo)return res.status(404).json({erro:"Jogo não encontrado ou já excluído."});
  const emprestimosAtivos=db.prepare(`
    SELECT COUNT(*) AS total FROM agendamento_jogos aj
    JOIN agendamentos a ON a.id=aj.agendamento_id
    WHERE aj.jogo_id=? AND a.status IN ('pendente','aprovado')
      AND a.devolvido_em IS NULL
  `).get(id).total;
  if(emprestimosAtivos>0)return res.status(409).json({erro:"Este jogo possui empréstimos pendentes ou em andamento. Aguarde a devolução antes de excluir."});
  db.prepare("UPDATE estoque_jogos SET ativo=0 WHERE id=?").run(id);
  res.json({ok:true,mensagem:"Jogo removido do catálogo. O histórico foi preservado."});
});
r.post("/agendamentos/estoque/:id/baixa", autenticar, admin, (req,res) => {
  const id=positiveId(req.params.id), quantidade=Number(req.body.quantidade), motivo=clean(req.body.motivo,30);
  const jogo=db.prepare("SELECT * FROM estoque_jogos WHERE id=? AND ativo=1").get(id);
  if(!jogo) return res.status(404).json({erro:"Jogo não encontrado."});
  if(!Number.isInteger(quantidade)||quantidade<1||quantidade>500||!allowed(motivo,["danificado","perdido"])) return bad(res,"Informe quantidade e motivo válidos.");
  if(quantidade>jogo.quantidade_disponivel) return res.status(409).json({erro:"A quantidade supera as unidades disponíveis. Confira os empréstimos em andamento."});
  db.transaction(()=>{
    db.prepare("UPDATE estoque_jogos SET quantidade_total=quantidade_total-?,quantidade_disponivel=quantidade_disponivel-? WHERE id=?").run(quantidade,quantidade,id);
    if(jogo.quantidade_total===quantidade) db.prepare("UPDATE estoque_jogos SET ativo=0 WHERE id=?").run(id);
  })();
  res.json({ok:true,mensagem:"Baixa registrada: "+motivo+"."});
});
r.get("/agendamentos", autenticar, (req,res) => {
  const adminUser=req.usuario.papel==="admin";
  const rows=adminUser
    ? db.prepare(`SELECT a.*,CASE WHEN u.email LIKE '%@conta.invalid' THEN 'Conta Excluída' ELSE u.nome END AS solicitante,
      CASE WHEN a.recurso='Jogos de Tabuleiro' AND a.status='aprovado' AND a.devolvido_em IS NULL AND date(a.fim)<date('now') THEN 1 ELSE 0 END AS atrasado,
      CASE WHEN a.recurso='Jogos de Tabuleiro' AND a.status='aprovado' AND a.devolvido_em IS NULL AND date(a.fim)<=date('now','-7 days') THEN 1 ELSE 0 END AS atraso_sete_dias,
      (SELECT group_concat(e.nome || ' × ' || aj.quantidade, ', ')
       FROM agendamento_jogos aj JOIN estoque_jogos e ON e.id=aj.jogo_id
       WHERE aj.agendamento_id=a.id) AS jogos
      FROM agendamentos a JOIN usuarios u ON u.id=a.usuario_id ORDER BY a.inicio DESC`).all()
    : db.prepare(`SELECT a.id,a.recurso,a.inicio,a.fim,a.status,a.motivo_cancelamento,a.criado_em,a.retirado_em,a.devolvido_em,a.cobranca_centavos,a.cobranca_motivo,
      CASE WHEN a.recurso='Jogos de Tabuleiro' AND a.status='aprovado' AND a.devolvido_em IS NULL AND date(a.fim)<date('now') THEN 1 ELSE 0 END AS atrasado,
      (SELECT group_concat(e.nome || ' × ' || aj.quantidade, ', ') FROM agendamento_jogos aj JOIN estoque_jogos e ON e.id=aj.jogo_id WHERE aj.agendamento_id=a.id) AS jogos
      FROM agendamentos a WHERE a.usuario_id=? ORDER BY a.inicio DESC`).all(req.usuario.id);
  res.json(rows);
});
r.get("/agendamentos/calendario", autenticar, (req,res) => {
 const adminUser=req.usuario.papel==="admin";
 const reservas=db.prepare(`SELECT a.id,a.usuario_id,a.recurso,a.inicio,a.fim,a.status,a.titulo,a.descricao,a.motivo_cancelamento,CASE WHEN u.email LIKE '%@conta.invalid' THEN 'Conta Excluída' ELSE u.nome END AS solicitante,CASE WHEN u.email LIKE '%@conta.invalid' THEN NULL ELSE u.email END AS email_solicitante
 FROM agendamentos a JOIN usuarios u ON u.id=a.usuario_id
 WHERE a.recurso='Quadra' AND a.status IN (${adminUser?"'pendente','aprovado'":"'aprovado'"})
 AND NOT EXISTS (
   SELECT 1 FROM agendamentos anterior
   WHERE anterior.recurso='Quadra' AND anterior.usuario_id=a.usuario_id
     AND anterior.inicio=a.inicio AND anterior.fim=a.fim
     AND anterior.status IN ('pendente','aprovado')
     AND (CASE WHEN anterior.status='pendente' THEN 0 ELSE 1 END)<(CASE WHEN a.status='pendente' THEN 0 ELSE 1 END)
 )
 AND a.id=(SELECT MIN(igual.id) FROM agendamentos igual
   WHERE igual.recurso='Quadra' AND igual.inicio=a.inicio AND igual.fim=a.fim
     AND igual.status=a.status)
 ORDER BY a.inicio`).all();
 const pubs=db.prepare("SELECT id,titulo,descricao,autor_nome,status,'publicacao' AS tipo,'Quadra' AS recurso,titulo AS exibicao,criado_em AS inicio,criado_em AS fim FROM quadra_publicacoes WHERE status='aprovado' AND autorizado_divulgacao=1 ORDER BY criado_em DESC").all().map(p=>({...p,inicio:String(p.inicio).slice(0,10)+'T12:00:00',fim:String(p.inicio).slice(0,10)+'T13:00:00'}));
 res.json([...reservas,...pubs]);
});
r.post("/agendamentos/quadra-publicacoes", autenticar, (req,res) => {
 const titulo=clean(req.body.titulo,120),descricao=clean(req.body.descricao,1500);
 if(titulo.length<3||descricao.length<5)return bad(res,"Informe título e descrição válidos.");
 if(req.body.autorizado_divulgacao!==true)return bad(res,"Autorize a divulgação para todos os alunos.");
 const u=db.prepare("SELECT nome FROM usuarios WHERE id=?").get(req.usuario.id);
 const autor=clean(u?.nome||"Aluno",100);
 const info=db.prepare("INSERT INTO quadra_publicacoes(usuario_id,titulo,descricao,autor_nome,autorizado_divulgacao) VALUES(?,?,?, ?,1)").run(req.usuario.id,titulo,descricao,autor);
 notificarAdmins("Nova publicação da Quadra",autor+" enviou "+titulo+" para aprovação.");
 res.status(201).json({ok:true,id:info.lastInsertRowid,mensagem:"Enviado para aprovação da administração."});
});
r.get("/agendamentos/quadra-publicacoes/admin", autenticar, admin, (_req,res)=>res.json(db.prepare("SELECT id,titulo,descricao,autor_nome,status,criado_em FROM quadra_publicacoes ORDER BY CASE status WHEN 'pendente' THEN 0 ELSE 1 END,criado_em DESC").all()));
r.patch("/agendamentos/quadra-publicacoes/:id/status", autenticar, admin, (req,res)=>{
 const id=positiveId(req.params.id),status=clean(req.body.status,20);
 if(!allowed(status,["aprovado","rejeitado"]))return bad(res,"Status inválido.");
 const pub=db.prepare("SELECT * FROM quadra_publicacoes WHERE id=?").get(id);
 if(!pub)return res.status(404).json({erro:"Publicação não encontrada."});
 db.prepare("UPDATE quadra_publicacoes SET status=?,aprovado_em=CASE WHEN ?='aprovado' THEN CURRENT_TIMESTAMP ELSE NULL END WHERE id=?").run(status,status,id);
 db.prepare("INSERT INTO notificacoes(usuario_id,titulo,mensagem) VALUES(?,?,?)").run(pub.usuario_id,status==="aprovado"?"Publicação aprovada":"Publicação não aprovada",status==="aprovado"?"Sua publicação da Quadra foi aprovada e está visível para todos.":"Sua publicação da Quadra não foi aprovada.");
 res.json({ok:true,status});
});
function atualizarBloqueioEmprestimos(usuarioId){
  const atraso=db.prepare(`SELECT MIN(date(a.fim)) AS vencimento
    FROM agendamentos a WHERE a.usuario_id=? AND a.recurso='Jogos de Tabuleiro'
    AND a.status='aprovado' AND a.retirado_em IS NOT NULL AND a.devolvido_em IS NULL
    AND date(a.fim)<=date('now','-7 days')`).get(usuarioId);
  if(atraso?.vencimento){
    db.prepare("UPDATE usuarios SET emprestimos_bloqueado_ate=MAX(COALESCE(emprestimos_bloqueado_ate,''),date('now','+30 days')) WHERE id=?").run(usuarioId);
  }
  const u=get("usuarios",usuarioId);
  return u?.emprestimos_bloqueado_ate && u.emprestimos_bloqueado_ate>=new Date().toISOString().slice(0,10) ? u.emprestimos_bloqueado_ate : null;
}
r.get("/agendamentos/limites", autenticar, (req,res) => {
  const usados=db.prepare(`
    SELECT DISTINCT aj.jogo_id
    FROM agendamento_jogos aj
    JOIN agendamentos a ON a.id=aj.agendamento_id
    WHERE a.usuario_id=? AND a.recurso='Jogos de Tabuleiro'
      AND a.status='aprovado'
  `).all(req.usuario.id).map(item=>item.jogo_id);
  const aberto=db.prepare(`
    SELECT id FROM agendamentos
    WHERE usuario_id=? AND recurso='Jogos de Tabuleiro'
      AND (status='pendente' OR (status='aprovado' AND devolvido_em IS NULL))
    LIMIT 1
  `).get(req.usuario.id);
  res.json({jogosDiferentesUtilizados:usados,emprestimoEmAberto:Boolean(aberto)});
});
r.post("/agendamentos", autenticar, (req, res) => {
  const recurso=clean(req.body.recurso,120), inicio=clean(req.body.inicio,40), fim=clean(req.body.fim,40);
  const titulo=clean(req.body.nome,120), descricao=clean(req.body.descricao,1000);
  const agora=new Date();
  const inicioFinal=recurso==="Jogos de Tabuleiro"?agora.toISOString().slice(0,19):inicio;
  const fimFinal=recurso==="Jogos de Tabuleiro"?new Date(agora.getTime()+14*24*60*60*1000).toISOString().slice(0,19):fim;
  if(!allowed(recurso,["Quadra","Jogos de Tabuleiro"]) || !Number.isFinite(Date.parse(inicioFinal)) || !Number.isFinite(Date.parse(fimFinal)) || Date.parse(inicioFinal)>=Date.parse(fimFinal) || Date.parse(inicioFinal)<Date.now()) return bad(res,"Recurso ou período inválido.");
  if(recurso==="Quadra"&&(titulo.length<3||descricao.length<5))return bad(res,"Informe nome e descrição da atividade.");
  if(recurso==="Quadra"&&Date.parse(fimFinal)-Date.parse(inicioFinal)>3*60*60*1000)return bad(res,"A reserva da Quadra pode ter no máximo 3 horas.");
  const adminUser=req.usuario.papel==="admin";
  if(!adminUser){
    const bloqueio=atualizarBloqueioEmprestimos(req.usuario.id);
    if(bloqueio) return res.status(403).json({erro:"Você está impedido de reservar jogos e quadra até "+bloqueio+" por atraso anterior."});
  }
  const ocupado=recurso==="Quadra" ? db.prepare("SELECT id FROM agendamentos WHERE recurso=? AND status IN ('pendente','aprovado') AND inicio<? AND fim>?").get(recurso,fimFinal,inicioFinal) : null;
  if(ocupado) return res.status(409).json({erro:"Horário já reservado."});
  const jogos=Array.isArray(req.body.jogos)?req.body.jogos:[];
  if(recurso==="Jogos de Tabuleiro" && (jogos.length!==1 || Number(jogos[0]?.quantidade)!==1))
    return bad(res,"Cada empréstimo permite somente 1 jogo por vez.");
  if(recurso==="Quadra" && jogos.length) return bad(res,"Não envie jogos para uma reserva de quadra.");
  if(recurso==="Jogos de Tabuleiro" && !adminUser){
    const aberto=db.prepare(`
      SELECT id FROM agendamentos
      WHERE usuario_id=? AND recurso='Jogos de Tabuleiro'
        AND (status='pendente' OR (status='aprovado' AND devolvido_em IS NULL))
      LIMIT 1
    `).get(req.usuario.id);
    if(aberto) return res.status(409).json({erro:"Você já possui uma solicitação pendente ou um empréstimo em andamento. Devolva o jogo atual e aguarde a análise antes de solicitar outro."});
    const usados=db.prepare(`
      SELECT DISTINCT aj.jogo_id
      FROM agendamento_jogos aj JOIN agendamentos a ON a.id=aj.agendamento_id
      WHERE a.usuario_id=? AND a.recurso='Jogos de Tabuleiro' AND a.status='aprovado'
    `).all(req.usuario.id).map(item=>item.jogo_id);
    const novoId=positiveId(jogos[0]?.jogo_id);
    if(!usados.includes(novoId) && usados.length>=2)
      return res.status(403).json({erro:"Você já utilizou seus 2 tipos diferentes de jogos. Pode solicitar novamente um dos jogos que já utilizou."});
  }
  const criar=db.transaction(()=>{
    for(const item of jogos){
      const jogoId=positiveId(item.jogo_id), quantidade=Number(item.quantidade);
      if(quantidade!==1) throw new Error("Cada empréstimo permite somente 1 unidade de jogo.");
      const jogo=db.prepare("SELECT * FROM estoque_jogos WHERE id=? AND ativo=1").get(jogoId);
      if(!jogo || jogo.quantidade_disponivel<1) throw new Error("Jogo indisponível no estoque: "+(jogo?.nome||"jogo não encontrado")+".");
    }
    const status=adminUser?"aprovado":"pendente";
    const info=db.prepare("INSERT INTO agendamentos(usuario_id,recurso,inicio,fim,status,titulo,descricao) VALUES(?,?,?,?,?,?,?)").run(req.usuario.id,recurso,inicioFinal,fimFinal,status,recurso==="Quadra"?titulo:null,recurso==="Quadra"?descricao:null);
    for(const item of jogos){
      const jogoId=positiveId(item.jogo_id), quantidade=Number(item.quantidade);
      db.prepare("UPDATE estoque_jogos SET quantidade_disponivel=quantidade_disponivel-? WHERE id=?").run(quantidade,jogoId);
      db.prepare("INSERT INTO agendamento_jogos(agendamento_id,jogo_id,quantidade) VALUES(?,?,?)").run(info.lastInsertRowid,jogoId,quantidade);
    }
    return info.lastInsertRowid;
  });
  let id;
  try{id=criar();}catch(error){return res.status(409).json({erro:error.message});}
  if(!adminUser) {
    if(recurso==="Jogos de Tabuleiro") {
      const jogo=db.prepare("SELECT e.nome FROM agendamento_jogos aj JOIN estoque_jogos e ON e.id=aj.jogo_id WHERE aj.agendamento_id=?").get(id);
      notificarAdmins("Nova solicitação de jogos",`Solicitação #${id}: aluno #${req.usuario.id} pediu ${jogo?.nome||"um jogo"}. Acesse Pedidos > Solicitações de Jogos para aprovar ou recusar.`);
    } else {
      notificarAdmins("Nova solicitação de agendamento",`Solicitação #${id} para ${recurso} aguardando autorização.`);
    }
  }
  res.status(201).json(get("agendamentos",id));
});
r.patch("/agendamentos/:id/retirada", autenticar, admin, (req,res) => {
  const ag=get("agendamentos",positiveId(req.params.id));
  if(!ag || ag.recurso!=="Jogos de Tabuleiro" || ag.status!=="aprovado" || ag.retirado_em || ag.devolvido_em) return res.status(409).json({erro:"Empréstimo não está pronto para retirada."});
  const outro=db.prepare(`
    SELECT id FROM agendamentos
    WHERE usuario_id=? AND recurso='Jogos de Tabuleiro' AND id<>?
      AND status='aprovado' AND retirado_em IS NOT NULL AND devolvido_em IS NULL
    LIMIT 1
  `).get(ag.usuario_id,ag.id);
  if(outro) return res.status(409).json({erro:"Este aluno já possui outro jogo retirado e ainda não devolvido."});
  db.prepare("UPDATE agendamentos SET retirado_em=CURRENT_TIMESTAMP, inicio=CURRENT_TIMESTAMP, fim=datetime(CURRENT_TIMESTAMP, '+14 days') WHERE id=?").run(ag.id);
  res.json(get("agendamentos",ag.id));
});
r.patch("/agendamentos/:id/devolucao", autenticar, admin, (req,res) => {
  const id=positiveId(req.params.id), ag=get("agendamentos",id);
  if(!ag || ag.recurso!=="Jogos de Tabuleiro" || ag.status!=="aprovado" || !ag.retirado_em || ag.devolvido_em) return res.status(409).json({erro:"Empréstimo precisa estar retirado e ainda não devolvido."});
  const condicao=req.body.condicao;
  if(!allowed(condicao,["integro","danificado","perdido"])) return bad(res,"Informe se o jogo foi devolvido íntegro, danificado ou perdido.");
  const itens=db.prepare("SELECT aj.jogo_id,aj.quantidade,e.valor_reposicao_centavos,e.nome FROM agendamento_jogos aj JOIN estoque_jogos e ON e.id=aj.jogo_id WHERE aj.agendamento_id=?").all(id);
  const cobranca=condicao==="integro"?0:itens.reduce((s,i)=>s+i.valor_reposicao_centavos*i.quantidade,0);
  if(condicao!=="integro" && cobranca<=0) return bad(res,"Cadastre o valor de reposição dos jogos antes de registrar perda ou dano.");
  const tx=db.transaction(()=>{
    db.prepare("UPDATE agendamentos SET devolvido_em=CURRENT_TIMESTAMP,cobranca_centavos=?,cobranca_motivo=? WHERE id=?").run(cobranca,condicao==="integro"?null:condicao,id);
    if(condicao==="integro") for(const item of itens) db.prepare("UPDATE estoque_jogos SET quantidade_disponivel=MIN(quantidade_total,quantidade_disponivel+?) WHERE id=?").run(item.quantidade,item.jogo_id);
  });
  tx();
  db.prepare("INSERT INTO notificacoes(usuario_id,titulo,mensagem) VALUES(?,?,?)").run(ag.usuario_id,"Devolução registrada",condicao==="integro"?"Seu empréstimo foi devolvido e o estoque atualizado.": "Foi registrada cobrança de reposição no valor de R$ "+(cobranca/100).toFixed(2).replace(".",",")+".");
  res.json({ok:true,cobranca_centavos:cobranca,agendamento:get("agendamentos",id)});
});
r.patch("/agendamentos/:id", autenticar, admin, (req,res)=>{
 const id=positiveId(req.params.id),inicio=clean(req.body.inicio,40),fim=clean(req.body.fim,40),ag=get("agendamentos",id);
 if(!ag||ag.recurso!=="Quadra")return res.status(404).json({erro:"Reserva da Quadra não encontrada."});
 if(!["pendente","aprovado"].includes(ag.status))return res.status(409).json({erro:"Somente reservas pendentes ou aprovadas podem ser editadas."});
 if(!Number.isFinite(Date.parse(inicio))||!Number.isFinite(Date.parse(fim))||Date.parse(inicio)>=Date.parse(fim)||Date.parse(inicio)<Date.now())return bad(res,"Informe uma data e horário válidos no futuro.");
 if(Date.parse(fim)-Date.parse(inicio)>3*60*60*1000)return bad(res,"A reserva da Quadra pode ter no máximo 3 horas.");
 const titulo=req.body.nome===undefined?ag.titulo:clean(req.body.nome,120);
 const descricao=req.body.descricao===undefined?ag.descricao:clean(req.body.descricao,1000);
 if(titulo!==null&&titulo!==undefined&&titulo.length<3)return bad(res,"Informe um nome de atividade válido.");
 if(descricao!==null&&descricao!==undefined&&descricao.length<5)return bad(res,"Informe uma descrição com pelo menos 5 caracteres.");
 const conflito=db.prepare("SELECT id FROM agendamentos WHERE recurso='Quadra' AND id<>? AND status IN ('pendente','aprovado') AND inicio<? AND fim>?").get(id,fim,inicio);
 if(conflito)return res.status(409).json({erro:"O novo horário conflita com outra reserva."});
 db.prepare("UPDATE agendamentos SET inicio=?,fim=?,titulo=?,descricao=? WHERE id=?").run(inicio,fim,titulo,descricao,id);
 db.prepare("INSERT INTO notificacoes(usuario_id,titulo,mensagem) VALUES(?,?,?)").run(ag.usuario_id,"Reserva da Quadra alterada","A administração alterou sua reserva para "+inicio.replace("T"," ")+" até "+fim.replace("T"," ")+".");
 res.json({ok:true,agendamento:get("agendamentos",id)});
});
r.patch("/agendamentos/:id/status", autenticar, admin, (req,res) => {
  const id=positiveId(req.params.id), novo=req.body.status;
  const motivo=clean(req.body.motivo,500);
  if(!allowed(novo,["aprovado","rejeitado","cancelado"])) return bad(res,"Status inválido.");
  const ag=get("agendamentos",id); if(!ag) return res.sendStatus(404);
  if(novo==="cancelado"){
    if(ag.recurso!=="Quadra" || ag.status!=="aprovado") return res.status(409).json({erro:"Somente uma reserva de quadra já aprovada pode ser cancelada pela administração."});
    if(motivo.length<5) return bad(res,"Informe o motivo do cancelamento (mínimo de 5 caracteres).");
    db.prepare("UPDATE agendamentos SET status='cancelado',motivo_cancelamento=? WHERE id=?").run(motivo,id);
    db.prepare("INSERT INTO notificacoes(usuario_id,titulo,mensagem) VALUES(?,?,?)").run(ag.usuario_id,"Reserva da Quadra cancelada",`Sua reserva da Quadra #${id} foi cancelada pela administração. Motivo: ${motivo}`);
    return res.json(get("agendamentos",id));
  }
  if(ag.status!=="pendente") return res.status(409).json({erro:"Esta solicitação já foi analisada."});
  if(ag.recurso==="Jogos de Tabuleiro" && novo==="aprovado"){
    const outro=db.prepare(`
      SELECT id FROM agendamentos
      WHERE usuario_id=? AND recurso='Jogos de Tabuleiro' AND id<>?
        AND (status='pendente' OR (status='aprovado' AND devolvido_em IS NULL))
      LIMIT 1
    `).get(ag.usuario_id,id);
    if(outro) return res.status(409).json({erro:"O aluno já possui outra solicitação pendente ou empréstimo em andamento."});
    const usados=db.prepare(`
      SELECT DISTINCT aj.jogo_id FROM agendamento_jogos aj
      JOIN agendamentos a ON a.id=aj.agendamento_id
      WHERE a.usuario_id=? AND a.recurso='Jogos de Tabuleiro' AND a.status='aprovado'
    `).all(ag.usuario_id).map(item=>item.jogo_id);
    const solicitado=db.prepare("SELECT jogo_id FROM agendamento_jogos WHERE agendamento_id=?").get(id)?.jogo_id;
    if(solicitado && !usados.includes(solicitado) && usados.length>=2)
      return res.status(409).json({erro:"O aluno já atingiu o limite de 2 tipos diferentes de jogos."});
  }
  db.transaction(()=>{
    db.prepare("UPDATE agendamentos SET status=? WHERE id=?").run(novo,id);
    if(novo==="rejeitado" && ag.recurso==="Jogos de Tabuleiro"){
      const itens=db.prepare("SELECT jogo_id,quantidade FROM agendamento_jogos WHERE agendamento_id=?").all(id);
      for(const item of itens) db.prepare("UPDATE estoque_jogos SET quantidade_disponivel=MIN(quantidade_total,quantidade_disponivel+?) WHERE id=?").run(item.quantidade,item.jogo_id);
    }
  })();
  const ehJogo=ag.recurso==="Jogos de Tabuleiro";
  db.prepare("INSERT INTO notificacoes(usuario_id,titulo,mensagem) VALUES(?,?,?)")
    .run(ag.usuario_id,ehJogo?(novo==="aprovado"?"Solicitação de jogo aprovada":"Solicitação de jogo recusada"):"Atualização do agendamento",
      ehJogo?(novo==="aprovado"?`Sua solicitação de jogo #${id} foi aprovada. Aguarde a liberação para retirada pela administração.`:`Sua solicitação de jogo #${id} foi recusada. O estoque foi liberado novamente.`):`Sua solicitação #${id} foi ${novo}.`);
  res.json(get("agendamentos",id));
});
// Ajuda / chamados
r.post("/chamados", autenticar, (req, res) => {
  const assunto = clean(req.body.assunto, 150),
    mensagem = clean(req.body.mensagem, 5000);
  if (!assunto || !mensagem) return bad(res);
  const info = db
    .prepare("INSERT INTO chamados(usuario_id,assunto,mensagem) VALUES(?,?,?)")
    .run(req.usuario.id, assunto, mensagem);
  notificarAdmins("Nova dúvida de aluno", `Chamado #${info.lastInsertRowid}: ${assunto}`);
  res.status(201).json(get("chamados", info.lastInsertRowid));
});
r.get("/chamados", autenticar, (req, res) =>
  res.json(
    req.usuario.papel === "admin"
      ? db.prepare("SELECT * FROM chamados ORDER BY id DESC").all()
      : db
          .prepare("SELECT * FROM chamados WHERE usuario_id=? ORDER BY id DESC")
          .all(req.usuario.id),
  ),
);
r.patch("/chamados/:id", autenticar, admin, (req, res) => {
  const c = get("chamados", positiveId(req.params.id));
  if (!c) return res.sendStatus(404);
  if (!allowed(req.body.status, ["aberto", "em_andamento", "resolvido"]))
    return bad(res);
  const resposta = clean(req.body.resposta, 5000);
  db.prepare("UPDATE chamados SET status=?,resposta=? WHERE id=?").run(
    req.body.status, resposta, c.id,
  );
  if (resposta) db.prepare("INSERT INTO notificacoes(usuario_id,titulo,mensagem) VALUES(?,?,?)")
    .run(c.usuario_id, "Resposta da AAPM", `Sua dúvida "${c.assunto}" recebeu uma resposta: ${resposta}`);
  res.json(get("chamados", c.id));
});

// TROCA DE SENHA
r.use(require("./senha"));

// INTEGRAÇÃO COM A MÁQUINA IOT
r.use(require("./iot"));
// ROTA 404
r.use((req, res) => { console.warn(`[API 404] ${req.method} ${req.originalUrl}`); return res.status(404).json({ erro: "Rota não encontrada.", caminho: req.originalUrl, metodo: req.method }); });
module.exports = r;
