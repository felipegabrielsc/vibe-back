import cron from 'node-cron';
import Event from '../models/Event'; 

// 1. A LÓGICA PURA (Pode ser chamada a qualquer momento, por qualquer um)
export const finalizarEventosExpirados = async () => {
    console.log('🔍 [TESTE/CRON] Varrendo eventos expirados...');
    try {
        const hoje = new Date();
        hoje.setHours(0, 0, 0, 0); 
        const hojeString = hoje.toISOString().split('T')[0];

        const eventosPassados = await Event.find({
            status: 'aprovado',
            dataInicio: { $lt: hojeString }
        });

        if (eventosPassados.length > 0) {
             console.log(`⚠️ Encontrados ${eventosPassados.length} eventos para finalizar.`);
             
             const promessasAtualizacao = eventosPassados.map(evento => {
                 evento.status = 'finalizado';
                 return evento.save();
             });

             await Promise.all(promessasAtualizacao);
             console.log('✅ Status dos eventos atualizados para "finalizado".');
        } else {
             console.log('⏸️ Nenhum evento precisou ser finalizado.');
        }
    } catch (error) {
        console.error('❌ Erro ao finalizar eventos:', error);
    }
};

// 2. O AGENDADOR (Só acorda em Produção à meia-noite)
export const iniciarCronEventosFinalizados = () => {
    cron.schedule('0 0 * * *', finalizarEventosExpirados);
};