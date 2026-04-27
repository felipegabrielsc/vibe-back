// ==========================
// 📦 payRoutes.ts
// ==========================
import express, { Request, Response } from "express";
import mongoose, { ClientSession } from "mongoose";
import mercadopago from 'mercadopago';
import { MercadoPagoConfig, Preference, Payment, PaymentRefund } from 'mercadopago';
import Ingresso from "../models/ingresso";
import Carrinho from "../models/Carrinho";
import Event from "../models/Event";
import Payout from "../models/Payout";
import { protect as authenticateToken } from "../authMiddleware";
import User from "../models/User";
import { enviarEmailLinkPagamento } from "../utils/emailService";

// ==========================
// ⚙️ CONFIGURAÇÕES
// ==========================
const router = express.Router();
const notification = process.env.MP_NOTIFICATION_URL || "";
const frontendBaseUrl = process.env.FRONTEND_URL || "http://localhost:3005";

// ==========================
// 🧰 FUNÇÕES AUXILIARES
// ==========================

const getCommissionValue = (totalAmount: number, commissionPercentage = 0.1) =>
  Number((totalAmount * commissionPercentage).toFixed(2));

// ==========================
// 💳 INICIAR PAGAMENTO (RESERVA DE ESTOQUE)
// ==========================
router.post(
  "/iniciar-pagamento",
  authenticateToken,
  async (req: Request, res: Response) => {
    const userId = (req as any).user.userId as string;
    const session: ClientSession = await mongoose.startSession();

    try {
      session.startTransaction();

      const usuario = await User.findById(userId).session(session);
      if (!usuario) {
        await session.abortTransaction();
        return res.status(404).json({ error: "Usuário não encontrado." });
      }

      const carrinho = await Carrinho.findOne({ usuarioId: userId });
      if (!carrinho || carrinho.itens.length === 0) {
        await session.abortTransaction();
        return res.status(400).json({ error: "Carrinho vazio." });
      }

      const contagemPorEvento: Record<string, { Inteira: number; Meia: number; nomeEvento: string }> = {};

      for (const item of carrinho.itens) {
        const idEvento = item.eventoId.toString();
        const tipo = item.tipoIngresso;
        const qtd = item.quantidade;

        if (!contagemPorEvento[idEvento])
          contagemPorEvento[idEvento] = { Inteira: 0, Meia: 0, nomeEvento: item.nomeEvento };

        if (tipo === "Inteira") contagemPorEvento[idEvento].Inteira += qtd;
        if (tipo === "Meia") contagemPorEvento[idEvento].Meia += qtd;
      }

      // 🔥 CORREÇÃO: Nova lógica de dedução de estoque baseada em Lotes
      for (const eventoId in contagemPorEvento) {
        const { Inteira, Meia, nomeEvento } = contagemPorEvento[eventoId];

        const eventoDb = await Event.findById(eventoId).session(session);
        if (!eventoDb) {
            await session.abortTransaction();
            return res.status(404).json({ error: `Evento ${nomeEvento} não encontrado.` });
        }

        // Deduzir Inteiras iterando pelos lotes
        let intRestante = Inteira;
        for (const lote of eventoDb.lotes) {
            if (intRestante <= 0) break;
            if (lote.quantidadeInteira > 0) {
                const deduct = Math.min(lote.quantidadeInteira, intRestante);
                lote.quantidadeInteira -= deduct;
                intRestante -= deduct;
            }
        }

        // Deduzir Meias iterando pelos lotes
        let meiaRestante = Meia;
        for (const lote of eventoDb.lotes) {
            if (meiaRestante <= 0) break;
            if (lote.quantidadeMeia > 0) {
                const deduct = Math.min(lote.quantidadeMeia, meiaRestante);
                lote.quantidadeMeia -= deduct;
                meiaRestante -= deduct;
            }
        }

        // Se faltar estoque em todos os lotes somados, cancela a compra
        if (intRestante > 0 || meiaRestante > 0) {
            await session.abortTransaction();
            return res.status(400).json({ error: `Estoque insuficiente para o evento: ${nomeEvento}.` });
        }

        await eventoDb.save({ session });
      }

      const evento = await Event.findById(carrinho.itens[0].eventoId).session(session);
      if (!evento) throw new Error("Evento não encontrado.");
      const produtorId = evento.criadoPor;

      const pedidoId = new mongoose.Types.ObjectId().toString();
      const expiracao = new Date(Date.now() + 30 * 60 * 1000);
      const ingressosASalvar: any[] = [];

      for (const item of carrinho.itens) {
        // 🔥 CORREÇÃO: O preço agora vem diretamente do carrinho, já que ele foi guardado no momento da adição com base no lote
        const valor = item.preco; 

        for (let i = 0; i < item.quantidade; i++) {
          ingressosASalvar.push({
            userId,
            pedidoId,
            eventoId: item.eventoId,
            tipoIngresso: item.tipoIngresso,
            valor, 
            status: "Pendente",
            expiresAt: expiracao,
            nomeEvento: item.nomeEvento,
            dataEvento: item.dataEvento as string | Date,
            localEvento: item.localEvento as string,
          });
        }
      }

      await Ingresso.insertMany(ingressosASalvar, { session });

      const total = carrinho.itens.reduce((s: number, i: any) => s + i.preco * i.quantidade, 0);
      const fee = getCommissionValue(total);

      const appClient = new MercadoPagoConfig({ accessToken: process.env.MP_TOKEN! });
      const preference = new Preference(appClient);

      const mpItems = carrinho.itens.map((i: any) => ({
        id: `${i.eventoId}-${i.tipoIngresso}`,
        title: i.nomeEvento,
        currency_id: "BRL",
        picture_url: i.imagem,
        description: `${i.tipoIngresso} - ${i.localEvento}`,
        category_id: "tickets",
        quantity: i.quantidade,
        unit_price: i.preco,
      }));
      
      const backUrls = {
        success: `${frontendBaseUrl}/carrinho`,
        pending: `${frontendBaseUrl}/carrinho`,
        failure: `${frontendBaseUrl}/carrinho`,
      };

      const data = await preference.create({
        body: {
          items: mpItems,
          external_reference: pedidoId,
          back_urls: backUrls,
          auto_return: "approved",
          metadata: {
            user_id: userId.toString(),
            pedido_id: pedidoId,
            produtor_id: produtorId.toString(),
            marketplace_fee: fee,
          },
          notification_url: `${notification}/api/pagamento/webhook`,
          expires: true,
          expiration_date_from: new Date().toISOString(),
          expiration_date_to: expiracao.toISOString(),
        },
      });

      await session.commitTransaction();

      if (data.init_point) {
        enviarEmailLinkPagamento({ nome: usuario.nome, email: usuario.email }, data.init_point)
            .catch(err => console.error(`[ALERTA] Falha ao enviar e-mail:`, err));
      }

      res.status(200).json({
        id: data.id,
        preference_url: data.init_point,
      });
    } catch (error: any) {
      await session.abortTransaction();
      console.error("❌ Erro ao iniciar pagamento:", error);
      res.status(500).json({ error: error.message });
    } finally {
      session.endSession();
    }
  }
);

