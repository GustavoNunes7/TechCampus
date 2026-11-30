
const express = require("express");
const crypto = require("crypto");
const rateLimit = require("express-rate-limit");

const { db, clean, positiveId } = require("../models");

const r = express.Router();

const iotLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false
});

db.exec(`
  CREATE TABLE IF NOT EXISTS iot_comandos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pedido_id INTEGER NOT NULL UNIQUE REFERENCES pedidos(id),
    token_id INTEGER NOT NULL REFERENCES tokens_retirada(id),
    status TEXT NOT NULL DEFAULT 'pendente',
    criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    concluido_em TEXT
  );
`);

function autenticarIot(req, res, next) {
  const configurada = process.env.IOT_DEVICE_KEY || "";
  const recebida = req.headers["x-iot-key"] || "";

  if (
    typeof recebida !== "string" ||
    !configurada ||
    Buffer.byteLength(configurada) !== Buffer.byteLength(recebida) ||
    !crypto.timingSafeEqual(
      Buffer.from(configurada),
      Buffer.from(recebida)
    )
  ) {
    return res.status(401).json({
      erro: "Dispositivo não autorizado."
    });
  }

  next();
}

function buscarToken(token) {
  return db.prepare(`
    SELECT
      t.id token_id,
      t.token,
      t.usado,
      t.expira_em,
      p.id pedido_id,
      p.status pedido_status,
      pg.status pagamento_status
    FROM tokens_retirada t
    JOIN pedidos p ON p.id = t.pedido_id
    JOIN pagamentos pg ON pg.pedido_id = p.id
    WHERE t.token = ?
  `).get(token);
}

function tokenValido(registro) {
  return Boolean(
    registro &&
    registro.pagamento_status === "confirmado" &&
    !registro.usado &&
    registro.pedido_status !== "entregue" &&
    !["cancelado", "rejeitado"].includes(registro.pedido_status) &&
    (!registro.expira_em || registro.expira_em >= Date.now())
  );
}

// Sistema cria autorização após validar o token.
r.post("/iot/autorizar", iotLimit, (req, res) => {
  const token = clean(req.body?.token, 20);

  if (!/^\d{6}$/.test(token)) {
    return res.status(400).json({
      autorizado: false,
      erro: "Token inválido."
    });
  }

  const registro = buscarToken(token);

  if (!tokenValido(registro)) {
    return res.status(409).json({
      autorizado: false,
      erro: "Token não pode liberar a máquina."
    });
  }

  const existente = db.prepare(`
    SELECT id, status
    FROM iot_comandos
    WHERE pedido_id = ?
  `).get(registro.pedido_id);

  if (existente) {
    if (existente.status === "pendente") {
      return res.json({
        autorizado: true,
        comandoId: existente.id,
        mensagem: "Autorização já está na fila."
      });
    }

    return res.status(409).json({
      autorizado: false,
      erro: "Este pedido já possui um comando em processamento ou concluído."
    });
  }

  const resultado = db.prepare(`
    INSERT INTO iot_comandos (pedido_id, token_id, status)
    VALUES (?, ?, 'pendente')
  `).run(registro.pedido_id, registro.token_id);

  return res.status(201).json({
    autorizado: true,
    comandoId: resultado.lastInsertRowid,
    mensagem: "Máquina autorizada."
  });
});

// ESP8266 consulta a fila.
r.get(
  "/iot/dispositivo/comando",
  autenticarIot,
  (req, res) => {
    const comando = db.transaction(() => {
      const pendente = db.prepare(`
        SELECT id, pedido_id, token_id
        FROM iot_comandos
        WHERE status = 'pendente'
        ORDER BY id ASC
        LIMIT 1
      `).get();

      if (!pendente) return null;

      const registro = db.prepare(`
        SELECT
          t.usado,
          t.expira_em,
          p.status pedido_status,
          pg.status pagamento_status
        FROM tokens_retirada t
        JOIN pedidos p ON p.id = t.pedido_id
        JOIN pagamentos pg ON pg.pedido_id = p.id
        WHERE t.id = ?
      `).get(pendente.token_id);

      const valido =
        registro &&
        registro.pagamento_status === "confirmado" &&
        !registro.usado &&
        registro.pedido_status !== "entregue" &&
        !["cancelado", "rejeitado"].includes(registro.pedido_status) &&
        (!registro.expira_em || registro.expira_em >= Date.now());

      if (!valido) {
        db.prepare(`
          UPDATE iot_comandos
          SET status = 'cancelado'
          WHERE id = ?
        `).run(pendente.id);

        return null;
      }

      const atualizado = db.prepare(`
        UPDATE iot_comandos
        SET status = 'executando'
        WHERE id = ? AND status = 'pendente'
      `).run(pendente.id);

      if (!atualizado.changes) return null;

      return pendente;
    })();

    if (!comando) {
      return res.json({ autorizado: false });
    }

    return res.json({
      autorizado: true,
      comandoId: comando.id,
      acao: "liberar"
    });
  }
);

// ESP8266 confirma depois da execução física.
r.post(
  "/iot/dispositivo/concluir",
  autenticarIot,
  (req, res) => {
    const comandoId = positiveId(req.body?.comandoId);

    if (!comandoId) {
      return res.status(400).json({
        erro: "Identificador inválido."
      });
    }

    try {
      db.transaction(() => {
        const comando = db.prepare(`
          SELECT
            c.*,
            t.usado,
            t.expira_em,
            p.status pedido_status,
            pg.status pagamento_status
          FROM iot_comandos c
          JOIN tokens_retirada t ON t.id = c.token_id
          JOIN pedidos p ON p.id = c.pedido_id
          JOIN pagamentos pg ON pg.pedido_id = p.id
          WHERE c.id = ?
        `).get(comandoId);

        if (!comando || comando.status !== "executando") {
          throw new Error("Comando inexistente ou não está em execução.");
        }

        if (
          comando.usado ||
          comando.pagamento_status !== "confirmado" ||
          comando.pedido_status === "entregue" ||
          ["cancelado", "rejeitado"].includes(comando.pedido_status) ||
          (comando.expira_em && comando.expira_em < Date.now())
        ) {
          throw new Error("A autorização não é mais válida.");
        }

        const tokenAtualizado = db.prepare(`
          UPDATE tokens_retirada
          SET usado = 1, usado_em = CURRENT_TIMESTAMP
          WHERE id = ? AND usado = 0
        `).run(comando.token_id);

        if (!tokenAtualizado.changes) {
          throw new Error("Token já utilizado.");
        }

        db.prepare(`
          UPDATE iot_comandos
          SET status = 'concluido',
              concluido_em = CURRENT_TIMESTAMP
          WHERE id = ? AND status = 'executando'
        `).run(comandoId);

        db.prepare(`
          UPDATE pedidos
          SET status = 'entregue'
          WHERE id = ?
        `).run(comando.pedido_id);

        const pedido = db.prepare(`
          SELECT usuario_id
          FROM pedidos
          WHERE id = ?
        `).get(comando.pedido_id);

        db.prepare(`
          INSERT INTO notificacoes (usuario_id, titulo, mensagem)
          VALUES (?, ?, ?)
        `).run(
          pedido.usuario_id,
          "Retirada confirmada",
          `O pedido #${comando.pedido_id} foi retirado na máquina TechCampus.`
        );
      })();

      return res.json({
        ok: true,
        mensagem: "Retirada confirmada pela máquina."
      });
    } catch (erro) {
      return res.status(409).json({
        erro: erro.message || "Não foi possível concluir a retirada."
      });
    }
  }
);

module.exports = r;
