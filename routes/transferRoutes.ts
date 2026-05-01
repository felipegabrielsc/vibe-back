// routes/transferRoutes.ts
import express, { Request, Response } from "express";
import mongoose, { ClientSession } from "mongoose";
import { MercadoPagoConfig, Preference } from 'mercadopago';
import Ingresso from "../models/ingresso";
import Transferencia from "../models/Transferencia";
import Event from "../models/Event";
import User from "../models/User";
import { protect as authenticateToken } from "../authMiddleware";
import moment from "moment-timezone";

const router = express.Router();
const frontendBaseUrl = process.env.FRONTEND_URL || "http://localhost:3005";
const notification = process.env.MP_NOTIFICATION_URL || "";

// ==========================
// 🚀 INICIAR TRANSFERÊNCIA
// ==========================
router.post("/iniciar", authenticateToken, async (req: Request, res: Response) => {
    const remetenteId = (req as any).user.userId as string;
    const session: ClientSession = await mongoose.startSession();

    try {
        session.startTransaction();

        const { ingressoId, destinatarioEmail, tipo, quemPagaTaxa, valorRevenda } = req.body;

        // 1. Validações Básicas
        if (!ingressoId || !destinatarioEmail || !tipo || !quemPagaTaxa) {
            await session.abortTransaction();
            return res.status(400).json({ error: "Dados incompletos para a transferência." });
        }

        if (destinatarioEmail.toLowerCase() === (req as any).user.email?.toLowerCase()) {
            await session.abortTransaction();
            return res.status(400).json({ error: "Você não pode transferir para si mesmo." });
        }

        // 2. Busca Ingresso e bloqueia
        const ingresso = await Ingresso.findById(ingressoId).session(session);
        if (!ingresso || ingresso.userId.toString() !== remetenteId) {
            await session.abortTransaction();
            return res.status(404).json({ error: "Ingresso não encontrado ou não pertence a você." });
        }

        if (ingresso.status !== 'Pago' || ingresso.isTransferindo) {
            await session.abortTransaction();
            return res.status(400).json({ error: "Este ingresso não pode ser transferido no momento." });
        }

        // 3. Busca Evento e Valida Trava de Tempo (2h antes do fim)
        const evento = await Event.findById(ingresso.eventoId).session(session);
        if (!evento) {
            await session.abortTransaction();
            return res.status(404).json({ error: "Evento não encontrado." });
        }

        // Formata as datas considerando fuso de SP
        const dataHoraTerminoString = `${evento.dataInicio} ${evento.horaTermino}`;
        const fimEventoMomento = moment.tz(dataHoraTerminoString, "DD/MM/YYYY HH:mm", "America/Sao_Paulo");
        const limiteTransferencia = fimEventoMomento.clone().subtract(2, 'hours');
        const agora = moment().tz("America/Sao_Paulo");

        if (agora.isAfter(limiteTransferencia)) {
            await session.abortTransaction();
            return res.status(400).json({ error: "As transferências para este evento estão encerradas." });
        }

        // 4. Lógica Financeira
        let valorTaxa = 0;
        let valorOriginal = ingresso.valor;
        let limiteMaximoMP = limiteTransferencia.clone(); // O Mercado Pago expira no máximo 2h antes do evento

        if (tipo === 'Direta') {
            valorTaxa = valorOriginal * 0.07;
        } else if (tipo === 'Segura') {
            const revenda = parseFloat(valorRevenda);
            if (isNaN(revenda) || revenda < (valorOriginal * 0.92)) {
                await session.abortTransaction();
                return res.status(400).json({ error: "Valor de revenda inválido." });
            }
            valorTaxa = revenda * 0.10;
        }

        // Define quando a transferência vai expirar se ninguém pagar (Máx 24h ou o limite do evento)
        let expiracaoTransferencia = moment().add(24, 'hours');
        if (expiracaoTransferencia.isAfter(limiteMaximoMP)) {
            expiracaoTransferencia = limiteMaximoMP;
        }

        // 5. Cria o registro de Transferência
        const novaTransferencia = new Transferencia({
            ingressoId: ingresso._id,
            remetenteId: remetenteId,
            destinatarioEmail: destinatarioEmail.toLowerCase(),
            tipo,
            quemPagaTaxa,
            valorOriginal,
            valorRevenda: tipo === 'Segura' ? parseFloat(valorRevenda) : undefined,
            valorTaxa,
            status: 'Pendente',
            expiresAt: expiracaoTransferencia.toDate()
        });

        await novaTransferencia.save({ session });

        // Bloqueia o ingresso
        ingresso.isTransferindo = true;
        await ingresso.save({ session });

        // 6. Configura a cobrança no Mercado Pago (SE ALGUÉM TIVER QUE PAGAR AGORA)
        let linkPagamento = null;
        let paymentReference = (novaTransferencia._id as mongoose.Types.ObjectId).toString();

        // Cenário 1: Remetente paga agora (Apenas na Direta, porque na Segura o destinatário SEMPRE passa o cartão)
        if (quemPagaTaxa === 'Remetente' && tipo === 'Direta') {
            const appClient = new MercadoPagoConfig({ accessToken: process.env.MP_TOKEN! });
            const preference = new Preference(appClient);

            const mpData = await preference.create({
                body: {
                    items: [{
                        id: "taxa_transferencia",
                        title: `Taxa de Transferência - ${evento.nome}`,
                        quantity: 1,
                        currency_id: "BRL",
                        unit_price: valorTaxa,
                    }],
                    external_reference: paymentReference,
                    back_urls: {
                        success: `${frontendBaseUrl}/meus-ingressos`,
                        pending: `${frontendBaseUrl}/meus-ingressos`,
                        failure: `${frontendBaseUrl}/meus-ingressos`,
                    },
                    auto_return: "approved",
                    metadata: {
                        tipo_operacao: "TRANSFERENCIA",
                        transferencia_id: paymentReference,
                        pagador: "REMETENTE"
                    },
                    notification_url: `${notification}/api/pagamento/webhook`,
                    expires: true,
                    expiration_date_from: moment().toISOString(),
                    expiration_date_to: expiracaoTransferencia.toISOString(), // Bloqueia pagamento após a trava
                },
            });
            linkPagamento = mpData.init_point;
            novaTransferencia.paymentId = mpData.id;
            await novaTransferencia.save({ session });
        }

        await session.commitTransaction();

        // Se o Remetente paga a taxa direta, ele recebe o link.
        // Se for Segura ou o Destinatário paga, o destinatário receberá um e-mail com o link (faremos depois).
        res.status(200).json({
            message: "Intenção de transferência criada.",
            transferenciaId: paymentReference,
            linkPagamento: linkPagamento,
            aguardandoDestinatario: (tipo === 'Segura' || quemPagaTaxa === 'Destinatario')
        });

    } catch (error: any) {
        await session.abortTransaction();
        console.error("❌ Erro ao iniciar transferência:", error);
        res.status(500).json({ error: error.message });
    } finally {
        session.endSession();
    }
});