// ==========================
// 💖 CRIAR PREFERÊNCIA DE DOAÇÃO
// ==========================
router.post(
  "/create-preference",
  authenticateToken,
  async (req: Request, res: Response) => {
    try {
      const appClient = new MercadoPagoConfig({ accessToken: process.env.MP_TOKEN! });
      const preference = new Preference(appClient);
      const userId = (req as any).user.userId;
      const { items } = req.body;

      if (!items?.length) return res.status(400).json({ error: "Itens ausentes." });

      const valor = Number(items[0].unit_price);
      if (isNaN(valor) || valor <= 0) return res.status(400).json({ error: "Valor inválido." });

      const doacaoId = new mongoose.Types.ObjectId().toString();
      
      const backUrls = {
        success: `${frontendBaseUrl}/meus-ingressos`,
        pending: `${frontendBaseUrl}/meus-ingressos`,
        failure: `${frontendBaseUrl}/meus-ingressos`,
      };

      const data = await preference.create({
        body: {
          items: [{
              id: "doacao",
              title: "Doação para VibeTicket",
              description: "Contribuição voluntária para a plataforma",
              quantity: 1,
              currency_id: "BRL",
              unit_price: valor,
            }],
          external_reference: doacaoId,
          back_urls: backUrls,
          auto_return: "approved",
          metadata: { user_id: userId, pedido_id: doacaoId, tipo: "DOACAO" },
          notification_url: `${notification}/api/pagamento/webhook`,
        },
      });

      res.status(200).json({ preference_url: data.init_point });
    } catch (error) {
      res.status(500).json({ error: "Erro interno." });
    }
  }
);

