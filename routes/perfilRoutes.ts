/**
 * Este arquivo define as rotas para gerenciamento de perfis de usuários, incluindo
 * operações de criação, atualização e consulta de dados pessoais e organizacionais.
 */

// routes/perfilRoutes.ts
import { Router, Request, Response, NextFunction } from 'express';
import Perfil, { IPerfil, IDadosPessoais, IDadosOrganizacao } from '../models/Perfil';
import Event from '../models/Event';

// Inicializa o router do Express
const router = Router();

/**
 * INTERFACE SalvarPerfilBody - Define a estrutura do corpo da requisição para salvar perfil
 * @prop tipoPessoa - Tipo de pessoa ('cpf' para física, 'cnpj' para jurídica)
 * @prop dadosPessoais - Dados pessoais do usuário (interface importada do modelo)
 * @prop dadosOrganizacao - Dados da organização (interface importada do modelo)
 */
interface SalvarPerfilBody {
    tipoPessoa: 'cpf' | 'cnpj';
    dadosPessoais: IDadosPessoais;
    dadosOrganizacao: IDadosOrganizacao;
    nomeExibicao?: string;
    preferenciaExibicao?: 'nomeExibicao' | 'nomeFantasia';
}

/**
 * ROTA PUT /salvar/:userId - Salva ou atualiza perfil do usuário
 * 
 * Funcionalidades:
 * - Cria novo perfil se não existir (upsert: true)
 * - Atualiza perfil existente com novos dados
 * - Valida dados conforme esquema do Mongoose
 * 
 * @param userId - ID do usuário (via parâmetro de URL)
 * @body tipoPessoa - Tipo de pessoa ('cpf' ou 'cnpj')
 * @body dadosPessoais - Objeto com dados pessoais completos
 * @body dadosOrganizacao - Objeto com dados organizacionais
 * 
 * @returns Mensagem de sucesso e perfil atualizado
 */
router.put('/salvar/:userId', async (req: Request, res: Response, next: NextFunction) => {
    try {
        // Extrai userId dos parâmetros da URL
        const { userId } = req.params;

        // 🔥 EXTRAI OS NOVOS DADOS DO CORPO DA REQUISIÇÃO
        const {
            tipoPessoa,
            dadosPessoais,
            dadosOrganizacao,
            nomeExibicao,         // <--- ADICIONADO
            preferenciaExibicao   // <--- ADICIONADO
        } = req.body as SalvarPerfilBody;

        const temNomeExibicaoValido = nomeExibicao && nomeExibicao.trim() !== '';
        const temNomeFantasiaValido = tipoPessoa === 'cnpj' && dadosOrganizacao?.nomeFantasia && dadosOrganizacao.nomeFantasia.trim() !== '';

        if (!temNomeExibicaoValido && !temNomeFantasiaValido) {
            // O usuário está tentando salvar sem NENHUM nome público válido.
            // Vamos checar se ele já é criador de algum evento.
            const temEventosCriados = await Event.findOne({ criadoPor: userId });

            if (temEventosCriados) {
                // Barramos o salvamento!
                return res.status(400).json({
                    message: 'Ação Bloqueada: Você não pode remover seu Nome de Exibição pois já possui eventos criados. Histórico não pode ficar sem autor.'
                });
            }
        }

        // Busca e atualiza perfil existente, ou cria novo se não existir
        const perfil: IPerfil | null = await Perfil.findOneAndUpdate(
            { userId: userId },
            {
                tipoPessoa,
                dadosPessoais,
                dadosOrganizacao,
                nomeExibicao,         // 🔥 ENVIA PARA O BANCO DE DADOS
                preferenciaExibicao   // 🔥 ENVIA PARA O BANCO DE DADOS
            },
            {
                new: true,
                upsert: true,
                runValidators: true
            }
        );

        // Retorna resposta de sucesso com perfil atualizado
        res.status(200).json({
            message: 'Dados de perfil salvos com sucesso!',
            perfil
        });

    } catch (error) {
        next(error);
    }
});

/**
 * ROTA GET /:userId - Busca perfil do usuário por ID
 * 
 * Funcionalidades:
 * - Recupera perfil completo do usuário
 * - Retorna erro 404 se perfil não for encontrado
 * - Inclui dados pessoais e organizacionais
 * 
 * @param userId - ID do usuário (via parâmetro de URL)
 * @returns Perfil completo do usuário ou mensagem de erro
 */
router.get('/:userId', async (req: Request, res: Response, next: NextFunction) => {
    try {
        // Extrai userId dos parâmetros da URL
        const { userId } = req.params;

        // Busca perfil no banco de dados
        const perfil: IPerfil | null = await Perfil.findOne({ userId: userId });

        // Verifica se perfil foi encontrado
        if (!perfil) {
            return res.status(404).json({ message: 'Perfil não encontrado.' });
        }

        // Retorna perfil encontrado
        res.status(200).json(perfil);
    } catch (error) {
        // Passa erro para middleware de tratamento global
        next(error);
    }
});

// Exporta o router configurado
export default router;