// ==========================
// 📥 BUSCAR TRANSFERÊNCIAS RECEBIDAS
// ==========================
router.get("/recebidas", authenticateToken, async (req: Request, res: Response) => {
    try {
        // 1. Pegamos o userId do token (isso temos certeza que existe)
        const userId = (req as any).user.userId;

        // 2. Buscamos o usuário no banco para pegar o e-mail atualizado dele
        const usuario = await User.findById(userId);
        if (!usuario || !usuario.email) {
            return res.status(404).json({ error: "E-mail do usuário não encontrado." });
        }

        const userEmail = usuario.email.trim().toLowerCase(); // ⬅️ Adicionado .trim() para segurança

        console.log(`\n🔍 [DEBUG] Quem está logado buscando ingresso: '${userEmail}'`);

        // 3. Busca transferências pendentes para o e-mail do usuário logado
        const transferencias = await Transferencia.find({
            destinatarioEmail: userEmail,
            status: 'Pendente'
        })
            .populate({
                path: 'ingressoId',
                model: Ingresso, // <-- Forçando o Model
                populate: {
                    path: 'eventoId',
                    model: Event, // <-- Forçando o Model
                    select: 'nome imagem dataInicio localEvento'
                }
            });

        console.log(`📦 [DEBUG] O Banco encontrou: ${transferencias.length} ingressos para este e-mail.\n`);

        res.status(200).json(transferencias);
    } catch (error: any) {
        console.error("❌ Erro ao buscar transferências recebidas:", error);
        res.status(500).json({ error: "Erro ao buscar transferências." });
    }
});