// ==========================
// 📩 WEBHOOK MERCADO PAGO
// ==========================
router.post("/webhook", async (req: Request, res: Response) => {
  const appClient = new MercadoPagoConfig({ accessToken: process.env.MP_TOKEN as string });
  const paymentClient = new Payment(appClient);
  let body: any;

  try {
    if (req.body && Buffer.isBuffer(req.body)) {
      body = JSON.parse(req.body.toString());
    } else {
      body = req.body;
    }

    const { data, type } = body;

    if (type?.toLowerCase() !== "payment") {
      return res.status(200).send("OK (Não é um pagamento)");
    }

    const paymentId = data?.id;

    if (!paymentId) {
      return res.status(200).send("Sem ID de pagamento.");
    }

    const paymentDetails = await paymentClient.get({ id: paymentId });
    const p = paymentDetails;

    const { status, external_reference: pedidoId, metadata } = p;
    const userId = metadata?.user_id;

    if (metadata?.tipo === "DOACAO") {
      return res.status(200).send("OK (doação)");
    }

    if (!pedidoId) {
      return res.status(200).send("Sem referência externa.");
    }

    let novoStatus: string | null = null;
    let devolverEstoque = false;

    if (status === "approved") {
      novoStatus = "Pago";
    } else if (status && ["rejected", "cancelled", "failed"].includes(status)) {
      novoStatus = "Recusado";
      devolverEstoque = true;
    } else {
      return res.status(200).send("Status não final.");
    }

    const updateResult = await Ingresso.updateMany(
      { pedidoId, status: "Pendente" },
      {
        $set: { status: novoStatus, paymentId: paymentId.toString() },
        $unset: { expiresAt: "" },
      }
    );

    if (updateResult.modifiedCount === 0) {
      return res.status(200).send("Já processado.");
    }

    if (novoStatus === "Pago" && userId) {
      await Carrinho.findOneAndDelete({ usuarioId: userId });
    }

    if (status === "approved") {
      const produtorId = metadata?.produtor_id;
      const taxa = Number(metadata?.marketplace_fee);
      const total = Number(p.transaction_amount);

      if (produtorId && !isNaN(taxa) && !isNaN(total)) {
        const valorProdutor = total - taxa;
        const dataLiberacao = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

        await new Payout({
          produtorId,
          pedidoId,
          paymentId: paymentId.toString(),
          valorAPagar: valorProdutor,
          status: "Pendente",
          dataLiberacao,
        }).save();
      }
    }

    // 🔥 CORREÇÃO: Devolver estoque rejeitado iterando de forma segura
    if (devolverEstoque) {
      const ingressos = await Ingresso.find({ pedidoId });
      const contagem: { [key: string]: { Inteira: number, Meia: number } } = {};

      for (const i of ingressos) {
        const e = i.eventoId.toString();
        contagem[e] = contagem[e] || { Inteira: 0, Meia: 0 };
        if (i.tipoIngresso === 'Inteira') contagem[e].Inteira++;
        else if (i.tipoIngresso === 'Meia') contagem[e].Meia++;
      }

      for (const [id, { Inteira, Meia }] of Object.entries(contagem)) {
        const ev = await Event.findById(id);
        if (ev && ev.lotes.length > 0) {
            // Devolve os ingressos não pagos para o primeiro lote ativo
            ev.lotes[0].quantidadeInteira += Inteira;
            ev.lotes[0].quantidadeMeia += Meia;
            await ev.save();
        }
      }
    }

    res.status(200).send("OK");
  } catch (error) {
    res.status(200).send("Erro tratado.");
  }
});

// ==========================
// 💰 REEMBOLSAR PEDIDO
// ==========================
router.post("/reembolsar", authenticateToken, async (req: Request, res: Response) => {
  const userId = (req as any).user.userId;
  const { pedidoId } = req.body as { pedidoId?: string };
  if (!pedidoId) return res.status(400).json({ error: "pedidoId é obrigatório." });

  const session: ClientSession = await mongoose.startSession();
  try {
    session.startTransaction();

    const ingressos = await Ingresso.find({ pedidoId, userId }).session(session);
    if (!ingressos.length) {
      await session.abortTransaction();
      return res.status(404).json({ error: "Pedido não encontrado." });
    }

    if (ingressos[0].status !== "Pago") {
      await session.abortTransaction();
      return res.status(400).json({ error: "Somente pedidos pagos podem ser reembolsados." });
    }

    const dataCompra = ingressos[0].createdAt;
    const dataLimite = new Date(dataCompra.getTime() + 7 * 24 * 60 * 60 * 1000);
    const agora = new Date();

    if (agora > dataLimite) {
      await session.abortTransaction();
      return res.status(403).json({ error: "O prazo de 7 dias para reembolso expirou." });
    }

    const paymentId = ingressos[0].paymentId;
    if (!paymentId) throw new Error("Payment ID não encontrado.");

    const appClient = new MercadoPagoConfig({ accessToken: process.env.MP_TOKEN! });
    const refund = new PaymentRefund(appClient);
    const result = await refund.create({ payment_id: paymentId });

    if (result.status !== "approved") throw new Error(`Reembolso não aprovado.`);

    await Payout.findOneAndUpdate(
      { pedidoId, status: "Pendente" },
      { status: "Reembolsado" },
      { session }
    );

    await Ingresso.updateMany({ pedidoId, userId }, { status: "Reembolsado" }, { session });

    const contagem: Record<string, { Inteira: number; Meia: number }> = {};
    for (const i of ingressos) {
      const e = i.eventoId.toString();
      contagem[e] ??= { Inteira: 0, Meia: 0 };
      contagem[e][i.tipoIngresso]++;
    }

    // 🔥 CORREÇÃO: Devolver estoque de reembolsos iterando de forma segura
    for (const [eventoId, { Inteira, Meia }] of Object.entries(contagem)) {
        const ev = await Event.findById(eventoId).session(session);
        if (ev && ev.lotes.length > 0) {
            ev.lotes[0].quantidadeInteira += Inteira;
            ev.lotes[0].quantidadeMeia += Meia;
            await ev.save({ session });
        }
    }

    await session.commitTransaction();
    res.status(200).json({ message: "Reembolso concluído." });
  } catch (error: any) {
    await session.abortTransaction();
    res.status(500).json({ error: error.message });
  } finally {
    session.endSession();
  }
});

export default router;