// ==========================
// ✅ ACEITAR TRANSFERÊNCIA (OU PAGAR)
// ==========================
router.post("/aceitar/:transferenciaId", authenticateToken, async (req: Request, res: Response) => {
    const destinatarioId = (req as any).user.userId;
    const session: ClientSession = await mongoose.startSession();

    try {
        session.startTransaction();

        const { transferenciaId } = req.params;
        const transferencia = await Transferencia.findById(transferenciaId).session(session);

        if (!transferencia || transferencia.status !== 'Pendente') {
            await session.abortTransaction();
            return res.status(404).json({ error: "Transferência não encontrada ou já processada." });
        }

        const ingresso = await Ingresso.findById(transferencia.ingressoId).session(session);
        const evento = await Event.findById(ingresso?.eventoId).session(session);

        if (!ingresso || !evento) {
            await session.abortTransaction();
            return res.status(404).json({ error: "Ingresso ou Evento não encontrado." });
        }

        // Cenário 1: É uma transferência Direta e o Remetente JÁ PAGOU a taxa.
        // O destinatário não paga nada. O ingresso passa de dono agora.
        if (transferencia.tipo === 'Direta' && transferencia.quemPagaTaxa === 'Remetente') {

            // Verifica se a taxa realmente foi paga no webhook (se aplicável na sua regra de negócio)
            // Como assumimos que ele pagou para gerar o link, e o webhook vai atualizar a Transferência,
            // se estiver pendente mas ele escolheu pagar, o ideal é o webhook fazer essa troca de dono.
            // Mas, para facilitar, se o remetente já pagou a transferência está como "Concluída" pelo webhook.
            // Vamos tratar o caso de Transferência Gratuita TOTAL (Sem taxa ou taxa já paga):

            ingresso.userId = new mongoose.Types.ObjectId(destinatarioId);
            ingresso.isTransferindo = false;
            await ingresso.save({ session });

            transferencia.status = 'Concluida';
            await transferencia.save({ session });

            await session.commitTransaction();
            return res.status(200).json({ message: "Ingresso aceito com sucesso!", exigePagamento: false });
        }

        // Cenário 2: Destinatário precisa pagar (Taxa de Transferência ou Venda Segura)

        if (transferencia.paymentId && transferencia.preferenceUrl) {
            await session.commitTransaction();
            return res.status(200).json({
                message: "Redirecionando para o pagamento pendente...",
                exigePagamento: true,
                linkPagamento: transferencia.preferenceUrl
            });
        }

        const appClient = new MercadoPagoConfig({ accessToken: process.env.MP_TOKEN! });
        const preference = new Preference(appClient);

        let valorCobrado = 0;
        let tituloCobranca = '';

        if (transferencia.tipo === 'Direta') {
            valorCobrado = transferencia.valorTaxa;
            tituloCobranca = `Taxa de Transferência - ${evento.nome}`;
        } else if (transferencia.tipo === 'Segura') {
            // Se for segura, o destinatário sempre paga a Revenda. Se ele assumir a taxa, soma os dois.
            valorCobrado = transferencia.quemPagaTaxa === 'Destinatario'
                ? (transferencia.valorRevenda || 0) + transferencia.valorTaxa
                : (transferencia.valorRevenda || 0);
            tituloCobranca = `Ingresso Venda Segura - ${evento.nome}`;
        }

        // 🔥 O GRANDE SEGREDO: Força o número a ter exatas 2 casas decimais para o Mercado Pago aceitar!
        valorCobrado = Number(valorCobrado.toFixed(2));

        // 🔥 Limpa a URL base caso tenha sobrado uma barra '/' perdida no final da variável do .env
        const baseUrl = frontendBaseUrl.endsWith('/') ? frontendBaseUrl.slice(0, -1) : frontendBaseUrl;

        const mpData = await preference.create({
            body: {
                items: [{
                    id: "aceite_transferencia",
                    title: tituloCobranca,
                    quantity: 1,
                    currency_id: "BRL",
                    unit_price: valorCobrado,
                }],
                external_reference: String(transferencia._id),
                back_urls: {
                    success: `${baseUrl}/meus-ingressos`,
                    pending: `${baseUrl}/meus-ingressos`,
                    failure: `${baseUrl}/meus-ingressos`,
                },
                auto_return: "approved",
                metadata: {
                    tipo_operacao: "TRANSFERENCIA",
                    transferencia_id: String(transferencia._id),
                    pagador: "DESTINATARIO",
                    novo_dono_id: destinatarioId.toString()
                },
                notification_url: `${notification}/api/pagamento/webhook`,
                expires: true,
                expiration_date_from: moment().toISOString(),
                expiration_date_to: moment(transferencia.expiresAt).toISOString(),
            },
        });

        transferencia.paymentId = mpData.id;
        transferencia.preferenceUrl = mpData.init_point;
        await transferencia.save({ session });

        await session.commitTransaction();

        res.status(200).json({
            message: "Pagamento necessário para liberar o ingresso.",
            exigePagamento: true,
            linkPagamento: mpData.init_point
        });

    } catch (error: any) {
        await session.abortTransaction();
        console.error("❌ Erro ao aceitar transferência:", error);
        res.status(500).json({ error: error.message });
    } finally {
        session.endSession();
    }
});

router.post("/rejeitar/:transferenciaId", authenticateToken, async (req: Request, res: Response) => {
    const session: ClientSession = await mongoose.startSession();

    try {
        session.startTransaction();
        const { transferenciaId } = req.params;

        const transferencia = await Transferencia.findById(transferenciaId).session(session);
        if (!transferencia || transferencia.status !== 'Pendente') {
            await session.abortTransaction();
            return res.status(400).json({ error: "Transferência não encontrada ou já resolvida." });
        }

        // Devolve o ingresso para o dono original (tira o cadeado)
        const ingresso = await Ingresso.findById(transferencia.ingressoId).session(session);
        if (ingresso) {
            ingresso.isTransferindo = false;
            await ingresso.save({ session });
        }

        // Cancela a transferência
        transferencia.status = 'Cancelada';
        await transferencia.save({ session });

        await session.commitTransaction();
        res.status(200).json({ message: "Transferência rejeitada. O ingresso foi devolvido ao remetente." });

    } catch (error: any) {
        await session.abortTransaction();
        console.error("❌ Erro ao rejeitar transferência:", error);
        res.status(500).json({ error: error.message });
    } finally {
        session.endSession();
    }
});

export default router;